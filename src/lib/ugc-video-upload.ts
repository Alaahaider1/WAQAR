import { createHash, randomUUID } from 'node:crypto';
import { ugcStoragePathFromPublicUrl } from './ugc-video-storage.ts';

export const MAX_UGC_VIDEO_BYTES = 50 * 1024 * 1024;
export const UGC_VIDEO_FORMATS = ['mp4', 'webm', 'mov'] as const;
export const UGC_VIDEO_FOLDER = 'waqar/ugc-videos';

const MIME_FORMATS: Record<string, string> = {
  'video/mp4': 'mp4',
  'application/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};
const EXTENSION_FORMATS: Record<string, string> = { mp4: 'mp4', m4v: 'mp4', webm: 'webm', mov: 'mov' };

export type ValidatedUgcVideoFile = { format: string; contentType: string };

export function validateUgcVideoFile(fileName: string, fileType: string, fileSize: number): ValidatedUgcVideoFile | null {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > MAX_UGC_VIDEO_BYTES) return null;
  const nameFormat = EXTENSION_FORMATS[fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''];
  const normalizedType = fileType.trim().toLowerCase();
  const mimeFormat = MIME_FORMATS[normalizedType];
  const mayRelyOnExtension = !normalizedType || normalizedType === 'application/octet-stream';
  if (!mimeFormat && !mayRelyOnExtension) return null;
  const format = mimeFormat ?? nameFormat;
  if (!format || !UGC_VIDEO_FORMATS.includes(format as typeof UGC_VIDEO_FORMATS[number])) return null;
  if (nameFormat && nameFormat !== format) return null;
  const contentType = format === 'webm' ? 'video/webm' : format === 'mov' ? 'video/quicktime' : 'video/mp4';
  return { format, contentType };
}

export function hasUgcVideoSignature(bytes: Buffer, format: string): boolean {
  if (format === 'webm') return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (format === 'mp4' || format === 'mov') return bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
  return false;
}

export type CloudinaryVideoResource = {
  public_id?: unknown;
  secure_url?: unknown;
  resource_type?: unknown;
  format?: unknown;
  bytes?: unknown;
};

