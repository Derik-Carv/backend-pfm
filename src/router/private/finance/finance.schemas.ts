import { z } from "zod";

export const uuidSchema = z.string().uuid();

export function isValidIsoCalendarDate(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }
    const [yearStr, monthStr, dayStr] = value.split("-");
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day
    );
}

export const isoDateSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Data deve estar no formato YYYY-MM-DD")
    .refine(isValidIsoCalendarDate, "Data de calendário inválida");

export const positiveCentsSchema = z
    .number()
    .int("Valor em centavos deve ser inteiro")
    .positive("Valor deve ser maior que zero")
    .max(900_000_000_000_000);

export const nonNegativeCentsSchema = z
    .number()
    .int("Valor em centavos deve ser inteiro")
    .min(0, "Valor não pode ser negativo")
    .max(900_000_000_000_000);

export const signedCentsSchema = z
    .number()
    .int("Valor em centavos deve ser inteiro")
    .min(-900_000_000_000_000)
    .max(900_000_000_000_000);

export const accountTypeEnum = z.enum([
    "checking",
    "savings",
    "cash",
    "gateway",
    "credit_card",
]);

export const categoryKindEnum = z.enum([
    "revenue",
    "deduction",
    "direct_cost",
    "operating_expense",
    "financial_result",
    "transfer",
]);

export const dreGroupEnum = z.enum([
    "gross_revenue",
    "taxes_and_deductions",
    "cogs",
    "sales_marketing",
    "ga_admin",
    "payroll",
    "financial_income",
    "financial_expense",
    "non_operational",
]);

export const entryTypeEnum = z.enum(["receivable", "payable"]);

export const entryStatusEnum = z.enum([
    "draft",
    "pending",
    "partially_paid",
    "paid",
    "overdue",
    "cancelled",
]);

export const paymentMethodEnum = z.enum([
    "pix",
    "boleto",
    "bank_transfer",
    "credit_card",
    "debit_card",
    "cash",
    "other",
]);

export const idParamsSchema = z.object({
    id: uuidSchema,
});

export const serviceIdParamsSchema = z.object({
    serviceId: uuidSchema,
});

// ---------------- Accounts ----------------
export const createAccountBodySchema = z.object({
    name: z.string().trim().min(2).max(120),
    type: accountTypeEnum,
    bankCode: z.string().trim().max(10).nullable().optional(),
    agencyMasked: z.string().trim().max(30).nullable().optional(),
    accountMasked: z.string().trim().max(40).nullable().optional(),
    initialBalanceCents: signedCentsSchema.default(0),
    initialBalanceDate: isoDateSchema,
});

export const updateAccountBodySchema = z.object({
    name: z.string().trim().min(2).max(120).optional(),
    bankCode: z.string().trim().max(10).nullable().optional(),
    agencyMasked: z.string().trim().max(30).nullable().optional(),
    accountMasked: z.string().trim().max(40).nullable().optional(),
    active: z.boolean().optional(),
});

export const accountResponseSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema,
    name: z.string(),
    type: accountTypeEnum,
    bankCode: z.string().nullable(),
    agencyMasked: z.string().nullable(),
    accountMasked: z.string().nullable(),
    initialBalanceCents: z.number().int(),
    initialBalanceDate: z.string(),
    currentBalanceCents: z.number().int(),
    active: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const accountsListResponseSchema = z.object({
    message: z.string(),
    accounts: z.array(accountResponseSchema),
    totalBalanceCents: z.number().int(),
});

export const singleAccountResponseSchema = z.object({
    message: z.string(),
    account: accountResponseSchema,
});

// ---------------- Categories ----------------
export const createCategoryBodySchema = z.object({
    parentId: uuidSchema.nullable().optional(),
    code: z
        .string()
        .trim()
        .min(1)
        .max(30)
        .regex(/^[A-Za-z0-9._-]+$/)
        .optional(),
    name: z.string().trim().min(2).max(120),
    kind: categoryKindEnum,
    dreGroup: dreGroupEnum.nullable().optional(),
});

export const updateCategoryBodySchema = z.object({
    parentId: uuidSchema.nullable().optional(),
    name: z.string().trim().min(2).max(120).optional(),
    kind: categoryKindEnum.optional(),
    dreGroup: dreGroupEnum.nullable().optional(),
    active: z.boolean().optional(),
});

