#!/usr/bin/env node
/** Resumable, one-image-at-a-time migration. Dry-run is the default. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { v2 as cloudinary } from 'cloudinary';
import { validatedCloudinaryImage } from '../src/lib/cloudinary-validation.ts';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const ALLOWED_FORMATS = ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'];
export const DEFAULT_BATCH_SIZE = 1;
const INLINE_IMAGE_PREFIX = /^data:(image\/(?:avif|gif|jpeg|png|webp));base64,/i;

export function isInlineImageUrl(value) {
  return typeof value === 'string' && INLINE_IMAGE_PREFIX.test(value);
}

export function isCloudinaryUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' && !url.username && !url.password;
  } catch { return false; }
}

export function decodeInlineImage(value) {
  const match = typeof value === 'string' ? INLINE_IMAGE_PREFIX.exec(value) : null;
  if (!match) return null;
  const payloadStart = value.indexOf(',') + 1;
  const payload = value.slice(payloadStart);
  if (payload.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) {
    throw new Error('Image exceeds the 10 MB migration limit.');
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(payload)) throw new Error('Inline image data is malformed.');
  const bytes = Buffer.from(payload.replace(/\s/g, ''), 'base64');
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new Error('Image exceeds the 10 MB migration limit or is empty.');
  return { bytes, contentType: match[1].toLowerCase() };
}

export function classifyImageRecord(kind, row) {
  const source = kind === 'product' ? row.url : row.image_url;
  if ((kind === 'product' && row.cloudinary_id) || isCloudinaryUrl(source)) {
    return { eligible: false, reason: 'already-migrated' };
  }
  if (kind === 'product') {
    return isInlineImageUrl(source)
      ? { eligible: true, reason: 'legacy-inline-image' }
      : { eligible: false, reason: 'not-legacy-inline-image' };
  }
  return typeof source === 'string' && source.includes('/storage/v1/object/public/category-images/')
    ? { eligible: true, reason: 'legacy-category-storage' }
    : { eligible: false, reason: 'not-legacy-category-storage' };
}

export function productImageSnapshotPatterns(imageId, sourceUrl) {
  const legacyHash = legacyImageHash(sourceUrl);
  // Match all historical gallery indexes and slugs without transferring any
  // order snapshot bytes or modifying order_items.
  return [`%/${imageId}/%`, `%/${legacyHash}/%`];
}

export function legacyImageHash(sourceUrl) {
  return createHash('sha256').update(sourceUrl).digest('hex').slice(0, 20);
}

export function migratedProductPublicId(row, sourceUrl) {
  return `waqar/migrated/products/${row.product_id}/${legacyImageHash(sourceUrl)}`;
}

/** Single-row migration seam used by the CLI and unit tests. */
export async function migrateImageRecord({
  kind,
  row,
  apply = false,
  hasOrderSnapshot = async () => false,
  uploadAndVerify,
  persist,
}) {
  const classification = classifyImageRecord(kind, row);
  if (!classification.eligible) return { status: 'skipped', reason: classification.reason, remaining: false };

  const source = kind === 'product' ? row.url : row.image_url;
  if (kind === 'product' && await hasOrderSnapshot(row, source)) {
    return { status: 'skipped', reason: 'referenced-by-order-image-snapshot', remaining: true };
  }
  if (!apply) return { status: 'dry-run', reason: classification.reason, remaining: true };

  const asset = kind === 'product' ? decodeInlineImage(source) : null;
  const publicId = kind === 'product'
    ? migratedProductPublicId(row, source)
    : `waqar/migrated/categories/${row.id}`;
  const verifiedAsset = await uploadAndVerify({ kind, row, source, asset, publicId });
  if (!verifiedAsset?.secureUrl || !verifiedAsset?.publicId) {
    throw new Error('Cloudinary asset was not verified.');
  }
  const saved = await persist({ kind, row, source, asset: verifiedAsset });
  if (!saved) throw new Error('Database source changed before the verified asset could be saved.');
  return { status: 'migrated', publicId: verifiedAsset.publicId, remaining: false };
}

