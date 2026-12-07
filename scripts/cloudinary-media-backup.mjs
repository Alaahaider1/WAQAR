import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const MAGIC = Buffer.from('WAQARBK1');
const PROJECT_REF = 'ibwigplqdqydtoiasplt';
const TABLES = ['product_images', 'categories', 'customer_feedback_images', 'ugc_videos'];
const BUCKETS = ['category-images', 'customer-feedback', 'ugc-videos'];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function equalCount(actual, expected, label) {
  if (actual !== expected) throw new Error(`Backup ${label} count is inconsistent.`);
}

function decodeBase64(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) {
    throw new Error(`Backup ${label} is not valid Base64.`);
  }
  return Buffer.from(value, 'base64');
}

function dataUriBytes(value, label) {
  const match = /^data:(image\/(?:jpeg|png|webp|avif));base64,([\s\S]+)$/i.exec(value ?? '');
  if (!match) throw new Error(`Backup ${label} is not a supported image data URI.`);
  return { mimeType: match[1].toLowerCase(), bytes: decodeBase64(match[2].replace(/\s/g, ''), label) };
}

function pathFromPublicStorageUrl(value, bucket) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const marker = `/storage/v1/object/public/${bucket}/`;
  const index = url.pathname.indexOf(marker);
  if (index < 0) return null;
  try { return decodeURIComponent(url.pathname.slice(index + marker.length)); }
  catch { return null; }
}

function mapByObjectKey(objects) {
  const map = new Map();
  for (const item of objects) {
    const key = `${item.bucket}/${item.path}`;
    if (map.has(key)) throw new Error('Backup contains duplicate Storage object mappings.');
    map.set(key, item);
  }
  return map;
}

