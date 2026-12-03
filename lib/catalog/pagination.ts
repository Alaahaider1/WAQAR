export async function fetchRemainingCatalogPages<T>(
  firstPage: T[],
  fetchPage: (page: number) => Promise<T[]>,
  pageSize: number,
): Promise<T[]> {
  if (firstPage.length < pageSize) return firstPage;

  const products = [...firstPage];
  for (let page = 1; ; page += 1) {
    const rows = await fetchPage(page);
    products.push(...rows);
    if (rows.length < pageSize) return products;
  }
}
