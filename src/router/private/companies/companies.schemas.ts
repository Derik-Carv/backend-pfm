import { z } from "zod";
import { SMTP_PROVIDER_IDS } from "@/lib/nodemailer/smtpProviders";

export const pixKeyTypeEnum = z.enum(["cnpj", "email", "phone", "evp"]);
export const smtpProviderEnum = z.enum(SMTP_PROVIDER_IDS);

export const companyAdminRolesEnum = z.enum([
    "company_admin",
    "manager",
    "finance",
    "observer",
    "colaborator",
]);

export const createMotherAdminInputSchema = z.object({
    name: z.string().min(2),
    surname: z.string().min(2),
    email: z.string().trim().email().toLowerCase(),
    cpf: z.string().min(11).max(14),
    password: z.string().min(8).max(128),
    username: z.string().min(3).optional(),
});

export const createMotherCompanyBodySchema = z.object({
    registeredCompanyName: z.string().min(2),
    tradeName: z.string().min(2),
    cnpj: z.string().min(14).max(18),
    email: z.string().email().optional(),
    phone: z.string().optional(),
    admin: createMotherAdminInputSchema.optional(),
});

export const createBranchCompanyBodySchema = z.object({
    registeredCompanyName: z.string().min(2),
    tradeName: z.string().min(2),
    cnpj: z.string().min(14).max(18),
    email: z.string().email().optional(),
    phone: z.string().optional(),
});

export const createPersonalCompanyBodySchema = z
    .object({
        tradeName: z.string().trim().min(2).max(200).optional(),
    })
    .strict();

export const companyIdParamsSchema = z.object({
    id: z.string().uuid(),
});

export const updateCompanyBodySchema = z.object({
    registeredCompanyName: z.string().min(2).optional(),
    tradeName: z.string().min(2).optional(),
    email: z.string().email().nullable().optional(),
    phone: z.string().nullable().optional(),
    active: z.boolean().optional(),
    allowManualFinanceCodes: z.boolean().optional(),
});

export const updateMyCompanySettingsBodySchema = z
    .object({
        allowManualFinanceCodes: z.boolean().optional(),
        email: z
            .union([
                z.string().trim().email().max(150).toLowerCase(),
                z.literal(""),
                z.null(),
            ])
            .optional(),
        phone: z
            .union([z.string().trim().max(25), z.literal(""), z.null()])
            .optional(),
        pixKeyType: pixKeyTypeEnum.nullable().optional(),
        pixKey: z
            .union([z.string().trim().max(120), z.literal(""), z.null()])
            .optional(),
        pixBankName: z
            .union([z.string().trim().max(60), z.literal(""), z.null()])
            .optional(),
    })
    .strict()
    .refine(
        (data) =>
            data.allowManualFinanceCodes !== undefined ||
            data.email !== undefined ||
            data.phone !== undefined ||
            data.pixKeyType !== undefined ||
            data.pixKey !== undefined ||
            data.pixBankName !== undefined,
        {
            message: "Informe ao menos uma configuração para atualizar.",
        },
    );

