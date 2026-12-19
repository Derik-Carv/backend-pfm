import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { resolveSafeArchivePath, verifyRealArchivePath } from "@/lib/archivePath";
import { validateAttachmentBuffer } from "@/lib/fileMagic";
import { buildCsv } from "@/lib/finance/csv";
import { centsToSafeNumber } from "@/lib/finance/money";
import { extractRequestMeta, recordAuditLog } from "@/lib/lgpd/audit";
import { buildZipBuffer } from "@/lib/zipBuilder";
import {
    ReceiptDomainError,
    ReceiptsRepository,
    sanitizeSafeReceiptFilename,
    type ReceiptActorContext,
} from "./receipts.repository";
import {
    createReceiptBodySchema,
    exportReceiptsQuerySchema,
    listReceiptsQuerySchema,
    receiptFileQuerySchema,
    receiptParamsSchema,
    receiptToPayableBodySchema,
    updateReceiptBodySchema,
} from "./receipts.schemas";

const repo = new ReceiptsRepository();

const CATEGORY_LABELS: Record<string, string> = {
    fuel: "Combustível",
    meals: "Refeições",
    transport: "Transporte / Pedágio",
    lodging: "Hospedagem",
    supplies: "Materiais",
    maintenance: "Manutenção",
    other: "Outros",
};

const STATUS_LABELS: Record<string, string> = {
    none: "Avulso",
    pending: "Pendente de prestação",
    accounted: "Prestado / Lançado",
    reimbursed: "Reembolsado",
};

function getActor(request: FastifyRequest): ReceiptActorContext {
    if (!request.tenant?.activeCompanyId || !request.user?.id) {
        throw new ReceiptDomainError(
            403,
            "TENANT_CONTEXT_MISSING",
            "Contexto de empresa não resolvido.",
        );
    }
    return {
        activeCompanyId: request.tenant.activeCompanyId,
        accessibleCompanyIds: request.tenant.accessibleCompanyIds,
        userId: request.user.id,
        role: request.user.role,
    };
}

function handleError(
    error: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
) {
    if (error instanceof ReceiptDomainError) {
        return reply.status(error.statusCode).send({
            message: error.message,
            error: error.code,
            statusCode: error.statusCode,
        });
    }
    if (error instanceof ZodError) {
        return reply.status(400).send({
            message: error.issues[0]?.message || "Dados inválidos.",
            issues: error.issues,
        });
    }
    if (error instanceof Error) {
        if (error.message === "EMPTY_FILE") {
            return reply.status(400).send({ message: "O arquivo enviado está vazio." });
        }
        if (error.message === "FILE_TOO_LARGE") {
            return reply.status(413).send({
                message: "Arquivo excede o tamanho máximo (5 MB imagem / 10 MB PDF).",
            });
        }
        if (error.message === "INVALID_FILE_TYPE") {
            return reply.status(400).send({
                message: "Formato não suportado. Envie PDF, JPEG, PNG ou WEBP válido.",
            });
        }
    }
    request.log.error({ err: error }, "Unexpected error in receipts module");
    return reply.status(500).send({ message: "Internal server error" });
}

function formatBrlPlain(cents: number | bigint): string {
    const val = (typeof cents === "bigint" ? centsToSafeNumber(cents) : cents) / 100;
    return val.toFixed(2).replace(".", ",");
}