export const categoryResponseSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema,
    parentId: uuidSchema.nullable(),
    code: z.string(),
    name: z.string(),
    kind: categoryKindEnum,
    dreGroup: dreGroupEnum.nullable(),
    isSystem: z.boolean(),
    active: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const categoriesListResponseSchema = z.object({
    message: z.string(),
    categories: z.array(categoryResponseSchema),
});

export const singleCategoryResponseSchema = z.object({
    message: z.string(),
    category: categoryResponseSchema,
});

// ---------------- Cost Centers ----------------
export const createCostCenterBodySchema = z.object({
    code: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .regex(/^[A-Za-z0-9._-]+$/)
        .optional(),
    name: z.string().trim().min(2).max(120),
});

export const updateCostCenterBodySchema = z.object({
    name: z.string().trim().min(2).max(120).optional(),
    active: z.boolean().optional(),
});

export const costCenterResponseSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema,
    code: z.string(),
    name: z.string(),
    active: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const costCentersListResponseSchema = z.object({
    message: z.string(),
    costCenters: z.array(costCenterResponseSchema),
});

export const singleCostCenterResponseSchema = z.object({
    message: z.string(),
    costCenter: costCenterResponseSchema,
});

// ---------------- Counterparties (Registered Clients/Suppliers) ----------------
export const listCounterpartiesQuerySchema = z.object({
    search: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
});

export const counterpartyItemSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema.nullable(),
    tradeName: z.string(),
    registeredCompanyName: z.string(),
    document: z.string().nullable(),
});

export const counterpartiesListResponseSchema = z.object({
    message: z.string(),
    counterparties: z.array(counterpartyItemSchema),
});

// ---------------- Entries & Settlements ----------------
export const entrySortByEnum = z.enum([
    "default",
    "due_asc",
    "due_desc",
    "amount_desc",
    "amount_asc",
    "open_desc",
]);

export const listEntriesQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    entryType: entryTypeEnum.optional(),
    status: entryStatusEnum.optional(),
    categoryId: uuidSchema.optional(),
    costCenterId: uuidSchema.optional(),
    clientId: uuidSchema.optional(),
    serviceId: uuidSchema.optional(),
    nfId: uuidSchema.optional(),
    dueFrom: isoDateSchema.optional(),
    dueTo: isoDateSchema.optional(),
    competenceFrom: isoDateSchema.optional(),
    competenceTo: isoDateSchema.optional(),
    minAmountCents: z.coerce
        .number()
        .int()
        .min(0)
        .max(900_000_000_000_000)
        .optional(),
    maxAmountCents: z.coerce
        .number()
        .int()
        .min(0)
        .max(900_000_000_000_000)
        .optional(),
    sortBy: entrySortByEnum.default("default"),
    excludeIntercompany: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
    excludeCancelled: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
    search: z.string().trim().max(120).optional(),
});

export const preSettledInstallmentSchema = z.object({
    installmentNumber: z.number().int().min(1).max(60),
    paidLate: z.boolean().default(false),
    settledAt: isoDateSchema.optional(),
    interestCents: nonNegativeCentsSchema.default(0),
    fineCents: nonNegativeCentsSchema.default(0),
});

export const createEntryBodySchema = z
    .object({
        entryType: entryTypeEnum,
        status: z.enum(["draft", "pending"]).default("pending"),
        description: z.string().trim().min(2).max(240),
        documentNumber: z.string().trim().max(80).nullable().optional(),
        notes: z.string().trim().max(1000).nullable().optional(),
        clientId: uuidSchema.nullable().optional(),
        counterpartyName: z.string().trim().max(120).nullable().optional(),
        serviceId: uuidSchema.nullable().optional(),
        nfId: uuidSchema.nullable().optional(),
        categoryId: uuidSchema,
        costCenterId: uuidSchema.nullable().optional(),
        competenceDate: isoDateSchema,
        issueDate: isoDateSchema,
        dueDate: isoDateSchema,
        originalAmountCents: positiveCentsSchema,
        discountCents: nonNegativeCentsSchema.default(0),
        interestCents: nonNegativeCentsSchema.default(0),
        fineCents: nonNegativeCentsSchema.default(0),
        totalInstallments: z.number().int().min(1).max(60).default(1),
        installmentDueDay: z.number().int().min(1).max(31).nullable().optional(),
        isIntercompany: z.boolean().default(false),
        counterpartyCompanyId: uuidSchema.nullable().optional(),
        preSettlement: z
            .object({
                affectAccountBalance: z.boolean().default(false),
                accountId: uuidSchema.nullable().optional(),
                paymentMethod: paymentMethodEnum.optional(),
                installments: z.array(preSettledInstallmentSchema).min(1).max(60),
            })
            .optional(),
    })
    .superRefine((data, ctx) => {
        if (
            data.totalInstallments > 1 &&
            (data.installmentDueDay === undefined || data.installmentDueDay === null)
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["installmentDueDay"],
                message:
                    "Informe o dia do mês de vencimento (1 a 31) para lançamentos parcelados.",
            });
        }
        if (data.preSettlement) {
            if (data.status === "draft") {
                ctx.addIssue({
                    code: "custom",
                    path: ["preSettlement"],
                    message:
                        "Não é possível pré-quitar parcelas ao salvar título como rascunho.",
                });
            }
            if (
                data.preSettlement.affectAccountBalance &&
                (!data.preSettlement.accountId || !data.preSettlement.paymentMethod)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["preSettlement", "accountId"],
                    message:
                        "Informe conta financeira e forma de pagamento para movimentar o saldo.",
                });
            }
            const seen = new Set<number>();
            for (const item of data.preSettlement.installments) {
                if (item.installmentNumber > data.totalInstallments) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["preSettlement", "installments"],
                        message: `Parcela ${item.installmentNumber} excede o total de ${data.totalInstallments} parcela(s).`,
                    });
                }
                if (seen.has(item.installmentNumber)) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["preSettlement", "installments"],
                        message: `Parcela ${item.installmentNumber} duplicada na pré-quitação.`,
                    });
                }
                seen.add(item.installmentNumber);
            }
        }
    });

