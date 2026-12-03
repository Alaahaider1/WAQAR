import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { optimizeCloudinaryUrl } from '../src/lib/cloudinary-urls.ts';
import { validatedCloudinaryImage } from '../src/lib/cloudinary-validation.ts';
import { legacyImageHash, migrateImageRecord, migratedProductPublicId, parseArguments, productImageSnapshotPatterns } from '../scripts/migrate-images-to-cloudinary.mjs';

const legacyProductRow = () => ({
  id: '3b241101-e2bb-4255-8caf-4136c566a962',
  product_id: 'a9e5dacc-a5eb-42f5-b20f-64da4a79d941',
  url: 'data:image/png;base64,aGVsbG8=',
  cloudinary_id: null,
});

test('Cloudinary delivery URLs use automatic format and ratio-preserving size limits', () => {
  assert.equal(
    optimizeCloudinaryUrl('https://res.cloudinary.com/demo/image/upload/v12/waqar/products/a.jpg', 'card'),
    'https://res.cloudinary.com/demo/image/upload/c_limit,w_600,h_700,q_auto,f_auto/v12/waqar/products/a.jpg',
  );
  assert.equal(optimizeCloudinaryUrl('https://legacy.example/a.jpg', 'card'), 'https://legacy.example/a.jpg');
});