export function validateCloudinaryVideoResource(
  resource: CloudinaryVideoResource,
  options: { cloudName: string; folder: string; publicId: string; expectedFormat: string; expectedBytes: number; maxBytes: number },
) {
  const expectedPublicId = `${options.folder}/${options.publicId}`;
  const publicId = typeof resource.public_id === 'string' ? resource.public_id : '';
  const format = typeof resource.format === 'string' ? resource.format.toLowerCase() : '';
  const bytes = Number(resource.bytes);
  const secureUrl = typeof resource.secure_url === 'string' ? resource.secure_url : '';
  let url: URL;
  try { url = new URL(secureUrl); } catch { return null; }
  if (publicId !== expectedPublicId || resource.resource_type !== 'video' ||
      format !== options.expectedFormat || !UGC_VIDEO_FORMATS.includes(format as typeof UGC_VIDEO_FORMATS[number]) ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > options.maxBytes || bytes !== options.expectedBytes ||
      url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com' || url.username || url.password || url.search || url.hash) return null;
  const marker = `/${options.cloudName}/video/upload/`;
  if (!url.pathname.startsWith(marker)) return null;
  let path = url.pathname.slice(marker.length);
  path = path.replace(/^v\d+\//, '');
  try { path = decodeURIComponent(path); } catch { return null; }
  const extension = `.${format}`;
  if (!path.endsWith(extension) || path.slice(0, -extension.length) !== expectedPublicId) return null;
  return { publicId, secureUrl: url.toString(), format, bytes };
}

export function ugcMediaIdFromPublicUrl(videoUrl: string, supabaseUrl: string, cloudName: string): string | null {
  try {
    const url = new URL(videoUrl);
    if (url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' && !url.username && !url.password &&
        !url.search && !url.hash && url.pathname.startsWith(`/${cloudName}/video/upload/`)) {
      let path = url.pathname.slice(`/${cloudName}/video/upload/`.length).replace(/^v\d+\//, '');
      path = decodeURIComponent(path);
      const match = path.match(/^(waqar\/ugc-videos\/[0-9a-f-]{36})\.(mp4|webm|mov)$/i);
      if (match) return match[1];
    }
  } catch { /* Try the legacy Supabase bucket URL below. */ }
  return ugcStoragePathFromPublicUrl(videoUrl, supabaseUrl);
}

export class InvalidUgcVideoReferenceError extends Error {
  constructor() {
    super('Choose a video uploaded to Cloudinary or Supabase Storage.');
    this.name = 'InvalidUgcVideoReferenceError';
  }
}

export async function saveUgcVideoReference<T>(
  videoUrl: string,
  supabaseUrl: string,
  cloudName: string,
  save: (mediaId: string) => Promise<T>,
): Promise<T> {
  const mediaId = ugcMediaIdFromPublicUrl(videoUrl, supabaseUrl, cloudName);
  if (!mediaId) throw new InvalidUgcVideoReferenceError();
  return save(mediaId);
}

type UploadDependencies = {
  authorize: () => Promise<unknown>;
  upload: (bytes: Buffer, options: { folder: string; publicId: string; allowedFormats: string[]; maxBytes: number; expectedFormat: string }) => Promise<{ secureUrl: string; publicId: string }>;
  cloudName: string;
  randomId?: () => string;
};

function failureResponse(error: unknown): Response {
  const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error
    ? Number((error as { statusCode?: unknown }).statusCode) : 401;
  const status = statusCode === 403 ? 403 : 401;
  return Response.json({ success: false, error: status === 403 ? 'You do not have permission to upload videos.' : 'Authentication required.' }, { status });
}

export async function handleUgcVideoUpload(request: Request, dependencies: UploadDependencies): Promise<Response> {
  const origin = request.headers.get('origin');
  try {
    if (!origin || new URL(origin).origin !== new URL(request.url).origin) {
      return Response.json({ success: false, error: 'Invalid request origin.' }, { status: 403 });
    }
  } catch {
    return Response.json({ success: false, error: 'Invalid request origin.' }, { status: 403 });
  }

  try { await dependencies.authorize(); } catch (error) { return failureResponse(error); }

  const maxRequestBytes = MAX_UGC_VIDEO_BYTES + 1024 * 1024;
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) return Response.json({ success: false, error: 'Invalid upload size.' }, { status: 400 });
    if (length > maxRequestBytes) return Response.json({ success: false, error: 'Video files must be 50 MiB or smaller.' }, { status: 413 });
  }

  const reader = request.body?.getReader();
  const chunks: Buffer[] = [];
  let requestBytes = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        requestBytes += value.byteLength;
        if (requestBytes > maxRequestBytes) {
          await reader.cancel();
          return Response.json({ success: false, error: 'Video files must be 50 MiB or smaller.' }, { status: 413 });
        }
        chunks.push(Buffer.from(value));
      }
    }
  } catch {
    return Response.json({ success: false, error: 'Invalid video upload.' }, { status: 400 });
  } finally {
    reader?.releaseLock();
  }

  let form: FormData;
  try {
    const headers = new Headers();
    const contentType = request.headers.get('content-type');
    if (contentType) headers.set('content-type', contentType);
    const boundedRequest = new Request(request.url, { method: 'POST', headers, body: Buffer.concat(chunks, requestBytes) });
    form = await boundedRequest.formData();
  } catch { return Response.json({ success: false, error: 'Invalid video upload.' }, { status: 400 }); }
  const file = form.get('video');
  if (!(file instanceof File)) return Response.json({ success: false, error: 'Choose a video file.' }, { status: 400 });
  if (file.size > MAX_UGC_VIDEO_BYTES) return Response.json({ success: false, error: 'Video files must be 50 MiB or smaller.' }, { status: 413 });
  const validated = validateUgcVideoFile(file.name, file.type, file.size);
  if (!validated) return Response.json({ success: false, error: 'Upload an MP4, WebM, or MOV video no larger than 50 MiB.' }, { status: 400 });

  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!hasUgcVideoSignature(bytes, validated.format)) return Response.json({ success: false, error: 'The selected file is not a supported video.' }, { status: 400 });
    const asset = await dependencies.upload(bytes, {
      folder: UGC_VIDEO_FOLDER,
      publicId: (dependencies.randomId ?? randomUUID)(),
      allowedFormats: [...UGC_VIDEO_FORMATS],
      maxBytes: MAX_UGC_VIDEO_BYTES,
      expectedFormat: validated.format,
    });
    const expectedPublicId = `${UGC_VIDEO_FOLDER}/${asset.publicId.split('/').at(-1)}`;
    if (asset.publicId !== expectedPublicId || ugcMediaIdFromPublicUrl(asset.secureUrl, '', dependencies.cloudName) !== asset.publicId) {
      throw new Error('Cloudinary returned an invalid video reference.');
    }
    return Response.json({ success: true, data: { videoUrl: asset.secureUrl } });
  } catch {
    return Response.json({ success: false, error: 'Video upload failed.' }, { status: 502 });
  }
}

export function ugcVideoSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
