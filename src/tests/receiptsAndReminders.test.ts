import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "@/app";
import { loggerConfig } from "@/config/logger";
import { db } from "@/database/index";
import {
    auditLogs,
    billingReminderLogs,
    clients,
    companies,
    costCenters,
    expenseReceipts,
    financialAccounts,
    financialCategories,
    financialEntries,
    financialIdempotencyKeys,
    financialSettlements,
    roles,
    userCompanies,
    users,
} from "@/database/schema/schema";
import { ARCHIVE_ROOT } from "@/lib/archivePath";
import { maskEmailForAudit, validateAttachmentBuffer } from "@/lib/fileMagic";
import {
    computeNextReminderStageInfo,
    getBrazilTodayIso,
    markOverdueFinancialEntries,
    resolveReminderStage,
    runDailyBillingRemindersJob,
} from "@/lib/finance/billingReminders";
import { buildBillingReminderEmailContent } from "@/lib/nodemailer/nodemailer";
import { hashPassword } from "@/lib/hash";
import { buildZipBuffer } from "@/lib/zipBuilder";
import { eq, inArray, or } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "ascii");
const MINIMAL_JPEG = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
    0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const MINIMAL_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const MINIMAL_WEBP = Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00", "ascii");

function makeValidCnpj(seed12: string): string {
    const base = seed12.replace(/\D/g, "").slice(0, 12).padEnd(12, "2");
    const calc = (digits: string, weights: number[]) => {
        const sum = weights.reduce(
            (acc, weight, idx) => acc + Number(digits[idx]) * weight,
            0,
        );
        const rem = sum % 11;
        return rem < 2 ? 0 : 11 - rem;
    };
    const d1 = calc(base, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const withD1 = `${base}${d1}`;
    const d2 = calc(withD1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return `${withD1}${d2}`;
}

function buildMultipartForm(
    fields: Record<string, string>,
    filePart?: { fieldName: string; filename: string; contentType: string; data: Buffer },
): { contentType: string; payload: Buffer } {
    const boundary = `----pfmBoundary${Date.now()}${Math.random().toString(16).slice(2)}`;
    const chunks: Buffer[] = [];

    for (const [key, val] of Object.entries(fields)) {
        chunks.push(
            Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
                "utf8",
            ),
        );
    }

    if (filePart) {
        chunks.push(
            Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${filePart.fieldName}"; filename="${filePart.filename}"\r\nContent-Type: ${filePart.contentType}\r\n\r\n`,
                "utf8",
            ),
        );
        chunks.push(filePart.data);
        chunks.push(Buffer.from("\r\n", "utf8"));
    }

    chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

    return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        payload: Buffer.concat(chunks),
    };
}

