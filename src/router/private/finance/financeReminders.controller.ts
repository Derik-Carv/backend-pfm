import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/database/index";
import { financialEntries } from "@/database/schema/schema";
import { FinanceDomainError } from "@/database/tables/finance/finance.repository";
import {
    buildSafeTenantArchivePath,
    resolveSafeArchivePath,
    verifyRealArchivePath,
} from "@/lib/archivePath";
import { validateAttachmentBuffer } from "@/lib/fileMagic";
import {
    listEntryReminders,
    sendSingleEntryReminder,
} from "@/lib/finance/billingReminders";
import { extractRequestMeta, recordAuditLog } from "@/lib/lgpd/audit";
import {
    getTenantContext,
    handleFinanceError,
} from "./finance.controller";
import {
    idParamsSchema,
    sendReminderNowBodySchema,
    updateEntryReminderBodySchema,
} from "./finance.schemas";
import { FinanceUseCase } from "./finance.usecase";

const usecase = new FinanceUseCase();

function sanitizePdfDownloadName(rawName: string | null | undefined, id: string): string {
    const cleaned = (rawName || `boleto-${id}.pdf`)
        .normalize("NFKD")
        .replace(/[^\w.-]+/g, "_")
        .replace(/^_+|_+$/g, "");
    const finalName = cleaned || `boleto-${id}.pdf`;
    return finalName.toLowerCase().endsWith(".pdf") ? finalName : `${finalName}.pdf`;
}

async function loadScopedEntry(id: string, companyIds: string[]) {
    const [entry] = await db
        .select()
        .from(financialEntries)
        .where(
            and(
                eq(financialEntries.id, id),
                inArray(financialEntries.companyId, companyIds),
            ),
        )
        .limit(1);

    if (!entry) {
        throw new FinanceDomainError(
            404,
            "ENTRY_NOT_FOUND",
            "Título financeiro não encontrado.",
        );
    }

    return entry;
}

function mapReminderError(err: unknown): never {
    if (err instanceof FinanceDomainError) {
        throw err;
    }
    if (err instanceof Error) {
        switch (err.message) {
            case "ENTRY_NOT_FOUND":
                throw new FinanceDomainError(
                    404,
                    "ENTRY_NOT_FOUND",
                    "Título financeiro não encontrado.",
                );
            case "REMINDER_ONLY_RECEIVABLE":
                throw new FinanceDomainError(
                    400,
                    "REMINDER_ONLY_RECEIVABLE",
                    "Cobrança automática é permitida apenas para títulos a receber.",
                );
            case "REMINDER_ENTRY_CLOSED":
                throw new FinanceDomainError(
                    400,
                    "REMINDER_ENTRY_CLOSED",
                    "Título já quitado ou cancelado não aceita cobrança.",
                );
            case "PERSONAL_REMINDER_NOT_SUPPORTED":
                throw new FinanceDomainError(
                    400,
                    "PERSONAL_REMINDER_NOT_SUPPORTED",
                    "Cobrança automática não disponível em conta pessoal.",
                );
            case "REMINDER_EMAIL_REQUIRED":
                throw new FinanceDomainError(
                    400,
                    "REMINDER_EMAIL_REQUIRED",
                    "Informe um e-mail de cobrança no título ou no cadastro do cliente.",
                );
            case "EMAIL_SEND_FAILED":
                throw new FinanceDomainError(
                    502,
                    "EMAIL_SEND_FAILED",
                    "Falha ao enviar o e-mail de cobrança pelo servidor SMTP.",
                );
            case "BOLETO_FILE_MISSING":
                throw new FinanceDomainError(
                    404,
                    "BOLETO_FILE_MISSING",
                    "Arquivo PDF do boleto não encontrado no servidor.",
                );
            default:
                break;
        }
    }
    throw err;
}

