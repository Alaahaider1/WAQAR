const IMAGE_DATA_URI = /^data:(image\/(?:avif|gif|jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const PRODUCT_SLUG = /^[a-z0-9-]+$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function productImageProxyUrl(slug: string, imageId: string, index = 0) {
  return `/api/storefront/product-image/${encodeURIComponent(slug)}/${imageId}/${index}`;
}

export function legacyHashMatchesCloudinaryPublicId(publicId: string | null | undefined, version: string) {
  return /^[a-f0-9]{20}$/i.test(version) && Boolean(publicId?.endsWith(`/${version}`));
}

export async function resolvePublishedProductImage(
  slug: string,
  imageId: string,
  findPublishedProductId: (slug: string) => Promise<string | null>,
  findImageUrl: (productId: string, imageId: string) => Promise<string | null>,
  allowedSupabaseOrigin?: string,
) {
  if (!PRODUCT_SLUG.test(slug) || !UUID.test(imageId)) return null;

  const productId = await findPublishedProductId(slug);
  if (!productId) return null;

  const imageUrl = await findImageUrl(productId, imageId);
  if (!imageUrl) return null;

  const match = IMAGE_DATA_URI.exec(imageUrl);
  if (!match) {
    try {
      const url = new URL(imageUrl);
      if (url.protocol !== 'https:' || url.username || url.password) return null;
      if (url.hostname === 'res.cloudinary.com') return { kind: 'cloudinary' as const, url: url.toString() };
      if (
        allowedSupabaseOrigin &&
        url.origin === allowedSupabaseOrigin &&
        url.pathname.startsWith('/storage/v1/object/public/')
      ) {
        return { kind: 'supabase-storage' as const, url: url.toString() };
      }
      return null;
    } catch { return null; }
  }

  return { kind: 'inline' as const, contentType: match[1].toLowerCase(), base64: match[2] };
}