describe("Etapa 1.5 & 2A — File Magic, Masking, ZIP & Billing Reminder Helpers", () => {
    it("validates PDF, JPEG, PNG, and WEBP by magic bytes and rejects invalid payloads", () => {
        expect(validateAttachmentBuffer(MINIMAL_PDF, { allowImages: false })).toEqual({
            mimeType: "application/pdf",
            extension: "pdf",
            sizeBytes: MINIMAL_PDF.length,
        });
        expect(validateAttachmentBuffer(MINIMAL_JPEG, { allowImages: true }).extension).toBe("jpg");
        expect(validateAttachmentBuffer(MINIMAL_PNG, { allowImages: true }).extension).toBe("png");
        expect(validateAttachmentBuffer(MINIMAL_WEBP, { allowImages: true }).extension).toBe("webp");

        expect(() => validateAttachmentBuffer(MINIMAL_JPEG, { allowImages: false })).toThrow(
            "INVALID_FILE_TYPE",
        );
        expect(() => validateAttachmentBuffer(Buffer.alloc(0), { allowImages: true })).toThrow(
            "EMPTY_FILE",
        );
        expect(() =>
            validateAttachmentBuffer(Buffer.from("<html>fake pdf</html>"), { allowImages: true }),
        ).toThrow("INVALID_FILE_TYPE");

        const oversizedImg = Buffer.concat([MINIMAL_JPEG, Buffer.alloc(6 * 1024 * 1024)]);
        expect(() => validateAttachmentBuffer(oversizedImg, { allowImages: true })).toThrow(
            "FILE_TOO_LARGE",
        );
    });

    it("masks e-mails for audit logs safely", () => {
        expect(maskEmailForAudit("Christian.soni@st1.net.br")).toBe("ch***@st1.net.br");
        expect(maskEmailForAudit("a@b.co")).toBe("a***@b.co");
        expect(maskEmailForAudit("invalid-email")).toBe("***");
    });

    it("builds valid in-memory PKZIP buffers with entries", () => {
        const zip = buildZipBuffer([
            { name: "comprovantes.csv", data: Buffer.from("id,valor\n1,10.00\n", "utf8") },
            { name: "anexos/nota.pdf", data: MINIMAL_PDF },
        ]);
        expect(zip.readUInt32LE(0)).toBe(0x04034b50);
        // EOCD record signature at the end of the archive
        const eocdOffset = zip.length - 22;
        expect(zip.readUInt32LE(eocdOffset)).toBe(0x06054b50);
        expect(zip.toString("utf8")).toContain("comprovantes.csv");
        expect(zip.toString("utf8")).toContain("anexos/nota.pdf");
    });

    it("resolves pre-due, due-day and post-due reminder stages and computes next stage", () => {
        const today = "2026-12-10";
        expect(resolveReminderStage("2026-12-30", today)).toBe("D-20");
        expect(resolveReminderStage("2026-12-20", today)).toBe("D-10");
        expect(resolveReminderStage("2026-12-15", today)).toBe("D-5");
        expect(resolveReminderStage("2026-12-13", today)).toBe("D-3");
        expect(resolveReminderStage("2026-12-12", today)).toBe("D-2");
        expect(resolveReminderStage("2026-12-11", today)).toBe("D-1");
        expect(resolveReminderStage("2026-12-10", today)).toBe("D0");
        expect(resolveReminderStage("2026-12-09", today)).toBe("D+1");
        expect(resolveReminderStage("2026-12-07", today)).toBe("D+3");
        expect(resolveReminderStage("2026-12-03", today)).toBe("D+7");
        expect(resolveReminderStage("2026-11-25", today)).toBe("D+15");
        expect(resolveReminderStage("2026-11-10", today)).toBe("D+30");

        // Non-trigger intervals
        expect(resolveReminderStage("2026-12-29", today)).toBeNull();
        expect(resolveReminderStage("2026-12-14", today)).toBeNull();
        expect(resolveReminderStage("2026-12-08", today)).toBeNull();

        const nextPreview = computeNextReminderStageInfo(
            {
                dueDate: "2026-12-15",
                status: "pending",
                autoReminderEnabled: true,
                reminderPausedAt: null,
                reminderPostDueDays: [1, 3, 7, 15, 30],
            },
            new Set(["D-5"]),
            today,
        );
        expect(nextPreview).toEqual({ nextStage: "D-3", daysUntilNext: 2 });

        const pausedPreview = computeNextReminderStageInfo(
            {
                dueDate: "2026-12-15",
                status: "pending",
                autoReminderEnabled: true,
                reminderPausedAt: new Date(),
                reminderPostDueDays: [1, 3, 7, 15, 30],
            },
            new Set(),
            today,
        );
        expect(pausedPreview).toEqual({ nextStage: null, daysUntilNext: null });
    });

    it("renders anti-phishing locked reminder copy with digitable line and PIX details", () => {
        const rendered = buildBillingReminderEmailContent({
            stage: "D-3",
            description: "Mensalidade Suporte TI",
            documentNumber: "FAT-042",
            dueDate: "2026-12-15",
            amountCents: 185000,
            clientName: "Empresa Cliente Ltda",
            destinationEmail: "financeiro@cliente.com.br",
            digitableLine: "23793.38128 60000.000003 00000.000402 1 99990000185000",
            boletoPath: "companies/abc/boletos/def.pdf",
            companySender: {
                registeredCompanyName: "Prestadora Exemplo Ltda",
                tradeName: "Prestadora Exemplo",
                cnpj: "11222333000181",
                email: "cobranca@prestadora.com.br",
                phone: "(11) 99999-0000",
            },
            pixInfo: {
                receiver: "Prestadora Exemplo Ltda",
                cnpj: "11222333000181",
                keyType: "cnpj",
                key: "11222333000181",
                bankName: "Banco Inter",
            },
        });

        expect(rendered.subject).toContain("3 dias");
        expect(rendered.subject).toContain("Mensalidade Suporte TI");
        expect(rendered.text).toContain("23793.38128 60000.000003 00000.000402 1 99990000185000");
        expect(rendered.text).toContain("Dados para Pagamento (PIX)");
        expect(rendered.text).toContain("Boleto em PDF: segue em anexo");
        expect(rendered.html).toContain("Aviso de segurança");

        const overdueRendered = buildBillingReminderEmailContent({
            stage: "D+7",
            description: "Mensalidade Suporte TI",
            dueDate: "2026-12-03",
            amountCents: 185000,
            clientName: "Empresa Cliente Ltda",
            destinationEmail: "financeiro@cliente.com.br",
        });
        expect(overdueRendered.subject).toContain("7 dias após o vencimento");
    });
});

