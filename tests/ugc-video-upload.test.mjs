import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  handleUgcVideoUpload,
  hasUgcVideoSignature,
  MAX_UGC_VIDEO_BYTES,
  saveUgcVideoReference,
  ugcMediaIdFromPublicUrl,
  UGC_VIDEO_FOLDER,
  validateCloudinaryVideoResource,
  validateUgcVideoFile,
} from '../src/lib/ugc-video-upload.ts';

const projectUrl = 'https://ibwigplqdqydtoiasplt.supabase.co';
const cloudName = 'waqar-cloud';
const id = '123e4567-e89b-12d3-a456-426614174000';
const cloudUrl = `https://res.cloudinary.com/${cloudName}/video/upload/v123/${UGC_VIDEO_FOLDER}/${id}.mp4`;
const uuid = (value = id) => value;
const mp4 = () => {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(16, 0);
  bytes.write('ftyp', 4, 'ascii');
  bytes.write('isom', 8, 'ascii');
  return bytes;
};
const webm = () => Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00]);
const requestWithFile = (name, type, bytes = mp4()) => {
  const form = new FormData();
  form.set('video', new File([bytes], name, { type }));
  return new Request('https://waqar.example/api/admin/ugc-videos/upload', {
    method: 'POST', headers: { origin: 'https://waqar.example' }, body: form,
  });
};
const verifiedResource = (overrides = {}) => ({
  public_id: `${UGC_VIDEO_FOLDER}/${id}`,
  secure_url: cloudUrl,
  resource_type: 'video',
  format: 'mp4',
  bytes: 16,
  ...overrides,
});

test('server validation accepts supported formats and rejects unsupported or oversized files', () => {
  assert.deepEqual(validateUgcVideoFile('customer.mp4', 'video/mp4', 16), { format: 'mp4', contentType: 'video/mp4' });
  assert.deepEqual(validateUgcVideoFile('customer.webm', 'video/webm', 20), { format: 'webm', contentType: 'video/webm' });
  assert.deepEqual(validateUgcVideoFile('customer.mov', 'video/quicktime', 20), { format: 'mov', contentType: 'video/quicktime' });
  assert.equal(validateUgcVideoFile('document.mp4', 'application/pdf', 16), null);
  assert.equal(validateUgcVideoFile('customer.mp4', 'video/webm', 16), null);
  assert.equal(validateUgcVideoFile('customer.avi', 'video/x-msvideo', 16), null);
  assert.equal(validateUgcVideoFile('customer.mp4', 'video/mp4', MAX_UGC_VIDEO_BYTES + 1), null);
  assert.equal(validateUgcVideoFile('customer.mp4', 'video/mp4', 0), null);
});

test('file signatures must match the selected video format', () => {
  assert.equal(hasUgcVideoSignature(mp4(), 'mp4'), true);
  assert.equal(hasUgcVideoSignature(mp4(), 'mov'), true);
  assert.equal(hasUgcVideoSignature(webm(), 'webm'), true);
  assert.equal(hasUgcVideoSignature(Buffer.from('not a video'), 'mp4'), false);
  assert.equal(hasUgcVideoSignature(mp4(), 'webm'), false);
});

test('Cloudinary response validation requires the expected video type, ID, format, size, cloud and URL path', () => {
  const options = { cloudName, folder: UGC_VIDEO_FOLDER, publicId: id, expectedFormat: 'mp4', expectedBytes: 16, maxBytes: MAX_UGC_VIDEO_BYTES };
  assert.deepEqual(validateCloudinaryVideoResource(verifiedResource(), options), {
    publicId: `${UGC_VIDEO_FOLDER}/${id}`, secureUrl: cloudUrl, format: 'mp4', bytes: 16,
  });
  for (const resource of [
    verifiedResource({ resource_type: 'image' }),
    verifiedResource({ public_id: `${UGC_VIDEO_FOLDER}/other` }),
    verifiedResource({ secure_url: cloudUrl.replace('/video/upload/', '/image/upload/') }),
    verifiedResource({ secure_url: cloudUrl.replace(`/${cloudName}/`, '/another-cloud/') }),
    verifiedResource({ secure_url: cloudUrl.replace('https://', 'http://') }),
    verifiedResource({ format: 'avi' }),
    verifiedResource({ bytes: 17 }),
  ]) assert.equal(validateCloudinaryVideoResource(resource, options), null);
});