export async function uploadEntryBoletoController(
    request: FastifyRequest<{ Params: z.infer<typeof idParamsSchema> }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        const entry = await loadScopedEntry(
            request.params.id,
            tenant.accessibleCompanyIds,
        );

        let fileBuffer: Buffer | null = null;
        let originalFilename: string | null = null;
        let digitableLineProvided = false;
        let digitableLineValue: string | null = null;

        const parts = request.parts();
        for await (const part of parts) {
            if (part.type === "file") {
                if (fileBuffer) {
                    await part.toBuffer();
                    continue;
                }
                const buf = await part.toBuffer();
                if (buf.length > 0) {
                    fileBuffer = buf;
                    originalFilename = part.filename || `boleto-${entry.id}.pdf`;
                }
            } else if (part.fieldname === "digitableLine") {
                digitableLineProvided = true;
                const raw = typeof part.value === "string" ? part.value.trim() : "";
                if (raw.length > 80) {
                    throw new FinanceDomainError(
                        400,
                        "INVALID_DIGITABLE_LINE",
                        "Linha digitável deve ter no máximo 80 caracteres.",
                    );
                }
                digitableLineValue = raw || null;
            }
        }

        if (!fileBuffer && !digitableLineProvided) {
            throw new FinanceDomainError(
                400,
                "BOLETO_PAYLOAD_REQUIRED",
                "Envie o PDF do boleto e/ou informe a linha digitável.",
            );
        }

        let nextBoletoPath = entry.boletoPath;
        let nextOriginalName = entry.boletoOriginalName;

        if (fileBuffer) {
            try {
                validateAttachmentBuffer(fileBuffer, { allowImages: false });
            } catch (err) {
                throw new FinanceDomainError(
                    400,
                    "INVALID_BOLETO_PDF",
                    err instanceof Error
                        ? err.message
                        : "O boleto deve ser um arquivo PDF válido (máx. 10 MB).",
                );
            }

            const { absoluteDir, absolutePath, relativePath } =
                buildSafeTenantArchivePath(
                    entry.companyId,
                    "boletos",
                    entry.id,
                    "pdf",
                );
            await fs.mkdir(absoluteDir, { recursive: true });
            await fs.writeFile(absolutePath, fileBuffer);

            if (entry.boletoPath && entry.boletoPath !== relativePath) {
                try {
                    const prevAbs = await verifyRealArchivePath(
                        resolveSafeArchivePath(entry.boletoPath),
                    );
                    await fs.unlink(prevAbs);
                } catch {
                    // Arquivo anterior já ausente ou fora do escopo válido.
                }
            }

            nextBoletoPath = relativePath;
            nextOriginalName = originalFilename;
        }

        await db
            .update(financialEntries)
            .set({
                boletoPath: nextBoletoPath,
                boletoOriginalName: nextOriginalName,
                boletoDigitableLine: digitableLineProvided
                    ? digitableLineValue
                    : entry.boletoDigitableLine,
                updatedAt: new Date(),
            })
            .where(eq(financialEntries.id, entry.id));

        const reqMeta = extractRequestMeta(request);
        await recordAuditLog({
            companyId: entry.companyId,
            actorId: tenant.userId,
            actorRole: request.user?.role ?? null,
            action: "finance.boleto.attached",
            targetTable: "financial_entries",
            targetId: entry.id,
            metadata: {
                hasPdf: Boolean(nextBoletoPath),
                hasDigitableLine: Boolean(
                    digitableLineProvided
                        ? digitableLineValue
                        : entry.boletoDigitableLine,
                ),
            },
            ipAddress: reqMeta.ipAddress,
            userAgent: reqMeta.userAgent,
        });

        const updated = await usecase.getEntryById(tenant, entry.id);
        return reply.status(200).send({
            ...updated,
            message: "Boleto atualizado com sucesso",
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function getEntryBoletoController(
    request: FastifyRequest<{
        Params: z.infer<typeof idParamsSchema>;
        Querystring: { download?: string };
    }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        const entry = await loadScopedEntry(
            request.params.id,
            tenant.accessibleCompanyIds,
        );

        if (!entry.boletoPath) {
            throw new FinanceDomainError(
                404,
                "BOLETO_NOT_FOUND",
                "Nenhum boleto PDF anexado a este título.",
            );
        }

        let absPath: string;
        try {
            absPath = await verifyRealArchivePath(
                resolveSafeArchivePath(entry.boletoPath),
            );
            const stat = await fs.stat(absPath);
            if (!stat.isFile()) {
                throw new Error("ENOENT");
            }
        } catch (fileErr) {
            if (
                fileErr instanceof Error &&
                (("code" in fileErr && fileErr.code === "ENOENT") ||
                    fileErr.message === "ENOENT")
            ) {
                throw new FinanceDomainError(
                    404,
                    "BOLETO_FILE_MISSING",
                    "Arquivo PDF do boleto não encontrado no servidor.",
                );
            }
            throw fileErr;
        }
        const safeName = sanitizePdfDownloadName(entry.boletoOriginalName, entry.id);
        const disposition =
            request.query?.download === "true" ? "attachment" : "inline";

        reply
            .header("Content-Type", "application/pdf")
            .header("Cache-Control", "private, no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Disposition", `${disposition}; filename="${safeName}"`);

        return reply.send(createReadStream(absPath));
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function deleteEntryBoletoController(
    request: FastifyRequest<{ Params: z.infer<typeof idParamsSchema> }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        const entry = await loadScopedEntry(
            request.params.id,
            tenant.accessibleCompanyIds,
        );

        if (entry.boletoPath) {
            try {
                const absPath = await verifyRealArchivePath(
                    resolveSafeArchivePath(entry.boletoPath),
                );
                await fs.unlink(absPath);
            } catch {
                // Ignora arquivo já ausente no disco.
            }
        }

        await db
            .update(financialEntries)
            .set({
                boletoPath: null,
                boletoOriginalName: null,
                boletoDigitableLine: null,
                updatedAt: new Date(),
            })
            .where(eq(financialEntries.id, entry.id));

        const updated = await usecase.getEntryById(tenant, entry.id);
        return reply.status(200).send({
            ...updated,
            message: "Boleto removido com sucesso",
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function updateEntryReminderController(
    request: FastifyRequest<{
        Params: z.infer<typeof idParamsSchema>;
        Body: z.infer<typeof updateEntryReminderBodySchema>;
    }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        if (tenant.accountType === "personal") {
            throw new FinanceDomainError(
                400,
                "PERSONAL_REMINDER_NOT_SUPPORTED",
                "Cobrança automática não disponível em conta pessoal.",
            );
        }

        const entry = await loadScopedEntry(
            request.params.id,
            tenant.accessibleCompanyIds,
        );

        if (entry.entryType !== "receivable") {
            throw new FinanceDomainError(
                400,
                "REMINDER_ONLY_RECEIVABLE",
                "Cobrança automática é permitida apenas para títulos a receber.",
            );
        }

        if (!["pending", "partially_paid", "overdue"].includes(entry.status)) {
            throw new FinanceDomainError(
                400,
                "REMINDER_ENTRY_CLOSED",
                "Título já quitado ou cancelado não aceita cobrança.",
            );
        }

        const body = request.body;
        const postDueDays =
            body.postDueDays !== undefined
                ? [...new Set(body.postDueDays)].sort((a, b) => a - b)
                : entry.reminderPostDueDays;

        const nextPausedAt =
            body.paused === true
                ? new Date()
                : body.paused === false
                    ? null
                    : entry.reminderPausedAt;

        const nextEmail =
            body.reminderEmail !== undefined
                ? body.reminderEmail?.trim() || null
                : entry.reminderEmail;

        const nextEnabled =
            body.autoReminderEnabled !== undefined
                ? body.autoReminderEnabled
                : entry.autoReminderEnabled;

        await db
            .update(financialEntries)
            .set({
                autoReminderEnabled: nextEnabled,
                reminderEmail: nextEmail,
                reminderPausedAt: nextPausedAt,
                reminderPostDueDays: postDueDays,
                updatedAt: new Date(),
            })
            .where(eq(financialEntries.id, entry.id));

        const reqMeta = extractRequestMeta(request);
        await recordAuditLog({
            companyId: entry.companyId,
            actorId: tenant.userId,
            actorRole: request.user?.role ?? null,
            action: "finance.reminder.updated",
            targetTable: "financial_entries",
            targetId: entry.id,
            metadata: {
                autoReminderEnabled: nextEnabled,
                paused: nextPausedAt !== null,
                postDueDays,
            },
            ipAddress: reqMeta.ipAddress,
            userAgent: reqMeta.userAgent,
        });

        const updated = await usecase.getEntryById(tenant, entry.id);
        return reply.status(200).send({
            ...updated,
            message: "Configuração de cobrança automática salva com sucesso",
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function listEntryRemindersController(
    request: FastifyRequest<{ Params: z.infer<typeof idParamsSchema> }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        const result = await listEntryReminders(
            request.params.id,
            tenant.accessibleCompanyIds,
        );
        if (!result) {
            throw new FinanceDomainError(
                404,
                "ENTRY_NOT_FOUND",
                "Título financeiro não encontrado.",
            );
        }

        return reply.status(200).send({
            message: "Histórico de cobranças recuperado com sucesso",
            autoReminderEnabled: result.entry.autoReminderEnabled,
            reminderEmail: result.entry.reminderEmail ?? null,
            reminderPausedAt: result.entry.reminderPausedAt
                ? result.entry.reminderPausedAt.toISOString()
                : null,
            reminderPostDueDays: result.entry.reminderPostDueDays,
            nextStage: result.nextStage,
            daysUntilNext: result.daysUntilNext,
            logs: result.logs,
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function sendEntryReminderNowController(
    request: FastifyRequest<{
        Params: z.infer<typeof idParamsSchema>;
        Body: z.infer<typeof sendReminderNowBodySchema>;
    }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        if (tenant.accountType === "personal") {
            throw new FinanceDomainError(
                400,
                "PERSONAL_REMINDER_NOT_SUPPORTED",
                "Cobrança automática não disponível em conta pessoal.",
            );
        }

        const entry = await loadScopedEntry(
            request.params.id,
            tenant.accessibleCompanyIds,
        );

        const outcome = await sendSingleEntryReminder(entry.id, entry.companyId, {
            stage: request.body.stage,
            force: request.body.force ?? true,
            actorId: tenant.userId,
            actorRole: request.user?.role ?? null,
        }).catch(mapReminderError);

        if (outcome.skipped) {
            return reply.status(200).send({
                message: "Lembrete já havia sido enviado nesta etapa",
                stage: outcome.stage,
                skipped: true,
            });
        }

        return reply.status(200).send({
            message: "Lembrete de cobrança enviado com sucesso",
            stage: outcome.stage,
            skipped: false,
            transportUsed: outcome.log.transportUsed as
                | "company_smtp"
                | "platform_smtp",
            recipientMasked: outcome.log.recipientMasked,
            messageId: outcome.log.messageId,
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}