test('product form uploads files through the server and persists Cloudinary public IDs', async () => {
  const form = await readFile(new URL('../components/admin/ProductForm.tsx', import.meta.url), 'utf8');
  const mapper = await readFile(new URL('../lib/catalog/adminForm.ts', import.meta.url), 'utf8');
  const uploadRoute = await readFile(new URL('../app/api/admin/products/upload/route.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(form, /readAsDataURL/);
  assert.match(form, /Upload from Device/);
  assert.doesNotMatch(form, /Upload to Cloudinary|Cloudinary upload failed/i);
  assert.match(form, /api\/admin\/products\/upload/);
  assert.doesNotMatch(form, /api_key|api_secret|api\.cloudinary\.com/);
  assert.match(uploadRoute, /await requireAdmin\(\)/);
  assert.match(uploadRoute, /detectSupportedImageMime\(bytes\)/);
  assert.match(uploadRoute, /image\.size > MAX_IMAGE_BYTES/);
  assert.match(uploadRoute, /uploadBuffer/);
  assert.doesNotMatch(uploadRoute, /storage\.from\(|toString\(['"]base64/);
  assert.match(mapper, /cloudinaryIds\?\.\[url\]/);
});
test('new category uploads use Cloudinary while old Supabase category URLs remain untouched', async () => {
  const route = await readFile(new URL('../app/api/admin/categories/upload/route.ts', import.meta.url), 'utf8');
  const actions = await readFile(new URL('../src/actions/category.actions.ts', import.meta.url), 'utf8');
  assert.match(route, /uploadBuffer/);
  assert.doesNotMatch(route, /storage\.from\(/);
  assert.match(route, /StorageError[\s\S]*?image upload failed\. Please try again/i);
  assert.doesNotMatch(actions, /storage\.from\(/);
  assert.match(actions, /verifyUploadedImage\('category', publicId\)/);
  assert.match(actions, /input\.imageUrl !== existing\.image_url/);
});

test('product cleanup waits for a successful update, confirms row removal, and protects order snapshots', async () => {
  const actions = await readFile(new URL('../src/actions/product.actions.ts', import.meta.url), 'utf8');
  const repository = await readFile(new URL('../src/repositories/product.repository.ts', import.meta.url), 'utf8');
  const update = repository.slice(repository.indexOf('async update(id: string, input: UpdateProductInput)'));
  assert.ok(actions.indexOf('await repo.update(id, input)') < actions.indexOf(".select('id').eq('id', oldImage.id)") );
  assert.ok(actions.indexOf(".select('id').eq('id', oldImage.id)") < actions.indexOf('await deleteImage(oldImage.cloudinary_id)'));
  assert.match(actions, /from\('order_items'\)[\s\S]*?\.in\('image_url', snapshotUrls\)/);
  assert.match(actions, /unable to remove replaced Cloudinary image/);
  assert.match(actions, /Please upload product images before saving/);
  assert.match(update, /if \(images !== undefined && images\.length === 0\)[\s\S]*?throw new ValidationError/);
  const insertIndex = update.indexOf(".from('product_images').insert(");
  const hideIndex = update.indexOf(".update({ position: -1 })");
  const reloadIndex = update.indexOf('updatedProduct = await this.findById(id)');
  const deleteIndex = update.indexOf(".delete().in('id', obsoleteIds)");
  assert.ok(insertIndex >= 0 && insertIndex < hideIndex);
  assert.ok(hideIndex < reloadIndex && reloadIndex < deleteIndex);
  assert.match(update, /failed to restore previous gallery positions after verification failed/);
  assert.match(update, /unable to clean up obsolete product image rows after successful save/);
});

test('image migration defaults to dry-run and never updates order snapshots or deletes source images', async () => {
  const script = await readFile(new URL('../scripts/migrate-images-to-cloudinary.mjs', import.meta.url), 'utf8');
  assert.match(script, /args\.apply \? 'apply' : 'dry-run'/);
  assert.match(script, /--apply requires --confirm-project-ref/);
  assert.match(script, /DEFAULT_BATCH_SIZE = 1/);
  assert.match(script, /overwrite: false/);
  assert.match(script, /method: 'HEAD'/);
  assert.match(script, /Historical order snapshots and source image rows are never modified or deleted/i);
  assert.match(script, /from\('order_items'\)/);
  const orderCheck = script.slice(script.indexOf('async function productHasOrderSnapshot'), script.indexOf('async function downloadLegacyCategory'));
  assert.doesNotMatch(orderCheck, /\.update\(/);
  assert.doesNotMatch(script, /uploader\.destroy/);
  assert.match(script, /--confirm-project-ref/);
});

test('migration dry-run reads a candidate without uploading or persisting it', async () => {
  assert.equal(parseArguments([]).apply, false);
  assert.throws(() => parseArguments(['--apply']), /requires --confirm-project-ref/);
  assert.deepEqual(parseArguments(['--apply', '--confirm-project-ref', 'project-ref']).apply, true);
  const effects = [];
  const result = await migrateImageRecord({
    kind: 'product', row: legacyProductRow(), apply: false,
    uploadAndVerify: async () => { effects.push('upload'); },
    persist: async () => { effects.push('persist'); return true; },
  });
  assert.deepEqual(result, { status: 'dry-run', reason: 'legacy-inline-image', remaining: true });
  assert.deepEqual(effects, []);
});

test('migration is idempotent after its database update succeeds', async () => {
  const row = legacyProductRow();
  let uploads = 0;
  let updates = 0;
  const run = () => migrateImageRecord({
    kind: 'product', row, apply: true,
    uploadAndVerify: async () => {
      uploads += 1;
      return { publicId: 'waqar/migrated/products/product/image', secureUrl: 'https://res.cloudinary.com/demo/image/upload/a.png' };
    },
    persist: async ({ asset }) => {
      updates += 1;
      row.url = asset.secureUrl;
      row.cloudinary_id = asset.publicId;
      return true;
    },
  });

  assert.equal((await run()).status, 'migrated');
  assert.equal((await run()).reason, 'already-migrated');
  assert.equal(uploads, 1);
  assert.equal(updates, 1);
});

test('order snapshots block migration before any Cloudinary or database mutation', async () => {
  const row = legacyProductRow();
  const effects = [];
  const result = await migrateImageRecord({
    kind: 'product', row, apply: true,
    hasOrderSnapshot: async () => true,
    uploadAndVerify: async () => { effects.push('upload'); },
    persist: async () => { effects.push('persist'); return true; },
  });
  assert.deepEqual(result, { status: 'skipped', reason: 'referenced-by-order-image-snapshot', remaining: true });
  assert.deepEqual(effects, []);
  const patterns = productImageSnapshotPatterns(row.id, row.url);
  assert.equal(patterns.length, 2);
  assert.ok(patterns.every((pattern) => pattern.startsWith('%/') && pattern.endsWith('/%')));
  assert.ok(migratedProductPublicId(row, row.url).endsWith(`/${legacyImageHash(row.url)}`));
});

test('migration does not update the database unless upload verification succeeds', async () => {
  let persisted = false;
  await assert.rejects(() => migrateImageRecord({
    kind: 'product', row: legacyProductRow(), apply: true,
    uploadAndVerify: async () => { throw new Error('verification failed'); },
    persist: async () => { persisted = true; return true; },
  }), /verification failed/);
  assert.equal(persisted, false);
});

test('server validates Cloudinary public ID, HTTPS delivery host, format, and byte size', () => {
  const allowed = ['jpg', 'jpeg', 'png', 'webp'];
  const valid = {
    public_id: 'waqar/products/image-1',
    secure_url: 'https://res.cloudinary.com/demo/image/upload/image-1.png',
    format: 'png', bytes: 4096,
  };
  assert.deepEqual(validatedCloudinaryImage(valid, valid.public_id, allowed, 10_000), {
    publicId: valid.public_id, secureUrl: valid.secure_url, format: 'png', bytes: 4096,
  });
  assert.equal(validatedCloudinaryImage({ ...valid, public_id: 'waqar/other/image' }, valid.public_id, allowed, 10_000), null);
  assert.equal(validatedCloudinaryImage({ ...valid, bytes: 10_001 }, valid.public_id, allowed, 10_000), null);
  assert.equal(validatedCloudinaryImage({ ...valid, format: 'svg' }, valid.public_id, allowed, 10_000), null);
  assert.equal(validatedCloudinaryImage({ ...valid, secure_url: 'https://evil.example/a.png' }, valid.public_id, allowed, 10_000), null);
});
