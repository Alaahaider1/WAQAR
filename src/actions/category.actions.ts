'use server';

import { revalidatePath, updateTag } from 'next/cache';
import { requireAdmin } from '@/src/lib/auth/guards';
import { createAdminClient } from '@/src/lib/supabase/admin';
import { CategoryRepository } from '@/src/repositories/category.repository';
import { validate, CategorySchema } from '@/src/validations';
import { actionSuccess, actionError, WaqarError } from '@/src/lib/errors';
import type { ActionResult } from '@/src/lib/errors';
import type { Category } from '@/src/types/domain';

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
