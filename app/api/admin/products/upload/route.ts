import { NextResponse } from 'next/server';
import { requireAdmin } from '@/src/lib/auth/guards';
import { StorageError, WaqarError } from '@/src/lib/errors';
import { detectSupportedImageMime } from '@/src/lib/image-upload-validation';

export const runtime = 'nodejs';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function responseError(message: string, code: string, status = 400) {
  return NextResponse.json({ success: false, error: message, code }, { status });
}

export async function POST(request: Request) {
  try { await requireAdmin(); }
  catch (error) {
    const known = error instanceof WaqarError ? error : new WaqarError('Unauthorized', 'UNAUTHORIZED', 401);
    return responseError(known.message, known.code, known.statusCode);
  }

  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.startsWith('multipart/form-data;') || !contentType.includes('boundary=')) {
    return responseError('Request must be multipart form data.', 'INVALID_MULTIPART_REQUEST');
  }
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_BYTES) {
    return responseError('Image files must be 10MB or smaller.', 'IMAGE_FILE_TOO_LARGE', 413);
  }

  let formData: FormData;
  try {
    const reader = request.body?.getReader();
    if (!reader) return responseError('Image upload body is missing.', 'MULTIPART_PARSE_FAILED');
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MULTIPART_BYTES) {
        await reader.cancel();
        return responseError('Image files must be 10MB or smaller.', 'IMAGE_FILE_TOO_LARGE', 413);
      }
      chunks.push(value);
    }
    formData = await new Response(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return responseError('Image upload body could not be parsed.', 'MULTIPART_PARSE_FAILED');
  }

  const image = formData.get('image');
  if (!(image instanceof File)) return responseError('Image file is missing or invalid.', 'MISSING_IMAGE_FILE');
  if (!image.size) return responseError('Image file is empty.', 'EMPTY_IMAGE_FILE');
  if (image.size > MAX_IMAGE_BYTES) return responseError('Image files must be 10MB or smaller.', 'IMAGE_FILE_TOO_LARGE', 413);
  if (!IMAGE_TYPES.has(image.type.toLowerCase())) return responseError('Upload a JPEG, PNG, or WebP image.', 'INVALID_IMAGE_FILE');

  const bytes = Buffer.from(await image.arrayBuffer());
  const detectedType = detectSupportedImageMime(bytes);
  if (detectedType !== image.type.toLowerCase()) {
    return responseError('File contents do not match a supported image type.', 'INVALID_IMAGE_CONTENT');
  }

  try {
    const { uploadBuffer } = await import('@/src/lib/cloudinary');
    const uploaded = await uploadBuffer(bytes, {
      folder: 'waqar/products',
      contentType: detectedType,
      allowedFormats: ['jpg', 'jpeg', 'png', 'webp'],
      maxBytes: MAX_IMAGE_BYTES,
    });
    return NextResponse.json({
      success: true,
      data: { imageUrl: uploaded.secureUrl, cloudinaryId: uploaded.publicId },
    });
  } catch (error) {
    if (error instanceof StorageError) {
      return responseError('Image upload failed. Please try again.', 'IMAGE_UPLOAD_FAILED', 502);
    }
    return responseError('Image upload failed. Please try again.', 'IMAGE_UPLOAD_FAILED', 502);
  }
}
