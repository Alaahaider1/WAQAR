import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { legacyHashMatchesCloudinaryPublicId, productImageProxyUrl, resolvePublishedProductImage } from '../src/lib/storefront/product-image-proxy.ts';

const IMAGE_ID = '3b241101-e2bb-4255-8caf-4136c566a962';

test('storefront view emits row-ID proxy URLs without hashing or returning inline image data', async () => {
  const source = await readFile(
    new URL('../supabase/migrations/20261203142433_storefront_product_image_ids.sql', import.meta.url),
    'utf8',
  );
  const view = source.slice(source.indexOf('create or replace view public.storefront_products'));

  assert.match(view, /when img\.id is not null then/i);
  assert.match(view, /img\.id::text/i);
  assert.doesNotMatch(view, /digest\s*\(|convert_to\s*\(/i);
  assert.doesNotMatch(view, /img\.url/i);
  assert.doesNotMatch(view, /add column|update public\.product_images|insert into public\.products/i);
  assert.match(view, /security_invoker\s*=\s*true/i);

  const catalogServer = await readFile(new URL('../lib/catalog/server.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(catalogServer, /createHash|digest\s*\(/i);
  assert.match(catalogServer, /getCatalogImageUrl\(row\.slug, row\.primary_image_url, row\.id\)/);

  const repository = await readFile(new URL('../src/repositories/product.repository.ts', import.meta.url), 'utf8');
  const publicDetail = repository.slice(repository.indexOf('async findBySlug'), repository.indexOf('async findById'));
  const assembler = repository.slice(repository.indexOf('private async assembleProduct'));
  assert.match(publicDetail, /assembleProduct\(productData, true\)/);
  assert.match(assembler, /select\(useImageProxyUrls[\s\S]*?id, product_id, alt_text, position, cloudinary_id, created_at[\s\S]*?:[\s\S]*?url, alt_text/);
  assert.match(assembler, /productImageProxyUrl\(productSlug, String\(image\.id/);
});

test('proxy URLs use the image row ID and preserve the product slug and gallery index', () => {
  assert.equal(
    productImageProxyUrl('women-floral', IMAGE_ID, 2),
    `/api/storefront/product-image/women-floral/${IMAGE_ID}/2`,
  );
});

test('legacy hash URLs can resolve migrated Cloudinary assets by deterministic public ID', () => {
  const legacyHash = '0123456789abcdefabcd';
  assert.equal(legacyHashMatchesCloudinaryPublicId(`waqar/migrated/products/product/${legacyHash}`, legacyHash), true);
  assert.equal(legacyHashMatchesCloudinaryPublicId('waqar/products/new-upload', legacyHash), false);
  assert.equal(legacyHashMatchesCloudinaryPublicId('waqar/migrated/products/product/not-a-hash', 'bad'), false);
});

test('image lookup requires a published product and passes both product ID and image row ID', async () => {
  let imageLookup;
  const resolved = await resolvePublishedProductImage(
    'women-floral',
    IMAGE_ID,
    async (slug) => slug === 'women-floral' ? 'product-123' : null,
    async (productId, imageId) => {
      imageLookup = [productId, imageId];
      return 'data:image/png;base64,aGVsbG8=';
    },
  );

  assert.deepEqual(imageLookup, ['product-123', IMAGE_ID]);
  assert.deepEqual(resolved, { kind: 'inline', contentType: 'image/png', base64: 'aGVsbG8=' });
});

test('UUID image resolver accepts Cloudinary and same-project public Supabase URLs only', async () => {
  const resolveUrl = (imageUrl, allowedOrigin = 'https://project.supabase.co') => resolvePublishedProductImage(
    'women-floral', IMAGE_ID,
    async () => 'product-123',
    async () => imageUrl,
    allowedOrigin,
  );

  assert.deepEqual(
    await resolveUrl('https://res.cloudinary.com/demo/image/upload/a.jpg'),
    { kind: 'cloudinary', url: 'https://res.cloudinary.com/demo/image/upload/a.jpg' },
  );
  assert.deepEqual(
    await resolveUrl('https://project.supabase.co/storage/v1/object/public/product-images/a.jpg'),
    { kind: 'supabase-storage', url: 'https://project.supabase.co/storage/v1/object/public/product-images/a.jpg' },
  );
  assert.equal(await resolveUrl('https://evil.example/image.jpg'), null);
  assert.equal(await resolveUrl('https://other.supabase.co/storage/v1/object/public/product-images/a.jpg'), null);
  assert.equal(await resolveUrl('https://user:pass@res.cloudinary.com/demo/a.jpg'), null);
});

test('unpublished products, mismatched image ownership, and non-image URLs are denied', async () => {
  let imageLookups = 0;
  const unpublished = await resolvePublishedProductImage(
    'summer-product', IMAGE_ID,
    async () => null,
    async () => { imageLookups += 1; return 'data:image/png;base64,aGVsbG8='; },
  );
  assert.equal(unpublished, null);
  assert.equal(imageLookups, 0);

  // A lookup constrained to the authorized product returns no row for an ID
  // belonging to another product.
  const mismatchedImage = await resolvePublishedProductImage(
    'summer-product', IMAGE_ID,
    async () => 'product-123',
    async (productId) => productId === 'product-123' ? null : 'data:image/png;base64,aGVsbG8=',
  );
  assert.equal(mismatchedImage, null);

  const externalUrl = await resolvePublishedProductImage(
    'summer-product', IMAGE_ID,
    async () => 'product-123',
    async () => 'https://images.example.com/product.png',
  );
  assert.equal(externalUrl, null);
});

test('route keeps legacy hash URLs and constrains ID lookup to published product ownership', async () => {
  const route = await readFile(
    new URL('../app/api/storefront/product-image/[slug]/[version]/[index]/route.ts', import.meta.url),
    'utf8',
  );

  assert.match(route, /const isLegacyHash = \/\^\[a-f0-9\]\{20\}\$\//i);
  assert.match(route, /\.eq\('status', 'published'\)[\s\S]*?\.is\('deleted_at', null\)/);
  assert.match(route, /\.eq\('id', productImageId\)[\s\S]*?\.eq\('product_id', productId\)/);
  assert.match(route, /new URL\(env\.NEXT_PUBLIC_SUPABASE_URL\)\.origin/);
  assert.match(route, /image\.kind === 'supabase-storage'/);
  assert.match(route, /image\.kind === 'cloudinary'/);
  assert.match(route, /legacyHashMatchesCloudinaryPublicId\(image\?\.cloudinary_id, version\)/);
  assert.match(route, /\.select\('url, cloudinary_id'\)/);
  assert.match(route, /max-age=300, stale-while-revalidate=86400/);
});
