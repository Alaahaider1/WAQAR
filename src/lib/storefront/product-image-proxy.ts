const IMAGE_DATA_URI = /^data:(image\/(?:avif|gif|jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const PRODUCT_SLUG = /^[a-z0-9-]+$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function productImageProxyUrl(slug: string, imageId: string, index = 0) {
  return `/api/storefront/product-image/${encodeURIComponent(slug)}/${imageId}/${index}`;
}

export async function resolvePublishedProductImage(
  slug: string,
  imageId: string,
  findPublishedProductId: (slug: string) => Promise<string | null>,
  findImageUrl: (productId: string, imageId: string) => Promise<string | null>,
) {
  if (!PRODUCT_SLUG.test(slug) || !UUID.test(imageId)) return null;

  const productId = await findPublishedProductId(slug);
  if (!productId) return null;

  const imageUrl = await findImageUrl(productId, imageId);
  if (!imageUrl) return null;

  const match = IMAGE_DATA_URI.exec(imageUrl);
  if (!match) return null;

  return { contentType: match[1].toLowerCase(), base64: match[2] };
}

