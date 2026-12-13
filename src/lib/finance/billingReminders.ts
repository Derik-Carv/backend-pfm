import { db } from "@/database/index";
import {
    billingReminderLogs,
    clients,
    companies,
    financialEntries,
} from "@/database/schema/schema";
import { diffDaysIso } from "@/database/tables/finance/finance.repository";
import { decryptSecret } from "@/lib/crypto/secrets";
import { maskEmailForAudit } from "@/lib/fileMagic";
import { centsToSafeNumber } from "@/lib/finance/money";
import { recordAuditLog } from "@/lib/lgpd/audit";
import {
    sendBillingReminderEmail,
    type NfPixKeyType,
} from "@/lib/nodemailer/nodemailer";
import { isValidSmtpProvider } from "@/lib/nodemailer/smtpProviders";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";

export const PRE_DUE_REMINDER_DAYS = [20, 10, 5, 3, 2, 1] as const;
export const DEFAULT_POST_DUE_REMINDER_DAYS = [1, 3, 7, 15, 30] as const;

const PRE_DUE_SET = new Set<number>(PRE_DUE_REMINDER_DAYS);
const VALID_PIX_KEY_TYPES = new Set<NfPixKeyType>([
    "cnpj",
    "email",
    "phone",
    "evp",
]);

export function getBrazilTodayIso(now: Date = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(now);
}

export function isBrazilBusinessHours(now: Date = new Date()): boolean {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo",
        weekday: "short",
        hour: "2-digit",
        hour12: false,
    }).formatToParts(now);

    const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "-1");
    if (weekday === "Sat" || weekday === "Sun") {
        return false;
    }
    return hour >= 8 && hour <= 18;
}

/**
 * Computes which stage matches today's delta relative to `dueDateIso`, or null if no send is scheduled today.
 * Positive `diffDaysIso(dueDateIso, todayIso)` = days remaining until due (`D-20`, ..., `D-1`).
 * `0` = due today (`D0`). Negative = overdue (`D+1`, `D+3`, ...).
 */
export function resolveReminderStage(
    dueDateIso: string,
    todayIso: string,
    postDueDays: readonly number[] = DEFAULT_POST_DUE_REMINDER_DAYS,
): string | null {
    const daysUntilDue = diffDaysIso(dueDateIso, todayIso);
    if (daysUntilDue === 0) {
        return "D0";
    }
    if (daysUntilDue > 0 && PRE_DUE_SET.has(daysUntilDue)) {
        return `D-${daysUntilDue}`;
    }
    if (daysUntilDue < 0) {
        const overdueDays = Math.abs(daysUntilDue);
        if (postDueDays.includes(overdueDays)) {
            return `D+${overdueDays}`;
        }
    }
    return null;
}

export function computeNextReminderStageInfo(
    entry: {
        dueDate: string;
        status: string;
        autoReminderEnabled: boolean;
        reminderPausedAt: Date | null;
        reminderPostDueDays: number[];
    },
    sentStages: Set<string>,
    todayIso: string = getBrazilTodayIso(),
): {
    nextStage: string | null;
    daysUntilNext: number | null;
} {
    if (
        !entry.autoReminderEnabled ||
        entry.reminderPausedAt !== null ||
        !["pending", "partially_paid", "overdue"].includes(entry.status)
    ) {
        return { nextStage: null, daysUntilNext: null };
    }

    const daysUntilDue = diffDaysIso(entry.dueDate, todayIso);
    const postDue = [...entry.reminderPostDueDays].sort((a, b) => a - b);

    // Candidate offsets relative to today (>= 0 means today or future)
    const stageOffsets: Array<{ stage: string; daysFromToday: number }> = [
        ...PRE_DUE_REMINDER_DAYS.map((d) => ({
            stage: `D-${d}`,
            daysFromToday: daysUntilDue - d,
        })),
        { stage: "D0", daysFromToday: daysUntilDue },
        ...postDue.map((d) => ({
            stage: `D+${d}`,
            daysFromToday: daysUntilDue + d,
        })),
    ];

    const upcoming = stageOffsets
        .filter((item) => item.daysFromToday >= 0 && !sentStages.has(item.stage))
        .sort((a, b) => a.daysFromToday - b.daysFromToday)[0];

    return upcoming
        ? { nextStage: upcoming.stage, daysUntilNext: upcoming.daysFromToday }
        : { nextStage: null, daysUntilNext: null };
}