export const createEntryFromServiceBodySchema = z
    .object({
        categoryId: uuidSchema.optional(),
        costCenterId: uuidSchema.nullable().optional(),
        nfId: uuidSchema.nullable().optional(),
        dueDate: isoDateSchema.optional(),
        competenceDate: isoDateSchema.optional(),
        issueDate: isoDateSchema.optional(),
        totalInstallments: z.number().int().min(1).max(60).default(1),
        installmentDueDay: z.number().int().min(1).max(31).nullable().optional(),
        description: z.string().trim().min(2).max(240).optional(),
        notes: z.string().trim().max(1000).nullable().optional(),
    })
    .superRefine((data, ctx) => {
        if (
            data.totalInstallments > 1 &&
            (data.installmentDueDay === undefined || data.installmentDueDay === null)
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["installmentDueDay"],
                message:
                    "Informe o dia do mês de vencimento (1 a 31) para lançamentos parcelados.",
            });
        }
    });

export const updateEntryBodySchema = z.object({
    status: z.enum(["draft", "pending"]).optional(),
    description: z.string().trim().min(2).max(240).optional(),
    documentNumber: z.string().trim().max(80).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    clientId: uuidSchema.optional(),
    counterpartyName: z.string().trim().max(120).nullable().optional(),
    categoryId: uuidSchema.optional(),
    costCenterId: uuidSchema.nullable().optional(),
    competenceDate: isoDateSchema.optional(),
    issueDate: isoDateSchema.optional(),
    dueDate: isoDateSchema.optional(),
    originalAmountCents: positiveCentsSchema.optional(),
    discountCents: nonNegativeCentsSchema.optional(),
    interestCents: nonNegativeCentsSchema.optional(),
    fineCents: nonNegativeCentsSchema.optional(),
});

export const cancelEntryBodySchema = z.object({
    reason: z.string().trim().min(5).max(500),
});

export const settleEntryBodySchema = z.object({
    accountId: uuidSchema,
    paymentMethod: paymentMethodEnum,
    settledAt: z.string().datetime().optional(),
    principalCents: positiveCentsSchema,
    interestCents: nonNegativeCentsSchema.default(0),
    fineCents: nonNegativeCentsSchema.default(0),
    discountCents: nonNegativeCentsSchema.default(0),
    gatewayFeeCents: nonNegativeCentsSchema.default(0),
    notes: z.string().trim().max(500).nullable().optional(),
});

export const reverseSettlementBodySchema = z.object({
    reason: z.string().trim().min(5).max(500),
    settledAt: z.string().datetime().optional(),
});

export const settlementResponseSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema,
    entryId: uuidSchema,
    accountId: uuidSchema,
    accountName: z.string().nullable().optional(),
    settlementType: z.enum(["payment", "reversal"]),
    reversedSettlementId: uuidSchema.nullable(),
    paymentMethod: paymentMethodEnum,
    settledAt: z.string(),
    principalCents: z.number().int(),
    interestCents: z.number().int(),
    fineCents: z.number().int(),
    discountCents: z.number().int(),
    gatewayFeeCents: z.number().int(),
    totalSettledCents: z.number().int(),
    notes: z.string().nullable(),
    createdBy: uuidSchema,
    createdAt: z.string(),
});