export function verifyMediaBackupEnvelope(backup, expectedProjectRef = PROJECT_REF) {
  if (!backup || backup.format !== 'waqar-media-backup' || backup.version !== 1 ||
      backup.project_ref !== expectedProjectRef || !backup.database || !Array.isArray(backup.storage_objects) ||
      !Array.isArray(backup.manifest) || !backup.counts) {
    throw new Error('Unsupported backup format or project reference.');
  }

  const expectedCounts = {
    product_images: 44,
    categories: 3,
    customer_feedback_images: 20,
    ugc_videos: 3,
    related_products: backup.database.products?.length,
    storage_objects: backup.storage_objects.length,
  };
  for (const table of TABLES) {
    if (!Array.isArray(backup.database[table])) throw new Error(`Backup table ${table} is missing.`);
    equalCount(backup.database[table].length, expectedCounts[table], table);
    equalCount(backup.counts[table], expectedCounts[table], table);
  }
  if (!Array.isArray(backup.database.products)) throw new Error('Backup related products table is missing.');
  equalCount(backup.counts.related_products, backup.database.products.length, 'related products');
  equalCount(backup.counts.storage_objects, backup.storage_objects.length, 'Storage objects');

  const objectMap = mapByObjectKey(backup.storage_objects);
  const bucketCounts = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0]));
  for (const item of backup.storage_objects) {
    if (!BUCKETS.includes(item.bucket) || typeof item.path !== 'string' || !item.path ||
        typeof item.mime_type !== 'string' || !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 0 ||
        !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Error('Backup Storage metadata is invalid.');
    const bytes = decodeBase64(item.bytes_base64, 'Storage object bytes');
    const valid = bytes.length === item.size_bytes && sha256(bytes) === item.sha256;
    bytes.fill(0);
    if (!valid) throw new Error('Backup Storage object size or SHA-256 verification failed.');
    bucketCounts[item.bucket]++;
  }
  for (const bucket of BUCKETS) equalCount(backup.counts.by_bucket?.[bucket], bucketCounts[bucket], `${bucket} bucket`);

  const manifestObjects = backup.manifest.filter((entry) => entry.kind === 'storage_object');
  equalCount(manifestObjects.length, backup.storage_objects.length, 'Storage object manifest');
  const manifestObjectKeys = new Set();
  for (const entry of manifestObjects) {
    const key = `${entry.bucket}/${entry.path}`;
    if (manifestObjectKeys.has(key)) throw new Error('Storage object manifest contains duplicate entries.');
    manifestObjectKeys.add(key);
    const object = objectMap.get(key);
    if (!object || entry.sha256 !== object.sha256 || entry.size_bytes !== object.size_bytes || entry.mime_type !== object.mime_type) {
      throw new Error('Storage object manifest does not match the saved source bytes.');
    }
  }
  if (manifestObjectKeys.size !== objectMap.size) throw new Error('Storage object manifest is incomplete.');

  const productRows = backup.database.product_images;
  const base64Rows = productRows.filter((row) => typeof row.url === 'string' && /^data:image\//i.test(row.url));
  const productManifest = backup.manifest.filter((entry) => entry.kind === 'product_image_base64');
  equalCount(productManifest.length, base64Rows.length, 'Base64 product image manifest');
  const productById = new Map(productRows.map((row) => [row.id, row]));
  const productManifestIds = new Set();
  for (const entry of productManifest) {
    if (productManifestIds.has(entry.record_id)) throw new Error('Product image manifest contains duplicate rows.');
    productManifestIds.add(entry.record_id);
    const row = productById.get(entry.record_id);
    if (!row || row.product_id !== entry.product_id) throw new Error('Product image manifest references a missing row.');
    const source = dataUriBytes(row.url, 'product image');
    const valid = source.mimeType === entry.mime_type && source.bytes.length === entry.size_bytes && sha256(source.bytes) === entry.sha256;
    source.bytes.fill(0);
    if (!valid) throw new Error('Product image source bytes do not match the backup manifest.');
  }
  if (base64Rows.some((row) => !productManifestIds.has(row.id))) throw new Error('Product image Base64 manifest is incomplete.');

  const referenceManifest = backup.manifest.filter((entry) => entry.kind === 'database_storage_reference');
  const expectedReferences = [];
  for (const row of backup.database.categories) {
    const path = pathFromPublicStorageUrl(row.image_url, 'category-images');
    if (path) expectedReferences.push({ table: 'categories', id: row.id, bucket: 'category-images', path });
  }
  for (const row of backup.database.customer_feedback_images) {
    if (!row.image_url?.includes('res.cloudinary.com')) {
      expectedReferences.push({ table: 'customer_feedback_images', id: row.id, bucket: 'customer-feedback', path: row.storage_path });
    }
  }
  for (const row of backup.database.ugc_videos) {
    expectedReferences.push({ table: 'ugc_videos', id: row.id, bucket: 'ugc-videos', path: row.storage_path });
  }
  equalCount(referenceManifest.length, expectedReferences.length, 'Storage reference manifest');
  const referenceManifestKeys = new Set();
  for (const ref of expectedReferences) {
    const refKey = `${ref.table}/${ref.id}`;
    if (referenceManifestKeys.has(refKey)) throw new Error('Storage reference manifest contains duplicate records.');
    referenceManifestKeys.add(refKey);
    const manifestEntry = referenceManifest.find((entry) => entry.t === ref.table && entry.id === ref.id);
    if (!manifestEntry || manifestEntry.b !== ref.bucket || manifestEntry.p !== ref.path || manifestEntry.found !== true ||
        !objectMap.has(`${ref.bucket}/${ref.path}`)) throw new Error('A database Storage reference has no verified source object.');
  }
  if (referenceManifest.some((entry) => !referenceManifestKeys.has(`${entry.t}/${entry.id}`))) {
    throw new Error('Storage reference manifest contains an unexpected entry.');
  }

  return {
    projectRef: backup.project_ref,
    counts: {
      product_images: productRows.length,
      product_images_base64: base64Rows.length,
      categories: backup.database.categories.length,
      customer_feedback_images: backup.database.customer_feedback_images.length,
      ugc_videos: backup.database.ugc_videos.length,
      storage_objects: backup.storage_objects.length,
      by_bucket: bucketCounts,
      storage_references: expectedReferences.length,
    },
  };
}

export function getOriginalMediaBytes(backup, kind, row) {
  if (kind === 'product') return dataUriBytes(row.url, 'product image').bytes;
  const bucket = { category: 'category-images', feedback: 'customer-feedback', ugc: 'ugc-videos' }[kind];
  const path = kind === 'category' ? pathFromPublicStorageUrl(row.image_url, bucket) : row.storage_path;
  const item = mapByObjectKey(backup.storage_objects).get(`${bucket}/${path}`);
  if (!item) throw new Error('Verified original source object is absent from the backup.');
  return decodeBase64(item.bytes_base64, 'Storage object bytes');
}

function unprotectKeyWithCurrentWindowsUser(protectedKey) {
  if (process.platform !== 'win32') throw new Error('DPAPI recovery requires Windows and the original user context.');
  const command = 'Add-Type -AssemblyName System.Security; $m=New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($m); $d=[System.Security.Cryptography.ProtectedData]::Unprotect($m.ToArray(),$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::OpenStandardOutput().Write($d,0,$d.Length)';
  try {
    return execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      input: protectedKey,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    throw new Error('DPAPI could not unwrap the backup key for the current Windows user.');
  }
}

export function decryptMediaBackup(encrypted, { unprotectKey = unprotectKeyWithCurrentWindowsUser } = {}) {
  if (!Buffer.isBuffer(encrypted) || encrypted.length < 60 || !encrypted.subarray(0, 8).equals(MAGIC)) {
    throw new Error('Unsupported encrypted backup envelope.');
  }
  const protectedLength = encrypted.readUInt32BE(8);
  const nonce = encrypted.subarray(12, 24);
  const authTag = encrypted.subarray(24, 40);
  const protectedKey = encrypted.subarray(40, 40 + protectedLength);
  const ciphertext = encrypted.subarray(40 + protectedLength);
  if (protectedLength < 1 || protectedKey.length !== protectedLength || ciphertext.length < 1) {
    throw new Error('Encrypted backup envelope is truncated.');
  }

  const key = unprotectKey(protectedKey);
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    key?.fill?.(0);
    throw new Error('DPAPI returned an invalid AES-256 key.');
  }
  let compressed;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Encrypted backup authentication failed.');
  } finally {
    key.fill(0);
  }
  try {
    const plaintext = gunzipSync(compressed, { maxOutputLength: 1024 * 1024 * 1024 });
    compressed.fill(0);
    const backup = JSON.parse(plaintext.toString('utf8'));
    plaintext.fill(0);
    return backup;
  } catch {
    compressed.fill(0);
    throw new Error('Decrypted backup payload is not valid gzip JSON.');
  }
}
