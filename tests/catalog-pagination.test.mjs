import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchRemainingCatalogPages } from '../lib/catalog/pagination.ts';

test('catalogs of 23 products fit one page and issue no follow-up Supabase page requests', async () => {
  const firstPage = Array.from({ length: 23 }, (_, id) => id);
  const requestedPages = [];

  const products = await fetchRemainingCatalogPages(
    firstPage,
    async (page) => {
      requestedPages.push(page);
      return [];
    },
    24,
    4,
  );

  assert.deepEqual(products, firstPage);
  assert.deepEqual(requestedPages, []);
});

test('larger catalogs keep ordered batched pagination until a short page', async () => {
  const firstPage = Array.from({ length: 24 }, (_, id) => id);
  const requestedPages = [];
  const pageContents = new Map([
    [1, Array.from({ length: 9 }, (_, offset) => 24 + offset)],
    [2, []],
    [3, []],
    [4, []],
  ]);

  const products = await fetchRemainingCatalogPages(
    firstPage,
    async (page) => {
      requestedPages.push(page);
      return pageContents.get(page) ?? [];
    },
    24,
    4,
  );

  assert.deepEqual(products, Array.from({ length: 33 }, (_, id) => id));
  assert.deepEqual(requestedPages, [1, 2, 3, 4]);
});