/**
 * Transitions open `pending`/`partially_paid` entries whose `dueDate < todayIso` to `overdue`.
 */
export async function markOverdueFinancialEntries(
    todayIso: string = getBrazilTodayIso(),
): Promise<number> {
    const updated = await db
        .update(financialEntries)
        .set({ status: "overdue" })
        .where(
            and(
                inArray(financialEntries.status, ["pending", "partially_paid"]),
                lt(financialEntries.dueDate, todayIso),
            ),
        )
        .returning({ id: financialEntries.id });

    return updated.length;
}

export async function sendSingleEntryReminder(
    entryId: string,
    companyId: string,
    opts: {
        stage?: string;
        force?: boolean;
        dryRun?: boolean;
        actorId?: string | null;
        actorRole?: string | null;
    } = {},
) {
    const [entry] = await db
        .select()
        .from(financialEntries)
        .where(
            and(
                eq(financialEntries.id, entryId),
                eq(financialEntries.companyId, companyId),
            ),
        )
        .limit(1);

    if (!entry) {
        throw new Error("ENTRY_NOT_FOUND");
    }

    if (entry.entryType !== "receivable") {
        throw new Error("REMINDER_ONLY_RECEIVABLE");
    }

    if (!["pending", "partially_paid", "overdue"].includes(entry.status)) {
        throw new Error("REMINDER_ENTRY_CLOSED");
    }

    const [company] = await db
        .select()
        .from(companies)
        .where(eq(companies.id, entry.companyId))
        .limit(1);

    if (!company || !company.active) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    if (company.accountType === "personal") {
        throw new Error("PERSONAL_REMINDER_NOT_SUPPORTED");
    }

    let recipientEmail = entry.reminderEmail?.trim() || "";
    let clientDisplayName = entry.counterpartyName?.trim() || "Cliente";

    if (entry.clientId) {
        const [clientRow] = await db
            .select({
                tradeName: clients.tradeName,
                registeredCompanyName: clients.registeredCompanyName,
                email: clients.email,
            })
            .from(clients)
            .where(eq(clients.id, entry.clientId))
            .limit(1);
        if (clientRow) {
            clientDisplayName =
                clientRow.tradeName ||
                clientRow.registeredCompanyName ||
                clientDisplayName;
            if (!recipientEmail && clientRow.email) {
                recipientEmail = clientRow.email.trim();
            }
        }
    }

    if (!recipientEmail) {
        throw new Error("REMINDER_EMAIL_REQUIRED");
    }

    const stage = opts.stage || `MANUAL_${Date.now()}`;

    if (!opts.force && !stage.startsWith("MANUAL_")) {
        const [alreadySent] = await db
            .select({ id: billingReminderLogs.id })
            .from(billingReminderLogs)
            .where(
                and(
                    eq(billingReminderLogs.entryId, entry.id),
                    eq(billingReminderLogs.stage, stage),
                    eq(billingReminderLogs.status, "sent"),
                ),
            )
            .limit(1);

        if (alreadySent) {
            return {
                skipped: true as const,
                reason: "ALREADY_SENT" as const,
                stage,
            };
        }
    }

    const remainingCentsBigInt =
        entry.netAmountCents - entry.settledAmountCents > 0n
            ? entry.netAmountCents - entry.settledAmountCents
            : entry.netAmountCents;

    const pixKeyType =
        company.pixKeyType &&
        VALID_PIX_KEY_TYPES.has(company.pixKeyType as NfPixKeyType)
            ? (company.pixKeyType as NfPixKeyType)
            : null;

    const pixInfo =
        pixKeyType && company.pixKey
            ? {
                  receiver: company.registeredCompanyName,
                  cnpj: company.cnpj,
                  keyType: pixKeyType,
                  key: pixKeyType === "cnpj" ? company.cnpj : company.pixKey,
                  bankName: company.pixBankName,
              }
            : undefined;

    const customSmtp =
        company.billingSmtpProvider &&
        isValidSmtpProvider(company.billingSmtpProvider) &&
        company.billingSmtpUser &&
        company.billingSmtpPassEncrypted &&
        company.billingSmtpPassIv &&
        company.billingSmtpPassTag
            ? {
                  provider: company.billingSmtpProvider,
                  user: company.billingSmtpUser,
                  pass: decryptSecret(
                      {
                          encrypted: company.billingSmtpPassEncrypted,
                          iv: company.billingSmtpPassIv,
                          tag: company.billingSmtpPassTag,
                          keyId: company.billingSmtpKeyId,
                      },
                      `${company.id}:billing_smtp_pass`,
                  ),
              }
            : company.smtpProvider &&
                isValidSmtpProvider(company.smtpProvider) &&
                company.smtpUser &&
                company.smtpPassEncrypted &&
                company.smtpPassIv &&
                company.smtpPassTag
              ? {
                    provider: company.smtpProvider,
                    user: company.smtpUser,
                    pass: decryptSecret(
                        {
                            encrypted: company.smtpPassEncrypted,
                            iv: company.smtpPassIv,
                            tag: company.smtpPassTag,
                            keyId: company.smtpKeyId,
                        },
                        `${company.id}:smtp_pass`,
                    ),
                }
              : undefined;

    const hasBillingSmtp = Boolean(
        company.billingSmtpProvider &&
            isValidSmtpProvider(company.billingSmtpProvider) &&
            company.billingSmtpUser &&
            company.billingSmtpPassEncrypted &&
            company.billingSmtpPassIv &&
            company.billingSmtpPassTag,
    );
    const replyToEmail = hasBillingSmtp
        ? company.billingSmtpUser!
        : (company.email ?? company.smtpUser ?? null);

    const maskedRecipient = maskEmailForAudit(recipientEmail);

    if (opts.dryRun) {
        const transportUsed = customSmtp ? "company_smtp" : "platform_smtp";
        const [insertedLog] = await db
            .insert(billingReminderLogs)
            .values({
                companyId: company.id,
                entryId: entry.id,
                stage,
                recipientMasked: maskedRecipient,
                messageId: `dry-run-${entry.id}-${stage}`,
                transportUsed,
                status: "sent",
            })
            .returning();

        await db
            .update(financialEntries)
            .set({
                reminderLastSentAt: new Date(),
                reminderLastStage: stage,
            })
            .where(eq(financialEntries.id, entry.id));

        return {
            skipped: false as const,
            stage,
            log: insertedLog,
        };
    }

    try {
        const sendResult = await sendBillingReminderEmail({
            stage,
            description: entry.description,
            documentNumber: entry.documentNumber,
            dueDate: entry.dueDate,
            amountCents: centsToSafeNumber(remainingCentsBigInt),
            clientName: clientDisplayName,
            destinationEmail: recipientEmail,
            digitableLine: entry.boletoDigitableLine,
            boletoPath: entry.boletoPath,
            boletoFilename: entry.boletoOriginalName,
            companySender: {
                registeredCompanyName: company.registeredCompanyName,
                tradeName: company.tradeName,
                cnpj: company.cnpj,
                phone: company.phone,
                email: replyToEmail,
            },
            pixInfo,
            customSmtp,
        });

        const [insertedLog] = await db
            .insert(billingReminderLogs)
            .values({
                companyId: company.id,
                entryId: entry.id,
                stage,
                recipientMasked: maskedRecipient,
                messageId: sendResult.messageId,
                transportUsed: sendResult.transportUsed,
                status: "sent",
            })
            .returning();

        await db
            .update(financialEntries)
            .set({
                reminderLastSentAt: new Date(),
                reminderLastStage: stage,
            })
            .where(eq(financialEntries.id, entry.id));

        void recordAuditLog({
            companyId: company.id,
            actorId: opts.actorId ?? null,
            actorRole: opts.actorRole ?? "system",
            action: "finance.reminder.sent",
            targetTable: "financial_entries",
            targetId: entry.id,
            metadata: {
                stage,
                transportUsed: sendResult.transportUsed,
                recipientMasked: maskedRecipient,
                messageId: sendResult.messageId,
            },
        });

        return {
            skipped: false as const,
            stage,
            log: insertedLog,
        };
    } catch (error) {
        await db.insert(billingReminderLogs).values({
            companyId: company.id,
            entryId: entry.id,
            stage,
            recipientMasked: maskedRecipient,
            transportUsed: customSmtp ? "company_smtp" : "platform_smtp",
            status: "failed",
            errorCode:
                error instanceof Error ? error.message.slice(0, 80) : "SEND_FAILED",
        });
        throw error;
    }
}

