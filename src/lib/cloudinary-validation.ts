export type CloudinaryImageResource = {
  public_id?: unknown;
  secure_url?: unknown;
  format?: unknown;
  bytes?: unknown;
};

/** Validate the signed upload's server-reported asset before saving its URL. */
export function validatedCloudinaryImage(
  resource: CloudinaryImageResource,
  expectedPublicId: string,
  allowedFormats: readonly string[],
  maxBytes: number,
) {
  const publicId = typeof resource.public_id === 'string' ? resource.public_id : '';
  const secureUrl = typeof resource.secure_url === 'string' ? resource.secure_url : '';
  const format = typeof resource.format === 'string' ? resource.format.toLowerCase() : '';
  const bytes = Number(resource.bytes);

  let deliveryUrl: URL;
  try { deliveryUrl = new URL(secureUrl); } catch { return null; }

  if (
    publicId !== expectedPublicId ||
    deliveryUrl.protocol !== 'https:' ||
    deliveryUrl.hostname !== 'res.cloudinary.com' ||
    !allowedFormats.includes(format) ||
    !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes
  ) return null;

  return { publicId, secureUrl: deliveryUrl.toString(), format, bytes };
}
