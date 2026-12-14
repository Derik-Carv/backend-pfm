import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { app } from "@/app";
import { db } from "@/database/index";
import {
    auditLogs,
    companies,
    costCenters,
    financialCategories,
    financialEntries,
    financialIdempotencyKeys,
    roles,
    userCompanies,
    users,
} from "@/database/schema/schema";
import {
    buildImportTemplateCsv,
    extractDateFromFilename,
    parseAndValidateImportCsv,
    parseFlexibleDateToIso,
    parseMoneyToSignedCents,
    PFM_IMPORT_HEADERS,
} from "@/lib/finance/csvImport";
import {
    buildImportTemplateXlsx,
    extractCsvFromXlsxBuffer,
    isXlsxBuffer,
} from "@/lib/finance/xlsxImport";
import { hashPassword } from "@/lib/hash";
import { eq, inArray, or } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

function makeValidCnpj(seed12: string): string {
    const base = seed12.replace(/\D/g, "").slice(0, 12).padEnd(12, "3");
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
    filePart?: {
        fieldName: string;
        filename: string;
        contentType: string;
        data: Buffer;
    },
): { contentType: string; payload: Buffer } {
    const boundary = `----pfmImportBoundary${Date.now()}${Math.random().toString(16).slice(2)}`;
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

function buildAdversarialZip(
    entries: Array<{
        name: string;
        data: Buffer;
        declaredUncompressedSize?: number;
    }>,
): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;

    for (const e of entries) {
        const nb = Buffer.from(e.name, "utf8");
        const payload = e.data;
        const uncompressed = e.declaredUncompressedSize ?? payload.length;

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 8);
        lh.writeUInt32LE(payload.length, 18);
        lh.writeUInt32LE(payload.length, 22);
        lh.writeUInt16LE(nb.length, 26);
        locals.push(lh, nb, payload);

        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0, 10);
        ch.writeUInt32LE(payload.length, 20);
        ch.writeUInt32LE(uncompressed, 24);
        ch.writeUInt16LE(nb.length, 28);
        ch.writeUInt32LE(offset, 42);
        centrals.push(ch, nb);

        offset += lh.length + nb.length + payload.length;
    }

    const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, ...centrals, eocd]);
}

const SAMPLE_NUBANK_CSV = [
    "date,title,amount",
    '2026-12-13,iFood - NuPay,"28,98"',
    '2026-12-12,iFood - NuPay,"51,10"',
    '2026-12-11,Boleto no Crédito - SEFAZ PARA-DEMAIS RE - 1/2,"88,80"',
    '2026-12-11,Pix no Crédito - Derik Calado de Carvalho,"39,45"',
    '2026-12-10,iFood - NuPay,"31,98"',
    '2026-12-08,iFood - NuPay,"31,98"',
    '2026-12-08,Super Posto Palmeira,"100,00"',
    '2026-12-08,Dl *Uberrides,"4,98"',
    '2026-12-06,iFood - NuPay,"32,98"',
    '2026-12-06,Mp *6703647900019 - Parcela 1/5,"287,83"',
    '2026-12-05,Pagamento recebido,"- 2.062,20"',
    '2026-12-04,Pix no Crédito - SEFA - SIAFEM CONTA UNICA - 3/3,"272,85"',
    '2026-12-04,KaBuM! - NuPay - Parcela 2/10,"55,00"',
    '2026-12-04,Parcelamento de Fatura (13/Outubro) - 2/3,"306,96"',
    '2026-12-04,Parcelamento de Fatura (11/Agosto) - 5/6,"238,81"',
    '2026-12-04,Parcelamento de Fatura (11/Novembro) - 2/3,"176,83"',
    '2026-12-04,Shopee *Shpstecnologia - Parcela 2/2,"70,20"',
    '2026-12-04,iFood Delivery - NuPay - 2/3,"20,78"',
    '2026-12-04,Mlp*Magalu-Magazine Lu - Parcela 8/10,"350,00"',
    '2026-12-04,Limite convertido em saldo na sua conta do Nubank - 12/12,"431,55"',
].join("\r\n");