export async function runDailyBillingRemindersJob(
    opts: {
        now?: Date;
        ignoreBusinessHours?: boolean;
        dryRun?: boolean;
    } = {},
) {
    const now = opts.now ?? new Date();
    const todayIso = getBrazilTodayIso(now);

    const markedOverdue = await markOverdueFinancialEntries(todayIso);

    if (!opts.ignoreBusinessHours && !isBrazilBusinessHours(now)) {
        return {
            todayIso,
            markedOverdue,
            checked: 0,
            sent: 0,
            skipped: 0,
            failed: 0,
            outsideBusinessHours: true,
        };
    }

    const candidates = await db
        .select({
            id: financialEntries.id,
            companyId: financialEntries.companyId,
            dueDate: financialEntries.dueDate,
            reminderPostDueDays: financialEntries.reminderPostDueDays,
        })
        .from(financialEntries)
        .where(
            and(
                eq(financialEntries.entryType, "receivable"),
                eq(financialEntries.autoReminderEnabled, true),
                isNull(financialEntries.reminderPausedAt),
                inArray(financialEntries.status, [
                    "pending",
                    "partially_paid",
                    "overdue",
                ]),
            ),
        );

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const candidate of candidates) {
        const stage = resolveReminderStage(
            candidate.dueDate,
            todayIso,
            candidate.reminderPostDueDays,
        );
        if (!stage) {
            skipped += 1;
            continue;
        }
        try {
            const res = await sendSingleEntryReminder(
                candidate.id,
                candidate.companyId,
                {
                    stage,
                    dryRun: opts.dryRun,
                },
            );
            if (res.skipped) {
                skipped += 1;
            } else {
                sent += 1;
            }
        } catch {
            failed += 1;
        }
    }

    return {
        todayIso,
        markedOverdue,
        checked: candidates.length,
        sent,
        skipped,
        failed,
        outsideBusinessHours: false,
    };
}

