import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cloudinaryPublicId, isCloudinaryImageReference } from '../src/lib/cloudinary-urls.ts';
import { detectSupportedImageMime } from '../src/lib/image-upload-validation.ts';

test('image validation accepts supported signatures and rejects spoofed or unsupported bytes', () => {
  assert.equal(detectSupportedImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00])), 'image/jpeg');
  assert.equal(detectSupportedImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(detectSupportedImageMime(Buffer.from('RIFF0000WEBP')), 'image/webp');
  assert.equal(detectSupportedImageMime(Buffer.from('not-an-image')), null);
});

test('only plain URLs from the configured Cloudinary account resolve to new product image IDs', () => {
  const url = 'https://res.cloudinary.com/brqk33pe/image/upload/v123/waqar/products/a1.png';
  assert.equal(cloudinaryPublicId(url), 'waqar/products/a1');
  assert.equal(isCloudinaryImageReference(url, 'waqar/products/a1', 'brqk33pe'), true);
  assert.equal(isCloudinaryImageReference(url, 'waqar/products/a1', 'different-account'), false);
  assert.equal(cloudinaryPublicId('data:image/png;base64,aGVsbG8='), null);
  assert.equal(cloudinaryPublicId('https://images.example/a.png'), null);
  assert.equal(cloudinaryPublicId('https://res.cloudinary.com/brqk33pe/image/upload/c_fill,w_100/a.png'), null);
});

test('all new image upload routes send validated bytes to Cloudinary and not Supabase Storage', async () => {
  const routes = [
    '../app/api/admin/products/upload/route.ts',
    '../app/api/admin/categories/upload/route.ts',
    '../app/api/admin/customer-feedback/upload/route.ts',
  ];
  for (const path of routes) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /uploadBuffer/);
    assert.match(source, /image\.size > MAX_IMAGE_BYTES/);
    assert.match(source, /detectedType/);
    assert.match(source, /detectSupportedImageMime\(bytes\)/);
    assert.doesNotMatch(source, /storage\.from\(|\.storage\.upload\(/);
    assert.doesNotMatch(source, /toString\(['"]base64/);
  }
});

test('product and category persistence reject new non-Cloudinary image references while retaining old refs', async () => {
  const products = await readFile(new URL('../src/actions/product.actions.ts', import.meta.url), 'utf8');
  const categories = await readFile(new URL('../src/actions/category.actions.ts', import.meta.url), 'utf8');
  assert.match(products, /isCloudinaryImageReference\(image\.url, image\.cloudinaryId/);
  assert.match(products, /verifyUploadedImage\('product', image\.cloudinaryId!/);
  assert.match(products, /existingUrls\.has\(image\.url\)/);
  assert.match(categories, /New category images must be uploaded to Cloudinary first/);
  assert.match(categories, /verifyUploadedImage\('category', publicId\)/);
  assert.match(categories, /input\.imageUrl !== existing\.image_url/);
});

test('customer feedback uploads are verified against Cloudinary before database persistence', async () => {
  const action = await readFile(new URL('../src/actions/customer-feedback.actions.ts', import.meta.url), 'utf8');
  const repository = await readFile(new URL('../src/repositories/customer-feedback.repository.ts', import.meta.url), 'utf8');
  assert.match(action, /verifyUploadedImage\('customer-feedback', input\.storagePath\)/);
  assert.match(action, /verified\.secureUrl !== input\.imageUrl/);
  assert.match(repository, /image_url: input\.imageUrl, storage_path: input\.storagePath/);
  assert.doesNotMatch(action, /storage\.from\(.*\)\.remove/);
});

test('payment proof uploads are authenticated Cloudinary assets and never persisted as Base64', async () => {
  const action = await readFile(new URL('../src/actions/order.actions.ts', import.meta.url), 'utf8');
  const cloudinary = await readFile(new URL('../src/lib/cloudinary.ts', import.meta.url), 'utf8');
  assert.match(action, /uploadBuffer\(proofBytes/);
  assert.match(action, /deliveryType: 'authenticated'/);
  assert.match(action, /proofPublicId: uploadedProof\.publicId/);
  assert.match(action, /proofFormat: uploadedProof\.format/);
  assert.doesNotMatch(action, /data:\$\{file\.type\}.*base64|proofUrl,\s*proofFileName/);
  assert.match(cloudinary, /private_download_url/);
  assert.match(cloudinary, /expires_at: Math\.floor\(Date\.now\(\) \/ 1000\) \+ 60 \* 60/);
});

test('Cloudinary API secrets stay in server modules and signed client upload route is absent', async () => {
  const clientFiles = [
    '../components/admin/ProductForm.tsx',
    '../app/admin/categories/CategoriesClient.tsx',
    '../components/admin/CustomerFeedbackManager.tsx',
    '../app/checkout/payment-instructions/PaymentProofUpload.tsx',
  ];
  for (const path of clientFiles) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /CLOUDINARY_API_SECRET|CLOUDINARY_API_KEY/);
  }
  const signRoute = await readFile(new URL('../app/api/cloudinary/sign/route.ts', import.meta.url), 'utf8');
  assert.match(signRoute, /status: 410/);
  assert.doesNotMatch(signRoute, /generateSignedUploadParams|api_secret|CLOUDINARY_API_SECRET/);
});
