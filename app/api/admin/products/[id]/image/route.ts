import { requireAdmin } from '@/src/lib/auth/guards';
import { WaqarError } from '@/src/lib/errors';
import { createServerClient } from '@/src/lib/supabase/server';

const IMAGE_DATA_URI = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

/** Return only the first product thumbnail; image bytes stay out of the products page payload. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await requireAdmin();
  } catch (error) {
    const status = error instanceof WaqarError ? error.statusCode : 500;
    if (status >= 500) console.error('[admin-product-image] authorization check failed', { error });
    return new Response('Unable to load product image', { status });
  }

  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return new Response('Not found', { status: 404 });
  }

  const supabase = await createServerClient();
  const startedAt = performance.now();
  const { data: image, error, status } = await supabase
    .from('product_images')
    .select('url')
    .eq('product_id', id)
    .order('position', { ascending: true })
    .limit(1)
    .maybeSingle();
  const queryMs = Math.round(performance.now() - startedAt);

  if (error) {
    console.error('[admin-product-image] Supabase query failed', { queryMs, code: error.code, message: error.message });
    return new Response('Unable to load product image', { status: 500 });
  }
  console.info('[admin-product-image-timing]', JSON.stringify({ stage: 'supabase-query', queryMs, found: Boolean(image?.url), status }));
  if (!image?.url) return new Response('Not found', { status: 404 });

  const match = IMAGE_DATA_URI.exec(image.url);
  if (!match) {
    // Preserve existing behavior for non-inline URLs while keeping them out of the page payload.
    return Response.redirect(new URL(image.url, request.url), 302);
  }

  const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  return new Response(bytes, {
    headers: {
      'Content-Type': match[1].toLowerCase(),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
