const PRESETS = {
  card: 'c_limit,w_600,h_700,q_auto,f_auto',
  detail: 'c_limit,w_1100,h_1300,q_auto,f_auto',
  category: 'c_limit,w_900,h_600,q_auto,f_auto',
} as const;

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