test('admin upload route helper uploads a validated video with video settings and returns its checked Cloudinary reference', async () => {
  let uploaded;
  const response = await handleUgcVideoUpload(requestWithFile('customer.mp4', 'video/mp4'), {
    authorize: async () => ({ role: 'admin' }),
    cloudName,
    randomId: uuid,
    upload: async (bytes, options) => {
      uploaded = { bytes, options };
      return { secureUrl: cloudUrl, publicId: `${UGC_VIDEO_FOLDER}/${id}` };
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, data: { videoUrl: cloudUrl } });
  assert.equal(uploaded.bytes.toString('ascii', 4, 8), 'ftyp');
  assert.equal(uploaded.options.folder, UGC_VIDEO_FOLDER);
  assert.equal(uploaded.options.publicId, id);
  assert.equal(uploaded.options.expectedFormat, 'mp4');
  assert.equal(uploaded.options.maxBytes, MAX_UGC_VIDEO_BYTES);
  assert.ok(uploaded.options.allowedFormats.includes('webm'));
});

test('non-admin, unsupported file, oversized request and malformed media never reach Cloudinary', async () => {
  let calls = 0;
  const upload = async () => { calls++; return { secureUrl: cloudUrl, publicId: `${UGC_VIDEO_FOLDER}/${id}` }; };
  const deps = { authorize: async () => {}, cloudName, randomId: uuid, upload };
  const denied = await handleUgcVideoUpload(requestWithFile('customer.mp4', 'video/mp4'), {
    ...deps,
    authorize: async () => { throw Object.assign(new Error('private auth detail'), { statusCode: 403 }); },
  });
  assert.equal(denied.status, 403);
  assert.doesNotMatch((await denied.text()), /private auth detail/);
  const invalid = await handleUgcVideoUpload(requestWithFile('document.mp4', 'application/pdf'), deps);
  assert.equal(invalid.status, 400);
  const badSignature = await handleUgcVideoUpload(requestWithFile('customer.mp4', 'video/mp4', Buffer.from('not video')), deps);
  assert.equal(badSignature.status, 400);
  const oversized = await handleUgcVideoUpload(new Request('https://waqar.example/api/admin/ugc-videos/upload', {
    method: 'POST', headers: {
      origin: 'https://waqar.example',
      'content-length': String(MAX_UGC_VIDEO_BYTES + 1024 * 1024 + 1),
    }, body: 'ignored',
  }), deps);
  assert.equal(oversized.status, 413);
  assert.equal(calls, 0);
});

test('cross-origin browser requests and chunked bodies over the cap are rejected before upload', async () => {
  let authorizations = 0;
  let uploads = 0;
  const dependencies = {
    authorize: async () => { authorizations++; },
    cloudName,
    upload: async () => { uploads++; throw new Error('must not upload'); },
  };
  const crossOrigin = requestWithFile('customer.mp4', 'video/mp4');
  crossOrigin.headers.set('origin', 'https://attacker.example');
  const denied = await handleUgcVideoUpload(crossOrigin, dependencies);
  assert.equal(denied.status, 403);
  assert.equal(authorizations, 0);

  const chunk = new Uint8Array(1024 * 1024);
  let emitted = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (emitted > MAX_UGC_VIDEO_BYTES / chunk.byteLength + 1) return controller.close();
      emitted++;
      controller.enqueue(chunk);
    },
  });
  const oversized = await handleUgcVideoUpload(new Request('https://waqar.example/api/admin/ugc-videos/upload', {
    method: 'POST', headers: { origin: 'https://waqar.example', 'content-type': 'multipart/form-data; boundary=test' }, body: stream, duplex: 'half',
  }), dependencies);
  assert.equal(oversized.status, 413);
  assert.equal(authorizations, 1);
  assert.equal(uploads, 0);
});

test('upload failures are sanitized and invalid Cloudinary references are rejected before returning a saveable URL', async () => {
  const failed = await handleUgcVideoUpload(requestWithFile('customer.mp4', 'video/mp4'), {
    authorize: async () => {}, cloudName, randomId: uuid,
    upload: async () => { throw new Error('private Cloudinary response'); },
  });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /private Cloudinary response/);
  const invalid = await handleUgcVideoUpload(requestWithFile('customer.mp4', 'video/mp4'), {
    authorize: async () => {}, cloudName, randomId: uuid,
    upload: async () => ({ secureUrl: cloudUrl, publicId: `${UGC_VIDEO_FOLDER}/different-id` }),
  });
  assert.equal(invalid.status, 502);
});

