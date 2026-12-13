import fs from "node:fs/promises";
import path from "node:path";
import { db } from "@/database/index";
import {
    costCenters,
    expenseReceipts,
    financialCategories,
    financialEntries,
    users,
} from "@/database/schema/schema";
import {
    buildSafeTenantArchivePath,
    resolveSafeArchivePath,
    type TenantArchiveExtension,
} from "@/lib/archivePath";
import { calculateEntryNetCents, centsToSafeNumber } from "@/lib/finance/money";
import { getBrazilTodayIso } from "@/lib/finance/billingReminders";
import { and, desc, eq, gte, ilike, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";
import type {
    createReceiptBodySchema,
    listReceiptsQuerySchema,
    receiptToPayableBodySchema,
    updateReceiptBodySchema,
} from "./receipts.schemas";

export class ReceiptDomainError extends Error {
    constructor(
        public readonly statusCode: number,
        public readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "ReceiptDomainError";
    }
}

export type ReceiptActorContext = {
    activeCompanyId: string;
    accessibleCompanyIds: string[];
    userId: string;
    role: string;
};

export type SerializedReceipt = {
    id: string;
    companyId: string;
    userId: string;
    authorName: string | null;
    entryId: string | null;
    costCenterId: string | null;
    costCenterName: string | null;
    title: string;
    category: string;
    expenseDate: string;
    amountCents: number;
    merchantName: string | null;
    notes: string | null;
    reimbursementStatus: string;
    hasFile: boolean;
    fileOriginalName: string | null;
    mimeType: string | null;
    fileSizeBytes: number | null;
    createdAt: string;
    updatedAt: string;
};

function serializeReceipt(
    row: typeof expenseReceipts.$inferSelect,
    authorName?: string | null,
    costCenterName?: string | null,
): SerializedReceipt {
    return {
        id: row.id,
        companyId: row.companyId,
        userId: row.userId,
        authorName: authorName ?? null,
        entryId: row.entryId ?? null,
        costCenterId: row.costCenterId ?? null,
        costCenterName: costCenterName ?? null,
        title: row.title,
        category: row.category,
        expenseDate: row.expenseDate,
        amountCents: centsToSafeNumber(row.amountCents),
        merchantName: row.merchantName ?? null,
        notes: row.notes ?? null,
        reimbursementStatus: row.reimbursementStatus,
        hasFile: Boolean(row.filePath),
        fileOriginalName: row.fileOriginalName ?? null,
        mimeType: row.mimeType ?? null,
        fileSizeBytes: row.fileSizeBytes ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

function buildWhereConditions(
    actor: ReceiptActorContext,
    filters: Partial<z.infer<typeof listReceiptsQuerySchema>>,
) {
    const conditions = [
        eq(expenseReceipts.active, true),
        inArray(expenseReceipts.companyId, actor.accessibleCompanyIds),
    ];

    if (actor.role === "colaborator") {
        conditions.push(eq(expenseReceipts.userId, actor.userId));
    }
    if (filters.category) {
        conditions.push(eq(expenseReceipts.category, filters.category));
    }
    if (filters.reimbursementStatus) {
        conditions.push(
            eq(expenseReceipts.reimbursementStatus, filters.reimbursementStatus),
        );
    }
    if (filters.costCenterId) {
        conditions.push(eq(expenseReceipts.costCenterId, filters.costCenterId));
    }
    if (filters.startDate) {
        conditions.push(gte(expenseReceipts.expenseDate, filters.startDate));
    }
    if (filters.endDate) {
        conditions.push(lte(expenseReceipts.expenseDate, filters.endDate));
    }
    if (filters.hasFile === true) {
        conditions.push(isNotNull(expenseReceipts.filePath));
    } else if (filters.hasFile === false) {
        conditions.push(isNull(expenseReceipts.filePath));
    }
    if (filters.search?.trim()) {
        const term = `%${filters.search.trim()}%`;
        conditions.push(
            or(
                ilike(expenseReceipts.title, term),
                ilike(expenseReceipts.merchantName, term),
                ilike(expenseReceipts.notes, term),
            )!,
        );
    }

    return and(...conditions);
}

export class ReceiptsRepository {
    async listReceipts(
        actor: ReceiptActorContext,
        query: z.infer<typeof listReceiptsQuerySchema>,
    ) {
        const whereClause = buildWhereConditions(actor, query);
        const offset = (query.page - 1) * query.limit;

        const [rows, [countAndSummary]] = await Promise.all([
            db
                .select({
                    receipt: expenseReceipts,
                    authorFirst: users.name,
                    authorLast: users.surname,
                    costCenterName: costCenters.name,
                })
                .from(expenseReceipts)
                .leftJoin(users, eq(expenseReceipts.userId, users.id))
                .leftJoin(costCenters, eq(expenseReceipts.costCenterId, costCenters.id))
                .where(whereClause)
                .orderBy(desc(expenseReceipts.expenseDate), desc(expenseReceipts.createdAt))
                .limit(query.limit)
                .offset(offset),
            db
                .select({
                    total: sql<number>`count(*)::int`,
                    totalAmountCents: sql<string>`coalesce(sum(${expenseReceipts.amountCents}), 0)::text`,
                    pendingCount: sql<number>`count(*) filter (where ${expenseReceipts.reimbursementStatus} = 'pending')::int`,
                    pendingAmountCents: sql<string>`coalesce(sum(${expenseReceipts.amountCents}) filter (where ${expenseReceipts.reimbursementStatus} = 'pending'), 0)::text`,
                    reimbursedCount: sql<number>`count(*) filter (where ${expenseReceipts.reimbursementStatus} in ('accounted', 'reimbursed'))::int`,
                    reimbursedAmountCents: sql<string>`coalesce(sum(${expenseReceipts.amountCents}) filter (where ${expenseReceipts.reimbursementStatus} in ('accounted', 'reimbursed')), 0)::text`,
                    withFileCount: sql<number>`count(*) filter (where ${expenseReceipts.filePath} is not null)::int`,
                })
                .from(expenseReceipts)
                .where(whereClause),
        ]);

        const total = countAndSummary?.total ?? 0;

        return {
            receipts: rows.map((row) =>
                serializeReceipt(
                    row.receipt,
                    [row.authorFirst, row.authorLast].filter(Boolean).join(" ") || null,
                    row.costCenterName,
                ),
            ),
            pagination: {
                page: query.page,
                limit: query.limit,
                total,
                totalPages: Math.max(1, Math.ceil(total / query.limit)),
            },
            summary: {
                totalAmountCents: Number(countAndSummary?.totalAmountCents ?? 0),
                pendingCount: countAndSummary?.pendingCount ?? 0,
                pendingAmountCents: Number(countAndSummary?.pendingAmountCents ?? 0),
                reimbursedCount: countAndSummary?.reimbursedCount ?? 0,
                reimbursedAmountCents: Number(
                    countAndSummary?.reimbursedAmountCents ?? 0,
                ),
                withFileCount: countAndSummary?.withFileCount ?? 0,
            },
        };
    }

    async listAllForExport(
        actor: ReceiptActorContext,
        filters: Partial<z.infer<typeof listReceiptsQuerySchema>>,
        maxRows = 500,
    ) {
        const whereClause = buildWhereConditions(actor, filters);
        const rows = await db
            .select({
                receipt: expenseReceipts,
                authorFirst: users.name,
                authorLast: users.surname,
                costCenterName: costCenters.name,
            })
            .from(expenseReceipts)
            .leftJoin(users, eq(expenseReceipts.userId, users.id))
            .leftJoin(costCenters, eq(expenseReceipts.costCenterId, costCenters.id))
            .where(whereClause)
            .orderBy(desc(expenseReceipts.expenseDate), desc(expenseReceipts.createdAt))
            .limit(maxRows);

        return rows;
    }

    async findRawOwnedById(actor: ReceiptActorContext, id: string) {
        const [row] = await db
            .select({
                receipt: expenseReceipts,
                authorFirst: users.name,
                authorLast: users.surname,
                costCenterName: costCenters.name,
            })
            .from(expenseReceipts)
            .leftJoin(users, eq(expenseReceipts.userId, users.id))
            .leftJoin(costCenters, eq(expenseReceipts.costCenterId, costCenters.id))
            .where(
                and(
                    eq(expenseReceipts.id, id),
                    eq(expenseReceipts.active, true),
                    inArray(expenseReceipts.companyId, actor.accessibleCompanyIds),
                ),
            )
            .limit(1);

        if (!row) {
            throw new ReceiptDomainError(
                404,
                "RECEIPT_NOT_FOUND",
                "Comprovante não encontrado.",
            );
        }

        if (actor.role === "colaborator" && row.receipt.userId !== actor.userId) {
            throw new ReceiptDomainError(
                403,
                "RECEIPT_ACCESS_DENIED",
                "Você só pode acessar comprovantes registrados por você.",
            );
        }

        return row;
    }

    async createReceipt(
        actor: ReceiptActorContext,
        data: z.infer<typeof createReceiptBodySchema>,
        attachment?: {
            buffer: Buffer;
            extension: TenantArchiveExtension;
            mimeType: string;
            originalName: string;
            sizeBytes: number;
        },
    ): Promise<SerializedReceipt> {
        if (
            actor.role === "colaborator" &&
            data.reimbursementStatus !== "none" &&
            data.reimbursementStatus !== "pending"
        ) {
            throw new ReceiptDomainError(
                403,
                "FORBIDDEN_RECEIPT_STATUS",
                "Colaboradores só podem registrar comprovantes como avulso ou pendente de prestação.",
            );
        }

        if (data.costCenterId) {
            const [cc] = await db
                .select({ id: costCenters.id })
                .from(costCenters)
                .where(
                    and(
                        eq(costCenters.id, data.costCenterId),
                        eq(costCenters.companyId, actor.activeCompanyId),
                        eq(costCenters.active, true),
                    ),
                )
                .limit(1);
            if (!cc) {
                throw new ReceiptDomainError(
                    404,
                    "COST_CENTER_NOT_FOUND",
                    "Centro de custo não encontrado nesta unidade.",
                );
            }
        }

        const id = uuidv7();
        let filePath: string | null = null;

        if (attachment) {
            const target = buildSafeTenantArchivePath(
                actor.activeCompanyId,
                "receipts",
                id,
                attachment.extension,
            );
            await fs.mkdir(target.absoluteDir, { recursive: true });
            await fs.writeFile(target.absolutePath, attachment.buffer);
            filePath = target.relativePath;
        }

        try {
            const [created] = await db
                .insert(expenseReceipts)
                .values({
                    id,
                    companyId: actor.activeCompanyId,
                    userId: actor.userId,
                    costCenterId: data.costCenterId ?? null,
                    title: data.title,
                    category: data.category,
                    expenseDate: data.expenseDate,
                    amountCents: BigInt(data.amountCents),
                    merchantName: data.merchantName ?? null,
                    notes: data.notes ?? null,
                    reimbursementStatus: data.reimbursementStatus,
                    filePath,
                    fileOriginalName: attachment?.originalName ?? null,
                    mimeType: attachment?.mimeType ?? null,
                    fileSizeBytes: attachment?.sizeBytes ?? null,
                    active: true,
                })
                .returning();

            const enriched = await this.findRawOwnedById(actor, created.id);
            return serializeReceipt(
                enriched.receipt,
                [enriched.authorFirst, enriched.authorLast]
                    .filter(Boolean)
                    .join(" ") || null,
                enriched.costCenterName,
            );
        } catch (err) {
            if (filePath) {
                await fs
                    .unlink(resolveSafeArchivePath(filePath))
                    .catch(() => {});
            }
            throw err;
        }
    }

    async updateReceipt(
        actor: ReceiptActorContext,
        id: string,
        data: z.infer<typeof updateReceiptBodySchema>,
    ): Promise<SerializedReceipt> {
        const existing = await this.findRawOwnedById(actor, id);
        const rec = existing.receipt;

        if (actor.role === "colaborator") {
            if (
                rec.reimbursementStatus === "accounted" ||
                rec.reimbursementStatus === "reimbursed"
            ) {
                throw new ReceiptDomainError(
                    403,
                    "RECEIPT_LOCKED",
                    "Comprovantes já prestados ou reembolsados não podem ser alterados pelo colaborador.",
                );
            }
            if (
                data.reimbursementStatus &&
                data.reimbursementStatus !== "none" &&
                data.reimbursementStatus !== "pending"
            ) {
                throw new ReceiptDomainError(
                    403,
                    "FORBIDDEN_RECEIPT_STATUS",
                    "Apenas o financeiro ou administrador pode marcar como prestado ou reembolsado.",
                );
            }
        }

        if (data.costCenterId) {
            const [cc] = await db
                .select({ id: costCenters.id })
                .from(costCenters)
                .where(
                    and(
                        eq(costCenters.id, data.costCenterId),
                        eq(costCenters.companyId, rec.companyId),
                        eq(costCenters.active, true),
                    ),
                )
                .limit(1);
            if (!cc) {
                throw new ReceiptDomainError(
                    404,
                    "COST_CENTER_NOT_FOUND",
                    "Centro de custo não encontrado nesta unidade.",
                );
            }
        }

        const updates: Partial<typeof expenseReceipts.$inferInsert> = {};
        if (data.title !== undefined) updates.title = data.title;
        if (data.category !== undefined) updates.category = data.category;
        if (data.expenseDate !== undefined) updates.expenseDate = data.expenseDate;
        if (data.amountCents !== undefined)
            updates.amountCents = BigInt(data.amountCents);
        if (data.merchantName !== undefined)
            updates.merchantName = data.merchantName;
        if (data.costCenterId !== undefined)
            updates.costCenterId = data.costCenterId;
        if (data.notes !== undefined) updates.notes = data.notes;
        if (data.reimbursementStatus !== undefined)
            updates.reimbursementStatus = data.reimbursementStatus;

        if (Object.keys(updates).length > 0) {
            await db
                .update(expenseReceipts)
                .set(updates)
                .where(eq(expenseReceipts.id, rec.id));
        }

        const refreshed = await this.findRawOwnedById(actor, rec.id);
        return serializeReceipt(
            refreshed.receipt,
            [refreshed.authorFirst, refreshed.authorLast]
                .filter(Boolean)
                .join(" ") || null,
            refreshed.costCenterName,
        );
    }

    async replaceReceiptFile(
        actor: ReceiptActorContext,
        id: string,
        attachment: {
            buffer: Buffer;
            extension: TenantArchiveExtension;
            mimeType: string;
            originalName: string;
            sizeBytes: number;
        },
    ): Promise<SerializedReceipt> {
        const existing = await this.findRawOwnedById(actor, id);
        const rec = existing.receipt;

        if (
            actor.role === "colaborator" &&
            (rec.reimbursementStatus === "accounted" ||
                rec.reimbursementStatus === "reimbursed")
        ) {
            throw new ReceiptDomainError(
                403,
                "RECEIPT_LOCKED",
                "Comprovante já fechado no financeiro não pode ter o anexo substituído.",
            );
        }

        const target = buildSafeTenantArchivePath(
            rec.companyId,
            "receipts",
            rec.id,
            attachment.extension,
        );
        await fs.mkdir(target.absoluteDir, { recursive: true });
        await fs.writeFile(target.absolutePath, attachment.buffer);

        const oldPath = rec.filePath;
        await db
            .update(expenseReceipts)
            .set({
                filePath: target.relativePath,
                fileOriginalName: attachment.originalName,
                mimeType: attachment.mimeType,
                fileSizeBytes: attachment.sizeBytes,
            })
            .where(eq(expenseReceipts.id, rec.id));

        if (oldPath && oldPath !== target.relativePath) {
            try {
                await fs.unlink(resolveSafeArchivePath(oldPath));
            } catch {
                // Best-effort cleanup of old extension file
            }
        }

        const refreshed = await this.findRawOwnedById(actor, rec.id);
        return serializeReceipt(
            refreshed.receipt,
            [refreshed.authorFirst, refreshed.authorLast]
                .filter(Boolean)
                .join(" ") || null,
            refreshed.costCenterName,
        );
    }

    async deactivateReceipt(actor: ReceiptActorContext, id: string): Promise<void> {
        const existing = await this.findRawOwnedById(actor, id);
        const rec = existing.receipt;

        if (
            actor.role === "colaborator" &&
            (rec.reimbursementStatus === "accounted" ||
                rec.reimbursementStatus === "reimbursed")
        ) {
            throw new ReceiptDomainError(
                403,
                "RECEIPT_LOCKED",
                "Comprovantes já prestados ou reembolsados não podem ser excluídos.",
            );
        }

        if (rec.entryId) {
            const [linkedEntry] = await db
                .select({
                    id: financialEntries.id,
                    status: financialEntries.status,
                    settledAmountCents: financialEntries.settledAmountCents,
                })
                .from(financialEntries)
                .where(eq(financialEntries.id, rec.entryId))
                .limit(1);

            if (linkedEntry && linkedEntry.settledAmountCents > 0n) {
                throw new ReceiptDomainError(
                    409,
                    "RECEIPT_LINKED_TO_SETTLED_ENTRY",
                    "Este comprovante está vinculado a um lançamento financeiro já baixado.",
                );
            }
        }

        await db
            .update(expenseReceipts)
            .set({ active: false })
            .where(eq(expenseReceipts.id, rec.id));

        if (rec.filePath) {
            try {
                await fs.unlink(resolveSafeArchivePath(rec.filePath));
            } catch {
                // Ignore if already absent
            }
        }
    }

    async convertReceiptToPayable(
        actor: ReceiptActorContext,
        id: string,
        data: z.infer<typeof receiptToPayableBodySchema>,
    ) {
        const existing = await this.findRawOwnedById(actor, id);
        const rec = existing.receipt;

        if (rec.entryId) {
            throw new ReceiptDomainError(
                409,
                "RECEIPT_ALREADY_CONVERTED",
                "Este comprovante já gerou um lançamento no Financeiro.",
            );
        }

        const [category] = await db
            .select({ id: financialCategories.id })
            .from(financialCategories)
            .where(
                and(
                    eq(financialCategories.id, data.categoryId),
                    eq(financialCategories.companyId, rec.companyId),
                    eq(financialCategories.active, true),
                ),
            )
            .limit(1);

        if (!category) {
            throw new ReceiptDomainError(
                404,
                "CATEGORY_NOT_FOUND",
                "Categoria financeira não encontrada nesta unidade.",
            );
        }

        const targetCostCenterId = data.costCenterId ?? rec.costCenterId ?? null;
        if (targetCostCenterId) {
            const [cc] = await db
                .select({ id: costCenters.id })
                .from(costCenters)
                .where(
                    and(
                        eq(costCenters.id, targetCostCenterId),
                        eq(costCenters.companyId, rec.companyId),
                        eq(costCenters.active, true),
                    ),
                )
                .limit(1);
            if (!cc) {
                throw new ReceiptDomainError(
                    404,
                    "COST_CENTER_NOT_FOUND",
                    "Centro de custo não encontrado nesta unidade.",
                );
            }
        }

        const netAmountCents = calculateEntryNetCents({
            originalAmountCents: rec.amountCents,
            discountCents: 0n,
            interestCents: 0n,
            fineCents: 0n,
        });
        const entryId = uuidv7();
        const dueDate = data.dueDate ?? rec.expenseDate;
        const competenceDate = data.competenceDate ?? rec.expenseDate;
        const description =
            data.description?.trim() ||
            [rec.title, rec.merchantName].filter(Boolean).join(" — ");

        const nextStatus =
            rec.reimbursementStatus === "reimbursed" ? "reimbursed" : "accounted";
        const entryStatus = dueDate < getBrazilTodayIso() ? "overdue" : "pending";

        await db.transaction(async (tx) => {
            // Lock exclusivo na linha impede duplicidade em cliques/requisições simultâneas
            const [lockedRec] = await tx
                .select({
                    id: expenseReceipts.id,
                    entryId: expenseReceipts.entryId,
                })
                .from(expenseReceipts)
                .where(
                    and(
                        eq(expenseReceipts.id, rec.id),
                        eq(expenseReceipts.active, true),
                    ),
                )
                .for("update")
                .limit(1);

            if (!lockedRec || lockedRec.entryId) {
                throw new ReceiptDomainError(
                    409,
                    "RECEIPT_ALREADY_CONVERTED",
                    "Este comprovante já gerou um lançamento no Financeiro.",
                );
            }

            await tx.insert(financialEntries).values({
                id: entryId,
                companyId: rec.companyId,
                entryType: "payable",
                status: entryStatus,
                description: description.slice(0, 240),
                notes:
                    data.notes ??
                    rec.notes ??
                    `Gerado a partir de comprovante de despesa (${rec.category}).`,
                counterpartyName: rec.merchantName ?? null,
                categoryId: category.id,
                costCenterId: targetCostCenterId,
                competenceDate,
                issueDate: rec.expenseDate,
                dueDate,
                originalAmountCents: rec.amountCents,
                discountCents: 0n,
                interestCents: 0n,
                fineCents: 0n,
                netAmountCents,
                settledAmountCents: 0n,
                installmentNumber: 1,
                totalInstallments: 1,
                isIntercompany: false,
                createdBy: actor.userId,
            });

            await tx
                .update(expenseReceipts)
                .set({
                    entryId,
                    reimbursementStatus: nextStatus,
                })
                .where(eq(expenseReceipts.id, rec.id));
        });

        const updated = await this.findRawOwnedById(actor, rec.id);
        return {
            entryId,
            receipt: serializeReceipt(
                updated.receipt,
                [updated.authorFirst, updated.authorLast]
                    .filter(Boolean)
                    .join(" ") || null,
                updated.costCenterName,
            ),
        };
    }
}

export { sanitizeSafeReceiptFilename };

function sanitizeSafeReceiptFilename(raw: string): string {
    return path.basename(raw).replace(/["\\\r\n]/g, "_").slice(0, 120) || "comprovante";
}
