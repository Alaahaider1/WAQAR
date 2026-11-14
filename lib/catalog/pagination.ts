export async function fetchRemainingCatalogPages<T>(
  firstPage: T[],
  fetchPage: (page: number) => Promise<T[]>,
  pageSize: number,
  batchSize: number,
): Promise<T[]> {
  if (firstPage.length < pageSize) return firstPage;

  const products = [...firstPage];
  for (let firstPageIndex = 1; ; firstPageIndex += batchSize) {
    const pages = await Promise.all(
      Array.from({ length: batchSize }, (_, offset) => fetchPage(firstPageIndex + offset)),
    );

    let reachedEnd = false;
    for (const page of pages) {
      products.push(...page);
      if (page.length < pageSize) {
        reachedEnd = true;
        break;
      }
    }

    if (reachedEnd) return products;
  }
}
