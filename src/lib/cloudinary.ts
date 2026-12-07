/**
 * Cloudinary integration.
 *
 * Handles image upload and deletion via the Cloudinary API.
 * All server-side — the API secret never reaches the browser.
 *
 * Folder structure:
 *   waqar/products/{product-slug}/
 *   waqar/categories/
 *   waqar/avatars/
 */

import { v2 as cloudinary } from 'cloudinary';
import { env } from '@/src/lib/env';
import { StorageError } from '@/src/lib/errors';
import { validatedCloudinaryImage } from '@/src/lib/cloudinary-validation';
import { ugcVideoSha256, validateCloudinaryVideoResource } from '@/src/lib/ugc-video-upload';

// ---------------------------------------------------------------------------
// Configuration — runs once at module load
// ---------------------------------------------------------------------------

cloudinary.config({
  cloud_name: env.CLOUDINARY_CLOUD_NAME,
  api_key: env.CLOUDINARY_API_KEY,
  api_secret: env.CLOUDINARY_API_SECRET,
  secure: true,
});

function assertCloudinaryConfigured() {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new StorageError('Cloudinary is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UploadedImage {
  url: string;
  secureUrl: string;
  publicId: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
}

export interface UploadOptions {
  /** Cloudinary folder path, e.g. "waqar/products/golden-light" */
  folder: string;
  /** Public ID override — auto-generated if omitted */
  publicId?: string;
  /** Allowed formats — defaults to jpg, webp, png */
  allowedFormats?: string[];
  /** Max file size in bytes — defaults to 10 MB */
  maxBytes?: number;
  /** Use authenticated delivery for sensitive images such as payment proofs. */
  deliveryType?: 'upload' | 'private' | 'authenticated';
}

// ---------------------------------------------------------------------------
// Server-side upload (from a URL or base64 string)
// Used by Server Actions when admin pastes a URL or uploads from the form.
// ---------------------------------------------------------------------------

export async function uploadFromUrl(
  sourceUrl: string,
  options: UploadOptions
): Promise<UploadedImage> {
  assertCloudinaryConfigured();
  try {
    const result = await cloudinary.uploader.upload(sourceUrl, {
      folder: options.folder,
      asset_folder: options.folder,
      public_id_prefix: options.folder,
      public_id: options.publicId,
      allowed_formats: options.allowedFormats ?? ['jpg', 'jpeg', 'png', 'webp'],
      resource_type: 'image',
      ...(options.deliveryType && { type: options.deliveryType }),
      overwrite: false,
      unique_filename: !options.publicId,
      use_filename: !!options.publicId,
      quality: 'auto',
      fetch_format: 'auto',
    });

    const allowedFormats = options.allowedFormats ?? ['jpg', 'jpeg', 'png', 'webp'];
    const verified = validatedCloudinaryImage(
      result,
      result.public_id,
      allowedFormats,
      options.maxBytes ?? 10 * 1024 * 1024,
    );
    if (!verified || !verified.secureUrl.startsWith(`https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/`)) {
      throw new StorageError('Cloudinary returned an invalid image asset.');
    }

    const secureUrl = options.deliveryType === 'authenticated'
      ? cloudinary.utils.private_download_url(result.public_id, result.format, {
          resource_type: 'image',
          type: 'authenticated',
          expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
        })
      : verified.secureUrl;

    return {
      url: result.url,
      secureUrl,
      publicId: verified.publicId,
      width: result.width,
      height: result.height,
      format: result.format,
      bytes: result.bytes,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Upload failed';
    throw new StorageError(`Cloudinary upload failed: ${message}`);
  }
}

/**
 * Upload a Buffer or base64-encoded string (from a multipart form).
 */
export async function uploadBuffer(
  data: Buffer | string,
  options: UploadOptions & { contentType?: string }
): Promise<UploadedImage> {
  assertCloudinaryConfigured();
  try {
    // Wrap Buffer in a data URI if needed
    const source =
      Buffer.isBuffer(data)
        ? `data:${options.contentType ?? 'image/jpeg'};base64,${data.toString('base64')}`
        : data;

    return uploadFromUrl(source, options);
  } catch (error) {
    if (error instanceof StorageError) throw error;
    const message = error instanceof Error ? error.message : 'Upload failed';
    throw new StorageError(`Cloudinary upload failed: ${message}`);
  }
}

/** Upload a validated video buffer using Cloudinary's video resource type. */
export async function uploadVideoBuffer(data: Buffer, options: { folder: string; publicId: string; allowedFormats: string[]; maxBytes: number; expectedFormat: string }) {
  assertCloudinaryConfigured();
  if (!Buffer.isBuffer(data) || data.length === 0 || data.length > options.maxBytes) {
    throw new StorageError('Video file is empty or exceeds the allowed size.');
  }
  try {
    const result = await cloudinary.uploader.upload(
      `data:application/octet-stream;base64,${data.toString('base64')}`,
      { resource_type: 'video', folder: options.folder, asset_folder: options.folder, public_id: options.publicId,
        public_id_prefix: options.folder, allowed_formats: options.allowedFormats, overwrite: false, unique_filename: false,
        context: { source_sha256: ugcVideoSha256(data) } },
    );
    const verified = validateCloudinaryVideoResource(result, {
      cloudName: env.CLOUDINARY_CLOUD_NAME,
      folder: options.folder,
      publicId: options.publicId,
      expectedFormat: options.expectedFormat,
      expectedBytes: data.length,
      maxBytes: options.maxBytes,
    });
    if (!verified || !options.allowedFormats.includes(verified.format)) {
      throw new StorageError('Cloudinary returned an invalid video asset.');
    }
    return verified;
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError('Cloudinary video upload failed.');
  }
}

// ---------------------------------------------------------------------------
// Delete an image by its public_id
// ---------------------------------------------------------------------------

export async function deleteImage(publicId: string): Promise<void> {
  assertCloudinaryConfigured();
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
    });

    if (result.result !== 'ok' && result.result !== 'not found') {
      throw new StorageError(`Cloudinary deletion returned: ${result.result}`);
    }
  } catch (error) {
    if (error instanceof StorageError) throw error;
    const message = error instanceof Error ? error.message : 'Deletion failed';
    throw new StorageError(`Cloudinary delete failed: ${message}`);
  }
}