export const entryResponseSchema = z.object({
    id: uuidSchema,
    companyId: uuidSchema,
    entryType: entryTypeEnum,
    status: entryStatusEnum,
    description: z.string(),
    documentNumber: z.string().nullable(),
    notes: z.string().nullable(),
    clientId: uuidSchema.nullable(),
    counterpartyName: z.string().nullable(),
    counterpartyDocument: z.string().nullable(),
    serviceId: uuidSchema.nullable(),
    nfId: uuidSchema.nullable(),
    categoryId: uuidSchema,
    categoryCode: z.string().nullable().optional(),
    categoryName: z.string().nullable().optional(),
    costCenterId: uuidSchema.nullable(),
    costCenterName: z.string().nullable().optional(),
    competenceDate: z.string(),
    issueDate: z.string(),
    dueDate: z.string(),
    paidAt: z.string().nullable(),
    originalAmountCents: z.number().int(),
    discountCents: z.number().int(),
    interestCents: z.number().int(),
    fineCents: z.number().int(),
    netAmountCents: z.number().int(),
    settledAmountCents: z.number().int(),
    remainingAmountCents: z.number().int(),
    installmentNumber: z.number().int(),
    totalInstallments: z.number().int(),
    installmentGroupId: uuidSchema.nullable(),
    isIntercompany: z.boolean(),
    counterpartyCompanyId: uuidSchema.nullable(),
    hasBoleto: z.boolean(),
    boletoOriginalName: z.string().nullable(),
    boletoDigitableLine: z.string().nullable(),
    autoReminderEnabled: z.boolean(),
    reminderEmail: z.string().nullable(),
    reminderPausedAt: z.string().nullable(),
    reminderPostDueDays: z.array(z.number().int().positive()),
    reminderLastSentAt: z.string().nullable(),
    reminderLastStage: z.string().nullable(),
    createdBy: uuidSchema,
    cancelledBy: uuidSchema.nullable(),
    cancelledAt: z.string().nullable(),
    cancelReason: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
});

export const entriesListResponseSchema = z.object({
    message: z.string(),
    entries: z.array(entryResponseSchema),
    pagination: z.object({
        page: z.number().int(),
        limit: z.number().int(),
        total: z.number().int(),
        totalPages: z.number().int(),
    }),
    summary: z.object({
        totalNetCents: z.number().int(),
        totalOpenCents: z.number().int(),
    }),
});

export const singleEntryResponseSchema = z.object({
    message: z.string(),
    entry: entryResponseSchema,
    settlements: z.array(settlementResponseSchema).optional(),
    warnings: z.array(z.string()).optional(),
});

export const createdEntriesResponseSchema = z.object({
    message: z.string(),
    entries: z.array(entryResponseSchema),
    warnings: z.array(z.string()).optional(),
});

export const settlementMutationResponseSchema = z.object({
    message: z.string(),
    entry: entryResponseSchema,
    settlement: settlementResponseSchema,
    accountCurrentBalanceCents: z.number().int(),
});

// ---------------- Reports & Export ----------------
export const cashflowGranularitySchema = z.enum(["daily", "weekly", "monthly"]);
export const cashflowModeSchema = z.enum(["combined", "realized", "projected"]);

export const cashflowQuerySchema = z.object({
    from: isoDateSchema,
    to: isoDateSchema,
    granularity: cashflowGranularitySchema.optional(),
    mode: cashflowModeSchema.optional(),
    accountId: z.string().uuid().optional(),
    costCenterId: z.string().uuid().optional(),
    includeOverduePrior: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
    excludeIntercompany: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
});

const cashflowDrilldownItemSchema = z.object({
    id: z.string(),
    source: z.enum(["settlement", "reversal", "entry"]),
    entryType: entryTypeEnum,
    date: z.string(),
    description: z.string(),
    counterpartyName: z.string().nullable(),
    categoryCode: z.string().nullable(),
    categoryName: z.string().nullable(),
    accountName: z.string().nullable(),
    amountCents: z.number().int(),
    status: z.string(),
});

const cashflowDfcCategorySchema = z.object({
    categoryId: z.string(),
    categoryCode: z.string().nullable(),
    categoryName: z.string(),
    entryType: entryTypeEnum,
    realizedCents: z.number().int(),
    projectedCents: z.number().int(),
    totalCents: z.number().int(),
});

