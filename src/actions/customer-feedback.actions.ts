'use server';

import { revalidatePath, updateTag } from 'next/cache';
import { requireAdmin } from '@/src/lib/auth/guards';
import { createAdminClient } from '@/src/lib/supabase/admin';
import { CustomerFeedbackRepository } from '@/src/repositories/customer-feedback.repository';
import { actionError, actionSuccess, WaqarError } from '@/src/lib/errors';
import type { ActionResult } from '@/src/lib/errors';
import type { CustomerFeedbackImage } from '@/src/types/domain';

const CLOUDINARY_PREFIX = 'waqar/customer-feedback/';

function revalidate() { updateTag('storefront-customer-feedback'); revalidatePath('/admin/settings', 'page'); revalidatePath('/', 'page'); }

export async function getAdminCustomerFeedbackAction(): Promise<ActionResult<CustomerFeedbackImage[]>> {
  try {
    await requireAdmin();
    return actionSuccess(await new CustomerFeedbackRepository(createAdminClient()).findAll());
  } catch (error) {
    return actionError(error instanceof WaqarError ? error : new WaqarError('Failed to load customer feedback images', 'UNKNOWN_ERROR'));
  }
}

export async function createCustomerFeedbackAction(input: { imageUrl: string; storagePath: string }): Promise<ActionResult<CustomerFeedbackImage>> {
  try {
    await requireAdmin();
    if (!input.storagePath.startsWith(CLOUDINARY_PREFIX) ||
        !input.imageUrl.startsWith('https://res.cloudinary.com/')) {
      throw new WaqarError('Upload the image before saving it', 'CLOUDINARY_IMAGE_REQUIRED', 422);
    }
    const { verifyUploadedImage } = await import('@/src/lib/cloudinary');
    const verified = await verifyUploadedImage('customer-feedback', input.storagePath);
    if (verified.secureUrl !== input.imageUrl) {
      throw new WaqarError('The uploaded image could not be verified', 'CLOUDINARY_IMAGE_INVALID', 422);
    }
    const image = await new CustomerFeedbackRepository(createAdminClient()).create(input);
    revalidate(); return actionSuccess(image);
  } catch (error) {
    return actionError(error instanceof WaqarError ? error : new WaqarError('Failed to save customer feedback image', 'UNKNOWN_ERROR'));
  }
}

export async function updateCustomerFeedbackAction(id: string, input: { position?: number; isVisible?: boolean }): Promise<ActionResult<CustomerFeedbackImage>> {
  try {
    await requireAdmin();
    const image = await new CustomerFeedbackRepository(createAdminClient()).update(id, input);
    revalidate(); return actionSuccess(image);
  } catch (error) {
    return actionError(error instanceof WaqarError ? error : new WaqarError('Failed to update customer feedback image', 'UNKNOWN_ERROR'));
  }
}

export async function moveCustomerFeedbackAction(id: string, direction: -1 | 1): Promise<ActionResult<CustomerFeedbackImage[]>> {
  try {
    await requireAdmin();
    const repo = new CustomerFeedbackRepository(createAdminClient());
    const images = await repo.findAll();
    const index = images.findIndex((image) => image.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= images.length) return actionSuccess(images);
    [images[index], images[target]] = [images[target], images[index]];
    const ordered = await Promise.all(images.map((image, position) => repo.update(image.id, { position })));
    revalidate(); return actionSuccess(ordered);
  } catch (error) {
    return actionError(error instanceof WaqarError ? error : new WaqarError('Failed to reorder customer feedback images', 'UNKNOWN_ERROR'));
  }
}

export async function deleteCustomerFeedbackAction(id: string): Promise<ActionResult<void>> {
  try {
    await requireAdmin();
    const image = await new CustomerFeedbackRepository(createAdminClient()).delete(id);
    // Keep legacy Supabase Storage objects intact. Only remove a Cloudinary
    // asset when its managed public ID is explicitly recorded on this row.
    if (image.storagePath.startsWith(CLOUDINARY_PREFIX)) {
      try {
        const { deleteImage } = await import('@/src/lib/cloudinary');
        await deleteImage(image.storagePath);
      } catch (error) {
        console.error('[customer-feedback] Cloudinary cleanup failed after row deletion', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }
    revalidate(); return actionSuccess(undefined);
  } catch (error) {
    return actionError(error instanceof WaqarError ? error : new WaqarError('Failed to delete customer feedback image', 'UNKNOWN_ERROR'));
  }
}
