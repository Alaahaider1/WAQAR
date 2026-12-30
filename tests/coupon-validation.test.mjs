import test from 'node:test';
import assert from 'node:assert/strict';
import { CouponSchema, UpdateCouponSchema } from '../src/validations/coupon.ts';

const validCouponUpdate = {
  code: 'WAQAR15',
  description: 'Coupon update',
  discountType: 'percentage',
  discountValue: 15,
  minimumOrderValue: 100,
  maximumDiscount: 500,
  usageLimit: 20,
  perUserLimit: 2,
  status: 'disabled',
  validFrom: '2026-01-01T00:00:00.000Z',
  validUntil: '2027-01-01T00:00:00.000Z',
};

test('coupon update schema accepts complete form payloads with Zod 4', () => {
  const result = UpdateCouponSchema.safeParse(validCouponUpdate);
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'disabled');
  assert.equal(result.data.discountValue, 15);
});

test('coupon update schema retains field and cross-field validation rules', () => {
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, discountType: 'other' }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, discountValue: 0 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, discountValue: 101 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, minimumOrderValue: -1 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, maximumDiscount: 0 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, usageLimit: 0 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, perUserLimit: 0 }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, status: 'deleted' }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({ ...validCouponUpdate, validFrom: 'not-a-date' }).success, false);
  assert.equal(UpdateCouponSchema.safeParse({
    ...validCouponUpdate,
    validUntil: validCouponUpdate.validFrom,
  }).success, false);
});

test('create coupon schema retains the same discount and date refinements', () => {
  assert.equal(CouponSchema.safeParse({ ...validCouponUpdate, discountValue: 101 }).success, false);
  assert.equal(CouponSchema.safeParse({
    ...validCouponUpdate,
    validUntil: validCouponUpdate.validFrom,
  }).success, false);
});
