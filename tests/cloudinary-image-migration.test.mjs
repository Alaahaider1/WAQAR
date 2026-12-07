import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { optimizeCloudinaryUrl } from '../src/lib/cloudinary-urls.ts';
import { validatedCloudinaryImage } from '../src/lib/cloudinary-validation.ts';
import { classifyImageRecord, cloudinaryErrorDiagnostic, databaseErrorDiagnostic, legacyImageHash, migrateImageRecord, migratedProductPublicId, parseArguments, persistMigratedAsset, productHasOrderSnapshot, productImageSnapshotPatterns, productMigrationExclusion, runImageMigration, uploadAndVerifyAsset } from '../scripts/migrate-images-to-cloudinary.mjs';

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
  const orderCheck = script.slice(script.indexOf('export async function productHasOrderSnapshot'), script.indexOf('async function downloadLegacyCategory'));
  assert.doesNotMatch(orderCheck, /\.update\(/);
  assert.doesNotMatch(script, /uploader\.destroy/);
  assert.match(script, /--confirm-project-ref/);
});

test('migration dry-run reads a candidate without uploading or persisting it', async () => {
  assert.equal(parseArguments([]).apply, false);
  assert.throws(() => parseArguments(['--apply']), /requires --confirm-project-ref/);
  const ids = Array.from({ length: 5 }, (_, i) => `3b241101-e2bb-4255-8caf-4136c566a96${i}`);
  assert.deepEqual(parseArguments(['--apply', '--confirm-project-ref', 'project-ref', '--product-ids', ids.join(',')]).apply, true);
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

test('snapshot check uses product_id and image IDs without requiring a valid product slug', async () => {
  const calls = [];
  const db = {
    from(table) {
      calls.push({ table, filters: [] });
      const call = calls.at(-1);
      const query = {
        select() { return this; },
        eq(column, value) { call.filters.push(['eq', column, value]); return this; },
        or(value) { call.filters.push(['or', value]); return this; },
        limit(value) { call.limit = value; return Promise.resolve({ data: [], error: null }); },
      };
      return query;
    },
  };

  const found = await productHasOrderSnapshot(db, legacyProductRow(), legacyProductRow().url);
  assert.equal(found, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].table, 'order_items');
  assert.deepEqual(calls[0].filters[0], ['eq', 'product_id', legacyProductRow().product_id]);
  assert.match(calls[0].filters[1][1], /3b241101-e2bb-4255-8caf-4136c566a962/);
  assert.doesNotMatch(calls.map((call) => call.table).join(','), /products/);
});

test('product persistence sends a small digest CAS RPC and returns success', async () => {
  const calls = [];
  const row = legacyProductRow();
  const db = {
    async rpc(name, args) { calls.push({ name, args }); return { data: true, error: null }; },
    from(table) {
      assert.equal(table, 'product_images');
      return {
        select() { return this; }, eq() { return this; },
        maybeSingle() { return Promise.resolve({ data: { id: row.id, product_id: row.product_id, url: calls[0].args.p_cloudinary_url, cloudinary_id: calls[0].args.p_cloudinary_id }, error: null }); },
      };
    },
  };
  const saved = await persistMigratedAsset({
    db, kind: 'product', row, source: row.url,
    asset: {
      secureUrl: `https://res.cloudinary.com/demo/image/upload/v1/waqar/migrated/products/${row.product_id}/${legacyImageHash(row.url)}.png`,
      publicId: migratedProductPublicId(row, row.url),
    },
  });

  assert.equal(saved, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'persist_cloudinary_product_image');
  assert.deepEqual(calls[0].args, {
    p_image_id: row.id,
    p_product_id: row.product_id,
    p_source_sha256: createHash('sha256').update(row.url).digest('hex'),
    p_cloudinary_url: `https://res.cloudinary.com/demo/image/upload/v1/waqar/migrated/products/${row.product_id}/${legacyImageHash(row.url)}.png`,
    p_cloudinary_id: migratedProductPublicId(row, row.url),
  });
  assert.ok(JSON.stringify(calls[0].args).length < 1000, 'RPC request must not include the original Base64 URL');
});

test('product persistence rejects a changed source through the atomic digest guard', async () => {
  const row = legacyProductRow();
  const changedSource = `${row.url}changed`;
  const db = { async rpc(_name, args) {
    const currentHash = createHash('sha256').update(changedSource).digest('hex');
    return { data: currentHash === args.p_source_sha256, error: null };
  } };
  const saved = await persistMigratedAsset({
    db, kind: 'product', row, source: row.url,
    asset: { secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/a.png', publicId: migratedProductPublicId(row, row.url) },
  });
  assert.equal(saved, false);
});

test('duplicate product persistence is idempotently rejected after the first save', async () => {
  const row = legacyProductRow();
  let currentUrl = row.url;
  let cloudinaryId = null;
  const db = { async rpc(_name, args) {
    if (cloudinaryId !== null || createHash('sha256').update(currentUrl).digest('hex') !== args.p_source_sha256) {
      return { data: false, error: null };
    }
    currentUrl = args.p_cloudinary_url;
    cloudinaryId = args.p_cloudinary_id;
    return { data: true, error: null };
  }, from(table) {
    assert.equal(table, 'product_images');
    return {
      select() { return this; }, eq() { return this; },
      maybeSingle() { return Promise.resolve({ data: { id: row.id, product_id: row.product_id, url: currentUrl, cloudinary_id: cloudinaryId }, error: null }); },
    };
  } };
  const input = {
    db, kind: 'product', row, source: row.url,
    asset: { secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/a.png', publicId: migratedProductPublicId(row, row.url) },
  };
  assert.equal(await persistMigratedAsset(input), true);
  assert.equal(await persistMigratedAsset(input), false);
  assert.equal(cloudinaryId, input.asset.publicId);
});

test('product persistence fails closed when the independent row verification mismatches', async () => {
  const row = legacyProductRow();
  const db = {
    async rpc() { return { data: true, error: null }; },
    from() {
      return {
        select() { return this; }, eq() { return this; },
        maybeSingle() { return Promise.resolve({ data: { id: row.id, product_id: row.product_id, url: row.url, cloudinary_id: null }, error: null }); },
      };
    },
  };
  await assert.rejects(() => persistMigratedAsset({
    db, kind: 'product', row, source: row.url,
    asset: { secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/a.png', publicId: migratedProductPublicId(row, row.url) },
  }), (error) => {
    assert.deepEqual(error.databaseDiagnostic, { httpStatus: null, code: null, category: 'persistence-verification-failed' });
    return true;
  });
});

test('product persistence reports safe database error diagnostics', async () => {
  const db = { async rpc() { return { data: null, error: { code: 'PGRST202', status: 404, message: 'private source data must not be logged' } }; } };
  await assert.rejects(() => persistMigratedAsset({
    db, kind: 'product', row: legacyProductRow(), source: legacyProductRow().url,
    asset: { secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/a.png', publicId: 'waqar/migrated/products/a/b' },
  }), (error) => {
    assert.match(error.message, /PGRST202/);
    assert.deepEqual(error.databaseDiagnostic, { httpStatus: 404, code: 'PGRST202', category: 'database-http-error' });
    assert.doesNotMatch(JSON.stringify(error.databaseDiagnostic), /private source data/);
    return true;
  });
  assert.deepEqual(databaseErrorDiagnostic({ code: '57014' }), {
    httpStatus: null, code: '57014', category: 'database-error',
  });
});

test('product image RPC migration hashes the current row atomically and restricts execution', async () => {
  const migration = await readFile(new URL('../supabase/migrations/20261203190000_atomic_cloudinary_product_image_persist.sql', import.meta.url), 'utf8');
  assert.match(migration, /extensions\.digest\(convert_to\(image\.url, 'UTF8'\), 'sha256'::text\)/);
  assert.match(migration, /image\.cloudinary_id is null/);
  assert.match(migration, /image\.id = p_image_id[\s\S]*image\.product_id = p_product_id/);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /revoke all[\s\S]*from public, anon, authenticated/i);
  assert.match(migration, /grant execute[\s\S]*to service_role/i);
  assert.doesNotMatch(migration, /order_items|categories|delete from/i);
});

test('already-migrated product images are excluded', () => {
  assert.deepEqual(classifyImageRecord('product', { ...legacyProductRow(), cloudinary_id: 'waqar/products/existing' }), {
    eligible: false, reason: 'already-migrated',
  });
});

test('Cloudinary diagnostics read nested SDK status and return only sanitized messages', () => {
  assert.deepEqual(cloudinaryErrorDiagnostic({
    request_options: { auth: 'must-not-be-exposed' },
    query_params: 'must-not-be-exposed',
    error: { http_code: 404, message: 'Resource not found for public ID secret-value' },
  }), { httpStatus: 404, message: 'Resource not found' });
  assert.deepEqual(cloudinaryErrorDiagnostic({
    error: { http_code: 401, message: 'Invalid API key credential-value' },
  }), { httpStatus: 401, message: 'Authentication rejected' });
  assert.deepEqual(cloudinaryErrorDiagnostic(new Error('network error')), {
    httpStatus: null, message: 'No HTTP response status',
  });
});

test('nested Cloudinary 404 is treated as absent asset and uploads without overwrite', async () => {
  const publicId = 'waqar/migrated/products/product-id/0123456789abcdef0123';
  const secureUrl = 'https://res.cloudinary.com/demo/image/upload/a.png';
  let uploadCount = 0;
  const cloudinaryClient = {
    api: { async resource() { throw { error: { http_code: 404, message: 'Resource not found' } }; } },
    uploader: {
      upload_stream(options, callback) {
        assert.equal(options.overwrite, false);
        assert.equal(options.public_id, publicId);
        return { end(bytes) {
          uploadCount += 1;
          callback(null, { public_id: publicId, secure_url: secureUrl, format: 'png', bytes: bytes.length });
        } };
      },
    },
  };
  const result = await uploadAndVerifyAsset({
    source: 'data:image/png;base64,iVBORw0KGgo=',
    asset: { bytes: Buffer.from('png'), contentType: 'image/png' },
    publicId,
    cloudinaryClient,
    fetchImpl: async () => ({ ok: true, url: secureUrl, headers: new Headers({ 'content-type': 'image/png' }) }),
    allowedSupabaseOrigin: 'https://project.supabase.co',
  });
  assert.deepEqual(result, { secureUrl, publicId });
  assert.equal(uploadCount, 1);
});

test('required existing first asset fails on 404 without attempting an upload', async () => {
  let uploadCount = 0;
  const cloudinaryClient = {
    api: { async resource() { throw { error: { http_code: 404, message: 'Resource not found' } }; } },
    uploader: { upload_stream() { uploadCount += 1; throw new Error('must not upload'); } },
  };
  await assert.rejects(() => uploadAndVerifyAsset({
    source: 'data:image/png;base64,iVBORw0KGgo=',
    asset: { bytes: Buffer.from('png'), contentType: 'image/png' },
    publicId: 'waqar/migrated/products/product-id/0123456789abcdef0123',
    cloudinaryClient,
    fetchImpl: async () => { throw new Error('must not fetch'); },
    allowedSupabaseOrigin: 'https://project.supabase.co',
    requireExisting: true,
  }), (error) => {
    assert.deepEqual(error.cloudinaryDiagnostic, { httpStatus: 404, message: 'Resource not found' });
    return true;
  });
  assert.equal(uploadCount, 0);
});

test('persistence retry reuses the existing verified Cloudinary asset without another upload', async () => {
  const publicId = 'waqar/migrated/products/product-id/0123456789abcdef0123';
  const secureUrl = 'https://res.cloudinary.com/demo/image/upload/v1/waqar/migrated/products/product-id/0123456789abcdef0123.png';
  let uploadCount = 0;
  const cloudinaryClient = {
    api: { async resource(requestedId, options) {
      assert.equal(requestedId, publicId);
      assert.deepEqual(options, { resource_type: 'image', type: 'upload' });
      return { public_id: publicId, secure_url: secureUrl, format: 'png', bytes: 3 };
    } },
    uploader: { upload_stream() { uploadCount += 1; throw new Error('duplicate upload must not happen'); } },
  };
  const result = await uploadAndVerifyAsset({
    source: 'data:image/png;base64,iVBORw0KGgo=',
    asset: { bytes: Buffer.from('png'), contentType: 'image/png' },
    publicId,
    cloudinaryClient,
    fetchImpl: async () => ({ ok: true, url: secureUrl, headers: new Headers({ 'content-type': 'image/png' }) }),
    allowedSupabaseOrigin: 'https://project.supabase.co',
  });
  assert.deepEqual(result, { secureUrl, publicId });
  assert.equal(uploadCount, 0);
});

test('nested Cloudinary 401 exposes a sanitized diagnostic and does not upload', async () => {
  const publicId = 'waqar/migrated/products/product-id/0123456789abcdef0123';
  let uploadCount = 0;
  const cloudinaryClient = {
    api: { async resource() { throw { error: { http_code: 401, message: 'Invalid API key secret-value' } }; } },
    uploader: { upload_stream() { uploadCount += 1; throw new Error('must not upload'); } },
  };
  await assert.rejects(() => uploadAndVerifyAsset({
    source: 'data:image/png;base64,iVBORw0KGgo=',
    asset: { bytes: Buffer.from('png'), contentType: 'image/png' },
    publicId,
    cloudinaryClient,
    fetchImpl: async () => { throw new Error('must not fetch'); },
    allowedSupabaseOrigin: 'https://project.supabase.co',
  }), (error) => {
    assert.deepEqual(error.cloudinaryDiagnostic, { httpStatus: 401, message: 'Authentication rejected' });
    assert.doesNotMatch(JSON.stringify(error.cloudinaryDiagnostic), /secret-value|api key/i);
    return true;
  });
  assert.equal(uploadCount, 0);
});

test('apply CLI requires exactly five unique product image UUIDs', () => {
  const ids = Array.from({ length: 5 }, (_, i) => `3b241101-e2bb-4255-8caf-4136c566a96${i}`);
  assert.throws(() => parseArguments(['--apply', '--confirm-project-ref', 'project']), /requires exactly five IDs/);
  assert.throws(() => parseArguments(['--apply', '--confirm-project-ref', 'project', '--product-ids', ids.slice(0, 4).join(',')]), /exactly five unique UUIDs/);
  assert.throws(() => parseArguments(['--apply', '--confirm-project-ref', 'project', '--product-ids', [...ids.slice(0, 4), ids[0]].join(',')]), /exactly five unique UUIDs/);
  assert.deepEqual(parseArguments(['--apply', '--confirm-project-ref', 'project', '--product-ids', ids.join(',')]).productIds, ids);
  assert.throws(() => parseArguments(['--require-existing-first-product-asset']), /requires apply mode/);
  assert.equal(parseArguments(['--apply', '--confirm-project-ref', 'project', '--product-ids', ids.join(','), '--require-existing-first-product-asset']).requireExistingFirstProductAsset, true);
});

test('selected product dry-run touches only the five allowlisted IDs and skips categories', async () => {
  const ids = Array.from({ length: 5 }, (_, i) => `3b241101-e2bb-4255-8caf-4136c566a96${i}`);
  const seen = [];
  const db = {
    from(table) {
      assert.notEqual(table, 'categories');
      if (table === 'product_images') return {
        select() { return this; },
        eq(column, value) { assert.equal(column, 'id'); seen.push(value); return this; },
        maybeSingle() { return Promise.resolve({ data: { ...legacyProductRow(), id: seen.at(-1) }, error: null }); },
      };
      if (table === 'products') return {
        select() { return this; }, eq() { return this; },
        maybeSingle() { return Promise.resolve({ data: { id: 'product-id', deleted_at: null }, error: null }); },
      };
      assert.equal(table, 'order_items');
      return {
        select() { return this; }, eq() { return this; }, or() { return this; },
        limit() { return Promise.resolve({ data: [], error: null }); },
      };
    },
  };
  const result = await runImageMigration({ db, productIds: ids, allowedSupabaseOrigin: 'https://project.supabase.co', logger: () => {} });
  assert.deepEqual(seen, ids);
  assert.deepEqual(result, { scanned: 5, migrated: 0, skipped: 5, failed: 0, remaining: 5 });
});

test('selected apply stops after its first upload failure', async () => {
  const ids = Array.from({ length: 5 }, (_, i) => `3b241101-e2bb-4255-8caf-4136c566a96${i}`);
  let imageReads = 0;
  let uploads = 0;
  const db = {
    from(table) {
      if (table === 'product_images') return {
        select() { return this; }, eq() { imageReads += 1; return this; },
        maybeSingle() { return Promise.resolve({ data: { ...legacyProductRow(), url: 'data:image/png;base64,iVBORw0KGgo=' }, error: null }); },
      };
      if (table === 'products') return { select() { return this; }, eq() { return this; }, maybeSingle() { return Promise.resolve({ data: { id: 'product-id', deleted_at: null }, error: null }); } };
      assert.equal(table, 'order_items');
      return { select() { return this; }, eq() { return this; }, or() { return this; }, limit() { return Promise.resolve({ data: [], error: null }); } };
    },
  };
  const cloudinaryClient = {
    api: { async resource() { const error = new Error('not found'); error.http_code = 404; throw error; } },
    uploader: { upload_stream(_options, callback) { return { end() { uploads += 1; callback(new Error('upload failed')); } }; } },
  };
  await assert.rejects(() => runImageMigration({
    db, cloudinaryClient, productIds: ids, apply: true, batchSize: 1,
    allowedSupabaseOrigin: 'https://project.supabase.co', logger: () => {},
  }), /first failed record/);
  assert.equal(imageReads, 1);
  assert.equal(uploads, 1);
});

test('soft-deleted products are excluded before snapshot lookup, upload, or persistence', async () => {
  const row = legacyProductRow();
  const effects = [];
  const db = {
    from(table) {
      assert.equal(table, 'products');
      return {
        select() { return this; },
        eq(column, value) { assert.equal(column, 'id'); assert.equal(value, row.product_id); return this; },
        maybeSingle() { return Promise.resolve({ data: { id: row.product_id, deleted_at: '2026-12-01T00:00:00Z' }, error: null }); },
      };
    },
  };
  const result = await migrateImageRecord({
    kind: 'product', row, apply: true,
    getProductExclusion: (image) => productMigrationExclusion(db, image),
    hasOrderSnapshot: async () => { effects.push('snapshot'); return false; },
    uploadAndVerify: async () => { effects.push('upload'); return {}; },
    persist: async () => { effects.push('persist'); return true; },
  });
  assert.deepEqual(result, { status: 'skipped', reason: 'soft-deleted-product', remaining: false });
  assert.deepEqual(effects, []);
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
