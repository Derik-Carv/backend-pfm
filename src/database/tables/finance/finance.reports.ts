import { db } from "@/database/index";
import {
    costCenters,
    financialAccounts,
    financialCategories,
    financialEntries,
    financialSettlements,
} from "@/database/schema/schema";
import { getBrazilTodayIso } from "@/lib/finance/billingReminders";
import { centsToSafeNumber, type EntryType } from "@/lib/finance/money";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { FinanceDomainError, diffDaysIso } from "./finance.serializers";

export type CashflowGranularity = "daily" | "weekly" | "monthly";
export type CashflowMode = "combined" | "realized" | "projected";
export type DfcActivity = "operating" | "investing" | "financing";

const DFC_LABELS: Record<DfcActivity, string> = {
    operating: "Atividades Operacionais (FCO)",
    investing: "Atividades de Investimento (FCI)",
    financing: "Atividades de Financiamento (FCF)",
};

const DFC_ORDER: DfcActivity[] = ["operating", "investing", "financing"];

const MONTHS_PT_SHORT = [
    "Jan",
    "Fev",
    "Mar",
    "Abr",
    "Mai",
    "Jun",
    "Jul",
    "Ago",
    "Set",
    "Out",
    "Nov",
    "Dez",
];

function formatShortBr(isoDate: string): string {
    const [, m, d] = isoDate.split("-");
    return `${d}/${m}`;
}

function formatFullBr(isoDate: string): string {
    const [y, m, d] = isoDate.split("-");
    return `${d}/${m}/${y}`;
}

function getIsoWeekStart(isoDate: string): { start: string; end: string } {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const day = dt.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = day === 0 ? -6 : 1 - day;
    const monday = new Date(dt);
    monday.setUTCDate(dt.getUTCDate() + diffToMonday);
    const sunday = new Date(monday);
    sunday.setUTCDate(monday.getUTCDate() + 6);
    return {
        start: monday.toISOString().slice(0, 10),
        end: sunday.toISOString().slice(0, 10),
    };
}

function getMonthBoundsIso(isoDate: string): { key: string; start: string; end: string; label: string } {
    const [yStr, mStr] = isoDate.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
        key: `${yStr}-${mStr}`,
        start: `${yStr}-${mStr}-01`,
        end: `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`,
        label: `${MONTHS_PT_SHORT[m - 1] ?? mStr}/${yStr}`,
    };
}

function resolveBucketMeta(
    isoDate: string,
    granularity: CashflowGranularity,
): { key: string; label: string; periodStart: string; periodEnd: string } {
    if (granularity === "weekly") {
        const week = getIsoWeekStart(isoDate);
        return {
            key: week.start,
            label: `Sem ${formatShortBr(week.start)}–${formatShortBr(week.end)}`,
            periodStart: week.start,
            periodEnd: week.end,
        };
    }
    if (granularity === "monthly") {
        const month = getMonthBoundsIso(isoDate);
        return {
            key: month.key,
            label: month.label,
            periodStart: month.start,
            periodEnd: month.end,
        };
    }
    return {
        key: isoDate,
        label: formatFullBr(isoDate),
        periodStart: isoDate,
        periodEnd: isoDate,
    };
}

function normalizeSearch(value: string): string {
    return value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
}

export function classifyDfcActivity(
    categoryKind: string | null | undefined,
    categoryName: string | null | undefined,
): DfcActivity {
    const kind = (categoryKind ?? "").toLowerCase();
    const norm = normalizeSearch(categoryName ?? "");

    if (
        kind === "financial_result" ||
        kind === "transfer" ||
        norm.includes("emprestimo") ||
        norm.includes("financiamento") ||
        norm.includes("dividendo") ||
        norm.includes("aporte") ||
        norm.includes("intercompany") ||
        norm.includes("parcelamento de fatura") ||
        norm.includes("limite convertido")
    ) {
        return "financing";
    }

    if (
        norm.includes("imobilizado") ||
        norm.includes("investimento") ||
        norm.includes("aplicacao") ||
        norm.includes("resgate") ||
        norm.includes("equipamento") ||
        norm.includes("veiculo") ||
        norm.includes("aquisicao de ativo")
    ) {
        return "investing";
    }

    return "operating";
}

