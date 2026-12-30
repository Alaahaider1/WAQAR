import { z } from 'zod';

export const CouponBaseSchema = z.object({
  code: z
    .string()
    .min(3, 'Code must be at least 3 characters')
    .max(50)
    .toUpperCase()
    .trim()
    .regex(/^[A-Z0-9_-]+$/, 'Code must contain only letters, numbers, hyphens, or underscores'),
  description: z.string().max(255).trim().optional().or(z.literal('')),
  discountType: z.enum(['percentage', 'fixed']),
  discountValue: z.coerce.number().positive('Discount value must be positive'),
  minimumOrderValue: z.coerce.number().nonnegative().optional().default(0),
  maximumDiscount: z.coerce.number().positive().optional().nullable(),
  usageLimit: z.coerce.number().int().positive().optional().nullable(),
  perUserLimit: z.coerce.number().int().positive().optional().default(1),
  status: z.enum(['active', 'draft', 'expired', 'disabled']).optional().default('active'),
  validFrom: z.string().datetime({ message: 'Must be a valid date-time' }).optional(),
  validUntil: z.string().datetime({ message: 'Must be a valid date-time' }).optional().nullable(),
});

type CouponRefinementInput = {
  discountType?: 'percentage' | 'fixed';
  discountValue?: number;
  validFrom?: string;
  validUntil?: string | null;
};

function validateCouponRefinements(d: CouponRefinementInput, ctx: z.RefinementCtx) {
  if (d.discountType === 'percentage' && d.discountValue !== undefined && d.discountValue > 100) {
    ctx.addIssue({ code: 'custom', message: 'Percentage discount cannot exceed 100%', path: ['discountValue'] });
  }
  if (d.validFrom && d.validUntil && new Date(d.validUntil) <= new Date(d.validFrom)) {
    ctx.addIssue({ code: 'custom', message: 'Expiry date must be after the start date', path: ['validUntil'] });
  }
}

export const CouponSchema = CouponBaseSchema.superRefine(validateCouponRefinements);
export const UpdateCouponSchema = CouponBaseSchema.partial().superRefine(validateCouponRefinements);

export type CouponInput = z.infer<typeof CouponSchema>;
