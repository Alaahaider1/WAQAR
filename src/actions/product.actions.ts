/**
 * Product server actions — admin CRUD.
 */

'use server';

import { revalidatePath, updateTag } from 'next/cache';
import { requireAdmin } from '@/src/lib/auth/guards';
import { createAdminClient } from '@/src/lib/supabase/admin';
import { ProductRepository } from '@/src/repositories/product.repository';
import { validate, ProductSchema, UpdateProductSchema } from '@/src/validations';
import { actionSuccess, actionError, WaqarError } from '@/src/lib/errors';
import type { ActionResult } from '@/src/lib/errors';
import type { Product } from '@/src/types/domain';
import type { ProductStatus } from '@/src/types/database';
import { createHash } from 'node:crypto';
import { env } from '@/src/lib/env';
import { isCloudinaryImageReference } from '@/src/lib/cloudinary-urls';

type AdminProductPayload = {
  stock?: number;
};

function revalidateProducts(slug?: string) {
  updateTag('storefront-catalog');
  revalidatePath('/products', 'page');
  revalidatePath('/admin/products', 'page');
  revalidatePath('/', 'page');
  if (slug) revalidatePath(`/products/${slug}`, 'page');
}

async function verifyNewProductImages(images: Array<{ url: string; cloudinaryId?: string | null }>): Promise<void> {
  const { verifyUploadedImage } = await import('@/src/lib/cloudinary');
  for (const image of images) {
    if (!isCloudinaryImageReference(image.url, image.cloudinaryId, env.CLOUDINARY_CLOUD_NAME)) {
      throw new WaqarError('New product images must be uploaded to Cloudinary first', 'CLOUDINARY_IMAGE_REQUIRED', 422);
    }
    const verified = await verifyUploadedImage('product', image.cloudinaryId!);
    if (verified.secureUrl !== image.url) {
      throw new WaqarError('The uploaded product image could not be verified', 'CLOUDINARY_IMAGE_INVALID', 422);
    }
  }
}

export async function createProductAction(rawData: unknown): Promise<ActionResult<Product>> {
  try {
    await requireAdmin();
    const { stock, ...rest } = (rawData ?? {}) as Record<string, unknown> & AdminProductPayload;
    const input = validate(ProductSchema, rest);
    if (input.images.some((image) => image.url.startsWith('data:image/'))) {
      throw new WaqarError('Please upload product images before saving', 'INLINE_IMAGE_NOT_ALLOWED');
    }
    await verifyNewProductImages(input.images);
    const db = createAdminClient();
    const repo = new ProductRepository(db);
    const product = await repo.create(input);
    if (typeof stock === 'number') {
      const defaultVariant = product.variants.find((v) => v.isDefault) ?? product.variants[0];
      if (defaultVariant) {
        await repo.upsertInventory(defaultVariant.id, stock, !input.variants[0]?.isActive);
      }
    }
    revalidateProducts();
    return actionSuccess(product);
  } catch (error) {
    if (error instanceof WaqarError) return actionError(error);
    return actionError(new WaqarError('Failed to create product', 'UNKNOWN_ERROR'));
  }
}

