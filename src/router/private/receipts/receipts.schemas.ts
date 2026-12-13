import { z } from "zod";
import { isoDateSchema, positiveCentsSchema, uuidSchema } from "../finance/finance.schemas";

export const receiptCategoryEnum = z.enum([
    "fuel",
    "meals",
    "transport",
    "lodging",
    "supplies",
    "maintenance",
    "other",
]);

export const receiptStatusEnum = z.enum([
    "none",
    "pending",
    "accounted",
    "reimbursed",
]);

export const listReceiptsQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    category: receiptCategoryEnum.optional(),
    reimbursementStatus: receiptStatusEnum.optional(),
    costCenterId: uuidSchema.optional(),
    startDate: isoDateSchema.optional(),
    endDate: isoDateSchema.optional(),
    hasFile: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
    search: z.string().trim().max(120).optional(),
});

export const createReceiptBodySchema = z.object({
    title: z.string().trim().min(2).max(160),
    category: receiptCategoryEnum,
    expenseDate: isoDateSchema,
    amountCents: positiveCentsSchema,
    merchantName: z.string().trim().max(160).nullable().optional(),
    costCenterId: uuidSchema.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    reimbursementStatus: receiptStatusEnum.default("none"),
});

export const updateReceiptBodySchema = z.object({
    title: z.string().trim().min(2).max(160).optional(),
    category: receiptCategoryEnum.optional(),
    expenseDate: isoDateSchema.optional(),
    amountCents: positiveCentsSchema.optional(),
    merchantName: z.string().trim().max(160).nullable().optional(),
    costCenterId: uuidSchema.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    reimbursementStatus: receiptStatusEnum.optional(),
});

export const receiptToPayableBodySchema = z.object({
    categoryId: uuidSchema,
    dueDate: isoDateSchema.optional(),
    competenceDate: isoDateSchema.optional(),
    costCenterId: uuidSchema.nullable().optional(),
    description: z.string().trim().min(2).max(240).optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
});

export const receiptParamsSchema = z.object({
    id: uuidSchema,
});

export const receiptFileQuerySchema = z.object({
    download: z
        .enum(["true", "false"])
        .optional()
        .transform((v) => v === "true"),
});

export const exportReceiptsQuerySchema = z.object({
    format: z.enum(["csv", "zip"]).default("csv"),
    category: receiptCategoryEnum.optional(),
    reimbursementStatus: receiptStatusEnum.optional(),
    costCenterId: uuidSchema.optional(),
    startDate: isoDateSchema.optional(),
    endDate: isoDateSchema.optional(),
    hasFile: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
    search: z.string().trim().max(120).optional(),
});
