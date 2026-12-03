import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/src/lib/auth/guards';
import { AuthError, ForbiddenError, StorageError, ValidationError } from '@/src/lib/errors';
import { validate } from '@/src/validations';
import { z } from 'zod';

const VerifySchema = z.object({
  assetType: z.enum(['product', 'category']),
  publicId: z.string().min(1).max(255).regex(/^[A-Za-z0-9_/-]+$/),
});

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    const input = validate(VerifySchema, await request.json());
    const { verifyUploadedImage } = await import('@/src/lib/cloudinary');
    return NextResponse.json(await verifyUploadedImage(input.assetType, input.publicId));
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: 401 });
    if (error instanceof ForbiddenError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof ValidationError || error instanceof z.ZodError) return NextResponse.json({ error: 'Invalid image verification request.' }, { status: 422 });
    if (error instanceof StorageError) return NextResponse.json({ error: error.message }, { status: 422 });
    console.error('[cloudinary/verify]', error);
    return NextResponse.json({ error: 'Image verification failed.' }, { status: 500 });
  }
}
