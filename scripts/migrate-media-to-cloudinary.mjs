import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { v2 as cloudinary } from 'cloudinary';

const PROJECT_REF = 'ibwigplqdqydtoiasplt';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const RESOURCE = { product: 'image', category: 'image', feedback: 'image', ugc: 'video' };
const BUCKET = { category: 'category-images', feedback: 'customer-feedback', ugc: 'ugc-videos' };
const FORMATS = { image: ['jpg', 'jpeg', 'png', 'webp', 'avif'], video: ['mp4', 'webm', 'mov'] };
const FORMAT_FOR_MIME = { 'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'], 'image/webp': ['webp'], 'image/avif': ['avif'], 'video/mp4': ['mp4'], 'video/webm': ['webm'], 'video/quicktime': ['mov'] };

export function sourceSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function mediaPublicId(kind, recordId, sha256, sourceRecordValue) {
  if (!RESOURCE[kind] || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid media kind or SHA-256.');
  const folder = { product: 'products', category: 'categories', feedback: 'customer-feedback', ugc: 'ugc-videos' }[kind];
  // The product RPC and historical order-image URLs key off the source URL hash.
  const publicHash = kind === 'product' && typeof sourceRecordValue === 'string'
    ? sourceSha256(Buffer.from(sourceRecordValue)).slice(0, 20)
    : sha256;
  return `waqar/migrated/${folder}/${recordId}/${publicHash}`;
}

function cloudinaryContextHash(resource) {
  return resource?.context?.custom?.source_sha256 ?? resource?.context?.source_sha256 ?? null;
}

export function validateCloudinaryResource(resource, { kind, publicId, sha256, sourceBytes }) {
  const resourceType = RESOURCE[kind];
  if (!resource || resource.resource_type !== resourceType || resource.public_id !== publicId ||
      cloudinaryContextHash(resource) !== sha256 || !Number.isSafeInteger(resource.bytes) ||
      resource.bytes !== sourceBytes.length || !FORMATS[resourceType].includes(String(resource.format).toLowerCase())) {
    throw new Error('Existing Cloudinary asset does not match the source fingerprint and media type.');
  }
  let url;
  try { url = new URL(resource.secure_url); } catch { throw new Error('Cloudinary returned an invalid delivery URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com' ||
      !url.pathname.includes(`/${resourceType}/upload/`)) {
    throw new Error('Cloudinary returned an invalid delivery URL.');
  }
  if (kind === 'product' && !/\/image\/upload\/v\d+\/waqar\/migrated\/products\//.test(url.pathname)) {
    throw new Error('Cloudinary returned a product URL that does not satisfy the production RPC contract.');
  }
  return { secureUrl: url.toString(), publicId, resourceType, bytes: resource.bytes, format: String(resource.format).toLowerCase() };
}

async function verifyDelivery(asset, fetchImpl) {
  const response = await fetchImpl(asset.secureUrl, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
  const contentType = response.headers.get('content-type')?.split(';')[0].toLowerCase() ?? '';
  const expected = asset.resourceType === 'video' ? 'video/' : 'image/';
  if (!response.ok || new URL(response.url || asset.secureUrl).hostname !== 'res.cloudinary.com' || !contentType.startsWith(expected)) {
    throw new Error('Cloudinary delivery verification failed.');
  }
}

async function readCloudinaryAsset(client, publicId, resourceType) {
  try { return await client.api.resource(publicId, { resource_type: resourceType, type: 'upload' }); }
  catch (error) {
    const status = error?.http_code ?? error?.error?.http_code;
    if (status === 404) return null;
    throw new Error(`Cloudinary lookup failed (${status ?? 'no status'}).`);
  }
}

export async function uploadOrReuseAsset({ kind, recordId, bytes, contentType, sourceRecordValue, cloudinaryClient, fetchImpl = fetch, allowUpload = false }) {
  const resourceType = RESOURCE[kind];
  if (!resourceType || !Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > (resourceType === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES)) {
    throw new Error('Source media is empty, invalid, or exceeds the per-file size limit.');
  }
  const sha256 = sourceSha256(bytes);
  const expectedFormats = FORMAT_FOR_MIME[contentType];
  if (!expectedFormats || !FORMATS[resourceType].some((format) => expectedFormats.includes(format))) throw new Error('Source MIME type does not match the media resource type.');
  const publicId = mediaPublicId(kind, recordId, sha256, sourceRecordValue);
  let resource = await readCloudinaryAsset(cloudinaryClient, publicId, resourceType);
  if (!resource) {
    if (!allowUpload) return { status: 'missing-cloudinary-asset', publicId, sourceSha256: sha256, resourceType };
    const uploaded = await new Promise((resolveUpload, rejectUpload) => {
      const stream = cloudinaryClient.uploader.upload_stream({
        resource_type: resourceType,
        public_id: publicId,
        overwrite: false,
        unique_filename: false,
        allowed_formats: FORMATS[resourceType],
        context: { source_sha256: sha256 },
      }, (error, value) => error ? rejectUpload(error) : resolveUpload(value));
      stream.end(bytes);
    }).catch(async (error) => {
      if (error?.http_code !== 409 && error?.error?.http_code !== 409) throw new Error('Cloudinary upload failed.');
      const existing = await readCloudinaryAsset(cloudinaryClient, publicId, resourceType);
      if (!existing) throw new Error('Cloudinary reported a conflict but the asset could not be verified.');
      return existing;
    });
    resource = uploaded;
  }
  const asset = validateCloudinaryResource(resource, { kind, publicId, sha256, sourceBytes: bytes });
  if (!expectedFormats.includes(asset.format)) throw new Error('Cloudinary format does not match the source MIME type.');
  await verifyDelivery(asset, fetchImpl);
  return { status: 'verified', ...asset, sourceSha256: sha256, sourceRecordSha256: kind === 'product' ? sourceSha256(Buffer.from(sourceRecordValue)) : sha256 };
}

export async function migrateOne({ kind, row, sourceValue, sourcePath, bytes, contentType, db, cloudinaryClient, fetchImpl = fetch, apply = false, persist }) {
  const asset = await uploadOrReuseAsset({ kind, recordId: kind === 'product' ? row.product_id : row.id, bytes, contentType, sourceRecordValue: sourceValue, cloudinaryClient, fetchImpl, allowUpload: apply });
  if (asset.status === 'missing-cloudinary-asset') return { status: 'dry-run', asset };
  if (!apply) return { status: 'dry-run', asset };
  const saved = await persist({ kind, row, sourceValue, sourcePath, asset, db });
  if (!saved) throw new Error('Compare-and-swap failed; source row changed or was already migrated.');
  return { status: 'migrated', asset };
}

export async function persistCloudinaryReference({ kind, row, sourceValue, sourcePath, asset, db }) {
  let result;
  if (kind === 'product') {
    result = await db.rpc('persist_cloudinary_product_image', {
      p_image_id: row.id,
      p_product_id: row.product_id,
      p_source_sha256: asset.sourceRecordSha256,
      p_cloudinary_url: asset.secureUrl,
      p_cloudinary_id: asset.publicId,
    });
    if (result.error) throw new Error(`Product RPC failed (${result.error.code ?? 'database error'}).`);
    if (result.data !== true) return false;
  } else if (kind === 'category') {
    result = await db.from('categories').update({ image_url: asset.secureUrl })
      .eq('id', row.id).eq('image_url', sourceValue).select('id');
    if (result.error) throw new Error(`Category update failed (${result.error.code ?? 'database error'}).`);
    if (result.data?.length !== 1) return false;
  } else if (kind === 'feedback') {
    result = await db.from('customer_feedback_images').update({ image_url: asset.secureUrl, storage_path: asset.publicId })
      .eq('id', row.id).eq('image_url', sourceValue).eq('storage_path', sourcePath).select('id');
    if (result.error) throw new Error(`Feedback update failed (${result.error.code ?? 'database error'}).`);
    if (result.data?.length !== 1) return false;
  } else if (kind === 'ugc') {
    result = await db.from('ugc_videos').update({ video_url: asset.secureUrl, storage_path: asset.publicId })
      .eq('id', row.id).eq('video_url', sourceValue).eq('storage_path', sourcePath).select('id');
    if (result.error) throw new Error(`UGC update failed (${result.error.code ?? 'database error'}).`);
    if (result.data?.length !== 1) return false;
  } else throw new Error('Unsupported media kind.');

  const table = { product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' }[kind];
  const { data, error } = await db.from(table).select('*').eq('id', row.id).maybeSingle();
  if (error || !data) throw new Error('Database reference verification failed after update.');
  const urlField = kind === 'product' ? 'url' : kind === 'category' || kind === 'feedback' ? 'image_url' : 'video_url';
  if (data[urlField] !== asset.secureUrl || (kind !== 'category' && data[kind === 'product' ? 'cloudinary_id' : 'storage_path'] !== asset.publicId)) {
    throw new Error('Database reference verification did not match the uploaded Cloudinary asset.');
  }
  return true;
}

export function expectedMediaPublicId(kind, originalRow, sourceBytes) {
  if (!RESOURCE[kind] || !Buffer.isBuffer(sourceBytes) || sourceBytes.length === 0) return null;
  const sha = sourceSha256(sourceBytes);
  return kind === 'product'
    ? mediaPublicId(kind, originalRow.product_id, sha, originalRow.url)
    : mediaPublicId(kind, originalRow.id, sha);
}

export function matchesMigratedReference({ kind, originalRow, currentRow, sourceBytes, cloudName }) {
  const sourceField = kind === 'product' ? 'url' : kind === 'category' || kind === 'feedback' ? 'image_url' : 'video_url';
  const expectedId = expectedMediaPublicId(kind, originalRow, sourceBytes);
  const idField = kind === 'product' ? 'cloudinary_id' : kind === 'category' ? null : 'storage_path';
  const url = currentRow?.[sourceField];
  if (!expectedId || !currentRow || currentRow.id !== originalRow.id ||
      (kind === 'product' && currentRow.product_id !== originalRow.product_id) ||
      (idField && currentRow[idField] !== expectedId) || typeof url !== 'string') return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const resourceType = RESOURCE[kind];
  const match = parsed.pathname.match(new RegExp(`^/[^/]+/${resourceType}/upload/(?:v\\d+/)?(.+)\\.([a-z0-9]+)$`, 'i'));
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com' ||
      (cloudName && parsed.pathname.split('/')[1] !== cloudName) || parsed.search || parsed.hash ||
      !match || match[1] !== expectedId || !FORMATS[resourceType].includes(match[2].toLowerCase())) return false;
  return true;
}

export async function rollbackOne({ kind, originalRow, currentRow, sourceBytes, cloudName, db }) {
  const currentField = kind === 'product' ? 'url' : kind === 'category' || kind === 'feedback' ? 'image_url' : 'video_url';
  const expectedId = expectedMediaPublicId(kind, originalRow, sourceBytes);
  if (!expectedId) throw new Error('Verified original media bytes are required for rollback.');
  const idField = kind === 'product' ? 'cloudinary_id' : kind === 'category' ? null : 'storage_path';
  if (!matchesMigratedReference({ kind, originalRow, currentRow, sourceBytes, cloudName })) {
    return { restored: false, reason: 'current-reference-does-not-match-this-migration' };
  }
  let query = db.from({ product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' }[kind])
    .update(kind === 'product' ? { url: originalRow.url, cloudinary_id: null }
      : kind === 'category' ? { image_url: originalRow.image_url }
        : kind === 'feedback' ? { image_url: originalRow.image_url, storage_path: originalRow.storage_path }
          : { video_url: originalRow.video_url, storage_path: originalRow.storage_path })
    .eq('id', originalRow.id).eq(currentField, currentRow[currentField]);
  if (idField) query = query.eq(idField, expectedId);
  if (kind === 'product') query = query.eq('product_id', originalRow.product_id);
  const { data, error } = await query.select('id');
  if (error) throw new Error(`Rollback update failed (${error.code ?? 'database error'}).`);
  if (data?.length !== 1) return { restored: false, verified: false, reason: 'compare-and-swap-failed' };
  const table = { product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' }[kind];
  const fields = kind === 'product' ? 'url,cloudinary_id' : kind === 'category' ? 'image_url' : kind === 'feedback' ? 'image_url,storage_path' : 'video_url,storage_path';
  const { data: restoredRow, error: verifyError } = await db.from(table).select(fields).eq('id', originalRow.id).maybeSingle();
  if (verifyError || !restoredRow) throw new Error('Rollback update succeeded but reference verification failed.');
  const verified = kind === 'product'
    ? restoredRow.url === originalRow.url && restoredRow.cloudinary_id === (originalRow.cloudinary_id ?? null)
    : kind === 'category'
      ? restoredRow.image_url === originalRow.image_url
      : kind === 'feedback'
        ? restoredRow.image_url === originalRow.image_url && restoredRow.storage_path === originalRow.storage_path
        : restoredRow.video_url === originalRow.video_url && restoredRow.storage_path === originalRow.storage_path;
  if (!verified) throw new Error('Rollback update completed but restored references did not match the backup.');
  return { restored: true, verified: true, reason: null };
}

function loadEnv() {
  try {
    for (const line of readFileSync(resolve(process.cwd(), '.env.local'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* Environment may be provided by the caller. */ }
}

export function parseMediaMigrationArgs(args) {
  const out = { apply: false, confirmProjectRef: null, batchSize: 1, only: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') out.apply = true;
    else if (args[i] === '--confirm-project-ref') out.confirmProjectRef = args[++i] ?? null;
    else if (args[i] === '--only') {
      const value = args[++i] ?? '';
      if (!/^(product|category|feedback|ugc):[0-9a-f-]{36}$/i.test(value)) throw new Error('--only requires kind:record-uuid.');
      out.only = value;
    }
    else if (args[i] === '--batch-size') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('--batch-size must be 1..5.');
      out.batchSize = n;
    } else if (args[i] === '--help' || args[i] === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (out.apply && out.confirmProjectRef !== PROJECT_REF) throw new Error('Apply requires the exact production project confirmation.');
  return out;
}

async function listRows(db, table, fields, batchSize) {
  const rows = [];
  let cursor = null;
  const pageSize = Math.max(batchSize, 20);
  while (true) {
    let query = db.from(table).select('id').order('id').limit(pageSize);
    if (cursor) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw new Error(`Unable to enumerate ${table}.`);
    for (const item of data ?? []) {
      const { data: row, error: readError } = await db.from(table).select(fields).eq('id', item.id).maybeSingle();
      if (readError) throw new Error(`Unable to read ${table} row.`);
      if (row) rows.push(row);
    }
    if (!data?.length || data.length < pageSize) break;
    cursor = data.at(-1).id;
  }
  return rows;
}

export async function loadMigrationRows(db, args) {
  if (args.only) {
    const [kind, id] = args.only.split(':');
    const table = { product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' }[kind];
    const fields = { product: 'id,product_id,url,cloudinary_id', category: 'id,image_url', feedback: 'id,image_url,storage_path', ugc: 'id,video_url,storage_path' }[kind];
    const { data, error } = await db.from(table).select(fields).eq('id', id).maybeSingle();
    if (error) throw new Error(`Unable to read pilot row (${error.code ?? 'database error'}).`);
    return data ? [{ ...data, __kind: kind }] : [];
  }

  return [
    ...await listRows(db, 'product_images', 'id,product_id,url,cloudinary_id', args.batchSize),
    ...await listRows(db, 'categories', 'id,image_url', args.batchSize),
    ...await listRows(db, 'customer_feedback_images', 'id,image_url,storage_path', args.batchSize),
    ...await listRows(db, 'ugc_videos', 'id,video_url,storage_path', args.batchSize),
  ];
}

async function objectBytes(url, key) {
  const response = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Storage source unavailable (HTTP ${response.status}).`);
  const contentType = response.headers.get('content-type')?.split(';')[0].toLowerCase() ?? '';
  return { bytes: Buffer.from(await response.arrayBuffer()), contentType };
}

async function run() {
  let args;
  try { args = parseMediaMigrationArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; return; }
  if (args.help) { console.log('Dry-run (default): node --experimental-strip-types scripts/migrate-media-to-cloudinary.mjs\nFuture apply: add --apply --confirm-project-ref ibwigplqdqydtoiasplt'); return; }
  loadEnv();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || new URL(url).hostname.split('.')[0] !== PROJECT_REF) throw new Error('Supabase project configuration mismatch.');
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const rows = await loadMigrationRows(db, args);
  const summary = { mode: args.apply ? 'apply' : 'dry-run', candidates: 0, alreadyCloudinary: 0, softDeleted: 0, missingSources: 0, migrated: 0, failed: 0 };
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME, cloudKey = process.env.CLOUDINARY_API_KEY, cloudSecret = process.env.CLOUDINARY_API_SECRET;
  if (args.apply && (!cloudName || !cloudKey || !cloudSecret)) throw new Error('Cloudinary credentials are missing.');
  if (args.apply) cloudinary.config({ cloud_name: cloudName, api_key: cloudKey, api_secret: cloudSecret, secure: true });
  for (const row of rows) {
    const kind = row.__kind ?? ('product_id' in row ? 'product' : 'image_url' in row && 'storage_path' in row ? 'feedback' : 'image_url' in row ? 'category' : 'ugc');
    const currentUrl = kind === 'product' ? row.url : kind === 'category' || kind === 'feedback' ? row.image_url : row.video_url;
    if (kind === 'product' && (row.cloudinary_id || currentUrl?.includes('res.cloudinary.com')) || kind !== 'product' && currentUrl?.includes('res.cloudinary.com')) { summary.alreadyCloudinary++; continue; }
    let bytes, contentType;
    if (kind === 'product') {
      const m = /^data:(image\/(?:jpeg|png|webp|avif));base64,([\s\S]+)$/i.exec(currentUrl ?? '');
      if (!m) continue;
      const p = await db.from('products').select('deleted_at').eq('id', row.product_id).maybeSingle();
      if (p.error) throw new Error('Product status read failed.');
      if (!p.data || p.data.deleted_at) { summary.softDeleted++; continue; }
      bytes = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); contentType = m[1].toLowerCase();
    } else {
      const bucket = BUCKET[kind];
      const source = kind === 'category' ? row.image_url : kind === 'feedback' ? row.image_url : row.video_url;
      const sourceUrl = kind === 'category' ? source : `${url}/storage/v1/object/public/${bucket}/${row.storage_path.split('/').map(encodeURIComponent).join('/')}`;
      const parsed = new URL(sourceUrl);
      if (parsed.origin !== new URL(url).origin || !parsed.pathname.includes(`/storage/v1/object/public/${bucket}/`)) { summary.missingSources++; continue; }
      const path = decodeURIComponent(parsed.pathname.split(`/storage/v1/object/public/${bucket}/`)[1]);
      const downloaded = await objectBytes(`${url}/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, key);
      bytes = downloaded.bytes;
      contentType = downloaded.contentType;
    }
    summary.candidates++;
    if (!args.apply) {
      summary.eligibleForApply = (summary.eligibleForApply ?? 0) + 1;
      continue;
    }
    const result = await migrateOne({ kind, row, sourceValue: currentUrl, sourcePath: row.storage_path, bytes, contentType, db, cloudinaryClient: cloudinary, apply: args.apply, persist: persistCloudinaryReference });
    if (result.status !== 'migrated') throw new Error(`Migration failed for ${kind} ${row.id}; stopping.`);
    summary.migrated++;
  }
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
