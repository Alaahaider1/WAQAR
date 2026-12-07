import { requireAdmin } from '@/src/lib/auth/guards';
import { env } from '@/src/lib/env';
import { handleUgcVideoUpload } from '@/src/lib/ugc-video-upload';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleUgcVideoUpload(request, {
    authorize: () => requireAdmin(),
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    upload: async (bytes, options) => {
      const { uploadVideoBuffer } = await import('@/src/lib/cloudinary');
      return uploadVideoBuffer(bytes, options);
    },
  });
}