const cashflowDfcActivitySchema = z.object({
    activity: z.enum(["operating", "investing", "financing"]),
    label: z.string(),
    realizedCents: z.number().int(),
    projectedCents: z.number().int(),
    totalCents: z.number().int(),
    categories: z.array(cashflowDfcCategorySchema),
});

export const cashflowResponseSchema = z.object({
    message: z.string(),
    period: z.object({
        from: z.string(),
        to: z.string(),
    }),
    granularity: cashflowGranularitySchema,
    mode: cashflowModeSchema,
    filters: z.object({
        accountId: z.string().uuid().nullable(),
        costCenterId: z.string().uuid().nullable(),
        includeOverduePrior: z.boolean(),
        excludeIntercompany: z.boolean(),
    }),
    summary: z.object({
        currentAccountsBalanceCents: z.number().int(),
        openingBalanceCents: z.number().int(),
        closingBalanceCents: z.number().int(),
        lowestBalanceCents: z.number().int(),
        lowestBalanceDate: z.string().nullable(),
        firstNegativeDate: z.string().nullable(),
        negativePeriodsCount: z.number().int(),
        realizedInflowCents: z.number().int(),
        realizedOutflowCents: z.number().int(),
        realizedNetCents: z.number().int(),
        projectedInflowCents: z.number().int(),
        projectedOutflowCents: z.number().int(),
        projectedNetCents: z.number().int(),
        overdueReceivablePriorCents: z.number().int(),
        overduePayablePriorCents: z.number().int(),
        operatingNetCents: z.number().int(),
        investingNetCents: z.number().int(),
        financingNetCents: z.number().int(),
        reversalsTotalCents: z.number().int(),
        gatewayFeesTotalCents: z.number().int(),
    }),
    series: z.array(
        z.object({
            date: z.string(),
            label: z.string(),
            periodStart: z.string(),
            periodEnd: z.string(),
            openingBalanceCents: z.number().int(),
            realizedInflowCents: z.number().int(),
            realizedOutflowCents: z.number().int(),
            projectedInflowCents: z.number().int(),
            projectedOutflowCents: z.number().int(),
            reversalAdjustmentCents: z.number().int(),
            gatewayFeeCents: z.number().int(),
            netCents: z.number().int(),
            closingBalanceCents: z.number().int(),
            itemsCount: z.number().int(),
            items: z.array(cashflowDrilldownItemSchema),
        }),
    ),
    dfc: z.object({
        activities: z.array(cashflowDfcActivitySchema),
    }),
});

export const agingQuerySchema = z.object({
    referenceDate: isoDateSchema.optional(),
    excludeIntercompany: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
});

const agingBucketSchema = z.object({
    upcomingCents: z.number().int(),
    overdue1to15Cents: z.number().int(),
    overdue16to30Cents: z.number().int(),
    overdue31to60Cents: z.number().int(),
    overdue61PlusCents: z.number().int(),
    totalOpenCents: z.number().int(),
    totalOverdueCents: z.number().int(),
    delinquencyRateBps: z.number().int(),
    openCount: z.number().int(),
    overdueCount: z.number().int(),
});

export const agingResponseSchema = z.object({
    message: z.string(),
    referenceDate: z.string(),
    receivable: agingBucketSchema,
    payable: agingBucketSchema,
});

export const exportReportQuerySchema = z.object({
    from: isoDateSchema.optional(),
    to: isoDateSchema.optional(),
    entryType: entryTypeEnum.optional(),
    excludeIntercompany: z
        .enum(["true", "false"])
        .transform((v) => v === "true")
        .optional(),
});

export const updateEntryReminderBodySchema = z.object({
    autoReminderEnabled: z.boolean().optional(),
    reminderEmail: z
        .string()
        .trim()
        .email("E-mail de cobrança inválido")
        .max(150)
        .nullable()
        .optional(),
    paused: z.boolean().optional(),
    postDueDays: z
        .array(z.number().int().min(1).max(180))
        .max(10)
        .optional(),
});

export const sendReminderNowBodySchema = z.object({
    stage: z.string().trim().min(1).max(32).optional(),
    force: z.boolean().optional(),
});

export const reminderLogItemSchema = z.object({
    id: uuidSchema,
    entryId: uuidSchema,
    stage: z.string(),
    recipientMasked: z.string(),
    messageId: z.string().nullable(),
    transportUsed: z.enum(["company_smtp", "platform_smtp"]),
    status: z.enum(["sent", "failed"]),
    errorCode: z.string().nullable(),
    sentAt: z.string(),
});