export async function listReceiptsController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const query = listReceiptsQuerySchema.parse(request.query);
        const result = await repo.listReceipts(actor, query);
        return reply.status(200).send({
            message: "Comprovantes carregados com sucesso.",
            ...result,
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function createReceiptController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        let rawPayload: unknown;
        let attachment:
            | {
                  buffer: Buffer;
                  extension: "pdf" | "jpg" | "png" | "webp";
                  mimeType: string;
                  originalName: string;
                  sizeBytes: number;
              }
            | undefined;

        if (request.isMultipart()) {
            let receiptJson: string | undefined;
            for await (const part of request.parts()) {
                if (part.type === "file" && part.fieldname === "file") {
                    if (attachment) {
                        throw new ReceiptDomainError(
                            400,
                            "MULTIPLE_FILES_NOT_ALLOWED",
                            "Envie apenas um arquivo por comprovante.",
                        );
                    }
                    const buffer = await part.toBuffer();
                    if (part.file.truncated) {
                        throw new Error("FILE_TOO_LARGE");
                    }
                    if (buffer.length > 0) {
                        const validated = validateAttachmentBuffer(buffer, {
                            allowImages: true,
                        });
                        attachment = {
                            buffer,
                            extension: validated.extension,
                            mimeType: validated.mimeType,
                            originalName: sanitizeSafeReceiptFilename(
                                part.filename || `comprovante.${validated.extension}`,
                            ),
                            sizeBytes: validated.sizeBytes,
                        };
                    }
                } else if (part.type === "field" && part.fieldname === "receipt") {
                    if (typeof part.value === "string") {
                        receiptJson = part.value;
                    }
                }
            }
            if (!receiptJson) {
                throw new ReceiptDomainError(
                    400,
                    "RECEIPT_DATA_REQUIRED",
                    "Dados do comprovante são obrigatórios.",
                );
            }
            try {
                rawPayload = JSON.parse(receiptJson);
            } catch {
                throw new ReceiptDomainError(
                    400,
                    "INVALID_RECEIPT_JSON",
                    "JSON do comprovante inválido.",
                );
            }
        } else {
            rawPayload = request.body;
        }

        const data = createReceiptBodySchema.parse(rawPayload);
        const created = await repo.createReceipt(actor, data, attachment);

        void recordAuditLog({
            companyId: created.companyId,
            actorId: actor.userId,
            actorRole: actor.role,
            action: "receipt.created",
            targetTable: "expense_receipts",
            targetId: created.id,
            metadata: {
                category: created.category,
                hasFile: created.hasFile,
            },
            ...extractRequestMeta(request),
        });

        return reply.status(201).send({
            message: "Comprovante registrado com sucesso.",
            receipt: created,
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function updateReceiptController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const { id } = receiptParamsSchema.parse(request.params);
        const data = updateReceiptBodySchema.parse(request.body);
        const updated = await repo.updateReceipt(actor, id, data);

        void recordAuditLog({
            companyId: updated.companyId,
            actorId: actor.userId,
            actorRole: actor.role,
            action: "receipt.updated",
            targetTable: "expense_receipts",
            targetId: updated.id,
            metadata: { reimbursementStatus: updated.reimbursementStatus },
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Comprovante atualizado com sucesso.",
            receipt: updated,
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function replaceReceiptFileController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const { id } = receiptParamsSchema.parse(request.params);

        let attachment:
            | {
                  buffer: Buffer;
                  extension: "pdf" | "jpg" | "png" | "webp";
                  mimeType: string;
                  originalName: string;
                  sizeBytes: number;
              }
            | undefined;

        for await (const part of request.parts()) {
            if (part.type === "file" && part.fieldname === "file") {
                if (attachment) {
                    throw new ReceiptDomainError(
                        400,
                        "MULTIPLE_FILES_NOT_ALLOWED",
                        "Envie apenas um arquivo por comprovante.",
                    );
                }
                const buffer = await part.toBuffer();
                if (part.file.truncated) {
                    throw new Error("FILE_TOO_LARGE");
                }
                const validated = validateAttachmentBuffer(buffer, {
                    allowImages: true,
                });
                attachment = {
                    buffer,
                    extension: validated.extension,
                    mimeType: validated.mimeType,
                    originalName: sanitizeSafeReceiptFilename(
                        part.filename || `comprovante.${validated.extension}`,
                    ),
                    sizeBytes: validated.sizeBytes,
                };
            }
        }

        if (!attachment) {
            throw new ReceiptDomainError(
                400,
                "FILE_REQUIRED",
                "Selecione um arquivo PDF ou imagem válido.",
            );
        }

        const updated = await repo.replaceReceiptFile(actor, id, attachment);
        return reply.status(200).send({
            message: "Arquivo do comprovante atualizado com sucesso.",
            receipt: updated,
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function getReceiptFileController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const { id } = receiptParamsSchema.parse(request.params);
        const { download } = receiptFileQuerySchema.parse(request.query);
        const row = await repo.findRawOwnedById(actor, id);

        if (!row.receipt.filePath) {
            return reply
                .status(404)
                .send({ message: "Comprovante não possui arquivo anexado." });
        }

        const candidate = resolveSafeArchivePath(row.receipt.filePath);
        const realPath = await verifyRealArchivePath(candidate);
        const stat = await fs.stat(realPath);
        if (!stat.isFile()) {
            return reply.status(404).send({ message: "Arquivo não encontrado." });
        }

        const fileName = sanitizeSafeReceiptFilename(
            row.receipt.fileOriginalName || path.basename(realPath),
        );

        reply.header("Content-Type", row.receipt.mimeType || "application/octet-stream");
        reply.header("Content-Length", String(stat.size));
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header(
            "Content-Disposition",
            `${download ? "attachment" : "inline"}; filename="${fileName}"`,
        );
        reply.header("Cache-Control", "private, no-store");
        return reply.send(createReadStream(realPath));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return reply.status(404).send({ message: "Arquivo não encontrado." });
        }
        return handleError(error, request, reply);
    }
}

export async function deleteReceiptController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const { id } = receiptParamsSchema.parse(request.params);
        await repo.deactivateReceipt(actor, id);

        void recordAuditLog({
            companyId: actor.activeCompanyId,
            actorId: actor.userId,
            actorRole: actor.role,
            action: "receipt.deleted",
            targetTable: "expense_receipts",
            targetId: id,
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Comprovante removido com sucesso.",
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function convertReceiptToPayableController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const { id } = receiptParamsSchema.parse(request.params);
        const data = receiptToPayableBodySchema.parse(request.body);
        const result = await repo.convertReceiptToPayable(actor, id, data);

        void recordAuditLog({
            companyId: result.receipt.companyId,
            actorId: actor.userId,
            actorRole: actor.role,
            action: "receipt.converted_to_payable",
            targetTable: "expense_receipts",
            targetId: id,
            metadata: { entryId: result.entryId },
            ...extractRequestMeta(request),
        });

        return reply.status(201).send({
            message: "Despesa lançada no Contas a Pagar com sucesso.",
            ...result,
        });
    } catch (error) {
        return handleError(error, request, reply);
    }
}

export async function exportReceiptsController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const actor = getActor(request);
        const query = exportReceiptsQuerySchema.parse(request.query);
        const rows = await repo.listAllForExport(actor, query);

        const headers = [
            "Data",
            "Título",
            "Categoria",
            "Estabelecimento",
            "Centro de Custo",
            "Valor (R$)",
            "Status Prestação",
            "Responsável",
            "Anexo",
            "Observações",
        ];

        const csvRows = rows.map(({ receipt, authorFirst, authorLast, costCenterName }) => [
            receipt.expenseDate,
            receipt.title,
            CATEGORY_LABELS[receipt.category] ?? receipt.category,
            receipt.merchantName ?? "",
            costCenterName ?? "",
            formatBrlPlain(receipt.amountCents),
            STATUS_LABELS[receipt.reimbursementStatus] ?? receipt.reimbursementStatus,
            [authorFirst, authorLast].filter(Boolean).join(" "),
            receipt.filePath ? receipt.fileOriginalName || path.basename(receipt.filePath) : "Sem anexo",
            receipt.notes ?? "",
        ]);

        const csvContent = buildCsv(headers, csvRows);

        if (query.format === "csv") {
            return reply
                .status(200)
                .header("Content-Type", "text/csv; charset=utf-8")
                .header(
                    "Content-Disposition",
                    'attachment; filename="prestacao-contas-comprovantes.csv"',
                )
                .header("Cache-Control", "private, no-store")
                .header("X-Content-Type-Options", "nosniff")
                .send(csvContent);
        }

        const MAX_ZIP_FILES = 100;
        const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;
        const csvBuffer = Buffer.from(csvContent, "utf8");
        let totalZipBytes = csvBuffer.length;
        let attachedCount = 0;

        const zipEntries: Array<{ name: string; data: Buffer }> = [
            {
                name: "resumo-comprovantes.csv",
                data: csvBuffer,
            },
        ];

        for (let idx = 0; idx < rows.length; idx += 1) {
            const { receipt } = rows[idx];
            if (!receipt.filePath) continue;
            if (attachedCount >= MAX_ZIP_FILES) {
                return reply.status(413).send({
                    message: `O pacote ZIP excede o limite de ${MAX_ZIP_FILES} anexos por exportação. Filtre um período menor.`,
                });
            }
            try {
                const candidate = resolveSafeArchivePath(receipt.filePath);
                const realPath = await verifyRealArchivePath(candidate);
                const stat = await fs.stat(realPath);
                if (totalZipBytes + stat.size > MAX_ZIP_TOTAL_BYTES) {
                    return reply.status(413).send({
                        message: "O pacote ZIP excede o limite de 50 MB por exportação. Filtre um período menor.",
                    });
                }
                const fileData = await fs.readFile(realPath);
                totalZipBytes += fileData.length;
                attachedCount += 1;
                const ext = path.extname(realPath) || ".bin";
                const baseSlug =
                    receipt.title
                        .replace(/[^\w-]+/g, "_")
                        .replace(/^_+|_+$/g, "")
                        .slice(0, 40) || "anexo";
                zipEntries.push({
                    name: `anexos/${receipt.expenseDate}_${String(idx + 1).padStart(2, "0")}_${baseSlug}${ext}`,
                    data: fileData,
                });
            } catch {
                // Skip missing/unreadable archive files cleanly
            }
        }

        const zipBuffer = buildZipBuffer(zipEntries);

        return reply
            .status(200)
            .header("Content-Type", "application/zip")
            .header(
                "Content-Disposition",
                'attachment; filename="prestacao-contas-pacote.zip"',
            )
            .header("Cache-Control", "private, no-store")
            .header("X-Content-Type-Options", "nosniff")
            .send(zipBuffer);
    } catch (error) {
        return handleError(error, request, reply);
    }
}
