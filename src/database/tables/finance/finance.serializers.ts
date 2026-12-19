import {
    financialAccounts,
    financialEntries,
    financialSettlements,
} from "@/database/schema/schema";
import {
    centsToSafeNumber,
    intToCents,
    type EntryStatus,
    type EntryType,
} from "@/lib/finance/money";

export class FinanceDomainError extends Error {
    public readonly statusCode: number;
    public readonly code: string;

    constructor(statusCode: number, code: string, message: string) {
        super(message);
        this.name = "FinanceDomainError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

const MONETARY_ERROR_MESSAGES: Record<string, string> = {
    INVALID_MONETARY_AMOUNT: "Valor monetário inválido.",
    INVALID_CENTS_INTEGER: "Valor em centavos deve ser inteiro.",
    NET_AMOUNT_MUST_BE_POSITIVE:
        "O valor líquido do título deve ser maior que zero após descontos.",
    INVALID_INSTALLMENTS: "Quantidade de parcelas inválida.",
    INSTALLMENT_AMOUNT_TOO_SMALL:
        "O valor líquido é muito baixo para ser dividido nesta quantidade de parcelas.",
    MONETARY_OVERFLOW: "Valor monetário excede o limite suportado.",
};

export function runMonetaryCalculation<T>(fn: () => T): T {
    try {
        return fn();
    } catch (err) {
        const code = err instanceof Error ? err.message : "";
        const friendly = MONETARY_ERROR_MESSAGES[code];
        if (friendly) {
            throw new FinanceDomainError(400, code, friendly);
        }
        throw err;
    }
}

export function getPgUniqueViolationConstraint(err: unknown): string | null {
    if (!err || typeof err !== "object") {
        return null;
    }
    const record = err as {
        code?: unknown;
        constraint_name?: unknown;
        constraint?: unknown;
        cause?: {
            code?: unknown;
            constraint_name?: unknown;
            constraint?: unknown;
        };
    };
    if (record.code === "23505") {
        return String(
            record.constraint_name ?? record.constraint ?? "unique_violation",
        );
    }
    if (record.cause?.code === "23505") {
        return String(
            record.cause.constraint_name ??
                record.cause.constraint ??
                "unique_violation",
        );
    }
    return null;
}

export function todayIsoUtc(): string {
    return new Date().toISOString().slice(0, 10);
}

export function todayIsoBrazil(now: Date = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(now);
}

/**
 * Soma N meses a uma data YYYY-MM-DD preservando o último dia do mês quando necessário
 * (ex.: 2026-01-31 + 1 mês = 2026-02-28).
 */
export function addMonthsIsoDate(isoDate: string, monthsToAdd: number): string {
    if (monthsToAdd === 0) return isoDate;
    const [yearStr, monthStr, dayStr] = isoDate.split("-");
    const year = Number(yearStr);
    const monthIndex = Number(monthStr) - 1;
    const day = Number(dayStr);

    const targetTotalMonths = year * 12 + monthIndex + monthsToAdd;
    const targetYear = Math.floor(targetTotalMonths / 12);
    const targetMonthIndex = ((targetTotalMonths % 12) + 12) % 12;
    const lastDayOfTargetMonth = new Date(
        Date.UTC(targetYear, targetMonthIndex + 1, 0),
    ).getUTCDate();
    const clampedDay = Math.min(day, lastDayOfTargetMonth);

    return `${String(targetYear).padStart(4, "0")}-${String(targetMonthIndex + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

/**
 * Soma N meses à data-base preservando ano/mês e fixando o dia do mês (1..31),
 * ajustando automaticamente para o último dia do mês em meses mais curtos.
 */
export function addMonthsIsoDateWithFixedDay(
    baseIsoDate: string,
    monthsToAdd: number,
    fixedDay: number,
): string {
    const [yearStr, monthStr] = baseIsoDate.split("-");
    const year = Number(yearStr);
    const monthIndex = Number(monthStr) - 1;

    const targetTotalMonths = year * 12 + monthIndex + monthsToAdd;
    const targetYear = Math.floor(targetTotalMonths / 12);
    const targetMonthIndex = ((targetTotalMonths % 12) + 12) % 12;
    const lastDayOfTargetMonth = new Date(
        Date.UTC(targetYear, targetMonthIndex + 1, 0),
    ).getUTCDate();
    const clampedDay = Math.min(Math.max(1, fixedDay), lastDayOfTargetMonth);

    return `${String(targetYear).padStart(4, "0")}-${String(targetMonthIndex + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export function diffDaysIso(laterIso: string, earlierIso: string): number {
    const laterMs = Date.parse(`${laterIso}T00:00:00Z`);
    const earlierMs = Date.parse(`${earlierIso}T00:00:00Z`);
    if (Number.isNaN(laterMs) || Number.isNaN(earlierMs)) {
        throw new FinanceDomainError(400, "INVALID_DATE", "Data inválida.");
    }
    return Math.floor((laterMs - earlierMs) / 86_400_000);
}

export function serializeAccount(row: typeof financialAccounts.$inferSelect) {
    return {
        id: row.id,
        companyId: row.companyId,
        name: row.name,
        type: row.type as "checking" | "savings" | "cash" | "gateway" | "credit_card",
        bankCode: row.bankCode ?? null,
        agencyMasked: row.agencyMasked ?? null,
        accountMasked: row.accountMasked ?? null,
        initialBalanceCents: centsToSafeNumber(row.initialBalanceCents),
        initialBalanceDate: row.initialBalanceDate,
        currentBalanceCents: centsToSafeNumber(row.currentBalanceCents),
        active: row.active,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

export function serializeEntry(
    row: typeof financialEntries.$inferSelect,
    extra?: {
        categoryCode?: string | null;
        categoryName?: string | null;
        costCenterName?: string | null;
    },
) {
    const remaining = row.netAmountCents - row.settledAmountCents;
    return {
        id: row.id,
        companyId: row.companyId,
        entryType: row.entryType as EntryType,
        status: row.status as EntryStatus,
        description: row.description,
        documentNumber: row.documentNumber ?? null,
        notes: row.notes ?? null,
        clientId: row.clientId ?? null,
        counterpartyName: row.counterpartyName ?? null,
        counterpartyDocument: row.counterpartyDocument ?? null,
        serviceId: row.serviceId ?? null,
        nfId: row.nfId ?? null,
        categoryId: row.categoryId,
        categoryCode: extra?.categoryCode ?? null,
        categoryName: extra?.categoryName ?? null,
        costCenterId: row.costCenterId ?? null,
        costCenterName: extra?.costCenterName ?? null,
        competenceDate: row.competenceDate,
        issueDate: row.issueDate,
        dueDate: row.dueDate,
        paidAt: row.paidAt ? row.paidAt.toISOString() : null,
        originalAmountCents: centsToSafeNumber(row.originalAmountCents),
        discountCents: centsToSafeNumber(row.discountCents),
        interestCents: centsToSafeNumber(row.interestCents),
        fineCents: centsToSafeNumber(row.fineCents),
        netAmountCents: centsToSafeNumber(row.netAmountCents),
        settledAmountCents: centsToSafeNumber(row.settledAmountCents),
        remainingAmountCents: centsToSafeNumber(remaining > 0n ? remaining : 0n),
        installmentNumber: row.installmentNumber,
        totalInstallments: row.totalInstallments,
        installmentGroupId: row.installmentGroupId ?? null,
        isIntercompany: row.isIntercompany,
        counterpartyCompanyId: row.counterpartyCompanyId ?? null,
        hasBoleto: Boolean(row.boletoPath),
        boletoOriginalName: row.boletoOriginalName ?? null,
        boletoDigitableLine: row.boletoDigitableLine ?? null,
        autoReminderEnabled: row.autoReminderEnabled,
        reminderEmail: row.reminderEmail ?? null,
        reminderPausedAt: row.reminderPausedAt
            ? row.reminderPausedAt.toISOString()
            : null,
        reminderPostDueDays: Array.isArray(row.reminderPostDueDays)
            ? row.reminderPostDueDays
            : [1, 3, 7, 15, 30],
        reminderLastSentAt: row.reminderLastSentAt
            ? row.reminderLastSentAt.toISOString()
            : null,
        reminderLastStage: row.reminderLastStage ?? null,
        createdBy: row.createdBy,
        cancelledBy: row.cancelledBy ?? null,
        cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
        cancelReason: row.cancelReason ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

export function serializeSettlement(
    row: typeof financialSettlements.$inferSelect,
    accountName?: string | null,
) {
    return {
        id: row.id,
        companyId: row.companyId,
        entryId: row.entryId,
        accountId: row.accountId,
        accountName: accountName ?? null,
        settlementType: row.settlementType as "payment" | "reversal",
        reversedSettlementId: row.reversedSettlementId ?? null,
        paymentMethod: row.paymentMethod as
            | "pix"
            | "boleto"
            | "bank_transfer"
            | "credit_card"
            | "debit_card"
            | "cash"
            | "other",
        settledAt: row.settledAt.toISOString(),
        principalCents: centsToSafeNumber(row.principalCents),
        interestCents: centsToSafeNumber(row.interestCents),
        fineCents: centsToSafeNumber(row.fineCents),
        discountCents: centsToSafeNumber(row.discountCents),
        gatewayFeeCents: centsToSafeNumber(row.gatewayFeeCents),
        totalSettledCents: centsToSafeNumber(row.totalSettledCents),
        notes: row.notes ?? null,
        createdBy: row.createdBy,
        createdAt: row.createdAt.toISOString(),
    };
}

export function stripInstallmentSuffixFromDescription(description: string): string {
    const cleaned = description
        .replace(
            /\s*(?:-\s*Parcela\s+\d{1,2}\/\d{1,2}|-\s*\d{1,2}\/\d{1,2}|\(\s*\d{1,2}\/\d{1,2}\s*\))\s*$/i,
            "",
        )
        .trim();
    return cleaned.length >= 2 ? cleaned : description.trim();
}

export function buildPreSettledInstallmentData(params: {
    preSettleMap: Map<
        number,
        {
            installmentNumber: number;
            paidLate: boolean;
            settledAt?: string;
            interestCents: number;
            fineCents: number;
        }
    >;
    instNumber: number;
    partDueDate: string;
    principalPartCents: bigint;
    today: string;
    affectBalance: boolean;
    baseNotes: string | null | undefined;
}) {
    const pre = params.preSettleMap.get(params.instNumber);
    if (!pre) return null;
    if (params.partDueDate >= params.today) {
        throw new FinanceDomainError(
            400,
            "PAST_INSTALLMENT_REQUIRED",
            "Apenas parcelas com vencimento anterior a hoje podem ser marcadas como já quitadas no cadastro.",
        );
    }
    const preInterestCents = intToCents(pre.interestCents);
    const preFineCents = intToCents(pre.fineCents);
    const settledIso = pre.settledAt ?? params.partDueDate;
    const paidAtDate = new Date(`${settledIso}T12:00:00.000Z`);
    const chargesTotalCents = preInterestCents + preFineCents;
    const formattedCharges = (Number(chargesTotalCents) / 100)
        .toFixed(2)
        .replace(".", ",");
    const noteSuffix =
        pre.paidLate || chargesTotalCents > 0n
            ? `Quitada no cadastro (${params.affectBalance ? "baixa em conta" : "histórico"} · paga em ${settledIso.split("-").reverse().join("/")}${chargesTotalCents > 0n ? ` com encargos/juros de R$ ${formattedCharges}` : ""})`
            : `Quitada no cadastro (${params.affectBalance ? "baixa em conta" : "histórico"})`;
    const combinedNotes = params.baseNotes
        ? `${params.baseNotes} | ${noteSuffix}`
        : noteSuffix;

    return {
        pre,
        preInterestCents,
        preFineCents,
        paidAtDate,
        combinedNotes,
        principalPartCents: params.principalPartCents,
    };
}
