import { createPublicClient } from '@/src/lib/supabase/public';
import { ProductRepository } from '@/src/repositories/product.repository';
import type { Product as StorefrontProduct } from '@/lib/data/products';
import { domainToStorefrontProduct, rowToStorefrontProduct } from './mapProduct';
import { unstable_cache } from 'next/cache';
import { cache } from 'react';
import { CategoryRepository } from '@/src/repositories/category.repository';
import { CustomerFeedbackRepository } from '@/src/repositories/customer-feedback.repository';
import { UgcVideoRepository } from '@/src/repositories/ugc-video.repository';
import type { Category, CustomerFeedbackImage, PublicUgcVideo } from '@/src/types/domain';
import { NotFoundError } from '@/src/lib/errors';
import { fetchRemainingCatalogPages } from './pagination';
import { productImageProxyUrl } from '@/src/lib/storefront/product-image-proxy';
import { optimizeCloudinaryUrl } from '@/src/lib/cloudinary-urls';

// Keep each persistent Data Cache value small. The shared layout still needs
// the complete listing for storefront search/cart consumers, but caching the
// entire result as one value can exceed Next.js's 2 MB per-entry limit.
const CATALOG_PAGE_SIZE = 24;

export class StorefrontCatalogQueryError extends Error {
  readonly page: number;
  readonly queryMs: number;
  readonly code: string | null;
  readonly databaseMessage: string;

  constructor(page: number, queryMs: number, cause: unknown) {
    const detail = cause && typeof cause === 'object' ? cause as { code?: unknown; message?: unknown } : null;
    const message = typeof detail?.message === 'string' ? detail.message : String(cause);
    super(`Storefront catalog query failed for page ${page}`, { cause });
    this.name = 'StorefrontCatalogQueryError';
    this.page = page;
    this.queryMs = queryMs;
    this.code = typeof detail?.code === 'string' ? detail.code : null;
    this.databaseMessage = message;
  }
}

function getCatalogImageUrl(slug: string, source: string | null, imageId: string, index = 0, preset: 'card' | 'detail' = 'card'): string {
  if (!source?.startsWith('data:image/')) return optimizeCloudinaryUrl(source, preset);
  return productImageProxyUrl(slug, imageId, index);
}

function getCachedStorefrontCatalogPage(page: number) {
  return unstable_cache(
    async () => {
      const supabase = createPublicClient();
      const startedAt = performance.now();
      let result;
      try {
        result = await supabase
          .from('storefront_products')
          .select('id, slug, name, subtitle, category_slug, default_variant_id, default_variant_sku, default_variant_price, base_price, compare_at_price, default_variant_size, primary_image_url, description, is_best_seller, is_new, is_featured, rating, review_count, available_quantity, allow_backorder')
          .order('created_at', { ascending: false })
          .range(page * CATALOG_PAGE_SIZE, (page + 1) * CATALOG_PAGE_SIZE - 1);
      } catch (error) {
        throw new StorefrontCatalogQueryError(page, Math.round(performance.now() - startedAt), error);
      }

      const queryMs = Math.round(performance.now() - startedAt);
      const { data, error } = result;
      const proxiedImageCount = (data ?? []).filter((row) => row.primary_image_url?.startsWith('/api/storefront/product-image/')).length;
      if (error) {
        throw new StorefrontCatalogQueryError(page, queryMs, error);
      }
      console.info('[storefront-catalog-timing]', JSON.stringify({ stage: 'supabase-view-query', page, queryMs, rowCount: data?.length ?? 0, proxiedImageCount }));
      return (data ?? []).map((row) => {
        const product = rowToStorefrontProduct(row);
        const imageUrl = getCatalogImageUrl(row.slug, row.primary_image_url, row.id);
        product.image = imageUrl;
        product.gallery = imageUrl ? [imageUrl] : [];
        return product;
      });
    },
    ['storefront-catalog-page-v4', String(CATALOG_PAGE_SIZE), String(page)],
    { tags: ['storefront-catalog'], revalidate: 60 },
  );
}

/** All published products for storefront listing, search, and home sections. */
export async function fetchStorefrontCatalog(): Promise<StorefrontProduct[]> {
  const firstPage = await getCachedStorefrontCatalogPage(0)();
  return fetchRemainingCatalogPages(
    firstPage,
    (page) => getCachedStorefrontCatalogPage(page)(),
    CATALOG_PAGE_SIZE,
  );
}

const getCachedFeaturedCategories = unstable_cache(
  async (): Promise<Category[]> => new CategoryRepository(createPublicClient()).findFeatured(),
  ['storefront-featured-categories-v1'],
  { tags: ['storefront-categories'], revalidate: 300 },
);

export async function fetchFeaturedCategories(): Promise<Category[]> {
  return getCachedFeaturedCategories();
}

const getCachedActiveCategories = unstable_cache(
  async (): Promise<Category[]> => new CategoryRepository(createPublicClient()).findAll(),
  ['storefront-active-categories-v1'],
  { tags: ['storefront-categories'], revalidate: 300 },
);

export async function fetchActiveCategories(): Promise<Category[]> {
  return getCachedActiveCategories();
}

const getCachedPublicUgcVideos = unstable_cache(
  async (): Promise<PublicUgcVideo[]> => new UgcVideoRepository(createPublicClient()).findVisible(),
  ['storefront-ugc-videos-v1'],
  { tags: ['storefront-ugc-videos'], revalidate: 300 },
);

export async function fetchPublicUgcVideos(): Promise<PublicUgcVideo[]> {
  return getCachedPublicUgcVideos();
}

const getCachedPublicFeedback = unstable_cache(
  async (): Promise<CustomerFeedbackImage[]> => new CustomerFeedbackRepository(createPublicClient()).findVisible(),
  ['storefront-customer-feedback-v1'],
  { tags: ['storefront-customer-feedback'], revalidate: 300 },
);

export async function fetchPublicCustomerFeedback(): Promise<CustomerFeedbackImage[]> {
  return getCachedPublicFeedback();
}

/** Full product detail by URL slug, shared across requests and invalidated with catalog mutations. */
const getCachedProductBySlug = unstable_cache(
  async (slug: string): Promise<StorefrontProduct | null> => {
    try {
      const supabase = createPublicClient();
      const product = await new ProductRepository(supabase).findBySlug(slug);
      const storefrontProduct = domainToStorefrontProduct(product);
      storefrontProduct.gallery = product.images.map((image, index) =>
        getCatalogImageUrl(slug, image.url, image.id, index, 'detail'),
      );
      storefrontProduct.image = storefrontProduct.gallery[0] ?? '';
      return storefrontProduct;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  },
  ['storefront-product-detail-v2'],
  { tags: ['storefront-catalog'], revalidate: 60 },
);

export const fetchProductBySlug = cache((slug: string): Promise<StorefrontProduct | null> =>
  getCachedProductBySlug(slug),
);

/** All published slugs for static generation. */
export async function fetchPublishedSlugs(): Promise<string[]> {
  const supabase = createPublicClient();
  return new ProductRepository(supabase).findAllSlugs();
}