export async function verifyUploadedImage(assetType: 'product' | 'category' | 'customer-feedback', publicId: string) {
  assertCloudinaryConfigured();
  const prefix = assetType === 'product' ? 'waqar/products/' : assetType === 'category' ? 'waqar/categories/' : 'waqar/customer-feedback/';
  if (!publicId.startsWith(prefix) || publicId.length > 255) throw new StorageError('Uploaded image is outside the approved folder.');
  const resource = await cloudinary.api.resource(publicId, { resource_type: 'image', type: 'upload' });
  const allowed = ['jpg', 'jpeg', 'png', 'webp'];
  const verified = validatedCloudinaryImage(resource, publicId, allowed, 10 * 1024 * 1024);
  if (!verified) {
    throw new StorageError('Uploaded image must be JPEG, PNG, or WebP and no larger than 10 MB.');
  }
  return { secureUrl: verified.secureUrl, publicId: verified.publicId };
}

/** Generate a short-lived delivery URL for a payment proof stored as authenticated media. */
export function paymentProofDownloadUrl(publicId: string, format: string): string | null {
  assertCloudinaryConfigured();
  if (!publicId.startsWith('waqar/payment-proofs/') || !['jpg', 'jpeg', 'png', 'webp'].includes(format.toLowerCase())) {
    return null;
  }
  return cloudinary.utils.private_download_url(publicId, format.toLowerCase(), {
    resource_type: 'image',
    type: 'authenticated',
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
  });
}

// ---------------------------------------------------------------------------
// URL transformation helpers
// These build Cloudinary transformation URLs without an API call.
// ---------------------------------------------------------------------------

const BASE = `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/upload`;

type TransformPreset = 'card' | 'hero' | 'thumb' | 'avatar';

const TRANSFORMS: Record<TransformPreset, string> = {
  card:   'w_600,h_700,c_fill,g_auto,q_auto,f_auto',
  hero:   'w_1200,h_1400,c_fill,g_auto,q_auto,f_auto',
  thumb:  'w_120,h_140,c_fill,g_auto,q_auto,f_auto',
  avatar: 'w_96,h_96,c_fill,g_face,q_auto,f_auto,r_max',
};

/**
 * Build a Cloudinary transformation URL from a public_id.
 *
 * @example
 *   buildImageUrl('waqar/products/golden-light/main', 'card')
 *   // → https://res.cloudinary.com/waqar/image/upload/w_600,h_700,.../main
 */
export function buildImageUrl(publicId: string, preset: TransformPreset = 'card'): string {
  return `${BASE}/${TRANSFORMS[preset]}/${publicId}`;
}

/**
 * Extract the Cloudinary public_id from a full secure URL.
 * Useful when the stored value is a URL rather than a public_id.
 */
export function extractPublicId(secureUrl: string): string | null {
  try {
    const match = secureUrl.match(/\/upload\/(?:v\d+\/)?(.+)\.[a-z]+$/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
