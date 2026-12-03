'use server';

import { revalidatePath, updateTag } from 'next/cache';
import { requireAdmin } from '@/src/lib/auth/guards';
import { createAdminClient } from '@/src/lib/supabase/admin';
import { CategoryRepository } from '@/src/repositories/category.repository';
import { validate, CategorySchema } from '@/src/validations';
import { actionSuccess, actionError, WaqarError } from '@/src/lib/errors';
import type { ActionResult } from '@/src/lib/errors';
import type { Category } from '@/src/types/domain';
import { env } from '@/src/lib/env';
import { cloudinaryPublicId } from '@/src/lib/cloudinary-urls';

function isManagedCategoryImage(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'res.cloudinary.com' &&
      parsed.pathname.startsWith(`/${env.CLOUDINARY_CLOUD_NAME}/image/upload/`);
  } catch { return false; }
}

async function verifyNewCategoryImage(url: string): Promise<void> {
  if (!isManagedCategoryImage(url)) {
    throw new WaqarError('New category images must be uploaded to Cloudinary first', 'CLOUDINARY_IMAGE_REQUIRED', 422);
  }
  const publicId = cloudinaryPublicId(url);
  if (!publicId?.startsWith('waqar/categories/')) {
    throw new WaqarError('The uploaded category image could not be verified', 'CLOUDINARY_IMAGE_INVALID', 422);
  }
  const { verifyUploadedImage } = await import('@/src/lib/cloudinary');
  const verified = await verifyUploadedImage('category', publicId);
  if (verified.secureUrl !== url) {
    throw new WaqarError('The uploaded category image could not be verified', 'CLOUDINARY_IMAGE_INVALID', 422);
  }
}

function revalidate() {
  updateTag('storefront-catalog');
  updateTag('storefront-categories');
  revalidatePath('/admin/categories', 'page');
  revalidatePath('/products', 'page');
  revalidatePath('/', 'page');
}

export async function createCategoryAction(rawData: unknown): Promise<ActionResult<Category>> {
  try {
    await requireAdmin();
    const input = validate(CategorySchema, rawData);
    if (input.imageUrl) await verifyNewCategoryImage(input.imageUrl);
    const db = createAdminClient();
    const category = await new CategoryRepository(db).create(input);
    revalidate();
    return actionSuccess(category);
  } catch (e) {
    if (e instanceof WaqarError) return actionError(e);
    return actionError(new WaqarError('Failed to create category', 'UNKNOWN_ERROR'));
  }
}

export async function updateCategoryAction(id: string, rawData: unknown): Promise<ActionResult<Category>> {
  try {
    await requireAdmin();
    const input = validate(CategorySchema.partial(), rawData);
    const db = createAdminClient();
    if (input.imageUrl !== undefined) {
      const { data: existing, error } = await db.from('categories').select('image_url').eq('id', id).maybeSingle();
      if (error || !existing) throw new WaqarError('Unable to verify the current category image', 'IMAGE_LOOKUP_FAILED');
      if (input.imageUrl !== existing.image_url && input.imageUrl) await verifyNewCategoryImage(input.imageUrl);
    }
    const repository = new CategoryRepository(db);
    const category = await repository.update(id, input);
    revalidate();
    return actionSuccess(category);
  } catch (e) {
    if (e instanceof WaqarError) return actionError(e);
    return actionError(new WaqarError('Failed to update category', 'UNKNOWN_ERROR'));
  }
}

export async function deleteCategoryAction(id: string): Promise<ActionResult<void>> {
  try {
    await requireAdmin();
    const db = createAdminClient();
    const repository = new CategoryRepository(db);
    await repository.delete(id);
    revalidate();
    return actionSuccess(undefined);
  } catch (e) {
    if (e instanceof WaqarError) return actionError(e);
    return actionError(new WaqarError('Failed to delete category', 'UNKNOWN_ERROR'));
  }
}