export async function listEntryReminders(entryId: string, companyIds: string[]) {
    const [entry] = await db
        .select({
            id: financialEntries.id,
            companyId: financialEntries.companyId,
            dueDate: financialEntries.dueDate,
            status: financialEntries.status,
            autoReminderEnabled: financialEntries.autoReminderEnabled,
            reminderEmail: financialEntries.reminderEmail,
            reminderPausedAt: financialEntries.reminderPausedAt,
            reminderPostDueDays: financialEntries.reminderPostDueDays,
        })
        .from(financialEntries)
        .where(
            and(
                eq(financialEntries.id, entryId),
                inArray(financialEntries.companyId, companyIds),
            ),
        )
        .limit(1);

    if (!entry) {
        return null;
    }

    const logs = await db
        .select()
        .from(billingReminderLogs)
        .where(eq(billingReminderLogs.entryId, entry.id))
        .orderBy(desc(billingReminderLogs.sentAt))
        .limit(50);

    const sentStages = new Set(
        logs.filter((l) => l.status === "sent").map((l) => l.stage),
    );
    const preview = computeNextReminderStageInfo(entry, sentStages);

    return {
        entry,
        logs: logs.map((l) => ({
            id: l.id,
            entryId: l.entryId,
            stage: l.stage,
            recipientMasked: l.recipientMasked,
            messageId: l.messageId ?? null,
            transportUsed: l.transportUsed as "company_smtp" | "platform_smtp",
            status: l.status as "sent" | "failed",
            errorCode: l.errorCode ?? null,
            sentAt: l.sentAt.toISOString(),
        })),
        nextStage: preview.nextStage,
        daysUntilNext: preview.daysUntilNext,
    };
}