export function createMigrationSummary() {
  return { scanned: 0, migrated: 0, skipped: 0, failed: 0, remaining: 0 };
}

export function recordMigrationOutcome(summary, outcome) {
  summary.scanned += 1;
  if (outcome.status === 'migrated') summary.migrated += 1;
  else if (outcome.status === 'failed') summary.failed += 1;
  else if (outcome.status === 'skipped') summary.skipped += 1;
  else if (outcome.status === 'dry-run') summary.skipped += 1;
  if (outcome.remaining) summary.remaining += 1;
}

function loadLocalEnv() {
  try {
    for (const line of readFileSync(resolve(process.cwd(), '.env.local'), 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!match || match[1].startsWith('#') || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* CI or shell environment may provide variables instead. */ }
}

export function parseArguments(args) {
  const result = { apply: false, confirmProjectRef: null, batchSize: DEFAULT_BATCH_SIZE, help: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--apply') result.apply = true;
    else if (args[i] === '--confirm-project-ref') result.confirmProjectRef = args[++i] ?? null;
    else if (args[i] === '--batch-size') {
      const size = Number(args[++i]);
      if (!Number.isInteger(size) || size < 1 || size > 5) throw new Error('--batch-size must be an integer from 1 to 5.');
      result.batchSize = size;
    } else if (args[i] === '--help' || args[i] === '-h') result.help = true;
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (result.apply && !result.confirmProjectRef) throw new Error('--apply requires --confirm-project-ref <project-ref>.');
  return result;
}

async function readIdBatch(db, table, cursor, batchSize) {
  let query = db.from(table).select('id').order('id', { ascending: true }).limit(batchSize);
  if (cursor) query = query.gt('id', cursor);
  const { data, error } = await query;
  if (error) throw new Error(`Unable to enumerate ${table} rows (${error.code ?? 'database error'}).`);
  return data ?? [];
}

async function readProductImage(db, id) {
  const { data, error } = await db.from('product_images')
    .select('id, product_id, url, position, cloudinary_id')
    .eq('id', id).maybeSingle();
  if (error) throw new Error(`Unable to read product image row (${error.code ?? 'database error'}).`);
  return data;
}

async function readCategory(db, id) {
  const { data, error } = await db.from('categories').select('id, image_url').eq('id', id).maybeSingle();
  if (error) throw new Error(`Unable to read category image row (${error.code ?? 'database error'}).`);
  return data;
}

async function productHasOrderSnapshot(db, row, source) {
  const { data: product, error: productError } = await db.from('products').select('slug').eq('id', row.product_id).maybeSingle();
  if (productError || !product?.slug) throw new Error('Unable to safely check product order image snapshots.');
  const [idPattern, hashPattern] = productImageSnapshotPatterns(row.id, source);
  const { data, error } = await db.from('order_items').select('id')
    .eq('product_id', row.product_id)
    .or(`image_url.like.${idPattern},image_url.like.${hashPattern}`)
    .limit(1);
  if (error) throw new Error(`Unable to check order image snapshots (${error.code ?? 'database error'}).`);
  return Boolean(data?.length);
}

async function downloadLegacyCategory(sourceUrl, allowedSupabaseOrigin) {
  let url;
  try { url = new URL(sourceUrl); } catch { throw new Error('Legacy category image URL is invalid.'); }
  if (url.protocol !== 'https:' || url.origin !== allowedSupabaseOrigin || url.username || url.password ||
      !url.pathname.includes('/storage/v1/object/public/category-images/')) {
    throw new Error('Only public category-images objects from the configured Supabase project can be migrated.');
  }
  const response = await fetch(sourceUrl, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Source image download returned HTTP ${response.status}.`);
  if (new URL(response.url || sourceUrl).origin !== allowedSupabaseOrigin) {
    throw new Error('Legacy category image redirected outside the configured Supabase project.');
  }
  const contentType = response.headers.get('content-type')?.split(';')[0].toLowerCase() ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(contentType)) {
    throw new Error('Legacy category file is not a supported image type.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Legacy category image response has no body.');
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error('Legacy category image exceeds the 10 MB migration limit.');
    }
    chunks.push(Buffer.from(value));
  }
  return { bytes: Buffer.concat(chunks), contentType };
}

function cloudinaryResource(cloudinaryClient, publicId) {
  return cloudinaryClient.api.resource(publicId, { resource_type: 'image', type: 'upload' });
}

async function verifyDeliveryUrl(url, fetchImpl) {
  const response = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
  const finalUrl = new URL(response.url || url);
  const contentType = response.headers.get('content-type')?.split(';')[0].toLowerCase() ?? '';
  if (!response.ok || finalUrl.hostname !== 'res.cloudinary.com' || !contentType.startsWith('image/')) {
    throw new Error('Cloudinary delivery URL verification failed.');
  }
}

async function uploadAndVerifyAsset({ source, asset, publicId, cloudinaryClient, fetchImpl, allowedSupabaseOrigin }) {
  let sourceAsset = asset;
  if (!sourceAsset) sourceAsset = await downloadLegacyCategory(source, allowedSupabaseOrigin);

  let resource;
  try {
    resource = await cloudinaryResource(cloudinaryClient, publicId);
  } catch (error) {
    if (error?.http_code !== 404) throw new Error('Unable to check for an existing Cloudinary asset.');
  }

  if (!resource) {
    try {
      resource = await new Promise((resolveUpload, rejectUpload) => {
        const stream = cloudinaryClient.uploader.upload_stream({
          resource_type: 'image',
          overwrite: false,
          allowed_formats: ALLOWED_FORMATS,
          public_id: publicId,
        }, (error, uploaded) => error ? rejectUpload(error) : resolveUpload(uploaded));
        stream.end(sourceAsset.bytes);
      });
    } catch (error) {
      // Another resumable run may have created this deterministic ID after the
      // initial lookup. Re-read it; never overwrite or delete that asset.
      if (error?.http_code !== 409) throw new Error('Cloudinary upload failed.');
      try { resource = await cloudinaryResource(cloudinaryClient, publicId); }
      catch { throw new Error('Unable to verify an existing Cloudinary asset after upload conflict.'); }
    }
  }

  const verified = validatedCloudinaryImage(resource ?? {}, publicId, ALLOWED_FORMATS, MAX_IMAGE_BYTES);
  if (!verified) throw new Error('Cloudinary asset metadata failed validation.');
  await verifyDeliveryUrl(verified.secureUrl, fetchImpl);
  return { secureUrl: verified.secureUrl, publicId: verified.publicId };
}

async function persistMigratedAsset({ db, kind, row, source, asset }) {
  const update = kind === 'product'
    ? await db.from('product_images')
      .update({ url: asset.secureUrl, cloudinary_id: asset.publicId })
      .eq('id', row.id).eq('product_id', row.product_id).is('cloudinary_id', null).select('id')
    : await db.from('categories')
      .update({ image_url: asset.secureUrl }).eq('id', row.id).eq('image_url', source).select('id');
  if (update.error) throw new Error(`Database update failed (${update.error.code ?? 'database error'}).`);
  return Boolean(update.data?.length);
}

async function processTable({ db, kind, table, apply, batchSize, allowedSupabaseOrigin, cloudinaryClient, fetchImpl, logger, summary }) {
  let cursor = null;
  while (true) {
    const ids = await readIdBatch(db, table, cursor, batchSize);
    if (ids.length === 0) break;
    for (const { id } of ids) {
      cursor = id;
      let row;
      try {
        row = kind === 'product' ? await readProductImage(db, id) : await readCategory(db, id);
        if (!row) continue;
        const outcome = await migrateImageRecord({
          kind,
          row,
          apply,
          hasOrderSnapshot: kind === 'product' ? (item, source) => productHasOrderSnapshot(db, item, source) : undefined,
          uploadAndVerify: (args) => uploadAndVerifyAsset({ ...args, cloudinaryClient, fetchImpl, allowedSupabaseOrigin }),
          persist: (args) => persistMigratedAsset({ ...args, db }),
        });
        recordMigrationOutcome(summary, outcome);
        logger(JSON.stringify({ kind, record: id, status: outcome.status, reason: outcome.reason ?? null }));
      } catch (error) {
        recordMigrationOutcome(summary, { status: 'failed', remaining: row ? classifyImageRecord(kind, row).eligible : true });
        // Never log exception text from external services; logs contain only
        // identifiers and error class names, never credentials or image bytes.
        logger(JSON.stringify({ kind, record: id, status: 'failed', errorType: error instanceof Error ? error.name : 'UnknownError' }));
      }
    }
    if (ids.length < batchSize) break;
  }
}

export async function runImageMigration({ db, cloudinaryClient, apply = false, batchSize = DEFAULT_BATCH_SIZE, fetchImpl = fetch, logger = console.log, allowedSupabaseOrigin }) {
  const summary = createMigrationSummary();
  const permittedOrigin = allowedSupabaseOrigin ?? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin;
  await processTable({ db, kind: 'product', table: 'product_images', apply, batchSize, allowedSupabaseOrigin: permittedOrigin, cloudinaryClient, fetchImpl, logger, summary });
  await processTable({ db, kind: 'category', table: 'categories', apply, batchSize, allowedSupabaseOrigin: permittedOrigin, cloudinaryClient, fetchImpl, logger, summary });
  return summary;
}

function printHelp() {
  console.log('Dry-run (default): node --experimental-strip-types scripts/migrate-images-to-cloudinary.mjs');
  console.log('Apply after review: node --experimental-strip-types scripts/migrate-images-to-cloudinary.mjs --apply --confirm-project-ref <project-ref>');
  console.log('Optional row-ID batch size: --batch-size 1..5 (image bytes are always loaded one row at a time).');
}

async function main() {
  let args;
  try { args = parseArguments(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; return; }
  if (args.help) { printHelp(); return; }

  loadLocalEnv();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.');
    process.exitCode = 1;
    return;
  }
  let supabaseOrigin;
  let projectRef;
  try {
    const parsed = new URL(supabaseUrl);
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.supabase.co')) throw new Error();
    supabaseOrigin = parsed.origin;
    projectRef = parsed.hostname.slice(0, -'.supabase.co'.length);
  } catch {
    console.error('NEXT_PUBLIC_SUPABASE_URL must be an HTTPS Supabase project URL.');
    process.exitCode = 1;
    return;
  }
  if (args.apply && args.confirmProjectRef !== projectRef) {
    console.error('The confirmation project ref does not match NEXT_PUBLIC_SUPABASE_URL. No records were changed.');
    process.exitCode = 1;
    return;
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const cloudKey = process.env.CLOUDINARY_API_KEY;
  const cloudSecret = process.env.CLOUDINARY_API_SECRET;
  if (args.apply && (!cloudName || !cloudKey || !cloudSecret)) {
    console.error('Apply requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
    process.exitCode = 1;
    return;
  }

  const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  if (args.apply) cloudinary.config({ cloud_name: cloudName, api_key: cloudKey, api_secret: cloudSecret, secure: true });
  const summary = createMigrationSummary();
  const log = (message) => console.log(message);
  log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', batchSize: args.batchSize, note: 'Historical order snapshots and source image rows are never modified or deleted.' }));

  try {
    const allowedSupabaseOrigin = supabaseOrigin;
    await processTable({ db, kind: 'product', table: 'product_images', apply: args.apply, batchSize: args.batchSize, allowedSupabaseOrigin, cloudinaryClient: cloudinary, fetchImpl: fetch, logger: log, summary });
    await processTable({ db, kind: 'category', table: 'categories', apply: args.apply, batchSize: args.batchSize, allowedSupabaseOrigin, cloudinaryClient: cloudinary, fetchImpl: fetch, logger: log, summary });
    log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', ...summary }));
    if (args.apply && summary.failed > 0) process.exitCode = 1;
  } catch (error) {
    log(JSON.stringify({ status: 'aborted', errorType: error instanceof Error ? error.name : 'UnknownError', ...summary }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
