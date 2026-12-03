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
  );

  assert.deepEqual(products, firstPage);
  assert.deepEqual(requestedPages, []);
});

test('pagination stops after the first short page instead of querying later pages', async () => {
  const firstPage = Array.from({ length: 24 }, (_, id) => id);
  const requestedPages = [];

  const products = await fetchRemainingCatalogPages(
    firstPage,
    async (page) => {
      requestedPages.push(page);
      return Array.from({ length: 8 }, (_, offset) => 24 + offset);
    },
    24,
  );

  assert.deepEqual(products, Array.from({ length: 32 }, (_, id) => id));
  assert.deepEqual(requestedPages, [1]);
});

test('pagination continues sequentially only while each page is full', async () => {
  const firstPage = Array.from({ length: 24 }, (_, id) => id);
  const requestedPages = [];
  const pageContents = new Map([
    [1, Array.from({ length: 24 }, (_, offset) => 24 + offset)],
    [2, [48, 49]],
  ]);

  const products = await fetchRemainingCatalogPages(
    firstPage,
    async (page) => {
      requestedPages.push(page);
      return pageContents.get(page) ?? [];
    },
    24,
  );

  assert.deepEqual(products, Array.from({ length: 50 }, (_, id) => id));
  assert.deepEqual(requestedPages, [1, 2]);
});
