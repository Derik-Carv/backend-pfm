import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import {
    FinanceDomainError,
    FinanceRepository,
} from "@/database/tables/finance/finance.repository";
import {
    MAX_IMPORT_FILE_BYTES,
    parseAndValidateImportCsv,
} from "@/lib/finance/csvImport";
import {
    buildImportTemplateXlsx,
    extractCsvFromXlsxBuffer,
    isXlsxBuffer,
} from "@/lib/finance/xlsxImport";
import { extractIdempotencyKey } from "@/lib/finance/idempotency";
import { extractRequestMeta, recordAuditLog } from "@/lib/lgpd/audit";
import {
    getTenantContext,
    handleFinanceError,
} from "./finance.controller";
import type { importCommitBodySchema } from "./finance.schemas";

const repo = new FinanceRepository();

function decodeCsvBuffer(buf: Buffer): string {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
        return new TextDecoder("latin1").decode(buf);
    }
}

export async function downloadImportTemplateController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        const [categories, costCenters] = await Promise.all([
            repo.listCategories(
                tenant.activeCompanyId,
                [tenant.activeCompanyId],
                tenant.accountType,
            ),
            repo.listCostCenters([tenant.activeCompanyId]),
        ]);

        const xlsxBuffer = buildImportTemplateXlsx({
            categories: categories
                .filter((c) => c.active)
                .map((c) => ({ id: c.id, code: c.code, name: c.name, kind: c.kind })),
            costCenters: costCenters
                .filter((cc) => cc.active)
                .map((cc) => ({ id: cc.id, code: cc.code, name: cc.name })),
            accountType: tenant.accountType,
        });

        return reply
            .status(200)
            .header(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
            .header(
                "Content-Disposition",
                'attachment; filename="modelo-importacao-financeiro-pfm.xlsx"',
            )
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "private, no-store")
            .send(xlsxBuffer);
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function previewImportEntriesController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);

        let fileBuffer: Buffer | null = null;
        let originalFilename = "planilha.csv";
        let defaultCategoryId: string | null = null;
        let defaultDueDate: string | null = null;
        let defaultCostCenterId: string | null = null;

        for await (const part of request.parts()) {
            if (part.type === "file") {
                if (part.fieldname !== "file" || fileBuffer) {
                    await part.toBuffer();
                    continue;
                }
                const buf = await part.toBuffer();
                if (buf.length > MAX_IMPORT_FILE_BYTES) {
                    throw new FinanceDomainError(
                        400,
                        "CSV_TOO_LARGE",
                        "O arquivo da planilha deve ter no máximo 2 MB.",
                    );
                }
                if (buf.length === 0) {
                    throw new FinanceDomainError(
                        400,
                        "CSV_EMPTY",
                        "O arquivo enviado está vazio.",
                    );
                }
                fileBuffer = buf;
                originalFilename = (part.filename || "planilha.csv").slice(0, 180);
            } else {
                const rawVal = typeof part.value === "string" ? part.value.trim() : "";
                if (part.fieldname === "defaultCategoryId") {
                    defaultCategoryId = rawVal || null;
                } else if (part.fieldname === "defaultDueDate") {
                    defaultDueDate = rawVal || null;
                } else if (part.fieldname === "defaultCostCenterId") {
                    defaultCostCenterId = rawVal || null;
                }
            }
        }

        if (!fileBuffer) {
            throw new FinanceDomainError(
                400,
                "CSV_FILE_REQUIRED",
                "Selecione um arquivo .xlsx ou .csv para pré-visualizar a importação.",
            );
        }

        let csvText: string;
        if (isXlsxBuffer(fileBuffer)) {
            try {
                csvText = extractCsvFromXlsxBuffer(fileBuffer);
            } catch (err) {
                throw new FinanceDomainError(
                    400,
                    "INVALID_SPREADSHEET_FILE",
                    err instanceof Error
                        ? err.message
                        : "Planilha Excel (.xlsx) inválida ou corrompida.",
                );
            }
        } else {
            // Reject obvious non-spreadsheet binary files (NUL bytes or %PDF-) before parsing text
            if (fileBuffer.includes(0) || fileBuffer.subarray(0, 5).toString("latin1") === "%PDF-") {
                throw new FinanceDomainError(
                    400,
                    "INVALID_SPREADSHEET_FILE",
                    "Arquivo inválido. Envie uma planilha Excel (.xlsx) ou CSV (.csv).",
                );
            }
            csvText = decodeCsvBuffer(fileBuffer);
        }

        const [categories, costCenters] = await Promise.all([
            repo.listCategories(
                tenant.activeCompanyId,
                [tenant.activeCompanyId],
                tenant.accountType,
            ),
            repo.listCostCenters([tenant.activeCompanyId]),
        ]);

        const preview = parseAndValidateImportCsv({
            csvText,
            fileName: originalFilename,
            categories: categories
                .filter((c) => c.active)
                .map((c) => ({ id: c.id, code: c.code, name: c.name, kind: c.kind })),
            costCenters: costCenters
                .filter((cc) => cc.active)
                .map((cc) => ({ id: cc.id, code: cc.code, name: cc.name })),
            defaultCategoryId,
            defaultDueDate,
            defaultCostCenterId,
        });

        return reply.status(200).send({
            message:
                preview.headerErrors.length > 0
                    ? "Verifique o padrão da planilha antes de continuar."
                    : "Pré-visualização gerada com sucesso.",
            ...preview,
        });
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}

export async function commitImportEntriesController(
    request: FastifyRequest<{ Body: z.infer<typeof importCommitBodySchema> }>,
    reply: FastifyReply,
) {
    try {
        const tenant = getTenantContext(request);
        let idempotencyKey: string;
        try {
            idempotencyKey = extractIdempotencyKey(
                request.headers["idempotency-key"],
            );
        } catch (err) {
            throw new FinanceDomainError(
                400,
                "INVALID_IDEMPOTENCY_KEY",
                err instanceof Error ? err.message : "Idempotency-Key inválida.",
            );
        }

        const result = await repo.importEntriesBatch({
            companyId: tenant.activeCompanyId,
            accountType: tenant.accountType,
            userId: tenant.userId,
            idempotencyKey,
            endpoint: "POST /finance/entries-import/commit",
            rawPayloadForHash: request.body,
            items: request.body.entries,
        });

        if (!result.replayed) {
            const meta = extractRequestMeta(request);
            await recordAuditLog({
                actorId: tenant.userId,
                actorRole: request.user?.role ?? null,
                companyId: tenant.activeCompanyId,
                action: "finance_entries_imported",
                targetTable: "financial_entries",
                statusCode: 201,
                ipAddress: meta.ipAddress,
                userAgent: meta.userAgent,
                metadata: {
                    sourceFormat: request.body.sourceFormat,
                    fileName: request.body.fileName,
                    importedCount: result.payload.importedCount,
                    totalAmountCents: result.payload.totalAmountCents,
                },
            });
        }

        return reply.status(result.statusCode).send(result.payload);
    } catch (err) {
        return handleFinanceError(err, request, reply);
    }
}
