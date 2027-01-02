import { createHash } from 'node:crypto';
import { createPublicClient } from '@/src/lib/supabase/public';
import { legacyHashMatchesCloudinaryPublicId, resolvePublishedProductImage } from '@/src/lib/storefront/product-image-proxy';
import { optimizeCloudinaryUrl } from '@/src/lib/cloudinary-urls';
import { env } from '@/src/lib/env';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string; version: string; index: string }> },
) {
  const { slug, version, index: indexParam } = await params;
  const isImageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(version);
  const isLegacyHash = /^[a-f0-9]{20}$/i.test(version);
  if (!/^[a-z0-9-]+$/i.test(slug) || (!isImageId && !isLegacyHash)) {
    return new Response('Not found', { status: 404 });
  }

  const index = Number(indexParam);
  if (!Number.isSafeInteger(index) || index < 0 || index > 20) {
    return new Response('Not found', { status: 404 });
  }

  const supabase = createPublicClient();

  if (isImageId) {
    const image = await resolvePublishedProductImage(
      slug,
      version,
      async (productSlug) => {
        const { data, error } = await supabase
          .from('products')
          .select('id')
          .eq('slug', productSlug)
          .eq('status', 'published')
          .is('deleted_at', null)
          .maybeSingle();
        return error ? null : data?.id ?? null;
      },
      async (productId, productImageId) => {
        const { data, error } = await supabase
          .from('product_images')
          .select('url')
          .eq('id', productImageId)
          .eq('product_id', productId)
          .maybeSingle();
        return error ? null : data?.url ?? null;
      },
      new URL(env.NEXT_PUBLIC_SUPABASE_URL).origin,
    );

    if (!image) return new Response('Not found', { status: 404 });

    if (image.kind === 'cloudinary') {
      return new Response(null, { status: 302, headers: {
        Location: optimizeCloudinaryUrl(image.url, indexParam === '0' ? 'card' : 'detail'),
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400',
      } });
    }
    if (image.kind === 'supabase-storage') {
      return new Response(null, { status: 302, headers: {
        Location: image.url,
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400',
      } });
    }
    return new Response(Buffer.from(image.base64.replace(/\s/g, ''), 'base64'), {
      headers: {
        'Content-Type': image.contentType,
        'Cache-Control': 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // Continue serving already-cached content-hash URLs during rollout.
  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id')
    .eq('slug', slug)
    .eq('status', 'published')
    .is('deleted_at', null)
    .maybeSingle();
  if (productError || !product) return new Response('Not found', { status: 404 });

  const { data: image, error: imageError } = await supabase
    .from('product_images')
    .select('url, cloudinary_id')
    .eq('product_id', product.id)
    .order('position')
    .range(index, index)
    .maybeSingle();
  if (imageError) return new Response('Not found', { status: 404 });
  const imageUrl = image?.url ?? null;

  if (!imageUrl) return new Response('Not found', { status: 404 });

  if (
    /^https:\/\/res\.cloudinary\.com\//i.test(imageUrl) &&
    legacyHashMatchesCloudinaryPublicId(image?.cloudinary_id, version)
  ) {
    return new Response(null, { status: 302, headers: {
      Location: optimizeCloudinaryUrl(imageUrl, indexParam === '0' ? 'card' : 'detail'),
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400',
    } });
  }

  const match = /^data:(image\/(?:avif|gif|jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(imageUrl);
  if (!match) return new Response('Not found', { status: 404 });

  const currentVersion = createHash('sha256')
    .update(imageUrl)
    .digest('hex')
    .slice(0, 20);
  if (currentVersion !== version) return new Response('Not found', { status: 404 });

  const imageBytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  return new Response(imageBytes, {
    headers: {
      'Content-Type': match[1].toLowerCase(),
      'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