describe("Finance Spreadsheet Import Helpers", () => {
    it("parses BR/US/signed money values accurately without float drift", () => {
        expect(parseMoneyToSignedCents('"28,98"'.replace(/"/g, ""))).toBe(2898);
        expect(parseMoneyToSignedCents("- 2.062,20")).toBe(-206220);
        expect(parseMoneyToSignedCents("R$ 1.234,56")).toBe(123456);
        expect(parseMoneyToSignedCents("'-150.50")).toBe(-15050);
        expect(parseMoneyToSignedCents("abc")).toBeNull();
    });

    it("parses BR/ISO dates and extracts invoice due date from filename", () => {
        expect(parseFlexibleDateToIso("13/12/2026")).toBe("2026-12-13");
        expect(parseFlexibleDateToIso("2026-12-13")).toBe("2026-12-13");
        expect(parseFlexibleDateToIso("31/02/2026")).toBeNull();
        expect(extractDateFromFilename("Nubank_2027-01-11.csv")).toBe("2027-01-11");
    });

    it("builds clear PFM template CSV with mandatory/optional column labels and real codes", () => {
        const csv = buildImportTemplateCsv({
            categories: [
                { id: "c1", code: "1.01", name: "Receitas", kind: "revenue" },
                { id: "c2", code: "3.02", name: "Despesas", kind: "operating_expense" },
            ] as never,
            costCenters: [{ id: "cc1", code: "CC-01", name: "Operacional" }],
            accountType: "business",
        });

        expect(csv.startsWith("\uFEFF")).toBe(true);
        for (const h of PFM_IMPORT_HEADERS) {
            expect(csv).toContain(h);
        }
        expect(csv).toContain("3.02=Despesas");
        expect(csv).toContain("CC-01=Operacional");

        const reparse = parseAndValidateImportCsv({
            csvText: csv,
            fileName: "modelo.csv",
            categories: [
                { id: "c1", code: "1.01", name: "Receitas", kind: "revenue" },
                { id: "c2", code: "3.02", name: "Despesas", kind: "operating_expense" },
            ],
            costCenters: [{ id: "cc1", code: "CC-01", name: "Operacional" }],
        });
        expect(reparse.detectedFormat).toBe("pfm_standard");
        expect(reparse.headerErrors).toEqual([]);
        expect(reparse.summary.validCount).toBe(2);
        expect(reparse.summary.errorCount).toBe(0);
    });

    it("builds valid 2-tab .xlsx template with real headers on Row 1 and round-trips cleanly", () => {
        const xlsx = buildImportTemplateXlsx({
            categories: [
                { id: "c1", code: "1.01", name: "Receitas", kind: "revenue" },
                { id: "c2", code: "3.02", name: "Despesas", kind: "operating_expense" },
            ],
            costCenters: [{ id: "cc1", code: "CC-01", name: "Operacional" }],
            accountType: "business",
        });

        expect(isXlsxBuffer(xlsx)).toBe(true);
        const extractedCsv = extractCsvFromXlsxBuffer(xlsx);
        const lines = extractedCsv.split(/\r\n|\n/);
        // Row 1 must immediately be the real column headers (no '#' instruction lines)
        expect(lines[0].startsWith("#")).toBe(false);
        for (const h of PFM_IMPORT_HEADERS) {
            expect(lines[0]).toContain(h);
        }

        const reparse = parseAndValidateImportCsv({
            csvText: extractedCsv,
            fileName: "modelo.xlsx",
            categories: [
                { id: "c1", code: "1.01", name: "Receitas", kind: "revenue" },
                { id: "c2", code: "3.02", name: "Despesas", kind: "operating_expense" },
            ],
            costCenters: [{ id: "cc1", code: "CC-01", name: "Operacional" }],
        });
        expect(reparse.detectedFormat).toBe("pfm_standard");
        expect(reparse.headerErrors).toEqual([]);
        expect(reparse.summary.validCount).toBe(2);
        expect(reparse.summary.errorCount).toBe(0);
    });

    it("blocks zip bombs, XXE DOCTYPE/ENTITY, and ZIP path traversal in adversarial .xlsx files", () => {
        const zipBomb = buildAdversarialZip([
            {
                name: "xl/worksheets/sheet1.xml",
                data: Buffer.from("<worksheet><sheetData/></worksheet>", "utf8"),
                declaredUncompressedSize: 20 * 1024 * 1024, // 20 MB bomb declaration
            },
        ]);
        expect(() => extractCsvFromXlsxBuffer(zipBomb)).toThrow(/limite|5 MB/i);

        const manyEntries = buildAdversarialZip(
            Array.from({ length: 205 }, (_v, idx) => ({
                name: `xl/junk_${idx}.xml`,
                data: Buffer.from("x", "utf8"),
            })),
        );
        expect(() => extractCsvFromXlsxBuffer(manyEntries)).toThrow(/limite|entradas/i);

        const traversalZip = buildAdversarialZip([
            {
                name: "../../../etc/passwd",
                data: Buffer.from("root:x:0:0:root:/root:/bin/bash", "utf8"),
            },
        ]);
        expect(() => extractCsvFromXlsxBuffer(traversalZip)).toThrow(/inválida|não permitido/i);

        const xxeZip = buildAdversarialZip([
            {
                name: "xl/worksheets/sheet1.xml",
                data: Buffer.from(
                    '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row></sheetData></worksheet>',
                    "utf8",
                ),
            },
        ]);
        expect(() => extractCsvFromXlsxBuffer(xxeZip)).toThrow(/DOCTYPE|ENTITY/i);
    });
});

describe("Finance Spreadsheet Import Integration (PostgreSQL + Fastify)", () => {
    const suffix = Date.now().toString().slice(-8);
    let companyId = "";
    let financeUserId = "";
    let observerUserId = "";
    let financeToken = "";
    let observerToken = "";

    beforeAll(async () => {
        await app.ready();
        const allDbRoles = await db.select().from(roles);
        const financeRole = allDbRoles.find((r) => r.name === "finance")!;
        const observerRole = allDbRoles.find((r) => r.name === "observer")!;

        companyId = uuidv7();
        financeUserId = uuidv7();
        observerUserId = uuidv7();

        await db.insert(companies).values({
            id: companyId,
            motherId: companyId,
            accountType: "business",
            registeredCompanyName: `Empresa Import QA ${suffix}`,
            tradeName: `Import QA ${suffix}`,
            cnpj: makeValidCnpj(`77${suffix}`),
            active: true,
        });

        const pwHash = await hashPassword("ImportQa#2026");
        await db.insert(users).values([
            {
                id: financeUserId,
                name: "Finance",
                surname: "Import",
                username: `finimp_${suffix}`,
                email: `finimp_${suffix}@qa.local`,
                emailVerified: true,
                password: pwHash,
                roleId: financeRole.id,
                primaryCompanyId: companyId,
                cpf: `81${suffix.slice(-8)}1`,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            },
            {
                id: observerUserId,
                name: "Observer",
                surname: "Import",
                username: `obsimp_${suffix}`,
                email: `obsimp_${suffix}@qa.local`,
                emailVerified: true,
                password: pwHash,
                roleId: observerRole.id,
                primaryCompanyId: companyId,
                cpf: `82${suffix.slice(-8)}2`,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            },
        ]);

        await db.insert(userCompanies).values([
            { userId: financeUserId, companyId, isDefault: true },
            { userId: observerUserId, companyId, isDefault: true },
        ]);

        financeToken = app.jwt.sign({
            id: financeUserId,
            role: "finance",
            cpf: `81${suffix.slice(-8)}1`,
            tv: 1,
            acessNow: new Date().toISOString(),
        });
        observerToken = app.jwt.sign({
            id: observerUserId,
            role: "observer",
            cpf: `82${suffix.slice(-8)}2`,
            tv: 1,
            acessNow: new Date().toISOString(),
        });
    });

    afterAll(async () => {
        if (!companyId) return;
        await new Promise((resolve) => setTimeout(resolve, 150));
        const userIds = [financeUserId, observerUserId].filter(Boolean);
        await db
            .delete(auditLogs)
            .where(
                userIds.length > 0
                    ? or(
                          eq(auditLogs.companyId, companyId),
                          inArray(auditLogs.actorId, userIds),
                      )
                    : eq(auditLogs.companyId, companyId),
            );
        await db
            .delete(financialIdempotencyKeys)
            .where(eq(financialIdempotencyKeys.companyId, companyId));
        await db
            .delete(financialEntries)
            .where(eq(financialEntries.companyId, companyId));
        await db.delete(costCenters).where(eq(costCenters.companyId, companyId));
        await db
            .delete(financialCategories)
            .where(eq(financialCategories.companyId, companyId));
        await db.delete(userCompanies).where(eq(userCompanies.companyId, companyId));
        await db.delete(users).where(eq(users.primaryCompanyId, companyId));
        await db.delete(companies).where(eq(companies.id, companyId));
    });

    it("downloads template, previews PFM + Nubank CSVs, commits idempotently and enforces RBAC", async () => {
        // 1. Download .xlsx template
        const tplRes = await app.inject({
            method: "GET",
            url: "/finance/entries-import/template",
            remoteAddress: "198.51.100.220",
            headers: { authorization: `Bearer ${financeToken}` },
        });
        expect(tplRes.statusCode).toBe(200);
        expect(tplRes.headers["content-type"]).toContain(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );
        expect(isXlsxBuffer(tplRes.rawPayload)).toBe(true);
        const extractedTemplateCsv = extractCsvFromXlsxBuffer(tplRes.rawPayload);
        expect(extractedTemplateCsv).toContain("tipo (OBRIGATORIO)");
        expect(extractedTemplateCsv).toContain("categoria_codigo (OBRIGATORIO)");

        // 1b. Round-trip: upload the downloaded .xlsx directly to preview
        const xlsxForm = buildMultipartForm(
            {},
            {
                fieldName: "file",
                filename: "modelo-importacao-financeiro-pfm.xlsx",
                contentType:
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                data: tplRes.rawPayload,
            },
        );
        const xlsxPreview = await app.inject({
            method: "POST",
            url: "/finance/entries-import/preview",
            remoteAddress: "198.51.100.219",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "content-type": xlsxForm.contentType,
            },
            payload: xlsxForm.payload,
        });
        expect(xlsxPreview.statusCode).toBe(200);
        const xlsxJson = xlsxPreview.json();
        expect(xlsxJson.detectedFormat).toBe("pfm_standard");
        expect(xlsxJson.headerErrors).toEqual([]);
        expect(xlsxJson.summary.validCount).toBe(2);
        expect(xlsxJson.summary.errorCount).toBe(0);

        // 1c. Corrupt PKZIP / PDF rejection must return 400
        const corruptZipForm = buildMultipartForm(
            {},
            {
                fieldName: "file",
                filename: "corrompida.xlsx",
                contentType:
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                data: Buffer.from("PK\x03\x04corrupt_payload", "latin1"),
            },
        );
        const corruptRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/preview",
            remoteAddress: "198.51.100.218",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "content-type": corruptZipForm.contentType,
            },
            payload: corruptZipForm.payload,
        });
        expect(corruptRes.statusCode).toBe(400);

        const pdfForm = buildMultipartForm(
            {},
            {
                fieldName: "file",
                filename: "fake.pdf",
                contentType: "application/pdf",
                data: Buffer.from("%PDF-1.4\n%fake\n", "latin1"),
            },
        );
        const pdfRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/preview",
            remoteAddress: "198.51.100.217",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "content-type": pdfForm.contentType,
            },
            payload: pdfForm.payload,
        });
        expect(pdfRes.statusCode).toBe(400);

        // 2. Observer cannot download/preview/commit (403)
        const obsRes = await app.inject({
            method: "GET",
            url: "/finance/entries-import/template",
            remoteAddress: "198.51.100.221",
            headers: { authorization: `Bearer ${observerToken}` },
        });
        expect(obsRes.statusCode).toBe(403);

        // Fetch seeded active expense category id
        const catRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            remoteAddress: "198.51.100.222",
            headers: { authorization: `Bearer ${financeToken}` },
        });
        expect(catRes.statusCode).toBe(200);
        const expenseCat = catRes
            .json()
            .categories.find(
                (c: { kind: string; code: string }) =>
                    c.kind === "operating_expense" || c.code === "3.02",
            );
        expect(expenseCat).toBeTruthy();

        // 3. Preview invalid-header spreadsheet
        const badForm = buildMultipartForm(
            {},
            {
                fieldName: "file",
                filename: "errada.csv",
                contentType: "text/csv",
                data: Buffer.from("coluna_a;coluna_b\nfoo;bar\n", "utf8"),
            },
        );
        const badPreview = await app.inject({
            method: "POST",
            url: "/finance/entries-import/preview",
            remoteAddress: "198.51.100.223",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "content-type": badForm.contentType,
            },
            payload: badForm.payload,
        });
        expect(badPreview.statusCode).toBe(200);
        expect(badPreview.json().detectedFormat).toBe("unknown");
        expect(badPreview.json().headerErrors.length).toBeGreaterThan(0);

        // 4. Preview real Nubank CSV format
        const nubankForm = buildMultipartForm(
            { defaultCategoryId: expenseCat.id },
            {
                fieldName: "file",
                filename: "Nubank_2027-01-11.csv",
                contentType: "text/csv",
                data: Buffer.from(SAMPLE_NUBANK_CSV, "utf8"),
            },
        );
        const nubankPreview = await app.inject({
            method: "POST",
            url: "/finance/entries-import/preview",
            remoteAddress: "198.51.100.224",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "content-type": nubankForm.contentType,
            },
            payload: nubankForm.payload,
        });
        expect(nubankPreview.statusCode).toBe(200);
        const nubankJson = nubankPreview.json();
        expect(nubankJson.detectedFormat).toBe("nubank_invoice");
        expect(nubankJson.suggestedDueDate).toBe("2027-01-11");
        expect(nubankJson.headerErrors).toEqual([]);
        expect(nubankJson.summary.validCount).toBe(19);
        expect(nubankJson.summary.skippedCount).toBe(1);
        expect(nubankJson.summary.errorCount).toBe(0);
        expect(nubankJson.rows[0].dueDate).toBe("2027-01-11");

        // 5. Commit 2 rows from Nubank preview + check idempotency replay
        const validRows = nubankJson.rows
            .filter((r: { status: string }) => r.status === "valid")
            .slice(0, 2);

        const idempKey = `import-test-${suffix}`;
        const commitPayload = {
            sourceFormat: "nubank_invoice",
            fileName: "Nubank_2027-01-11.csv",
            entries: validRows.map(
                (r: {
                    entryType: string;
                    description: string;
                    amountCents: number;
                    competenceDate: string;
                    issueDate: string;
                    dueDate: string;
                    categoryId: string;
                    counterpartyName: string | null;
                    documentNumber: string | null;
                    notes: string | null;
                }) => ({
                    entryType: r.entryType,
                    description: r.description,
                    amountCents: r.amountCents,
                    competenceDate: r.competenceDate,
                    issueDate: r.issueDate,
                    dueDate: r.dueDate,
                    categoryId: r.categoryId,
                    counterpartyName: r.counterpartyName,
                    documentNumber: r.documentNumber,
                    notes: r.notes,
                }),
            ),
        };

        const commitRes1 = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.225",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": idempKey,
            },
            payload: commitPayload,
        });
        expect(commitRes1.statusCode).toBe(201);
        expect(commitRes1.json().importedCount).toBe(2);

        // Replay must return identical payload without duplicating rows
        const commitRes2 = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.226",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": idempKey,
            },
            payload: commitPayload,
        });
        expect(commitRes2.statusCode).toBe(201);
        expect(commitRes2.json().entries.map((e: { id: string }) => e.id)).toEqual(
            commitRes1.json().entries.map((e: { id: string }) => e.id),
        );
    });

    it("enforces anti-leak download headers, multi-tenant isolation, IDOR blocking, file-size limits, and CSV formula neutralization", async () => {
        // Seed a completely separate Tenant B with a secret category name
        const tenantBId = uuidv7();
        const tenantBCatId = uuidv7();
        await db.insert(companies).values({
            id: tenantBId,
            motherId: tenantBId,
            accountType: "business",
            registeredCompanyName: `Empresa Isolada B ${suffix}`,
            tradeName: `Tenant B ${suffix}`,
            cnpj: makeValidCnpj(`88${suffix}`),
            active: true,
        });
        await db.insert(financialCategories).values({
            id: tenantBCatId,
            companyId: tenantBId,
            code: "9.99",
            name: "SEGREDO_TENANT_B_UNICO",
            kind: "operating_expense",
            active: true,
            isSystem: false,
        });

        try {
            // 1. Download template headers & multi-tenant zero-leak verification (even in raw XML bytes)
            const tplRes = await app.inject({
                method: "GET",
                url: "/finance/entries-import/template",
                remoteAddress: "198.51.100.230",
                headers: { authorization: `Bearer ${financeToken}` },
            });
            expect(tplRes.statusCode).toBe(200);
            expect(tplRes.headers["cache-control"]).toBe("private, no-store");
            expect(tplRes.headers["x-content-type-options"]).toBe("nosniff");
            expect(tplRes.headers["content-disposition"]).toContain(
                'attachment; filename="modelo-importacao-financeiro-pfm.xlsx"',
            );

            // Inspect every decompressed XML inside the downloaded zip to confirm zero tenant B data leak
            const extractedCsv = extractCsvFromXlsxBuffer(tplRes.rawPayload);
            expect(extractedCsv).not.toContain("SEGREDO_TENANT_B_UNICO");
            expect(tplRes.rawPayload.toString("latin1")).not.toContain("SEGREDO_TENANT_B_UNICO");

            // 2. Oversized (> 2 MB) & empty file rejection
            const oversizedForm = buildMultipartForm(
                {},
                {
                    fieldName: "file",
                    filename: "huge.csv",
                    contentType: "text/csv",
                    data: Buffer.alloc(2 * 1024 * 1024 + 64, "A"),
                },
            );
            const oversizedRes = await app.inject({
                method: "POST",
                url: "/finance/entries-import/preview",
                remoteAddress: "198.51.100.231",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "content-type": oversizedForm.contentType,
                },
                payload: oversizedForm.payload,
            });
            expect(oversizedRes.statusCode).toBe(400);

            const emptyForm = buildMultipartForm(
                {},
                {
                    fieldName: "file",
                    filename: "vazio.csv",
                    contentType: "text/csv",
                    data: Buffer.alloc(0),
                },
            );
            const emptyRes = await app.inject({
                method: "POST",
                url: "/finance/entries-import/preview",
                remoteAddress: "198.51.100.232",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "content-type": emptyForm.contentType,
                },
                payload: emptyForm.payload,
            });
            expect(emptyRes.statusCode).toBe(400);

            // 3. Adversarial XXE & ZIP Traversal HTTP rejections
            const xxeZip = buildAdversarialZip([
                {
                    name: "xl/worksheets/sheet1.xml",
                    data: Buffer.from(
                        '<!DOCTYPE x [<!ENTITY p SYSTEM "file:///etc/passwd">]><worksheet><sheetData/></worksheet>',
                        "utf8",
                    ),
                },
            ]);
            const xxeForm = buildMultipartForm(
                {},
                {
                    fieldName: "file",
                    filename: "xxe.xlsx",
                    contentType:
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    data: xxeZip,
                },
            );
            const xxeRes = await app.inject({
                method: "POST",
                url: "/finance/entries-import/preview",
                remoteAddress: "198.51.100.233",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "content-type": xxeForm.contentType,
                },
                payload: xxeForm.payload,
            });
            expect(xxeRes.statusCode).toBe(400);
            expect(xxeRes.body).not.toContain("root:x:0:0");

            const traversalZip = buildAdversarialZip([
                {
                    name: "../../../etc/passwd",
                    data: Buffer.from("root:x:0:0", "utf8"),
                },
            ]);
            const traversalForm = buildMultipartForm(
                {},
                {
                    fieldName: "file",
                    filename: "traversal.xlsx",
                    contentType:
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    data: traversalZip,
                },
            );
            const traversalRes = await app.inject({
                method: "POST",
                url: "/finance/entries-import/preview",
                remoteAddress: "198.51.100.234",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "content-type": traversalForm.contentType,
                },
                payload: traversalForm.payload,
            });
            expect(traversalRes.statusCode).toBe(400);

            // 4. Cross-tenant IDOR commit using Tenant B's categoryId must fail closed
            const idorRes = await app.inject({
                method: "POST",
                url: "/finance/entries-import/commit",
                remoteAddress: "198.51.100.235",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "idempotency-key": `idor-test-${suffix}`,
                },
                payload: {
                    sourceFormat: "pfm_standard",
                    fileName: "idor.xlsx",
                    entries: [
                        {
                            entryType: "payable",
                            description: "Tentativa IDOR outra empresa",
                            amountCents: 1500,
                            competenceDate: "2026-12-13",
                            issueDate: "2026-12-13",
                            dueDate: "2027-01-11",
                            categoryId: tenantBCatId,
                        },
                    ],
                },
            });
            expect(idorRes.statusCode).toBeGreaterThanOrEqual(400);
            expect(idorRes.statusCode).toBeLessThan(500);

            // 5. CSV Formula Injection defense end-to-end: commit '=HYPERLINK(...)' & verify export prefixes apostrophe
            const catRes = await app.inject({
                method: "GET",
                url: "/finance/categories",
                remoteAddress: "198.51.100.236",
                headers: { authorization: `Bearer ${financeToken}` },
            });
            const ownCatId = catRes.json().categories[0].id;
            const evilCommit = await app.inject({
                method: "POST",
                url: "/finance/entries-import/commit",
                remoteAddress: "198.51.100.237",
                headers: {
                    authorization: `Bearer ${financeToken}`,
                    "idempotency-key": `formula-test-${suffix}`,
                },
                payload: {
                    sourceFormat: "pfm_standard",
                    fileName: "formula.csv",
                    entries: [
                        {
                            entryType: "payable",
                            description: '=HYPERLINK("http://evil.local","clique")',
                            amountCents: 4200,
                            competenceDate: "2026-12-13",
                            issueDate: "2026-12-13",
                            dueDate: "2027-01-11",
                            categoryId: ownCatId,
                        },
                    ],
                },
            });
            expect(evilCommit.statusCode).toBe(201);

            const exportRes = await app.inject({
                method: "GET",
                url: "/finance/reports/export",
                remoteAddress: "198.51.100.238",
                headers: { authorization: `Bearer ${financeToken}` },
            });
            expect(exportRes.statusCode).toBe(200);
            expect(exportRes.headers["x-content-type-options"]).toBe("nosniff");
            expect(exportRes.body).toContain('\'=HYPERLINK');
        } finally {
            await db.delete(financialCategories).where(eq(financialCategories.companyId, tenantBId));
            await db.delete(companies).where(eq(companies.id, tenantBId));
        }
    });

    it("supports mixed batch commit with single entries, full installment groups, and pre-settled past installments", async () => {
        const catRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            remoteAddress: "198.51.100.239",
            headers: { authorization: `Bearer ${financeToken}` },
        });
        expect(catRes.statusCode).toBe(200);
        const catId = catRes.json().categories[0].id as string;

        const mixedKey = `mixed-inst-${suffix}`;
        const mixedPayload = {
            sourceFormat: "pfm_standard",
            fileName: "misto-parcelado.xlsx",
            entries: [
                {
                    entryType: "payable",
                    description: "Compra unica - iFood",
                    amountCents: 3198,
                    competenceDate: "2026-12-13",
                    issueDate: "2026-12-13",
                    dueDate: "2027-01-11",
                    categoryId: catId,
                },
                {
                    entryType: "payable",
                    description: "KaBuM! - NuPay - Parcela 3/4",
                    amountCents: 10000,
                    competenceDate: "2026-10-11",
                    issueDate: "2026-12-13",
                    dueDate: "2026-10-11",
                    categoryId: catId,
                    totalInstallments: 4,
                    installmentDueDay: 11,
                    installmentValueMode: "installment",
                    preSettlement: {
                        installments: [
                            {
                                installmentNumber: 1,
                                paidLate: true,
                                settledAt: "2026-10-15",
                                interestCents: 500,
                                fineCents: 0,
                            },
                        ],
                    },
                },
            ],
        };

        const res1 = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.240",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": mixedKey,
            },
            payload: mixedPayload,
        });
        expect(res1.statusCode).toBe(201);
        const body1 = res1.json();
        expect(body1.importedCount).toBe(5);
        // 3198 + (10000 + 500) + 10000 + 10000 + 10000 = 43698
        expect(body1.totalAmountCents).toBe(43698);

        const instRows = body1.entries.slice(1);
        expect(instRows.length).toBe(4);
        const groupIds = new Set(instRows.map((r: { installmentGroupId: string }) => r.installmentGroupId));
        expect(groupIds.size).toBe(1);
        expect(instRows[0].description).toBe("KaBuM! - NuPay (1/4)");
        expect(instRows[0].status).toBe("paid");
        expect(instRows[0].netAmountCents).toBe(10500);
        expect(instRows[3].description).toBe("KaBuM! - NuPay (4/4)");
        expect(instRows[3].dueDate).toBe("2027-01-11");
        expect(instRows[3].status).toBe("pending");

        // Idempotency replay returns identical 5 IDs
        const res2 = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.241",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": mixedKey,
            },
            payload: mixedPayload,
        });
        expect(res2.statusCode).toBe(201);
        expect(res2.json().entries.map((e: { id: string }) => e.id)).toEqual(
            body1.entries.map((e: { id: string }) => e.id),
        );
    });

    it("enforces security guards on installment import commit (future preSettlement, out-of-range installment, missing dueDay, 1000-row cap, overflow)", async () => {
        const catRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            remoteAddress: "198.51.100.242",
            headers: { authorization: `Bearer ${financeToken}` },
        });
        const catId = catRes.json().categories[0].id as string;

        // 1. Future installment marked as pre-settled must fail (400)
        const futurePreRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.243",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": `sec-future-${suffix}`,
            },
            payload: {
                sourceFormat: "pfm_standard",
                fileName: "sec.xlsx",
                entries: [
                    {
                        entryType: "payable",
                        description: "Tentativa parcela futura quitada",
                        amountCents: 5000,
                        competenceDate: "2028-01-11",
                        issueDate: "2026-12-13",
                        dueDate: "2028-01-11",
                        categoryId: catId,
                        totalInstallments: 2,
                        installmentDueDay: 11,
                        preSettlement: {
                            installments: [
                                {
                                    installmentNumber: 1,
                                    paidLate: false,
                                    interestCents: 0,
                                    fineCents: 0,
                                },
                            ],
                        },
                    },
                ],
            },
        });
        expect(futurePreRes.statusCode).toBe(400);

        // 2. installmentNumber > totalInstallments must fail schema validation (400)
        const badInstNumRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.244",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": `sec-num-${suffix}`,
            },
            payload: {
                sourceFormat: "pfm_standard",
                fileName: "sec.xlsx",
                entries: [
                    {
                        entryType: "payable",
                        description: "Parcela fora do intervalo",
                        amountCents: 5000,
                        competenceDate: "2026-10-11",
                        issueDate: "2026-12-13",
                        dueDate: "2026-10-11",
                        categoryId: catId,
                        totalInstallments: 4,
                        installmentDueDay: 11,
                        preSettlement: {
                            installments: [
                                {
                                    installmentNumber: 5,
                                    paidLate: false,
                                    interestCents: 0,
                                    fineCents: 0,
                                },
                            ],
                        },
                    },
                ],
            },
        });
        expect(badInstNumRes.statusCode).toBe(400);

        // 3. Installments > 1 without installmentDueDay must fail (400)
        const missingDueDayRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.245",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": `sec-day-${suffix}`,
            },
            payload: {
                sourceFormat: "pfm_standard",
                fileName: "sec.xlsx",
                entries: [
                    {
                        entryType: "payable",
                        description: "Sem dia vencimento",
                        amountCents: 5000,
                        competenceDate: "2027-01-11",
                        issueDate: "2026-12-13",
                        dueDate: "2027-01-11",
                        categoryId: catId,
                        totalInstallments: 3,
                    },
                ],
            },
        });
        expect(missingDueDayRes.statusCode).toBe(400);

        // 4. Expanded entries > 1000 cap (17 x 60 = 1020) must return 400
        const hugeBatchRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.246",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": `sec-cap-${suffix}`,
            },
            payload: {
                sourceFormat: "pfm_standard",
                fileName: "sec.xlsx",
                entries: Array.from({ length: 17 }, (_v, idx) => ({
                    entryType: "payable" as const,
                    description: `Lote gigante ${idx + 1}`,
                    amountCents: 1000,
                    competenceDate: "2027-01-11",
                    issueDate: "2026-12-13",
                    dueDate: "2027-01-11",
                    categoryId: catId,
                    totalInstallments: 60,
                    installmentDueDay: 11,
                })),
            },
        });
        expect(hugeBatchRes.statusCode).toBe(400);

        // 5. Monetary overflow (amountCents * totalInstallments > MAX_SAFE_INTEGER) must return 400
        const overflowRes = await app.inject({
            method: "POST",
            url: "/finance/entries-import/commit",
            remoteAddress: "198.51.100.247",
            headers: {
                authorization: `Bearer ${financeToken}`,
                "idempotency-key": `sec-ovf-${suffix}`,
            },
            payload: {
                sourceFormat: "pfm_standard",
                fileName: "sec.xlsx",
                entries: [
                    {
                        entryType: "payable",
                        description: "Overflow monetario",
                        amountCents: 800_000_000_000_000,
                        competenceDate: "2027-01-11",
                        issueDate: "2026-12-13",
                        dueDate: "2027-01-11",
                        categoryId: catId,
                        totalInstallments: 20,
                        installmentDueDay: 11,
                        installmentValueMode: "installment",
                    },
                ],
            },
        });
        expect(overflowRes.statusCode).toBe(400);
    });
});
