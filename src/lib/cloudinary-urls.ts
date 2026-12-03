const PRESETS = {
  card: 'c_limit,w_600,h_700,q_auto,f_auto',
  detail: 'c_limit,w_1100,h_1300,q_auto,f_auto',
  category: 'c_limit,w_900,h_600,q_auto,f_auto',
} as const;

/** Extract public IDs only from plain Cloudinary upload URLs (no transformations). */
export function cloudinaryPublicId(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com' || url.username || url.password) return null;
    const marker = '/image/upload/';
    const index = url.pathname.indexOf(marker);
    if (index < 0) return null;
    const parts = url.pathname.slice(index + marker.length).split('/');
    if (parts.some((part) => part.includes(','))) return null;
    if (/^v\d+$/.test(parts[0] ?? '')) parts.shift();
    const last = parts.at(-1);
    if (!last || !/\.(?:jpe?g|png|webp)$/i.test(last)) return null;
    parts[parts.length - 1] = last.replace(/\.(?:jpe?g|png|webp)$/i, '');
    const publicId = parts.join('/');
    return publicId && !publicId.includes('..') ? publicId : null;
  } catch { return null; }
}

export function isCloudinaryImageReference(value: string | null | undefined, publicId: string | null | undefined, cloudName: string): boolean {
  if (!publicId || !cloudName) return false;
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' &&
      url.pathname.startsWith(`/${cloudName}/image/upload/`) && cloudinaryPublicId(value) === publicId;
  } catch { return false; }
}

/** Insert a ratio-preserving Cloudinary transformation into its delivery URL. */
export function optimizeCloudinaryUrl(value: string | null | undefined, preset: keyof typeof PRESETS): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com') return value;
    const marker = '/image/upload/';
    const index = url.pathname.indexOf(marker);
    if (index < 0) return value;
    const afterUpload = url.pathname.slice(index + marker.length);
    if (/^(?:[^/]+,)*c_(?:limit|fill|fit|scale)(?:,|\/)/.test(afterUpload)) return value;
    url.pathname = `${url.pathname.slice(0, index + marker.length)}${PRESETS[preset]}/${afterUpload}`;
    return url.toString();
  } catch { return value; }
}