describe("Etapa 1.5 & 2A — End-to-End API & Worker Integration", () => {
    const suffix = `${Date.now()}`;
    let companyId = "";
    let otherCompanyId = "";
    let adminUserId = "";
    let colab1UserId = "";
    let colab2UserId = "";
    let adminToken = "";
    let colab1Token = "";
    let colab2Token = "";
    let clientId = "";
    let costCenterId = "";
    let expenseCatId = "";
    let revenueCatId = "";

    beforeAll(async () => {
        await app.ready();
        const allDbRoles = await db.select().from(roles);
        const roleByName = new Map(allDbRoles.map((r) => [r.name, r.id]));

        const [comp] = await db
            .insert(companies)
            .values({
                registeredCompanyName: `ReceiptsTest ${suffix}`,
                tradeName: `ReceiptsTest ${suffix}`,
                cnpj: makeValidCnpj(`71${suffix.slice(-10)}`),
                email: "fin@receiptstest.local",
                active: true,
            })
            .returning();
        companyId = comp.id;

        const [otherComp] = await db
            .insert(companies)
            .values({
                registeredCompanyName: `ReceiptsOther ${suffix}`,
                tradeName: `ReceiptsOther ${suffix}`,
                cnpj: makeValidCnpj(`72${suffix.slice(-10)}`),
                active: true,
            })
            .returning();
        otherCompanyId = otherComp.id;

        let idx = 0;
        const makeUser = async (tag: string, roleName: string, compId: string) => {
            idx += 1;
            const roleId = roleByName.get(roleName);
            if (!roleId) throw new Error(`Missing role ${roleName}`);
            const id = uuidv7();
            const cpf = `${idx}${suffix.slice(-8)}${id.slice(-2)}`;
            const [u] = await db
                .insert(users)
                .values({
                    id,
                    name: tag,
                    surname: "Test",
                    username: `rectest.${tag}.${suffix}`,
                    email: `rectest.${tag}.${suffix}@example.test`,
                    emailVerified: true,
                    password:
                        tag === "adm"
                            ? await hashPassword("QaSmtpTest#2026!")
                            : "not-used-in-jwt-test",
                    roleId,
                    primaryCompanyId: compId,
                    cpf,
                    active: true,
                    passwordChangeRequired: false,
                    tokenVersion: 1,
                })
                .returning();
            await db.insert(userCompanies).values({
                userId: u.id,
                companyId: compId,
                isDefault: true,
            });
            const token = app.jwt.sign({
                id: u.id,
                role: roleName,
                cpf: u.cpf,
                tv: u.tokenVersion,
                acessNow: new Date().toISOString(),
            });
            return { user: u, token };
        };

        const adm = await makeUser("adm", "company_admin", companyId);
        adminUserId = adm.user.id;
        adminToken = adm.token;

        const c1 = await makeUser("c1", "colaborator", companyId);
        colab1UserId = c1.user.id;
        colab1Token = c1.token;

        const c2 = await makeUser("c2", "colaborator", companyId);
        colab2UserId = c2.user.id;
        colab2Token = c2.token;

        const [cli] = await db
            .insert(clients)
            .values({
                companyId,
                registeredCompanyName: `Cliente Cobranca ${suffix}`,
                tradeName: `Cliente Cobranca ${suffix}`,
                cnpj: makeValidCnpj(`73${suffix.slice(-10)}`),
                email: "cobranca.cliente@example.test",
            })
            .returning();
        clientId = cli.id;

        const [cc] = await db
            .insert(costCenters)
            .values({
                companyId,
                code: "CC-OPS",
                name: "Operações",
                active: true,
            })
            .returning();
        costCenterId = cc.id;

        const [expCat] = await db
            .insert(financialCategories)
            .values({
                companyId,
                code: "3.99",
                name: "Despesas Gerais Teste",
                kind: "operating_expense",
                active: true,
            })
            .returning();
        expenseCatId = expCat.id;

        const [revCat] = await db
            .insert(financialCategories)
            .values({
                companyId,
                code: "1.99",
                name: "Receitas Serviços Teste",
                kind: "revenue",
                active: true,
            })
            .returning();
        revenueCatId = revCat.id;
    });

    afterAll(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const companyIds = [companyId, otherCompanyId].filter(Boolean);
        const userIds = [adminUserId, colab1UserId, colab2UserId].filter(Boolean);

        if (companyIds.length > 0 || userIds.length > 0) {
            await db.delete(auditLogs).where(
                or(
                    ...(companyIds.length > 0 ? [inArray(auditLogs.companyId, companyIds)] : []),
                    ...(userIds.length > 0 ? [inArray(auditLogs.actorId, userIds)] : []),
                ),
            );
        }

        if (companyIds.length > 0) {
            await db
                .delete(financialIdempotencyKeys)
                .where(inArray(financialIdempotencyKeys.companyId, companyIds));
            await db
                .delete(billingReminderLogs)
                .where(inArray(billingReminderLogs.companyId, companyIds));
            await db
                .delete(expenseReceipts)
                .where(inArray(expenseReceipts.companyId, companyIds));
            await db
                .delete(financialSettlements)
                .where(inArray(financialSettlements.companyId, companyIds));
            await db
                .delete(financialEntries)
                .where(inArray(financialEntries.companyId, companyIds));
            await db
                .delete(costCenters)
                .where(inArray(costCenters.companyId, companyIds));
            await db
                .delete(financialCategories)
                .where(inArray(financialCategories.companyId, companyIds));
            await db
                .delete(financialAccounts)
                .where(inArray(financialAccounts.companyId, companyIds));
            await db.delete(clients).where(inArray(clients.companyId, companyIds));

            for (const cid of companyIds) {
                await fs.rm(path.join(ARCHIVE_ROOT, cid), { recursive: true, force: true });
            }
        }

        if (userIds.length > 0) {
            await db.delete(userCompanies).where(inArray(userCompanies.userId, userIds));
            await db.delete(users).where(inArray(users.id, userIds));
        }
        if (companyIds.length > 0) {
            await db.delete(companies).where(inArray(companies.id, companyIds));
        }
    });

    it("supports /receipts CRUD, attachments, colaborator isolation, to-payable conversion, and CSV/ZIP export", async () => {
        // 1. Colaborator 1 uploads a fuel receipt with JPEG attachment
        const form = buildMultipartForm(
            {
                receipt: JSON.stringify({
                    title: "Abastecimento Rota Norte",
                    category: "fuel",
                    expenseDate: "2026-12-05",
                    amountCents: 24590,
                    merchantName: "Posto Avenida",
                    costCenterId,
                    reimbursementStatus: "pending",
                    notes: "Nota de abastecimento",
                }),
            },
            {
                fieldName: "file",
                filename: "cupom-posto.jpg",
                contentType: "image/jpeg",
                data: MINIMAL_JPEG,
            },
        );

        const createRes = await app.inject({
            method: "POST",
            url: "/receipts",
            remoteAddress: "203.0.113.51",
            headers: {
                authorization: `Bearer ${colab1Token}`,
                "content-type": form.contentType,
            },
            payload: form.payload,
        });
        expect(createRes.statusCode).toBe(201);
        const colabReceiptId = createRes.json().receipt.id as string;
        expect(createRes.json().receipt.hasFile).toBe(true);
        expect(createRes.json().receipt.mimeType).toBe("image/jpeg");

        // 2. Colaborator 1 cannot mark own receipt as reimbursed nor convert to payable
        const forbiddenReimb = await app.inject({
            method: "PATCH",
            url: `/receipts/${colabReceiptId}`,
            remoteAddress: "203.0.113.51",
            headers: { authorization: `Bearer ${colab1Token}` },
            payload: { reimbursementStatus: "reimbursed" },
        });
        expect(forbiddenReimb.statusCode).toBe(403);

        const forbiddenPayable = await app.inject({
            method: "POST",
            url: `/receipts/${colabReceiptId}/to-payable`,
            remoteAddress: "203.0.113.51",
            headers: { authorization: `Bearer ${colab1Token}` },
            payload: { categoryId: expenseCatId },
        });
        expect(forbiddenPayable.statusCode).toBe(403);

        // 3. Colaborator 2 cannot list or view Colaborator 1's receipt
        const colab2List = await app.inject({
            method: "GET",
            url: "/receipts",
            remoteAddress: "203.0.113.52",
            headers: { authorization: `Bearer ${colab2Token}` },
        });
        expect(colab2List.statusCode).toBe(200);
        expect(colab2List.json().receipts).toHaveLength(0);

        const colab2File = await app.inject({
            method: "GET",
            url: `/receipts/${colabReceiptId}/file`,
            remoteAddress: "203.0.113.52",
            headers: { authorization: `Bearer ${colab2Token}` },
        });
        expect(colab2File.statusCode).toBe(403);

        // 4. Colaborator 1 streams own file securely
        const fileRes = await app.inject({
            method: "GET",
            url: `/receipts/${colabReceiptId}/file`,
            remoteAddress: "203.0.113.51",
            headers: { authorization: `Bearer ${colab1Token}` },
        });
        expect(fileRes.statusCode).toBe(200);
        expect(fileRes.headers["cache-control"]).toBe("private, no-store");
        expect(fileRes.headers["x-content-type-options"]).toBe("nosniff");
        expect(fileRes.rawPayload).toEqual(MINIMAL_JPEG);

        // 5. Admin converts receipt to financial payable
        const toPayableRes = await app.inject({
            method: "POST",
            url: `/receipts/${colabReceiptId}/to-payable`,
            remoteAddress: "203.0.113.50",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                categoryId: expenseCatId,
                dueDate: "2026-12-20",
            },
        });
        expect(toPayableRes.statusCode).toBe(201);
        expect(toPayableRes.json().receipt.entryId).toBeTruthy();
        expect(toPayableRes.json().receipt.reimbursementStatus).toBe("accounted");

        // 6. Export CSV (BOM + row) & Export ZIP (with CSV + attachment)
        const csvRes = await app.inject({
            method: "GET",
            url: "/receipts/export?format=csv",
            remoteAddress: "203.0.113.50",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(csvRes.statusCode).toBe(200);
        expect(csvRes.headers["content-type"]).toContain("text/csv");
        expect(csvRes.body).toContain("Abastecimento Rota Norte");
        expect(csvRes.body).toContain("Combust");

        const zipRes = await app.inject({
            method: "GET",
            url: "/receipts/export?format=zip",
            remoteAddress: "203.0.113.50",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(zipRes.statusCode).toBe(200);
        expect(zipRes.headers["content-type"]).toContain("application/zip");
        expect(zipRes.rawPayload.readUInt32LE(0)).toBe(0x04034b50);
        expect(zipRes.rawPayload.toString("utf8")).toContain("comprovantes.csv");

        // 7. Admin soft-deletes a second receipt cleanly
        const secRes = await app.inject({
            method: "POST",
            url: "/receipts",
            remoteAddress: "203.0.113.50",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                title: "Almoço Técnico",
                category: "meals",
                expenseDate: "2026-12-06",
                amountCents: 4800,
                reimbursementStatus: "none",
            },
        });
        expect(secRes.statusCode).toBe(201);
        const delId = secRes.json().receipt.id as string;

        const delRes = await app.inject({
            method: "DELETE",
            url: `/receipts/${delId}`,
            remoteAddress: "203.0.113.50",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(delRes.statusCode).toBe(200);
    });

    it("attaches boleto PDF, configures reminder schedule, marks overdue, and runs idempotent daily reminder job", async () => {
        const addDaysIso = (baseIso: string, days: number) => {
            const [y, m, d] = baseIso.split("-").map(Number);
            return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
        };
        const todayIso = getBrazilTodayIso();
        const dueIn5Iso = addDaysIso(todayIso, 5);
        const tomorrowIso = addDaysIso(todayIso, 1);
        const simulatedNow = new Date(`${todayIso}T14:00:00.000Z`);

        // Create receivable due in 5 days relative to simulatedNow -> starts pending and matches D-5
        const upcomingRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.53",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `rec-upcoming-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Contrato Mensal Cobrança",
                clientId,
                categoryId: revenueCatId,
                competenceDate: todayIso,
                issueDate: todayIso,
                dueDate: dueIn5Iso,
                originalAmountCents: 150000,
                totalInstallments: 1,
            },
        });
        expect(upcomingRes.statusCode).toBe(201);
        const upcomingId = upcomingRes.json().entries[0].id as string;

        // Create entry due today -> starts pending, then becomes overdue when tomorrowIso arrives
        const dueTodayRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.53",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `rec-duetoday-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Fatura Vence Hoje Teste",
                clientId,
                categoryId: revenueCatId,
                competenceDate: todayIso,
                issueDate: todayIso,
                dueDate: todayIso,
                originalAmountCents: 89000,
                totalInstallments: 1,
            },
        });
        expect(dueTodayRes.statusCode).toBe(201);
        const pastDueId = dueTodayRes.json().entries[0].id as string;

        // Reject invalid non-PDF upload for boleto
        const badBoleto = buildMultipartForm(
            { digitableLine: "12345" },
            {
                fieldName: "file",
                filename: "falso.pdf",
                contentType: "application/pdf",
                data: MINIMAL_JPEG,
            },
        );
        const badBoletoRes = await app.inject({
            method: "POST",
            url: `/finance/entries/${upcomingId}/boleto`,
            remoteAddress: "203.0.113.53",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "content-type": badBoleto.contentType,
            },
            payload: badBoleto.payload,
        });
        expect(badBoletoRes.statusCode).toBe(400);

        // Attach valid boleto PDF + digitable line
        const goodBoleto = buildMultipartForm(
            { digitableLine: "23793.38128 60000.000003 00000.000402 1 99990000150000" },
            {
                fieldName: "file",
                filename: "boleto-042.pdf",
                contentType: "application/pdf",
                data: MINIMAL_PDF,
            },
        );
        const uploadBoletoRes = await app.inject({
            method: "POST",
            url: `/finance/entries/${upcomingId}/boleto`,
            remoteAddress: "203.0.113.53",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "content-type": goodBoleto.contentType,
            },
            payload: goodBoleto.payload,
        });
        expect(uploadBoletoRes.statusCode).toBe(200);
        expect(uploadBoletoRes.json().entry.hasBoleto).toBe(true);
        expect(uploadBoletoRes.json().entry.boletoDigitableLine).toContain("23793.38128");

        // Stream boleto PDF securely
        const streamBoletoRes = await app.inject({
            method: "GET",
            url: `/finance/entries/${upcomingId}/boleto`,
            remoteAddress: "203.0.113.53",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(streamBoletoRes.statusCode).toBe(200);
        expect(streamBoletoRes.headers["cache-control"]).toBe("private, no-store");
        expect(streamBoletoRes.headers["content-type"]).toContain("application/pdf");
        expect(streamBoletoRes.rawPayload).toEqual(MINIMAL_PDF);

        // Enable auto reminder on upcoming entry
        const enableUpcoming = await app.inject({
            method: "PATCH",
            url: `/finance/entries/${upcomingId}/reminder`,
            remoteAddress: "203.0.113.53",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                autoReminderEnabled: true,
                reminderEmail: "contas@cliente.test",
                postDueDays: [1, 3, 7],
            },
        });
        expect(enableUpcoming.statusCode).toBe(200);
        expect(enableUpcoming.json().entry.autoReminderEnabled).toBe(true);
        expect(enableUpcoming.json().entry.reminderPostDueDays).toEqual([1, 3, 7]);

        // Run dry-run daily reminder job first for D-5, then test overdue marker for tomorrowIso
        const firstRun = await runDailyBillingRemindersJob({
            now: simulatedNow,
            ignoreBusinessHours: true,
            dryRun: true,
        });
        expect(firstRun.sent).toBeGreaterThanOrEqual(1);

        // Second run on same day must skip D-5 because unique stage log already exists
        const secondRun = await runDailyBillingRemindersJob({
            now: simulatedNow,
            ignoreBusinessHours: true,
            dryRun: true,
        });
        expect(secondRun.sent).toBe(0);
        expect(secondRun.skipped).toBeGreaterThanOrEqual(1);

        const markedCount = await markOverdueFinancialEntries(tomorrowIso);
        expect(markedCount).toBeGreaterThanOrEqual(1);

        const [checkedPastDue] = await db
            .select()
            .from(financialEntries)
            .where(eq(financialEntries.id, pastDueId));
        expect(checkedPastDue?.status).toBe("overdue");

        const historyRes = await app.inject({
            method: "GET",
            url: `/finance/entries/${upcomingId}/reminders`,
            remoteAddress: "203.0.113.53",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(historyRes.statusCode).toBe(200);
        expect(historyRes.json().logs.some((l: { stage: string }) => l.stage === "D-5")).toBe(true);

        // Pause & delete boleto
        const pauseRes = await app.inject({
            method: "PATCH",
            url: `/finance/entries/${upcomingId}/reminder`,
            remoteAddress: "203.0.113.53",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: { paused: true },
        });
        expect(pauseRes.statusCode).toBe(200);
        expect(pauseRes.json().entry.reminderPausedAt).toBeTruthy();

        const delBoletoRes = await app.inject({
            method: "DELETE",
            url: `/finance/entries/${upcomingId}/boleto`,
            remoteAddress: "203.0.113.53",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(delBoletoRes.statusCode).toBe(200);
        expect(delBoletoRes.json().entry.hasBoleto).toBe(false);
    });

    it("supports atomic pre-settlement of past installments (history-only and account-balance modes)", async () => {
        const todayIso = getBrazilTodayIso();
        const [y, m, d] = todayIso.split("-").map(Number);
        const startOffsetMonths = d >= 28 ? 1 : 2;
        const dueDay = d >= 28 ? 1 : d + 1;
        const baseDate = new Date(Date.UTC(y, m - 1 - startOffsetMonths, dueDay));
        const baseDueIso = baseDate.toISOString().slice(0, 10);

        const [acc] = await db
            .insert(financialAccounts)
            .values({
                companyId,
                name: `Conta PreSettle ${suffix}`,
                type: "checking",
                initialBalanceCents: 50000n,
                currentBalanceCents: 50000n,
                initialBalanceDate: todayIso,
                active: true,
            })
            .returning();

        // 1. History-only mode: 4x R$ 100,00 (installment 1 on time, installment 2 late + R$ 8,50 interest)
        const historyModeRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.54",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `pre-hist-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Empréstimo Histórico",
                clientId,
                categoryId: expenseCatId,
                competenceDate: baseDueIso,
                issueDate: todayIso,
                dueDate: baseDueIso,
                originalAmountCents: 40000,
                totalInstallments: 4,
                installmentDueDay: dueDay,
                preSettlement: {
                    affectAccountBalance: false,
                    installments: [
                        { installmentNumber: 1, paidLate: false, interestCents: 0, fineCents: 0 },
                        {
                            installmentNumber: 2,
                            paidLate: true,
                            settledAt: todayIso,
                            interestCents: 850,
                            fineCents: 0,
                        },
                    ],
                },
            },
        });
        expect(historyModeRes.statusCode).toBe(201);
        const histEntries = historyModeRes.json().entries as Array<{
            installmentNumber: number;
            status: string;
            netAmountCents: number;
            settledAmountCents: number;
            remainingAmountCents: number;
            interestCents: number;
        }>;
        expect(histEntries).toHaveLength(4);
        expect(histEntries[0].status).toBe("paid");
        expect(histEntries[0].remainingAmountCents).toBe(0);
        expect(histEntries[1].status).toBe("paid");
        expect(histEntries[1].interestCents).toBe(850);
        expect(histEntries[1].netAmountCents).toBe(10850);
        expect(histEntries[1].settledAmountCents).toBe(10850);
        expect(histEntries[2].status).toBe("pending");
        expect(histEntries[3].status).toBe("pending");

        // Account balance must remain untouched in history-only mode
        const [accAfterHist] = await db
            .select()
            .from(financialAccounts)
            .where(eq(financialAccounts.id, acc.id));
        expect(accAfterHist.currentBalanceCents).toBe(50000n);

        // 2. Account balance mode (receivable): creates settlements and updates account balance
        const balanceModeRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.54",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `pre-bal-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Contrato Mensal Baixa",
                clientId,
                categoryId: revenueCatId,
                competenceDate: baseDueIso,
                issueDate: todayIso,
                dueDate: baseDueIso,
                originalAmountCents: 40000,
                totalInstallments: 4,
                installmentDueDay: dueDay,
                preSettlement: {
                    affectAccountBalance: true,
                    accountId: acc.id,
                    paymentMethod: "pix",
                    installments: [
                        { installmentNumber: 1, paidLate: false, interestCents: 0, fineCents: 0 },
                        {
                            installmentNumber: 2,
                            paidLate: true,
                            settledAt: todayIso,
                            interestCents: 850,
                            fineCents: 0,
                        },
                    ],
                },
            },
        });
        expect(balanceModeRes.statusCode).toBe(201);
        const balEntries = balanceModeRes.json().entries as Array<{ id: string; status: string }>;
        expect(balEntries[0].status).toBe("paid");
        expect(balEntries[1].status).toBe("paid");
        expect(balEntries[2].status).toBe("pending");

        const settlementsFor2 = await db
            .select()
            .from(financialSettlements)
            .where(eq(financialSettlements.entryId, balEntries[1].id));
        expect(settlementsFor2).toHaveLength(1);
        expect(settlementsFor2[0].interestCents).toBe(850n);
        expect(settlementsFor2[0].totalSettledCents).toBe(10850n);

        const [accAfterBal] = await db
            .select()
            .from(financialAccounts)
            .where(eq(financialAccounts.id, acc.id));
        // 50000 + 10000 + 10850 = 70850
        expect(accAfterBal.currentBalanceCents).toBe(70850n);

        // 3. Rejects pre-settling a future installment (installment 3) and missing account when affectBalance=true
        const futureReject = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.54",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `pre-future-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Tentativa Futura",
                clientId,
                categoryId: expenseCatId,
                competenceDate: baseDueIso,
                issueDate: todayIso,
                dueDate: baseDueIso,
                originalAmountCents: 40000,
                totalInstallments: 4,
                installmentDueDay: dueDay,
                preSettlement: {
                    affectAccountBalance: false,
                    installments: [{ installmentNumber: 3, paidLate: false }],
                },
            },
        });
        expect(futureReject.statusCode).toBe(400);

        const missingAccReject = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.54",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `pre-noacc-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Sem Conta",
                clientId,
                categoryId: expenseCatId,
                competenceDate: baseDueIso,
                issueDate: todayIso,
                dueDate: baseDueIso,
                originalAmountCents: 40000,
                totalInstallments: 4,
                installmentDueDay: dueDay,
                preSettlement: {
                    affectAccountBalance: true,
                    installments: [{ installmentNumber: 1, paidLate: false }],
                },
            },
        });
        expect(missingAccReject.statusCode).toBe(400);

        // 4. Reverse a pre-settled installment and confirm account balance & status restore cleanly
        const reverseRes = await app.inject({
            method: "POST",
            url: `/finance/settlements/${settlementsFor2[0].id}/reverse`,
            remoteAddress: "203.0.113.54",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `pre-rev-${suffix}`,
            },
            payload: { reason: "Estorno teste parcela retroativa" },
        });
        expect(reverseRes.statusCode).toBe(201);
        expect(reverseRes.json().entry.status).toBe("overdue");
        expect(reverseRes.json().accountCurrentBalanceCents).toBe(60000);
    });

    it("prevents duplicate entries on concurrent to-payable race, sets overdue for past dueDate, and returns 404 on missing boleto file", async () => {
        // 1. Concurrent to-payable race condition check
        const createdRec = await app.inject({
            method: "POST",
            url: "/receipts",
            remoteAddress: "203.0.113.55",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                title: "Despesa Concorrente",
                category: "maintenance",
                expenseDate: "2026-10-10",
                amountCents: 15000,
                reimbursementStatus: "pending",
            },
        });
        expect(createdRec.statusCode).toBe(201);
        const recId = createdRec.json().receipt.id as string;

        const [raceA, raceB] = await Promise.all([
            app.inject({
                method: "POST",
                url: `/receipts/${recId}/to-payable`,
                remoteAddress: "203.0.113.55",
                headers: { authorization: `Bearer ${adminToken}` },
                payload: { categoryId: expenseCatId, dueDate: "2026-10-10" },
            }),
            app.inject({
                method: "POST",
                url: `/receipts/${recId}/to-payable`,
                remoteAddress: "203.0.113.56",
                headers: { authorization: `Bearer ${adminToken}` },
                payload: { categoryId: expenseCatId, dueDate: "2026-10-10" },
            }),
        ]);
        const statuses = [raceA.statusCode, raceB.statusCode].sort((a, b) => a - b);
        expect(statuses).toEqual([201, 409]);

        const winner = raceA.statusCode === 201 ? raceA.json() : raceB.json();
        const [convertedEntry] = await db
            .select()
            .from(financialEntries)
            .where(eq(financialEntries.id, winner.entryId));
        // Past dueDate must create overdue entry directly instead of pending
        expect(convertedEntry?.status).toBe("overdue");

        // 2. Missing boleto PDF file on disk returns 404 (never 500 ENOENT)
        const ghostEntryRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.55",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `ghost-bol-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Boleto Ausente em Disco",
                clientId,
                categoryId: revenueCatId,
                competenceDate: getBrazilTodayIso(),
                issueDate: getBrazilTodayIso(),
                dueDate: getBrazilTodayIso(),
                originalAmountCents: 25000,
                totalInstallments: 1,
            },
        });
        expect(ghostEntryRes.statusCode).toBe(201);
        const ghostId = ghostEntryRes.json().entries[0].id as string;

        const ghostForm = buildMultipartForm(
            { digitableLine: "00190.00009 02759.290001 00000.000000 1 99990000025000" },
            {
                fieldName: "file",
                filename: "ghost.pdf",
                contentType: "application/pdf",
                data: MINIMAL_PDF,
            },
        );
        const uploadGhost = await app.inject({
            method: "POST",
            url: `/finance/entries/${ghostId}/boleto`,
            remoteAddress: "203.0.113.55",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "content-type": ghostForm.contentType,
            },
            payload: ghostForm.payload,
        });
        expect(uploadGhost.statusCode).toBe(200);

        // Delete physical PDF behind the scenes to simulate lost volume / missing file
        const ghostDiskPath = path.join(ARCHIVE_ROOT, companyId, "boletos", `${ghostId}.pdf`);
        await fs.unlink(ghostDiskPath);

        const missingStreamRes = await app.inject({
            method: "GET",
            url: `/finance/entries/${ghostId}/boleto`,
            remoteAddress: "203.0.113.55",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(missingStreamRes.statusCode).toBe(404);
    });

    it("configures separate NF and Billing SMTP accounts independently and prioritizes billing SMTP for reminders", async () => {
        const redactPaths = loggerConfig.redact;
        expect(redactPaths).toContain("*.billingSmtpPassEncrypted");
        expect(redactPaths).toContain("*.billingSmtpUser");

        // 1. Configure default (NF/Geral) SMTP
        const setDefault = await app.inject({
            method: "PUT",
            url: "/companies/me/smtp",
            remoteAddress: "203.0.113.57",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                purpose: "default",
                provider: "hostinger",
                smtpUser: "fiscal@empresa.test",
                smtpPassword: "app-password-fiscal-123",
                currentPassword: "QaSmtpTest#2026!",
                acceptDedicatedAccountNotice: true,
            },
        });
        expect(setDefault.statusCode).toBe(200);
        expect(setDefault.json().company.smtpConfigured).toBe(true);
        expect(setDefault.json().company.smtpUser).toBe("fiscal@empresa.test");
        expect(setDefault.json().company.billingSmtpConfigured).toBe(false);

        // 2. Configure dedicated Billing SMTP independently
        const setBilling = await app.inject({
            method: "PUT",
            url: "/companies/me/smtp",
            remoteAddress: "203.0.113.57",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                purpose: "billing",
                provider: "zoho",
                smtpUser: "cobranca@empresa.test",
                smtpPassword: "app-password-cobranca-456",
                currentPassword: "QaSmtpTest#2026!",
                acceptDedicatedAccountNotice: true,
            },
        });
        expect(setBilling.statusCode).toBe(200);
        expect(setBilling.json().company.smtpConfigured).toBe(true);
        expect(setBilling.json().company.smtpUser).toBe("fiscal@empresa.test");
        expect(setBilling.json().company.billingSmtpConfigured).toBe(true);
        expect(setBilling.json().company.billingSmtpProvider).toBe("zoho");
        expect(setBilling.json().company.billingSmtpUser).toBe("cobranca@empresa.test");

        // 3. Remove ONLY default SMTP; billing SMTP stays configured and billing reminder uses company_smtp
        const removeDefault = await app.inject({
            method: "DELETE",
            url: "/companies/me/smtp?purpose=default",
            remoteAddress: "203.0.113.57",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(removeDefault.statusCode).toBe(200);
        expect(removeDefault.json().company.smtpConfigured).toBe(false);
        expect(removeDefault.json().company.billingSmtpConfigured).toBe(true);
        expect(removeDefault.json().company.billingSmtpUser).toBe("cobranca@empresa.test");

        const todayIso = getBrazilTodayIso();
        const dueEntryRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            remoteAddress: "203.0.113.57",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "idempotency-key": `billing-smtp-entry-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Cobrança SMTP Dedicado",
                clientId,
                categoryId: revenueCatId,
                competenceDate: todayIso,
                issueDate: todayIso,
                dueDate: todayIso,
                originalAmountCents: 55000,
                totalInstallments: 1,
            },
        });
        expect(dueEntryRes.statusCode).toBe(201);
        const billingEntryId = dueEntryRes.json().entries[0].id as string;

        await app.inject({
            method: "PATCH",
            url: `/finance/entries/${billingEntryId}/reminder`,
            remoteAddress: "203.0.113.57",
            headers: { authorization: `Bearer ${adminToken}` },
            payload: {
                autoReminderEnabled: true,
                reminderEmail: "pagador@cliente.test",
            },
        });

        const { sendSingleEntryReminder } = await import(
            "@/lib/finance/billingReminders"
        );
        const sendDry = await sendSingleEntryReminder(billingEntryId, companyId, {
            stage: "D0",
            dryRun: true,
        });
        expect(sendDry.skipped).toBe(false);
        if (!sendDry.skipped) {
            expect(sendDry.log.transportUsed).toBe("company_smtp");
        }

        // 4. Removing billing SMTP reverts billingSmtpConfigured to false
        const removeBilling = await app.inject({
            method: "DELETE",
            url: "/companies/me/smtp?purpose=billing",
            remoteAddress: "203.0.113.57",
            headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(removeBilling.statusCode).toBe(200);
        expect(removeBilling.json().company.billingSmtpConfigured).toBe(false);
    });
});
