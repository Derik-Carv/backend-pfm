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

export async function fetchCashflowReport(input: {
    companyIds: string[];
    from: string;
    to: string;
    excludeIntercompany: boolean;
}) {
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

    const accounts = await db
        .select({
            currentBalanceCents: financialAccounts.currentBalanceCents,
        })
        .from(financialAccounts)
        .where(
            and(
                inArray(financialAccounts.companyId, input.companyIds),
                eq(financialAccounts.active, true),
            ),
        );

    let currentAccountsBalanceCents = 0n;
    for (const acc of accounts) {
        currentAccountsBalanceCents += acc.currentBalanceCents;
    }

    const fromTs = new Date(`${input.from}T00:00:00.000-03:00`);
    const toTs = new Date(`${input.to}T23:59:59.999-03:00`);

    const settlementRows = await db
        .select({
            settledAt: financialSettlements.settledAt,
            settlementType: financialSettlements.settlementType,
            totalSettledCents: financialSettlements.totalSettledCents,
            gatewayFeeCents: financialSettlements.gatewayFeeCents,
            entryType: financialEntries.entryType,
            isIntercompany: financialEntries.isIntercompany,
        })
        .from(financialSettlements)
        .innerJoin(
            financialEntries,
            eq(financialSettlements.entryId, financialEntries.id),
        )
        .where(
            and(
                inArray(financialSettlements.companyId, input.companyIds),
                gte(financialSettlements.settledAt, fromTs),
                lte(financialSettlements.settledAt, toTs),
                ...(input.excludeIntercompany
                    ? [eq(financialEntries.isIntercompany, false)]
                    : []),
            ),
        );

    const openEntries = await db
        .select({
            entryType: financialEntries.entryType,
            dueDate: financialEntries.dueDate,
            netAmountCents: financialEntries.netAmountCents,
            settledAmountCents: financialEntries.settledAmountCents,
            isIntercompany: financialEntries.isIntercompany,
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
                lte(financialEntries.dueDate, input.to),
                ...(input.excludeIntercompany
                    ? [eq(financialEntries.isIntercompany, false)]
                    : []),
            ),
        );

    type DailyBucket = {
        realizedInflowCents: bigint;
        realizedOutflowCents: bigint;
        projectedInflowCents: bigint;
        projectedOutflowCents: bigint;
    };

    const byDate = new Map<string, DailyBucket>();
    const getBucket = (dateKey: string): DailyBucket => {
        let b = byDate.get(dateKey);
        if (!b) {
            b = {
                realizedInflowCents: 0n,
                realizedOutflowCents: 0n,
                projectedInflowCents: 0n,
                projectedOutflowCents: 0n,
            };
            byDate.set(dateKey, b);
        }
        return b;
    };

    let realizedInflowCents = 0n;
    let realizedOutflowCents = 0n;

    for (const s of settlementRows) {
        const dateKey = getBrazilTodayIso(s.settledAt);
        const bucket = getBucket(dateKey);
        const sign = s.settlementType === "reversal" ? -1n : 1n;

        if (s.entryType === "receivable") {
            const netCashIn = (s.totalSettledCents - s.gatewayFeeCents) * sign;
            bucket.realizedInflowCents += netCashIn;
            realizedInflowCents += netCashIn;
        } else {
            const cashOut = (s.totalSettledCents + s.gatewayFeeCents) * sign;
            bucket.realizedOutflowCents += cashOut;
            realizedOutflowCents += cashOut;
        }
    }

    let projectedInflowCents = 0n;
    let projectedOutflowCents = 0n;
    let overdueReceivablePriorCents = 0n;
    let overduePayablePriorCents = 0n;

    for (const e of openEntries) {
        const remaining = e.netAmountCents - e.settledAmountCents;
        if (remaining <= 0n) continue;

        if (e.dueDate < input.from) {
            if (e.entryType === "receivable") {
                overdueReceivablePriorCents += remaining;
            } else {
                overduePayablePriorCents += remaining;
            }
            continue;
        }

        const bucket = getBucket(e.dueDate);
        if (e.entryType === "receivable") {
            bucket.projectedInflowCents += remaining;
            projectedInflowCents += remaining;
        } else {
            bucket.projectedOutflowCents += remaining;
            projectedOutflowCents += remaining;
        }
    }

    const series = Array.from(byDate.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([date, b]) => {
            const net =
                b.realizedInflowCents -
                b.realizedOutflowCents +
                (b.projectedInflowCents - b.projectedOutflowCents);
            return {
                date,
                realizedInflowCents: centsToSafeNumber(b.realizedInflowCents),
                realizedOutflowCents: centsToSafeNumber(b.realizedOutflowCents),
                projectedInflowCents: centsToSafeNumber(b.projectedInflowCents),
                projectedOutflowCents: centsToSafeNumber(b.projectedOutflowCents),
                netCents: centsToSafeNumber(net),
            };
        });

    return {
        period: { from: input.from, to: input.to },
        summary: {
            currentAccountsBalanceCents: centsToSafeNumber(
                currentAccountsBalanceCents,
            ),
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
        },
        series,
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