export const reminderLogsResponseSchema = z.object({
    message: z.string(),
    autoReminderEnabled: z.boolean(),
    reminderEmail: z.string().nullable(),
    reminderPausedAt: z.string().nullable(),
    reminderPostDueDays: z.array(z.number().int().positive()),
    nextStage: z.string().nullable(),
    daysUntilNext: z.number().int().nullable(),
    logs: z.array(reminderLogItemSchema),
});

export const sendReminderNowResponseSchema = z.object({
    message: z.string(),
    stage: z.string(),
    skipped: z.boolean(),
    transportUsed: z.enum(["company_smtp", "platform_smtp"]).optional(),
    recipientMasked: z.string().optional(),
    messageId: z.string().nullable().optional(),
});

// ---------------- Spreadsheet Import ----------------
export const importSourceFormatEnum = z.enum(["pfm_standard", "nubank_invoice"]);

export const importPreviewRowSchema = z.object({
    rowNumber: z.number().int().positive(),
    status: z.enum(["valid", "error", "skipped"]),
    reason: z.string().nullable(),
    entryType: entryTypeEnum,
    description: z.string(),
    amountCents: z.number().int().nonnegative(),
    competenceDate: isoDateSchema,
    issueDate: isoDateSchema,
    dueDate: isoDateSchema,
    categoryId: uuidSchema.nullable(),
    categoryCode: z.string().nullable(),
    categoryName: z.string().nullable(),
    costCenterId: uuidSchema.nullable(),
    costCenterCode: z.string().nullable(),
    counterpartyName: z.string().nullable(),
    documentNumber: z.string().nullable(),
    notes: z.string().nullable(),
});

export const importPreviewResponseSchema = z.object({
    message: z.string(),
    detectedFormat: z.enum(["pfm_standard", "nubank_invoice", "unknown"]),
    fileName: z.string(),
    suggestedDueDate: isoDateSchema.nullable(),
    headerErrors: z.array(z.string()),
    summary: z.object({
        totalRows: z.number().int().nonnegative(),
        validCount: z.number().int().nonnegative(),
        errorCount: z.number().int().nonnegative(),
        skippedCount: z.number().int().nonnegative(),
        totalAmountCents: z.number().int().nonnegative(),
    }),
    rows: z.array(importPreviewRowSchema),
});

export const importCommitEntrySchema = z
    .object({
        entryType: entryTypeEnum,
        description: z.string().trim().min(2).max(240),
        amountCents: positiveCentsSchema,
        competenceDate: isoDateSchema,
        issueDate: isoDateSchema,
        dueDate: isoDateSchema,
        categoryId: uuidSchema,
        costCenterId: uuidSchema.nullable().optional(),
        clientId: uuidSchema.nullable().optional(),
        counterpartyName: z.string().trim().max(120).nullable().optional(),
        documentNumber: z.string().trim().max(80).nullable().optional(),
        notes: z.string().trim().max(1000).nullable().optional(),
        totalInstallments: z.number().int().min(1).max(60).default(1),
        installmentDueDay: z.number().int().min(1).max(31).nullable().optional(),
        installmentValueMode: z.enum(["installment", "total"]).default("installment"),
        preSettlement: z
            .object({
                installments: z.array(preSettledInstallmentSchema).min(1).max(60),
            })
            .optional(),
    })
    .superRefine((data, ctx) => {
        if (
            data.totalInstallments > 1 &&
            (data.installmentDueDay === undefined || data.installmentDueDay === null)
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["installmentDueDay"],
                message:
                    "Informe o dia do mês de vencimento (1 a 31) para lançamentos parcelados.",
            });
        }
        if (data.preSettlement?.installments) {
            for (const inst of data.preSettlement.installments) {
                if (inst.installmentNumber > data.totalInstallments) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["preSettlement", "installments"],
                        message: `Número da parcela (${inst.installmentNumber}) excede o total de parcelas (${data.totalInstallments}).`,
                    });
                }
            }
        }
    });

export const importCommitBodySchema = z.object({
    sourceFormat: importSourceFormatEnum,
    fileName: z.string().trim().min(1).max(180),
    entries: z.array(importCommitEntrySchema).min(1).max(500),
});

export const importCommitResponseSchema = z.object({
    message: z.string(),
    importedCount: z.number().int().positive(),
    totalAmountCents: z.number().int().positive(),
    entries: z.array(entryResponseSchema),
});
