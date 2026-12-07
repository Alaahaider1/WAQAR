import { createHash } from 'node:crypto';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function sortedRows(rows, idField) {
  if (!Array.isArray(rows)) throw new TypeError('Backup rows must be arrays.');
  const copy = [...rows].sort((a, b) => String(a?.[idField] ?? '').localeCompare(String(b?.[idField] ?? '')));
  const ids = copy.map((row) => row?.[idField]);
  if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
    throw new Error(`Backup rows must have unique non-empty ${idField} values.`);
  }
  return copy;
}

function backupData({ projectRef, exportedAt, productImages, categories }) {
  if (typeof projectRef !== 'string' || !projectRef) throw new Error('Backup project ref is required.');
  if (typeof exportedAt !== 'string' || !exportedAt) throw new Error('Backup timestamp is required.');
  return {
    format: 'waqar-cloudinary-image-backup',
    version: 1,
    projectRef,
    exportedAt,
    productImages: sortedRows(productImages, 'id'),
    categories: sortedRows(categories, 'id'),
  };
}

function createIntegrity(data) {
  const productRowHashes = Object.fromEntries(data.productImages.map((row) => [row.id, sha256(JSON.stringify(row))]));
  const categoryRowHashes = Object.fromEntries(data.categories.map((row) => [row.id, sha256(JSON.stringify(row))]));
  return {
    productImageCount: data.productImages.length,
    categoryCount: data.categories.length,
    inlineProductImageCount: data.productImages.filter((row) => /^data:image\//i.test(row.url ?? '')).length,
    productRowHashes,
    categoryRowHashes,
    dataSha256: sha256(JSON.stringify(data)),
  };
}

export function createImageBackupEnvelope(input) {
  const data = backupData(input);
  return { ...data, integrity: createIntegrity(data) };
}

/** Validate decrypted backup contents against its embedded counts and hashes. */
export function verifyImageBackupEnvelope(envelope, expectedProjectRef) {
  if (!envelope || typeof envelope !== 'object' || !envelope.integrity) {
    throw new Error('Backup integrity metadata is missing.');
  }
  const data = backupData(envelope);
  if (expectedProjectRef && data.projectRef !== expectedProjectRef) {
    throw new Error('Backup project ref does not match the expected project.');
  }
  const actual = createIntegrity(data);
  if (JSON.stringify(actual) !== JSON.stringify(envelope.integrity)) {
    throw new Error('Backup counts or cryptographic hashes do not match its records.');
  }
  return {
    projectRef: data.projectRef,
    productImageCount: actual.productImageCount,
    inlineProductImageCount: actual.inlineProductImageCount,
    categoryCount: actual.categoryCount,
    dataSha256: actual.dataSha256,
  };
}
