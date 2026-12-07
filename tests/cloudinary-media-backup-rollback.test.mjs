import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { decryptMediaBackup, getOriginalMediaBytes, verifyMediaBackupEnvelope } from '../scripts/cloudinary-media-backup.mjs';
import { matchesMigratedReference, rollbackOne, sourceSha256 } from '../scripts/migrate-media-to-cloudinary.mjs';

const PROJECT = 'ibwigplqdqydtoiasplt';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function backupFixture() {
  const objects = [];
  const manifest = [];
  const db = { product_images: [], categories: [], customer_feedback_images: [], ugc_videos: [], products: [] };
  let nextId = 1;
  const addObject = (bucket, path) => {
    const bytes = Buffer.from(`${bucket}/${path}`);
    const object = { bucket, path, mime_type: bucket === 'ugc-videos' ? 'video/mp4' : 'image/png', size_bytes: bytes.length, sha256: hash(bytes), bytes_base64: bytes.toString('base64') };
    objects.push(object);
    manifest.push({ kind: 'storage_object', bucket, path, mime_type: object.mime_type, size_bytes: object.size_bytes, sha256: object.sha256, referenced_by: [] });
    return bytes;
  };
  const addRef = (table, rowId, bucket, path) => manifest.push({ kind: 'database_storage_reference', t: table, id: rowId, b: bucket, p: path, found: true });
  const publicUrl = (bucket, path) => `https://project.supabase.co/storage/v1/object/public/${bucket}/${path}`;

  for (let i = 0; i < 44; i++) {
    const id = uuid(nextId++), productId = uuid(1000 + i);
    const source = Buffer.from('base64-product-fixture');
    const url = i === 0 ? `data:image/png;base64,${source.toString('base64')}` : `https://res.cloudinary.com/demo/image/upload/existing-${i}.png`;
    db.product_images.push({ id, product_id: productId, url, cloudinary_id: i === 0 ? null : `existing-${i}` });
    if (i === 0) manifest.push({ kind: 'product_image_base64', record_id: id, product_id: productId, mime_type: 'image/png', size_bytes: source.length, sha256: hash(source) });
  }
  for (let i = 0; i < 4; i++) addObject('category-images', `category-${i}.png`);
  for (let i = 0; i < 3; i++) {
    const row = { id: uuid(nextId++), image_url: publicUrl('category-images', `category-${i}.png`) };
    db.categories.push(row); addRef('categories', row.id, 'category-images', `category-${i}.png`);
  }
  for (let i = 0; i < 18; i++) addObject('customer-feedback', `feedback-${i}.png`);
  for (let i = 0; i < 20; i++) {
    const id = uuid(nextId++);
    const row = i < 18
      ? { id, image_url: publicUrl('customer-feedback', `feedback-${i}.png`), storage_path: `feedback-${i}.png` }
      : { id, image_url: `https://res.cloudinary.com/demo/image/upload/already-${i}.png`, storage_path: `waqar/customer-feedback/already-${i}` };
    db.customer_feedback_images.push(row);
    if (i < 18) addRef('customer_feedback_images', id, 'customer-feedback', `feedback-${i}.png`);
  }
  for (let i = 0; i < 9; i++) addObject('ugc-videos', `ugc-${i}.mp4`);
  for (let i = 0; i < 3; i++) {
    const row = { id: uuid(nextId++), video_url: publicUrl('ugc-videos', `ugc-${i}.mp4`), storage_path: `ugc-${i}.mp4` };
    db.ugc_videos.push(row); addRef('ugc_videos', row.id, 'ugc-videos', `ugc-${i}.mp4`);
  }
  db.products = Array.from({ length: 43 }, (_, i) => ({ id: uuid(2000 + i), deleted_at: i < 10 ? '2026-12-01T00:00:00.000Z' : null }));
  return {
    format: 'waqar-media-backup', version: 1, project_ref: PROJECT, created_at: '2026-12-07T00:00:00.000Z', database: db,
    storage_objects: objects, manifest,
    counts: { product_images: 44, categories: 3, customer_feedback_images: 20, ugc_videos: 3, related_products: 43, storage_objects: 31, by_bucket: { 'category-images': 4, 'customer-feedback': 18, 'ugc-videos': 9 } },
  };
}

function encryptedFixture(payload) {
  const key = randomBytes(32), nonce = randomBytes(12), protectedKey = Buffer.from('test-dpapi-envelope');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload)));
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const header = Buffer.alloc(40);
  Buffer.from('WAQARBK1').copy(header, 0);
  header.writeUInt32BE(protectedKey.length, 8);
  nonce.copy(header, 12);
  cipher.getAuthTag().copy(header, 24);
  return { bytes: Buffer.concat([header, protectedKey, ciphertext]), key };
}

test('DPAPI envelope reader decrypts and gunzips in memory without writing extracted files', () => {
  const fixture = backupFixture();
  const encrypted = encryptedFixture(fixture);
  const parsed = decryptMediaBackup(encrypted.bytes, { unprotectKey: (wrapped) => { assert.equal(wrapped.toString(), 'test-dpapi-envelope'); return Buffer.from(encrypted.key); } });
  assert.equal(parsed.project_ref, PROJECT);
  assert.equal(parsed.storage_objects.length, 31);
  encrypted.bytes.fill(0); encrypted.key.fill(0);
});

