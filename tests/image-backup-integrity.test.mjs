import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageBackupEnvelope, verifyImageBackupEnvelope } from '../scripts/cloudinary-image-backup-integrity.mjs';

const fixture = () => createImageBackupEnvelope({
  projectRef: 'test-project',
  exportedAt: '2026-12-03T00:00:00.000Z',
  productImages: [
    { id: 'b', product_id: 'product-b', url: 'https://res.cloudinary.com/demo/image/upload/b.png', position: 0, cloudinary_id: 'b' },
    { id: 'a', product_id: 'product-a', url: 'data:image/png;base64,aGVsbG8=', position: 0, cloudinary_id: null },
  ],
  categories: [{ id: 'category-a', image_url: 'https://project.supabase.co/storage/v1/object/public/category-images/a.png' }],
});

test('encrypted backup payload integrity verifies counts and row/data hashes after decryption', () => {
  const envelope = fixture();
  assert.deepEqual(verifyImageBackupEnvelope(JSON.parse(JSON.stringify(envelope)), 'test-project'), {
    projectRef: 'test-project',
    productImageCount: 2,
    inlineProductImageCount: 1,
    categoryCount: 1,
    dataSha256: envelope.integrity.dataSha256,
  });
});

test('backup integrity verification rejects changed rows and the wrong project', () => {
  const envelope = fixture();
  const changed = JSON.parse(JSON.stringify(envelope));
  changed.productImages[0].url = 'data:image/png;base64,Zm9yZ2Vk';
  assert.throws(() => verifyImageBackupEnvelope(changed, 'test-project'), /hashes do not match/);
  assert.throws(() => verifyImageBackupEnvelope(envelope, 'different-project'), /project ref/);
});