test('admin media identity accepts Cloudinary and historical Supabase references only', () => {
  assert.equal(ugcMediaIdFromPublicUrl(cloudUrl, projectUrl, cloudName), `${UGC_VIDEO_FOLDER}/${id}`);
  assert.equal(ugcMediaIdFromPublicUrl(`https://res.cloudinary.com/other-cloud/video/upload/${UGC_VIDEO_FOLDER}/${id}.mp4`, projectUrl, cloudName), null);
  const legacy = `${projectUrl}/storage/v1/object/public/ugc-videos/uploads/2026-10-04/${id}.mp4`;
  const legacyPath = `uploads/2026-10-04/${id}.mp4`;
  assert.equal(ugcMediaIdFromPublicUrl(legacy, projectUrl, cloudName), legacyPath);
  assert.equal(ugcMediaIdFromPublicUrl(`${legacy}?token=bad`, projectUrl, cloudName), null);
});

test('saving a Cloudinary or Supabase reference preserves its media ID and surfaces a database save failure', async () => {
  let savedId;
  await saveUgcVideoReference(cloudUrl, projectUrl, cloudName, async (mediaId) => { savedId = mediaId; });
  assert.equal(savedId, `${UGC_VIDEO_FOLDER}/${id}`);
  const legacy = `${projectUrl}/storage/v1/object/public/ugc-videos/uploads/2026-10-04/${id}.mp4`;
  await saveUgcVideoReference(legacy, projectUrl, cloudName, async (mediaId) => { savedId = mediaId; });
  assert.equal(savedId, `uploads/2026-10-04/${id}.mp4`);
  await assert.rejects(saveUgcVideoReference(cloudUrl, projectUrl, cloudName, async () => { throw new Error('database unavailable'); }), /database unavailable/);
});

test('admin and public playback support old and new URLs; replace and delete never remove source assets', () => {
  const admin = readFileSync(new URL('../app/admin/ugc-videos/UgcVideosClient.tsx', import.meta.url), 'utf8');
  const storefront = readFileSync(new URL('../components/home/UgcVideoTestimonials.tsx', import.meta.url), 'utf8');
  const actions = readFileSync(new URL('../src/actions/ugc-video.actions.ts', import.meta.url), 'utf8');
  const repository = readFileSync(new URL('../src/repositories/ugc-video.repository.ts', import.meta.url), 'utf8');
  const nextConfig = readFileSync(new URL('../next.config.ts', import.meta.url), 'utf8');
  assert.match(admin, /<video src=\{form\.videoUrl\} controls/);
  assert.match(admin, /<video src=\{video\.videoUrl\} controls/);
  assert.match(storefront, /<video controls playsInline preload="none" src=\{video\.videoUrl\}/);
  assert.match(nextConfig, /media-src[^\n]*https:\/\/res\.cloudinary\.com[^\n]*https:\/\/\*\.supabase\.co/);
  const update = actions.slice(actions.indexOf('export async function updateUgcVideoAction'), actions.indexOf('export async function deleteUgcVideoAction'));
  const deletion = actions.slice(actions.indexOf('export async function deleteUgcVideoAction'));
  assert.match(update, /managedMediaId\(videoUrl\)/);
  assert.doesNotMatch(update, /deleteVideo\(|storage\.from\(.*\)\.remove/);
  assert.match(repository, /video_url: input\.videoUrl, storage_path: storagePath/);
  assert.match(repository, /storage_path: storagePath/);
  assert.match(deletion, /await repo\.delete\(id\)/);
  assert.doesNotMatch(deletion, /deleteVideo\(|storage\.from\(.*\)\.remove/);
});

test('upload route authorizes before parsing and Cloudinary uses non-overwrite video uploads with public ID verification', () => {
  const route = readFileSync(new URL('../app/api/admin/ugc-videos/upload/route.ts', import.meta.url), 'utf8');
  const cloudinary = readFileSync(new URL('../src/lib/cloudinary.ts', import.meta.url), 'utf8');
  const actions = readFileSync(new URL('../src/actions/ugc-video.actions.ts', import.meta.url), 'utf8');
  assert.match(route, /authorize: \(\) => requireAdmin\(\)/);
  assert.match(route, /handleUgcVideoUpload/);
  assert.match(cloudinary, /resource_type: 'video'/);
  assert.match(cloudinary, /public_id_prefix: options\.folder/);
  assert.match(cloudinary, /overwrite: false/);
  assert.match(cloudinary, /validateCloudinaryVideoResource\(result/);
  assert.match(actions, /await requireAdmin\(\)/);
  assert.match(actions, /saveUgcVideoReference\(/);
});