export async function updateProductAction(id: string, rawData: unknown): Promise<ActionResult<Product>> {
  try {
    await requireAdmin();
    const { stock, ...rest } = (rawData ?? {}) as Record<string, unknown> & AdminProductPayload;
    const input = validate(UpdateProductSchema, rest);
    const db = createAdminClient();
    const repo = new ProductRepository(db);
    const { data: previousImages, error: previousError } = await db.from('product_images')
      .select('id, url, cloudinary_id').eq('product_id', id);
    if (previousError) throw new WaqarError('Unable to load existing product images', 'IMAGE_LOOKUP_FAILED');
    const existingInline = new Set((previousImages ?? []).filter((image) => image.url.startsWith('data:image/')).map((image) => image.url));
    if (input.images?.some((image) => image.url.startsWith('data:image/') && !existingInline.has(image.url))) {
      throw new WaqarError('Please upload product images before saving', 'INLINE_IMAGE_NOT_ALLOWED');
    }
    const existingUrls = new Set((previousImages ?? []).map((image) => image.url));
    await verifyNewProductImages((input.images ?? []).filter((image) => !existingUrls.has(image.url)));
    const product = await repo.update(id, input);
    if (input.images !== undefined) {
      const retained = new Set(input.images.map((image) => image.cloudinaryId).filter(Boolean));
      const retainedUrls = new Set(input.images.map((image) => image.url));
      const { data: productIdentity, error: productIdentityError } = await db.from('products').select('slug').eq('id', id).maybeSingle();
      if (productIdentityError || !productIdentity) {
        console.error('[products] unable to verify product identity before Cloudinary cleanup', productIdentityError);
      }
      for (const oldImage of previousImages ?? []) {
        if (!oldImage.cloudinary_id || retained.has(oldImage.cloudinary_id) || retainedUrls.has(oldImage.url)) continue;
        const { data: currentImage, error: currentImageError } = await db.from('product_images')
          .select('id').eq('id', oldImage.id).eq('product_id', id).maybeSingle();
        if (currentImageError || currentImage) continue;
        if (productIdentityError || !productIdentity) continue;
        const snapshotUrls = oldImage.url.startsWith('data:image/') ? [] : [oldImage.url];
        if (productIdentity.slug) {
          snapshotUrls.push(`/api/storefront/product-image/${productIdentity.slug}/${oldImage.id}/0`);
          if (oldImage.url.startsWith('data:image/')) {
            const legacyHash = createHash('sha256').update(oldImage.url).digest('hex').slice(0, 20);
            snapshotUrls.push(`/api/storefront/product-image/${productIdentity.slug}/${legacyHash}/0`);
          }
        }
        const { data: orderReferences, error: referenceError } = snapshotUrls.length
          ? await db.from('order_items').select('id').eq('product_id', id).in('image_url', snapshotUrls).limit(1)
          : { data: [], error: null };
        if (referenceError) { console.error('[products] unable to check order image references', referenceError); continue; }
        if (orderReferences?.length) continue;
        try {
          const { deleteImage } = await import('@/src/lib/cloudinary');
          await deleteImage(oldImage.cloudinary_id);
        } catch (error) {
          console.error('[products] unable to remove replaced Cloudinary image', createHash('sha256').update(oldImage.cloudinary_id).digest('hex').slice(0, 12), error);
        }
      }
    }
    if (typeof stock === 'number') {
      const defaultVariant = product.variants.find((v) => v.isDefault) ?? product.variants[0];
      if (defaultVariant) {
        await repo.upsertInventory(defaultVariant.id, stock);
      }
    }
    revalidateProducts(product.slug);
    return actionSuccess(product);
  } catch (error) {
    if (error instanceof WaqarError) return actionError(error);
    return actionError(new WaqarError('Failed to update product', 'UNKNOWN_ERROR'));
  }
}

// Accepts _formData so it works with form.action = updateProductStatusAction.bind(null, id, status)
export async function updateProductStatusAction(
  id: string,
  status: ProductStatus,
  _formData?: FormData
): Promise<ActionResult<void>> {
  try {
    void _formData;
    await requireAdmin();
    const db = createAdminClient();
    await new ProductRepository(db).updateStatus(id, status);
    revalidateProducts();
    return actionSuccess(undefined);
  } catch (error) {
    if (error instanceof WaqarError) return actionError(error);
    return actionError(new WaqarError('Failed to update product status', 'UNKNOWN_ERROR'));
  }
}

export async function deleteProductAction(id: string): Promise<ActionResult<void>> {
  try {
    await requireAdmin();
    const db = createAdminClient();
    await new ProductRepository(db).softDelete(id);
    revalidateProducts();
    return actionSuccess(undefined);
  } catch (error) {
    if (error instanceof WaqarError) return actionError(error);
    return actionError(new WaqarError('Failed to delete product', 'UNKNOWN_ERROR'));
  }
}