function clampIsoDate(value: string, min: string, max: string): string {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

export interface CashflowReportInput {
    companyIds: string[];
    from: string;
    to: string;
    granularity?: CashflowGranularity;
    mode?: CashflowMode;
    accountId?: string;
    costCenterId?: string;
    includeOverduePrior?: boolean;
    excludeIntercompany: boolean;
}

export async function fetchCashflowReport(input: CashflowReportInput) {
    if (input.from > input.to) {
        throw new FinanceDomainError(
            400,
            "INVALID_DATE_RANGE",
            "Data inicial não pode ser maior que a data final.",
        );
    }
    const rangeDays = diffDaysIso(input.to, input.from);
    if (rangeDays > 366) {
        throw new FinanceDomainError(
            400,
            "DATE_RANGE_TOO_LARGE",
            "Janela máxima de fluxo de caixa é de 366 dias.",
        );
    }

    const granularity: CashflowGranularity = input.granularity ?? "daily";
    const mode: CashflowMode = input.mode ?? "combined";
    const includeOverduePrior = Boolean(input.includeOverduePrior);

    // Multi-tenant guard for optional accountId filter
    if (input.accountId) {
        const [accCheck] = await db
            .select({ id: financialAccounts.id })
            .from(financialAccounts)
            .where(
                and(
                    eq(financialAccounts.id, input.accountId),
                    inArray(financialAccounts.companyId, input.companyIds),
                ),
            )
            .limit(1);
        if (!accCheck) {
            throw new FinanceDomainError(
                404,
                "ACCOUNT_NOT_FOUND",
                "Conta bancária não encontrada neste escopo.",
            );
        }
    }

    // Multi-tenant guard for optional costCenterId filter
    if (input.costCenterId) {
        const [ccCheck] = await db
            .select({ id: costCenters.id })
            .from(costCenters)
            .where(
                and(
                    eq(costCenters.id, input.costCenterId),
                    inArray(costCenters.companyId, input.companyIds),
                ),
            )
            .limit(1);
        if (!ccCheck) {
            throw new FinanceDomainError(
                404,
                "COST_CENTER_NOT_FOUND",
                "Centro de custo não encontrado neste escopo.",
            );
        }
    }

    const accounts = await db
        .select({
            id: financialAccounts.id,
            currentBalanceCents: financialAccounts.currentBalanceCents,
        })
        .from(financialAccounts)
        .where(
            and(
                inArray(financialAccounts.companyId, input.companyIds),
                eq(financialAccounts.active, true),
                ...(input.accountId ? [eq(financialAccounts.id, input.accountId)] : []),
            ),
        );

    let currentAccountsBalanceCents = 0n;
    const activeAccountIds: string[] = [];
    for (const acc of accounts) {
        currentAccountsBalanceCents += acc.currentBalanceCents;
        activeAccountIds.push(acc.id);
    }

    const fromTs = new Date(`${input.from}T00:00:00.000-03:00`);
    const toTs = new Date(`${input.to}T23:59:59.999-03:00`);

    // Roll back all settlements from `from` onwards (on the scoped active accounts)
    // to derive the exact opening balance at 00:00 BRT of `input.from`.
    let deltaFromStartToNow = 0n;
    if (activeAccountIds.length > 0) {
        const postFromSettlements = await db
            .select({
                settlementType: financialSettlements.settlementType,
                totalSettledCents: financialSettlements.totalSettledCents,
                gatewayFeeCents: financialSettlements.gatewayFeeCents,
                entryType: financialEntries.entryType,
            })
            .from(financialSettlements)
            .innerJoin(
                financialEntries,
                eq(financialSettlements.entryId, financialEntries.id),
            )
            .where(
                and(
                    inArray(financialSettlements.companyId, input.companyIds),
                    inArray(financialSettlements.accountId, activeAccountIds),
                    gte(financialSettlements.settledAt, fromTs),
                ),
            );

        for (const s of postFromSettlements) {
            const sign = s.settlementType === "reversal" ? -1n : 1n;
            if (s.entryType === "receivable") {
                deltaFromStartToNow += (s.totalSettledCents - s.gatewayFeeCents) * sign;
            } else {
                deltaFromStartToNow -= (s.totalSettledCents + s.gatewayFeeCents) * sign;
            }
        }
    }

    const openingBalanceCents = currentAccountsBalanceCents - deltaFromStartToNow;

    const settlementRows =
        activeAccountIds.length === 0
            ? []
            : await db
                  .select({
                      id: financialSettlements.id,
                      settledAt: financialSettlements.settledAt,
                      settlementType: financialSettlements.settlementType,
                      totalSettledCents: financialSettlements.totalSettledCents,
                      gatewayFeeCents: financialSettlements.gatewayFeeCents,
                      entryType: financialEntries.entryType,
                      entryStatus: financialEntries.status,
                      description: financialEntries.description,
                      counterpartyName: financialEntries.counterpartyName,
                      categoryId: financialEntries.categoryId,
                      categoryCode: financialCategories.code,
                      categoryName: financialCategories.name,
                      categoryKind: financialCategories.kind,
                      accountName: financialAccounts.name,
                  })
                  .from(financialSettlements)
                  .innerJoin(
                      financialEntries,
                      eq(financialSettlements.entryId, financialEntries.id),
                  )
                  .leftJoin(
                      financialCategories,
                      eq(financialEntries.categoryId, financialCategories.id),
                  )
                  .leftJoin(
                      financialAccounts,
                      eq(financialSettlements.accountId, financialAccounts.id),
                  )
                  .where(
                      and(
                          inArray(financialSettlements.companyId, input.companyIds),
                          inArray(financialSettlements.accountId, activeAccountIds),
                          gte(financialSettlements.settledAt, fromTs),
                          lte(financialSettlements.settledAt, toTs),
                          ...(input.accountId
                              ? [eq(financialSettlements.accountId, input.accountId)]
                              : []),
                          ...(input.costCenterId
                              ? [eq(financialEntries.costCenterId, input.costCenterId)]
                              : []),
                          ...(input.excludeIntercompany
                              ? [eq(financialEntries.isIntercompany, false)]
                              : []),
                      ),
                  );

    const openEntries = await db
        .select({
            id: financialEntries.id,
            entryType: financialEntries.entryType,
            status: financialEntries.status,
            dueDate: financialEntries.dueDate,
            description: financialEntries.description,
            counterpartyName: financialEntries.counterpartyName,
            categoryId: financialEntries.categoryId,
            categoryCode: financialCategories.code,
            categoryName: financialCategories.name,
            categoryKind: financialCategories.kind,
            netAmountCents: financialEntries.netAmountCents,
            settledAmountCents: financialEntries.settledAmountCents,
        })
        .from(financialEntries)
        .leftJoin(
            financialCategories,
            eq(financialEntries.categoryId, financialCategories.id),
        )
        .where(
            and(
                inArray(financialEntries.companyId, input.companyIds),
                inArray(financialEntries.status, [
                    "pending",
                    "partially_paid",
                    "overdue",
                ]),
                lte(financialEntries.dueDate, input.to),
                ...(input.costCenterId
                    ? [eq(financialEntries.costCenterId, input.costCenterId)]
                    : []),
                ...(input.excludeIntercompany
                    ? [eq(financialEntries.isIntercompany, false)]
                    : []),
            ),
        );

    type DrilldownItemBig = {
        id: string;
        source: "settlement" | "reversal" | "entry";
        entryType: EntryType;
        date: string;
        description: string;
        counterpartyName: string | null;
        categoryCode: string | null;
        categoryName: string | null;
        accountName: string | null;
        amountCents: bigint;
        status: string;
    };

    type PeriodBucket = {
        key: string;
        label: string;
        periodStart: string;
        periodEnd: string;
        realizedInflowCents: bigint;
        realizedOutflowCents: bigint;
        projectedInflowCents: bigint;
        projectedOutflowCents: bigint;
        reversalAdjustmentCents: bigint;
        gatewayFeeCents: bigint;
        items: DrilldownItemBig[];
    };

    type DfcCatBucket = {
        categoryId: string;
        categoryCode: string | null;
        categoryName: string;
        entryType: EntryType;
        realizedCents: bigint;
        projectedCents: bigint;
    };

    const byPeriod = new Map<string, PeriodBucket>();
    const getBucket = (isoDate: string): PeriodBucket => {
        const meta = resolveBucketMeta(isoDate, granularity);
        let b = byPeriod.get(meta.key);
        if (!b) {
            b = {
                key: meta.key,
                label: meta.label,
                periodStart: meta.periodStart,
                periodEnd: meta.periodEnd,
                realizedInflowCents: 0n,
                realizedOutflowCents: 0n,
                projectedInflowCents: 0n,
                projectedOutflowCents: 0n,
                reversalAdjustmentCents: 0n,
                gatewayFeeCents: 0n,
                items: [],
            };
            byPeriod.set(meta.key, b);
        }
        return b;
    };

    const dfcMap: Record<DfcActivity, Map<string, DfcCatBucket>> = {
        operating: new Map(),
        investing: new Map(),
        financing: new Map(),
    };
    const addDfcAmount = (params: {
        categoryId: string;
        categoryCode: string | null;
        categoryName: string | null;
        categoryKind: string | null;
        entryType: EntryType;
        amountSigned: bigint;
        isRealized: boolean;
    }) => {
        const activity = classifyDfcActivity(
            params.categoryKind,
            params.categoryName,
        );
        const catMap = dfcMap[activity];
        const mapKey = `${params.categoryId}:${params.entryType}`;
        let item = catMap.get(mapKey);
        if (!item) {
            item = {
                categoryId: params.categoryId,
                categoryCode: params.categoryCode,
                categoryName: params.categoryName ?? "Sem categoria",
                entryType: params.entryType,
                realizedCents: 0n,
                projectedCents: 0n,
            };
            catMap.set(mapKey, item);
        }
        if (params.isRealized) {
            item.realizedCents += params.amountSigned;
        } else {
            item.projectedCents += params.amountSigned;
        }
    };

    let realizedInflowCents = 0n;
    let realizedOutflowCents = 0n;
    let reversalsTotalCents = 0n;
    let gatewayFeesTotalCents = 0n;

    if (mode !== "projected") {
        for (const s of settlementRows) {
            const dateKey = getBrazilTodayIso(s.settledAt);
            const bucket = getBucket(dateKey);
            const isReversal = s.settlementType === "reversal";
            const sign = isReversal ? -1n : 1n;
            const entryType = s.entryType as EntryType;

            bucket.gatewayFeeCents += s.gatewayFeeCents * sign;
            gatewayFeesTotalCents += s.gatewayFeeCents * sign;

            if (isReversal) {
                const revMag = s.totalSettledCents;
                bucket.reversalAdjustmentCents += revMag;
                reversalsTotalCents += revMag;
            }

            if (entryType === "receivable") {
                const netCashIn = (s.totalSettledCents - s.gatewayFeeCents) * sign;
                bucket.realizedInflowCents += netCashIn;
                realizedInflowCents += netCashIn;
                bucket.items.push({
                    id: s.id,
                    source: isReversal ? "reversal" : "settlement",
                    entryType,
                    date: dateKey,
                    description: isReversal
                        ? `Estorno: ${s.description}`
                        : s.description,
                    counterpartyName: s.counterpartyName ?? null,
                    categoryCode: s.categoryCode ?? null,
                    categoryName: s.categoryName ?? null,
                    accountName: s.accountName ?? null,
                    amountCents: netCashIn,
                    status: isReversal ? "estornado" : "realizado",
                });
                addDfcAmount({
                    categoryId: s.categoryId,
                    categoryCode: s.categoryCode ?? null,
                    categoryName: s.categoryName ?? null,
                    categoryKind: s.categoryKind ?? null,
                    entryType,
                    amountSigned: netCashIn,
                    isRealized: true,
                });
            } else {
                const cashOut = (s.totalSettledCents + s.gatewayFeeCents) * sign;
                bucket.realizedOutflowCents += cashOut;
                realizedOutflowCents += cashOut;
                bucket.items.push({
                    id: s.id,
                    source: isReversal ? "reversal" : "settlement",
                    entryType,
                    date: dateKey,
                    description: isReversal
                        ? `Estorno: ${s.description}`
                        : s.description,
                    counterpartyName: s.counterpartyName ?? null,
                    categoryCode: s.categoryCode ?? null,
                    categoryName: s.categoryName ?? null,
                    accountName: s.accountName ?? null,
                    amountCents: -cashOut,
                    status: isReversal ? "estornado" : "realizado",
                });
                addDfcAmount({
                    categoryId: s.categoryId,
                    categoryCode: s.categoryCode ?? null,
                    categoryName: s.categoryName ?? null,
                    categoryKind: s.categoryKind ?? null,
                    entryType,
                    amountSigned: -cashOut,
                    isRealized: true,
                });
            }
        }
    }

    let projectedInflowCents = 0n;
    let projectedOutflowCents = 0n;
    let overdueReceivablePriorCents = 0n;
    let overduePayablePriorCents = 0n;
    const todayBrt = getBrazilTodayIso();

    for (const e of openEntries) {
        const remaining = e.netAmountCents - e.settledAmountCents;
        if (remaining <= 0n) continue;
        const entryType = e.entryType as EntryType;

        if (e.dueDate < input.from) {
            if (entryType === "receivable") {
                overdueReceivablePriorCents += remaining;
            } else {
                overduePayablePriorCents += remaining;
            }
            if (!includeOverduePrior || mode === "realized") {
                continue;
            }
        } else if (mode === "realized") {
            continue;
        }

        const effectiveDate =
            e.dueDate < input.from
                ? clampIsoDate(todayBrt, input.from, input.to)
                : e.dueDate;
        const bucket = getBucket(effectiveDate);

        if (entryType === "receivable") {
            bucket.projectedInflowCents += remaining;
            projectedInflowCents += remaining;
            bucket.items.push({
                id: e.id,
                source: "entry",
                entryType,
                date: e.dueDate,
                description:
                    e.dueDate < input.from
                        ? `[Atrasado] ${e.description}`
                        : e.description,
                counterpartyName: e.counterpartyName ?? null,
                categoryCode: e.categoryCode ?? null,
                categoryName: e.categoryName ?? null,
                accountName: null,
                amountCents: remaining,
                status: e.status,
            });
            addDfcAmount({
                categoryId: e.categoryId,
                categoryCode: e.categoryCode ?? null,
                categoryName: e.categoryName ?? null,
                categoryKind: e.categoryKind ?? null,
                entryType,
                amountSigned: remaining,
                isRealized: false,
            });
        } else {
            bucket.projectedOutflowCents += remaining;
            projectedOutflowCents += remaining;
            bucket.items.push({
                id: e.id,
                source: "entry",
                entryType,
                date: e.dueDate,
                description:
                    e.dueDate < input.from
                        ? `[Atrasado] ${e.description}`
                        : e.description,
                counterpartyName: e.counterpartyName ?? null,
                categoryCode: e.categoryCode ?? null,
                categoryName: e.categoryName ?? null,
                accountName: null,
                amountCents: -remaining,
                status: e.status,
            });
            addDfcAmount({
                categoryId: e.categoryId,
                categoryCode: e.categoryCode ?? null,
                categoryName: e.categoryName ?? null,
                categoryKind: e.categoryKind ?? null,
                entryType,
                amountSigned: -remaining,
                isRealized: false,
            });
        }
    }

    let runningBalanceCents = openingBalanceCents;
    let lowestBalanceCents = openingBalanceCents;
    let lowestBalanceDate: string | null = null;
    let firstNegativeDate: string | null = null;
    let negativePeriodsCount = 0;

    const sortedPeriods = Array.from(byPeriod.values()).sort((a, b) =>
        a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );

    const series = sortedPeriods.map((b) => {
        const realizedNet = b.realizedInflowCents - b.realizedOutflowCents;
        const projectedNet = b.projectedInflowCents - b.projectedOutflowCents;
        const periodNet =
            mode === "realized"
                ? realizedNet
                : mode === "projected"
                  ? projectedNet
                  : realizedNet + projectedNet;

        const periodOpening = runningBalanceCents;
        const periodClosing = periodOpening + periodNet;
        runningBalanceCents = periodClosing;

        if (lowestBalanceDate === null || periodClosing < lowestBalanceCents) {
            lowestBalanceCents = periodClosing;
            lowestBalanceDate = b.periodStart;
        }
        if (periodClosing < 0n) {
            negativePeriodsCount += 1;
            if (firstNegativeDate === null) {
                firstNegativeDate = b.periodStart;
            }
        }

        const sortedItems = [...b.items].sort((x, y) => {
            if (x.date !== y.date) return x.date < y.date ? -1 : 1;
            if (x.source !== y.source) return x.source.localeCompare(y.source);
            return x.description.localeCompare(y.description);
        });

        return {
            date: b.key,
            label: b.label,
            periodStart: b.periodStart,
            periodEnd: b.periodEnd,
            openingBalanceCents: centsToSafeNumber(periodOpening),
            realizedInflowCents: centsToSafeNumber(b.realizedInflowCents),
            realizedOutflowCents: centsToSafeNumber(b.realizedOutflowCents),
            projectedInflowCents: centsToSafeNumber(b.projectedInflowCents),
            projectedOutflowCents: centsToSafeNumber(b.projectedOutflowCents),
            reversalAdjustmentCents: centsToSafeNumber(b.reversalAdjustmentCents),
            gatewayFeeCents: centsToSafeNumber(b.gatewayFeeCents),
            netCents: centsToSafeNumber(periodNet),
            closingBalanceCents: centsToSafeNumber(periodClosing),
            itemsCount: sortedItems.length,
            items: sortedItems.map((item) => ({
                ...item,
                amountCents: centsToSafeNumber(item.amountCents),
            })),
        };
    });

    if (series.length === 0) {
        lowestBalanceDate = input.from;
        if (openingBalanceCents < 0n) {
            firstNegativeDate = input.from;
        }
    }

    const dfcTotals: Record<DfcActivity, bigint> = {
        operating: 0n,
        investing: 0n,
        financing: 0n,
    };

    const dfcActivities = DFC_ORDER.map((activity) => {
        const categoriesList = Array.from(dfcMap[activity].values()).sort((a, b) => {
            const codeA = a.categoryCode ?? "ZZZ";
            const codeB = b.categoryCode ?? "ZZZ";
            if (codeA !== codeB) return codeA.localeCompare(codeB);
            return a.categoryName.localeCompare(b.categoryName);
        });
        let actRealized = 0n;
        let actProjected = 0n;
        const serializedCats = categoriesList.map((cat) => {
            actRealized += cat.realizedCents;
            actProjected += cat.projectedCents;
            return {
                categoryId: cat.categoryId,
                categoryCode: cat.categoryCode,
                categoryName: cat.categoryName,
                entryType: cat.entryType,
                realizedCents: centsToSafeNumber(cat.realizedCents),
                projectedCents: centsToSafeNumber(cat.projectedCents),
                totalCents: centsToSafeNumber(cat.realizedCents + cat.projectedCents),
            };
        });
        dfcTotals[activity] = actRealized + actProjected;
        return {
            activity,
            label: DFC_LABELS[activity],
            realizedCents: centsToSafeNumber(actRealized),
            projectedCents: centsToSafeNumber(actProjected),
            totalCents: centsToSafeNumber(actRealized + actProjected),
            categories: serializedCats,
        };
    });

    return {
        period: { from: input.from, to: input.to },
        granularity,
        mode,
        filters: {
            accountId: input.accountId ?? null,
            costCenterId: input.costCenterId ?? null,
            includeOverduePrior,
            excludeIntercompany: input.excludeIntercompany,
        },
        summary: {
            currentAccountsBalanceCents: centsToSafeNumber(
                currentAccountsBalanceCents,
            ),
            openingBalanceCents: centsToSafeNumber(openingBalanceCents),
            closingBalanceCents: centsToSafeNumber(runningBalanceCents),
            lowestBalanceCents: centsToSafeNumber(lowestBalanceCents),
            lowestBalanceDate,
            firstNegativeDate,
            negativePeriodsCount,
            realizedInflowCents: centsToSafeNumber(realizedInflowCents),
            realizedOutflowCents: centsToSafeNumber(realizedOutflowCents),
            realizedNetCents: centsToSafeNumber(
                realizedInflowCents - realizedOutflowCents,
            ),
            projectedInflowCents: centsToSafeNumber(projectedInflowCents),
            projectedOutflowCents: centsToSafeNumber(projectedOutflowCents),
            projectedNetCents: centsToSafeNumber(
                projectedInflowCents - projectedOutflowCents,
            ),
            overdueReceivablePriorCents: centsToSafeNumber(
                overdueReceivablePriorCents,
            ),
            overduePayablePriorCents: centsToSafeNumber(overduePayablePriorCents),
            operatingNetCents: centsToSafeNumber(dfcTotals.operating),
            investingNetCents: centsToSafeNumber(dfcTotals.investing),
            financingNetCents: centsToSafeNumber(dfcTotals.financing),
            reversalsTotalCents: centsToSafeNumber(reversalsTotalCents),
            gatewayFeesTotalCents: centsToSafeNumber(gatewayFeesTotalCents),
        },
        series,
        dfc: {
            activities: dfcActivities,
        },
    };
}

export async function fetchAgingReport(input: {
    companyIds: string[];
    referenceDate: string;
    excludeIntercompany: boolean;
}) {
    const rows = await db
        .select({
            entryType: financialEntries.entryType,
            dueDate: financialEntries.dueDate,
            netAmountCents: financialEntries.netAmountCents,
            settledAmountCents: financialEntries.settledAmountCents,
        })
        .from(financialEntries)
        .where(
            and(
                inArray(financialEntries.companyId, input.companyIds),
                inArray(financialEntries.status, [
                    "pending",
                    "partially_paid",
                    "overdue",
                ]),
                ...(input.excludeIntercompany
                    ? [eq(financialEntries.isIntercompany, false)]
                    : []),
            ),
        );

    const makeEmpty = () => ({
        upcomingCents: 0n,
        overdue1to15Cents: 0n,
        overdue16to30Cents: 0n,
        overdue31to60Cents: 0n,
        overdue61PlusCents: 0n,
        totalOpenCents: 0n,
        totalOverdueCents: 0n,
        openCount: 0,
        overdueCount: 0,
    });

    const rec = makeEmpty();
    const pay = makeEmpty();

    for (const row of rows) {
        const remaining = row.netAmountCents - row.settledAmountCents;
        if (remaining <= 0n) continue;

        const target = row.entryType === "receivable" ? rec : pay;
        target.totalOpenCents += remaining;
        target.openCount += 1;

        const overdueDays = diffDaysIso(input.referenceDate, row.dueDate);
        if (overdueDays <= 0) {
            target.upcomingCents += remaining;
        } else {
            target.totalOverdueCents += remaining;
            target.overdueCount += 1;
            if (overdueDays <= 15) {
                target.overdue1to15Cents += remaining;
            } else if (overdueDays <= 30) {
                target.overdue16to30Cents += remaining;
            } else if (overdueDays <= 60) {
                target.overdue31to60Cents += remaining;
            } else {
                target.overdue61PlusCents += remaining;
            }
        }
    }

    const finalize = (b: ReturnType<typeof makeEmpty>) => {
        const rateBps =
            b.totalOpenCents > 0n
                ? Number((b.totalOverdueCents * 10000n) / b.totalOpenCents)
                : 0;
        return {
            upcomingCents: centsToSafeNumber(b.upcomingCents),
            overdue1to15Cents: centsToSafeNumber(b.overdue1to15Cents),
            overdue16to30Cents: centsToSafeNumber(b.overdue16to30Cents),
            overdue31to60Cents: centsToSafeNumber(b.overdue31to60Cents),
            overdue61PlusCents: centsToSafeNumber(b.overdue61PlusCents),
            totalOpenCents: centsToSafeNumber(b.totalOpenCents),
            totalOverdueCents: centsToSafeNumber(b.totalOverdueCents),
            delinquencyRateBps: rateBps,
            openCount: b.openCount,
            overdueCount: b.overdueCount,
        };
    };

    return {
        referenceDate: input.referenceDate,
        receivable: finalize(rec),
        payable: finalize(pay),
    };
}

export async function fetchEntriesForExport(input: {
    companyIds: string[];
    from?: string;
    to?: string;
    entryType?: EntryType;
    excludeIntercompany: boolean;
}) {
    if (input.from && input.to && input.from > input.to) {
        throw new FinanceDomainError(
            400,
            "INVALID_DATE_RANGE",
            "Data inicial não pode ser maior que a data final.",
        );
    }
    const conditions = [inArray(financialEntries.companyId, input.companyIds)];
    if (input.from) {
        conditions.push(gte(financialEntries.dueDate, input.from));
    }
    if (input.to) {
        conditions.push(lte(financialEntries.dueDate, input.to));
    }
    if (input.entryType) {
        conditions.push(eq(financialEntries.entryType, input.entryType));
    }
    if (input.excludeIntercompany) {
        conditions.push(eq(financialEntries.isIntercompany, false));
    }

    return db
        .select({
            entry: financialEntries,
            categoryCode: financialCategories.code,
            categoryName: financialCategories.name,
            costCenterName: costCenters.name,
        })
        .from(financialEntries)
        .leftJoin(
            financialCategories,
            eq(financialEntries.categoryId, financialCategories.id),
        )
        .leftJoin(
            costCenters,
            eq(financialEntries.costCenterId, costCenters.id),
        )
        .where(and(...conditions))
        .orderBy(asc(financialEntries.dueDate), asc(financialEntries.createdAt))
        .limit(5000);
}