export const companyResponseSchema = z.object({
    id: z.string().uuid(),
    registeredCompanyName: z.string(),
    tradeName: z.string(),
    cnpj: z.string(),
    accountType: z.enum(["business", "personal"]).optional(),
    allowManualFinanceCodes: z.boolean().optional(),
    email: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    pixKeyType: pixKeyTypeEnum.nullable().optional(),
    pixKey: z.string().nullable().optional(),
    pixBankName: z.string().nullable().optional(),
    smtpProvider: smtpProviderEnum.nullable().optional(),
    smtpUser: z.string().nullable().optional(),
    smtpConfigured: z.boolean().optional(),
    smtpUpdatedAt: z.date().nullable().optional(),
    billingSmtpProvider: smtpProviderEnum.nullable().optional(),
    billingSmtpUser: z.string().nullable().optional(),
    billingSmtpConfigured: z.boolean().optional(),
    billingSmtpUpdatedAt: z.date().nullable().optional(),
    motherId: z.string().uuid().nullable().optional(),
    active: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const companiesListResponseSchema = z.object({
    message: z.string(),
    companies: z.array(companyResponseSchema),
});

export const singleCompanyResponseSchema = z.object({
    message: z.string(),
    company: companyResponseSchema,
    adminUser: z
        .object({
            id: z.string().uuid(),
            username: z.string(),
            role: z.string(),
        })
        .optional(),
});

export const userAccessibleCompaniesResponseSchema = z.object({
    message: z.string(),
    activeCompanyId: z.string().uuid().optional(),
    isMother: z.boolean(),
    isConsolidated: z.boolean(),
    companies: z.array(companyResponseSchema),
});

export const createCompanyUserBodySchema = z.object({
    name: z.string().min(2),
    surname: z.string().min(2),
    email: z.string().trim().email().toLowerCase(),
    cpf: z.string().min(11).max(14),
    password: z.string().min(8).max(128),
    roleName: companyAdminRolesEnum,
    companyId: z.string().uuid().optional(),
    username: z.string().min(3).optional(),
});

export const updateCompanyUserBodySchema = z.object({
    name: z.string().min(2).optional(),
    surname: z.string().min(2).optional(),
    email: z.string().trim().email().toLowerCase().optional(),
    roleName: companyAdminRolesEnum.optional(),
    companyId: z.string().uuid().optional(),
    active: z.boolean().optional(),
    password: z.string().min(8).max(128).optional(),
});

export const companyUserItemSchema = z.object({
    id: z.string().uuid(),
    name: z.string(),
    surname: z.string(),
    username: z.string(),
    email: z.string().nullable().optional(),
    cpf: z.string(),
    roleId: z.string().uuid(),
    roleName: z.string(),
    primaryCompanyId: z.string().uuid().nullable(),
    companyName: z.string().nullable().optional(),
    active: z.boolean(),
    passwordChangeRequired: z.boolean(),
    createdAt: z.date(),
});

export const companyUsersListResponseSchema = z.object({
    message: z.string(),
    users: z.array(companyUserItemSchema),
});

export const singleCompanyUserResponseSchema = z.object({
    message: z.string(),
    user: companyUserItemSchema,
});

export const smtpPurposeEnum = z.enum(["default", "billing"]);

export const smtpPurposeQuerySchema = z.object({
    purpose: smtpPurposeEnum.default("default"),
});

export const updateCompanySmtpBodySchema = z
    .object({
        purpose: smtpPurposeEnum.default("default"),
        provider: smtpProviderEnum,
        smtpUser: z.string().trim().email().max(150).toLowerCase(),
        smtpPassword: z.string().min(4).max(200),
        currentPassword: z.string().min(1).max(128),
        acceptDedicatedAccountNotice: z.literal(true),
    })
    .strict();

export const testCompanySmtpResponseSchema = z.object({
    message: z.string(),
    purpose: smtpPurposeEnum.optional(),
    provider: smtpProviderEnum,
    smtpUser: z.string(),
});

export type CreateMotherCompanyInput = z.infer<typeof createMotherCompanyBodySchema>;
export type CreateBranchCompanyInput = z.infer<typeof createBranchCompanyBodySchema>;
export type CreatePersonalCompanyInput = z.infer<typeof createPersonalCompanyBodySchema>;
export type UpdateCompanyInput = z.infer<typeof updateCompanyBodySchema>;
export type UpdateMyCompanySettingsInput = z.infer<typeof updateMyCompanySettingsBodySchema>;
export type UpdateCompanySmtpInput = z.infer<typeof updateCompanySmtpBodySchema>;
export type SmtpPurpose = z.infer<typeof smtpPurposeEnum>;
export type SmtpPurposeQueryInput = z.infer<typeof smtpPurposeQuerySchema>;
export type CreateCompanyUserInput = z.infer<typeof createCompanyUserBodySchema>;
export type UpdateCompanyUserInput = z.infer<typeof updateCompanyUserBodySchema>;