test('encrypted backup authentication failure is rejected before parsing', () => {
  const encrypted = encryptedFixture({ format: 'waqar-media-backup' });
  encrypted.bytes[24] ^= 0xff;
  assert.throws(() => decryptMediaBackup(encrypted.bytes, { unprotectKey: () => Buffer.from(encrypted.key) }), /authentication failed/);
  encrypted.bytes.fill(0); encrypted.key.fill(0);
});

test('backup manifest verifies every record, Storage byte hash, reference, and orphan object', () => {
  const backup = backupFixture();
  assert.deepEqual(verifyMediaBackupEnvelope(backup), {
    projectRef: PROJECT,
    counts: {
      product_images: 44,
      product_images_base64: 1,
      categories: 3,
      customer_feedback_images: 20,
      ugc_videos: 3,
      storage_objects: 31,
      by_bucket: { 'category-images': 4, 'customer-feedback': 18, 'ugc-videos': 9 },
      storage_references: 24,
    },
  });
  const broken = structuredClone(backup);
  broken.storage_objects[0].sha256 = '0'.repeat(64);
  assert.throws(() => verifyMediaBackupEnvelope(broken), /SHA-256/);
});

test('original source bytes are recovered from Base64 rows and Storage objects in memory', () => {
  const backup = backupFixture();
  const bytes = Buffer.from('original-product-bytes');
  assert.deepEqual(getOriginalMediaBytes(backup, 'product', { url: `data:image/png;base64,${bytes.toString('base64')}` }), bytes);
  assert.deepEqual(getOriginalMediaBytes(backup, 'category', backup.database.categories[0]), Buffer.from('category-images/category-0.png'));
});

test('rollback requires the exact Cloudinary asset public ID and performs only a compare-and-swap update', async () => {
  const originalBytes = Buffer.from('legacy product source');
  const row = { id: uuid(9), product_id: uuid(10), url: `data:image/png;base64,${originalBytes.toString('base64')}` };
  const publicId = `waqar/migrated/products/${row.product_id}/${sourceSha256(Buffer.from(row.url)).slice(0, 20)}`;
  const current = { ...row, url: `https://res.cloudinary.com/demo/image/upload/v123/${publicId}.png`, cloudinary_id: publicId };
  assert.equal(matchesMigratedReference({ kind: 'product', originalRow: row, currentRow: current, sourceBytes: originalBytes, cloudName: 'demo' }), true);
  assert.equal(matchesMigratedReference({ kind: 'product', originalRow: row, currentRow: { ...current, url: `https://res.cloudinary.com/demo/image/upload/${publicId}-different.png` }, sourceBytes: originalBytes, cloudName: 'demo' }), false);
  assert.equal(matchesMigratedReference({ kind: 'product', originalRow: row, currentRow: { ...current, url: current.url.replace('demo', 'other-cloud') }, sourceBytes: originalBytes, cloudName: 'demo' }), false);

  let calls = 0;
  const db = { from() { return { update() { calls++; return this; }, eq() { return this; }, select(fields) { if (fields === 'id') return Promise.resolve({ data: [{ id: row.id }], error: null }); return this; }, async maybeSingle() { return { data: { url: row.url, cloudinary_id: null }, error: null }; } }; } };
  const result = await rollbackOne({ kind: 'product', originalRow: row, currentRow: current, sourceBytes: originalBytes, cloudName: 'demo', db });
  assert.equal(result.restored, true);
  assert.equal(result.verified, true);
  assert.equal(calls, 1);
});

test('category, feedback, and UGC rollback restore their backed-up references without deleting source assets', async () => {
  const cases = [
    { kind: 'category', field: 'image_url', originalValue: 'https://project.supabase.co/storage/v1/object/public/category-images/source.png', source: Buffer.from('category-source'), format: 'png', type: 'image' },
    { kind: 'feedback', field: 'image_url', originalValue: 'https://project.supabase.co/storage/v1/object/public/customer-feedback/source.png', source: Buffer.from('feedback-source'), format: 'png', type: 'image' },
    { kind: 'ugc', field: 'video_url', originalValue: 'https://project.supabase.co/storage/v1/object/public/ugc-videos/source.mp4', source: Buffer.from('ugc-source'), format: 'mp4', type: 'video' },
  ];
  for (const [index, item] of cases.entries()) {
    const id = uuid(300 + index), path = `legacy/${id}.${item.format}`;
    const original = { id, [item.field]: item.originalValue, ...(item.kind !== 'category' && { storage_path: path }) };
    const publicId = `waqar/migrated/${item.kind === 'category' ? 'categories' : item.kind === 'feedback' ? 'customer-feedback' : 'ugc-videos'}/${id}/${hash(item.source)}`;
    const current = { ...original, [item.field]: `https://res.cloudinary.com/demo/${item.type}/upload/v99/${publicId}.${item.format}`, ...(item.kind !== 'category' && { storage_path: publicId }) };
    let updateCount = 0, restoredPatch;
    const db = { from() { return { update(patch) { updateCount++; restoredPatch = patch; return this; }, eq() { return this; }, select(fields) { if (fields === 'id') return Promise.resolve({ data: [{ id }], error: null }); return this; }, async maybeSingle() { return { data: restoredPatch, error: null }; } }; } };
    const result = await rollbackOne({ kind: item.kind, originalRow: original, currentRow: current, sourceBytes: item.source, cloudName: 'demo', db });
    assert.equal(result.restored, true, item.kind);
    assert.equal(updateCount, 1, item.kind);
    assert.equal(restoredPatch[item.field], item.originalValue, item.kind);
    if (item.kind !== 'category') assert.equal(restoredPatch.storage_path, path, item.kind);
  }
});
