import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('admin products table selects image metadata without embedding Data URI URLs', async () => {
  const source = await readFile(new URL('../app/admin/products/page.tsx', import.meta.url), 'utf8');

  assert.match(source, /product_images\(position\)/);
  assert.doesNotMatch(source, /product_images\(url\s*,\s*position\)/);
  assert.match(source, /\/api\/admin\/products\/\$\{encodeURIComponent\(p\.id\)\}\/image/);
});

test('deferred product image route requires an admin before querying image bytes', async () => {
  const source = await readFile(new URL('../app/api/admin/products/[id]/image/route.ts', import.meta.url), 'utf8');

  assert.ok(source.indexOf('await requireAdmin()') < source.indexOf('createServerClient()'));
  assert.match(source, /Cache-Control': 'private, no-store/);
});

test('repository admin product summaries select image metadata rather than inline URL payloads', async () => {
  const source = await readFile(new URL('../src/repositories/product.repository.ts', import.meta.url), 'utf8');
  const adminQuery = source.slice(source.indexOf('async findAllAdmin'), source.indexOf('async create(input'));
  assert.match(adminQuery, /product_images\(id, alt_text, position\)/);
  assert.doesNotMatch(adminQuery, /product_images\(url/);
  assert.match(adminQuery, /\/api\/admin\/products\/\$\{encodeURIComponent\(String\(row\.id/);
});
