import { sanitizeCsvCell } from "@/lib/finance/csv";
import { centsToSafeNumber, type EntryType } from "@/lib/finance/money";
import { isValidIsoCalendarDate } from "@/router/private/finance/finance.schemas";

export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 500;

export const PFM_IMPORT_HEADERS = [
    "tipo (OBRIGATORIO)",
    "descricao (OBRIGATORIO)",
    "valor_reais (OBRIGATORIO)",
    "data_vencimento (OBRIGATORIO)",
    "categoria_codigo (OBRIGATORIO)",
    "data_competencia (OPCIONAL)",
    "contraparte (OPCIONAL)",
    "centro_custo_codigo (OPCIONAL)",
    "numero_documento (OPCIONAL)",
    "observacoes (OPCIONAL)",
] as const;

export type ImportSourceFormat = "pfm_standard" | "nubank_invoice";

export interface ImportCategoryOption {
    id: string;
    code: string;
    name: string;
    kind: string;
}

export interface ImportCostCenterOption {
    id: string;
    code: string;
    name: string;
}

export interface ImportPreviewRow {
    rowNumber: number;
    status: "valid" | "error" | "skipped";
    reason: string | null;
    entryType: EntryType;
    description: string;
    amountCents: number;
    competenceDate: string;
    issueDate: string;
    dueDate: string;
    categoryId: string | null;
    categoryCode: string | null;
    categoryName: string | null;
    costCenterId: string | null;
    costCenterCode: string | null;
    counterpartyName: string | null;
    documentNumber: string | null;
    notes: string | null;
}

export interface ImportPreviewResult {
    detectedFormat: ImportSourceFormat | "unknown";
    fileName: string;
    suggestedDueDate: string | null;
    headerErrors: string[];
    summary: {
        totalRows: number;
        validCount: number;
        errorCount: number;
        skippedCount: number;
        totalAmountCents: number;
    };
    rows: ImportPreviewRow[];
}

function getTodayIsoBrt(): string {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value ?? "2026";
    const m = parts.find((p) => p.type === "month")?.value ?? "01";
    const d = parts.find((p) => p.type === "day")?.value ?? "01";
    return `${y}-${m}-${d}`;
}

/**
 * Gera a planilha modelo oficial em CSV (UTF-8 com BOM, separada por ;)
 * com instruções claras dos campos OBRIGATÓRIOS vs OPCIONAIS e códigos reais da conta.
 */
export function buildImportTemplateCsv(input: {
    categories: ImportCategoryOption[];
    costCenters: ImportCostCenterOption[];
    accountType: "business" | "personal";
}): string {
    const todayIso = getTodayIsoBrt();
    const [y, m] = todayIso.split("-");
    const exampleDueBr = `15/${m}/${y}`;
    const exampleCompBr = `01/${m}/${y}`;

    const expenseCat =
        input.categories.find(
            (c) =>
                c.kind === "operating_expense" ||
                c.kind === "direct_cost" ||
                c.kind === "financial_result",
        ) ?? input.categories[0];
    const revenueCat =
        input.categories.find((c) => c.kind === "revenue") ?? input.categories[0];

    const categoryHint = input.categories
        .slice(0, 12)
        .map((c) => `${c.code}=${c.name}`)
        .join(" | ");
    const costCenterHint =
        input.costCenters.length > 0
            ? input.costCenters
                  .slice(0, 8)
                  .map((cc) => `${cc.code}=${cc.name}`)
                  .join(" | ")
            : "Nenhum centro de custo ativo cadastrado ainda";

    const instructions = [
        "# MODELO OFICIAL DE IMPORTACAO FINANCEIRA - PFM",
        "# REGRA IMPORTANTE: Mantenha exatamente os titulos das colunas da linha de cabecalho. Linhas iniciadas por # sao ignoradas automaticamente no upload.",
        "# COLUNAS OBRIGATORIAS (5): tipo (A Pagar | A Receber), descricao, valor_reais (ex.: 150,00), data_vencimento (DD/MM/AAAA ou AAAA-MM-DD), categoria_codigo.",
        "# COLUNAS OPCIONAIS (5): data_competencia (se vazio usa data_vencimento), contraparte, centro_custo_codigo, numero_documento, observacoes.",
        `# CODIGOS DE CATEGORIA DISPONIVEIS NESTA CONTA (${input.accountType === "personal" ? "Uso Pessoal CPF" : "Empresa CNPJ"}): ${categoryHint || "Nenhuma"}`,
        `# CODIGOS DE CENTRO DE CUSTO DISPONIVEIS: ${costCenterHint}`,
        "# EXEMPLO PRATICO: Apague ou substitua as 2 linhas de exemplo abaixo antes de importar sua planilha definitiva.",
    ];

    const headerLine = PFM_IMPORT_HEADERS.map(sanitizeCsvCell).join(";");

    const sampleRows = [
        [
            "A Pagar",
            "Combustivel frota - exemplo",
            "150,00",
            exampleDueBr,
            expenseCat?.code ?? "3.02",
            exampleCompBr,
            "Posto Avenida Brasil",
            input.costCenters[0]?.code ?? "",
            "NF-1025",
            "Exemplo de despesa (substitua ou remova)",
        ],
        [
            "A Receber",
            "Mensalidade de servico - exemplo",
            "1200,00",
            exampleDueBr,
            revenueCat?.code ?? "1.01",
            exampleCompBr,
            "Cliente Exemplo Ltda",
            input.costCenters[0]?.code ?? "",
            "FAT-2026-01",
            "Exemplo de receita (substitua ou remova)",
        ],
    ];

    const bodyLines = sampleRows.map((row) =>
        row.map(sanitizeCsvCell).join(";"),
    );

    return `\uFEFF${[...instructions, headerLine, ...bodyLines].join("\r\n")}\r\n`;
}

function splitCsvLine(line: string, delimiter: string): string[] {
    const cells: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i += 1;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === delimiter && !inQuotes) {
            cells.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }

    cells.push(current.trim());
    return cells;
}

function detectDelimiter(headerLine: string): ";" | "," {
    let semiCount = 0;
    let commaCount = 0;
    let inQuotes = false;

    for (let i = 0; i < headerLine.length; i++) {
        const ch = headerLine[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
        } else if (!inQuotes) {
            if (ch === ";") semiCount += 1;
            if (ch === ",") commaCount += 1;
        }
    }

    return semiCount >= commaCount ? ";" : ",";
}

export function parseCsvText(rawText: string): {
    delimiter: ";" | ",";
    headers: string[];
    records: Array<{ rowNumber: number; cells: string[] }>;
} {
    const cleaned = rawText.replace(/^\uFEFF/, "");
    const rawLines = cleaned.split(/\r\n|\n|\r/);

    const nonCommentLines: Array<{ lineNumber: number; text: string }> = [];
    for (let idx = 0; idx < rawLines.length; idx++) {
        const text = rawLines[idx] ?? "";
        const trimmed = text.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        nonCommentLines.push({ lineNumber: idx + 1, text });
    }

    if (nonCommentLines.length === 0) {
        return { delimiter: ";", headers: [], records: [] };
    }

    const headerEntry = nonCommentLines[0];
    const delimiter = detectDelimiter(headerEntry.text);
    const headers = splitCsvLine(headerEntry.text, delimiter);
    const records = nonCommentLines.slice(1).map((entry) => ({
        rowNumber: entry.lineNumber,
        cells: splitCsvLine(entry.text, delimiter),
    }));

    return { delimiter, headers, records };
}

function normalizeHeaderName(raw: string): string {
    return raw
        .replace(/^['"]+|['"]+$/g, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/\((obrigatorio|opcional)\)/g, "")
        .replace(/\*/g, "")
        .trim()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
}

function stripFormulaGuard(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.startsWith("'")) {
        return trimmed.slice(1).trim();
    }
    return trimmed;
}

/**
 * Faz parsing seguro para centavos inteiros com sinal, aceitando formatos BR
 * ("28,98", "1.234,56", "- 2.062,20", "R$ 150,50") e US ("28.98", "-2062.20").
 */
export function parseMoneyToSignedCents(raw: string): number | null {
    const cleaned = stripFormulaGuard(raw)
        .replace(/R\$/gi, "")
        .replace(/\s+/g, "");
    if (!cleaned) return null;

    let sign = 1n;
    let unsigned = cleaned;
    if (unsigned.startsWith("-")) {
        sign = -1n;
        unsigned = unsigned.slice(1);
    } else if (unsigned.startsWith("+")) {
        unsigned = unsigned.slice(1);
    }

    if (!unsigned || !/^[\d.,]+$/.test(unsigned)) {
        return null;
    }

    let normalizedDecimal = "";
    const hasComma = unsigned.includes(",");
    const hasDot = unsigned.includes(".");

    if (hasComma && hasDot) {
        if (unsigned.lastIndexOf(",") > unsigned.lastIndexOf(".")) {
            // Ex.: 2.062,20
            normalizedDecimal = unsigned.replace(/\./g, "").replace(",", ".");
        } else {
            // Ex.: 2,062.20
            normalizedDecimal = unsigned.replace(/,/g, "");
        }
    } else if (hasComma) {
        const parts = unsigned.split(",");
        if (parts.length > 2 || parts[1].length > 2) return null;
        normalizedDecimal = `${parts[0]}.${parts[1]}`;
    } else if (hasDot) {
        const parts = unsigned.split(".");
        if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
            // Ex.: 1.250 (milhar sem centavos)
            normalizedDecimal = unsigned.replace(/\./g, "");
        } else if (parts.length === 2 && parts[1].length <= 2) {
            normalizedDecimal = unsigned;
        } else {
            return null;
        }
    } else {
        normalizedDecimal = unsigned;
    }

    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalizedDecimal);
    if (!match) return null;

    const whole = BigInt(match[1]);
    const frac = BigInt((match[2] ?? "").padEnd(2, "0"));
    const cents = sign * (whole * 100n + frac);

    try {
        return centsToSafeNumber(cents);
    } catch {
        return null;
    }
}

export function parseFlexibleDateToIso(raw: string): string | null {
    const value = stripFormulaGuard(raw);
    if (!value) return null;

    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return isValidIsoCalendarDate(value) ? value : null;
    }

    const brMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
    if (brMatch) {
        const iso = `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
        return isValidIsoCalendarDate(iso) ? iso : null;
    }

    return null;
}

export function extractDateFromFilename(fileName: string): string | null {
    const match = /(\d{4}-\d{2}-\d{2})/.exec(fileName);
    if (!match) return null;
    return isValidIsoCalendarDate(match[1]) ? match[1] : null;
}

function parseEntryTypeValue(raw: string): EntryType | null {
    const norm = stripFormulaGuard(raw)
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();

    if (
        norm === "a pagar" ||
        norm === "pagar" ||
        norm === "despesa" ||
        norm === "saida" ||
        norm === "payable"
    ) {
        return "payable";
    }
    if (
        norm === "a receber" ||
        norm === "receber" ||
        norm === "receita" ||
        norm === "entrada" ||
        norm === "receivable"
    ) {
        return "receivable";
    }
    return null;
}

function extractNubankCounterparty(title: string): string {
    const cleaned = title
        .replace(/\s*-\s*(?:Parcela\s*)?\d+\/\d+\s*$/i, "")
        .replace(/^(?:Boleto no Crédito|Pix no Crédito)\s*-\s*/i, "")
        .trim();
    return (cleaned || title).slice(0, 120);
}

const REQUIRED_PFM_COLUMNS = [
    { key: "tipo", label: "tipo (OBRIGATORIO)" },
    { key: "descricao", label: "descricao (OBRIGATORIO)" },
    { key: "valor_reais", label: "valor_reais (OBRIGATORIO)" },
    { key: "data_vencimento", label: "data_vencimento (OBRIGATORIO)" },
    { key: "categoria_codigo", label: "categoria_codigo (OBRIGATORIO)" },
] as const;

export function parseAndValidateImportCsv(input: {
    csvText: string;
    fileName: string;
    categories: ImportCategoryOption[];
    costCenters: ImportCostCenterOption[];
    defaultCategoryId?: string | null;
    defaultDueDate?: string | null;
    defaultCostCenterId?: string | null;
}): ImportPreviewResult {
    const cleanFileName = input.fileName.trim() || "planilha.csv";
    const suggestedDueDate = extractDateFromFilename(cleanFileName);
    const parsed = parseCsvText(input.csvText);

    if (parsed.headers.length === 0) {
        return {
            detectedFormat: "unknown",
            fileName: cleanFileName,
            suggestedDueDate,
            headerErrors: [
                "O arquivo CSV está vazio ou contém apenas linhas de comentário.",
            ],
            summary: {
                totalRows: 0,
                validCount: 0,
                errorCount: 0,
                skippedCount: 0,
                totalAmountCents: 0,
            },
            rows: [],
        };
    }

    const normalizedHeaders = parsed.headers.map(normalizeHeaderName);
    const isNubank =
        normalizedHeaders.length >= 3 &&
        normalizedHeaders[0] === "date" &&
        normalizedHeaders[1] === "title" &&
        normalizedHeaders[2] === "amount";

    const catByCode = new Map<string, ImportCategoryOption>();
    const catById = new Map<string, ImportCategoryOption>();
    for (const c of input.categories) {
        catByCode.set(c.code.trim().toLowerCase(), c);
        catById.set(c.id, c);
    }

    const ccByCode = new Map<string, ImportCostCenterOption>();
    const ccById = new Map<string, ImportCostCenterOption>();
    for (const cc of input.costCenters) {
        ccByCode.set(cc.code.trim().toLowerCase(), cc);
        ccById.set(cc.id, cc);
    }

    if (parsed.records.length === 0) {
        return {
            detectedFormat: isNubank ? "nubank_invoice" : "pfm_standard",
            fileName: cleanFileName,
            suggestedDueDate,
            headerErrors: [
                "Nenhuma linha de lançamento encontrada abaixo do cabeçalho.",
            ],
            summary: {
                totalRows: 0,
                validCount: 0,
                errorCount: 0,
                skippedCount: 0,
                totalAmountCents: 0,
            },
            rows: [],
        };
    }

    if (parsed.records.length > MAX_IMPORT_ROWS) {
        return {
            detectedFormat: isNubank ? "nubank_invoice" : "pfm_standard",
            fileName: cleanFileName,
            suggestedDueDate,
            headerErrors: [
                `A planilha possui ${parsed.records.length} linhas; o limite máximo por importação é de ${MAX_IMPORT_ROWS} lançamentos.`,
            ],
            summary: {
                totalRows: parsed.records.length,
                validCount: 0,
                errorCount: 0,
                skippedCount: 0,
                totalAmountCents: 0,
            },
            rows: [],
        };
    }

    const rows: ImportPreviewRow[] = [];

    if (isNubank) {
        const defaultCat = input.defaultCategoryId
            ? catById.get(input.defaultCategoryId) ?? null
            : null;
        const defaultCc = input.defaultCostCenterId
            ? ccById.get(input.defaultCostCenterId) ?? null
            : null;
        const docBase = cleanFileName.replace(/\.csv$/i, "").slice(0, 80);

        for (const rec of parsed.records) {
            const rawDate = rec.cells[0] ?? "";
            const rawTitle = rec.cells[1] ?? "";
            const rawAmount = rec.cells[2] ?? "";

            const txDate = parseFlexibleDateToIso(rawDate);
            const description = stripFormulaGuard(rawTitle).slice(0, 240);
            const signedCents = parseMoneyToSignedCents(rawAmount);
            const effectiveDueDate =
                (input.defaultDueDate && parseFlexibleDateToIso(input.defaultDueDate)) ??
                suggestedDueDate ??
                txDate ??
                getTodayIsoBrt();

            if (signedCents !== null && signedCents < 0) {
                rows.push({
                    rowNumber: rec.rowNumber,
                    status: "skipped",
                    reason: "Crédito/pagamento da fatura (valor negativo ignorado por padrão).",
                    entryType: "payable",
                    description: description || "Crédito na fatura",
                    amountCents: Math.abs(signedCents),
                    competenceDate: txDate ?? effectiveDueDate,
                    issueDate: txDate ?? effectiveDueDate,
                    dueDate: effectiveDueDate,
                    categoryId: defaultCat?.id ?? null,
                    categoryCode: defaultCat?.code ?? null,
                    categoryName: defaultCat?.name ?? null,
                    costCenterId: defaultCc?.id ?? null,
                    costCenterCode: defaultCc?.code ?? null,
                    counterpartyName: description ? extractNubankCounterparty(description) : null,
                    documentNumber: docBase || null,
                    notes: `Importado de fatura CSV (${cleanFileName})`,
                });
                continue;
            }

            const rowErrors: string[] = [];
            if (!txDate) {
                rowErrors.push("Data da transação inválida");
            }
            if (description.length < 2) {
                rowErrors.push("Título/descrição inválido");
            }
            if (signedCents === null || signedCents <= 0) {
                rowErrors.push("Valor monetário inválido");
            }
            if (!defaultCat) {
                rowErrors.push("Selecione uma categoria padrão para a fatura");
            }

            const validDate = txDate ?? effectiveDueDate;
            rows.push({
                rowNumber: rec.rowNumber,
                status: rowErrors.length > 0 ? "error" : "valid",
                reason: rowErrors.length > 0 ? rowErrors.join("; ") : null,
                entryType: "payable",
                description: description || "(sem descrição)",
                amountCents: signedCents && signedCents > 0 ? signedCents : 0,
                competenceDate: validDate,
                issueDate: validDate,
                dueDate: effectiveDueDate,
                categoryId: defaultCat?.id ?? null,
                categoryCode: defaultCat?.code ?? null,
                categoryName: defaultCat?.name ?? null,
                costCenterId: defaultCc?.id ?? null,
                costCenterCode: defaultCc?.code ?? null,
                counterpartyName: description ? extractNubankCounterparty(description) : null,
                documentNumber: docBase || null,
                notes: `Importado de fatura CSV (${cleanFileName})`,
            });
        }
    } else {
        // Padrão PFM: valida colunas obrigatórias
        const headerIndexMap = new Map<string, number>();
        normalizedHeaders.forEach((h, i) => {
            if (h && !headerIndexMap.has(h)) {
                headerIndexMap.set(h, i);
            }
        });

        const missingColumns = REQUIRED_PFM_COLUMNS.filter(
            (col) => !headerIndexMap.has(col.key),
        );

        if (missingColumns.length > 0) {
            return {
                detectedFormat: "unknown",
                fileName: cleanFileName,
                suggestedDueDate: null,
                headerErrors: [
                    `A planilha não segue o padrão oficial PFM nem o formato de fatura Nubank (date, title, amount). Colunas obrigatórias ausentes: ${missingColumns.map((c) => c.label).join(", ")}. Baixe a Planilha Modelo PFM e mantenha exatamente o cabeçalho.`,
                ],
                summary: {
                    totalRows: parsed.records.length,
                    validCount: 0,
                    errorCount: 0,
                    skippedCount: 0,
                    totalAmountCents: 0,
                },
                rows: [],
            };
        }

        const getCol = (cells: string[], key: string): string => {
            const idx = headerIndexMap.get(key);
            return idx !== undefined ? (cells[idx] ?? "") : "";
        };

        for (const rec of parsed.records) {
            const rawType = getCol(rec.cells, "tipo");
            const rawDesc = stripFormulaGuard(getCol(rec.cells, "descricao"));
            const rawValue = getCol(rec.cells, "valor_reais");
            const rawDue = getCol(rec.cells, "data_vencimento");
            const rawCat = stripFormulaGuard(getCol(rec.cells, "categoria_codigo"));
            const rawComp = getCol(rec.cells, "data_competencia");
            const rawCounterparty = stripFormulaGuard(getCol(rec.cells, "contraparte"));
            const rawCc = stripFormulaGuard(getCol(rec.cells, "centro_custo_codigo"));
            const rawDoc = stripFormulaGuard(getCol(rec.cells, "numero_documento"));
            const rawNotes = stripFormulaGuard(getCol(rec.cells, "observacoes"));

            const rowErrors: string[] = [];

            const parsedType = parseEntryTypeValue(rawType);
            if (!parsedType) {
                rowErrors.push("Coluna tipo (OBRIGATORIO) deve ser 'A Pagar' ou 'A Receber'");
            }

            const description = rawDesc.trim().slice(0, 240);
            if (description.length < 2) {
                rowErrors.push("Coluna descricao (OBRIGATORIO) precisa de ao menos 2 caracteres");
            }

            const signedCents = parseMoneyToSignedCents(rawValue);
            if (signedCents === null || signedCents <= 0) {
                rowErrors.push("Coluna valor_reais (OBRIGATORIO) inválida ou menor/igual a zero");
            }

            const dueDate = parseFlexibleDateToIso(rawDue);
            if (!dueDate) {
                rowErrors.push("Coluna data_vencimento (OBRIGATORIO) deve estar em DD/MM/AAAA ou AAAA-MM-DD");
            }

            const matchedCat = rawCat
                ? catByCode.get(rawCat.toLowerCase()) ?? null
                : null;
            if (!rawCat) {
                rowErrors.push("Coluna categoria_codigo (OBRIGATORIO) não preenchida");
            } else if (!matchedCat) {
                rowErrors.push(`Código de categoria '${rawCat}' não encontrado nesta conta`);
            }

            let competenceDate = dueDate ?? getTodayIsoBrt();
            if (rawComp.trim()) {
                const parsedComp = parseFlexibleDateToIso(rawComp);
                if (!parsedComp) {
                    rowErrors.push("Coluna data_competencia (OPCIONAL) inválida");
                } else {
                    competenceDate = parsedComp;
                }
            }

            let matchedCc: ImportCostCenterOption | null = null;
            if (rawCc) {
                matchedCc = ccByCode.get(rawCc.toLowerCase()) ?? null;
                if (!matchedCc) {
                    rowErrors.push(`Centro de custo '${rawCc}' não encontrado nesta conta`);
                }
            }

            rows.push({
                rowNumber: rec.rowNumber,
                status: rowErrors.length > 0 ? "error" : "valid",
                reason: rowErrors.length > 0 ? rowErrors.join("; ") : null,
                entryType: parsedType ?? "payable",
                description: description || "(sem descrição)",
                amountCents: signedCents && signedCents > 0 ? signedCents : 0,
                competenceDate,
                issueDate: competenceDate,
                dueDate: dueDate ?? getTodayIsoBrt(),
                categoryId: matchedCat?.id ?? null,
                categoryCode: matchedCat?.code ?? (rawCat || null),
                categoryName: matchedCat?.name ?? null,
                costCenterId: matchedCc?.id ?? null,
                costCenterCode: matchedCc?.code ?? (rawCc || null),
                counterpartyName: rawCounterparty ? rawCounterparty.slice(0, 120) : null,
                documentNumber: rawDoc ? rawDoc.slice(0, 80) : null,
                notes: rawNotes ? rawNotes.slice(0, 1000) : null,
            });
        }
    }

    let validCount = 0;
    let errorCount = 0;
    let skippedCount = 0;
    let totalAmountCents = 0;

    for (const r of rows) {
        if (r.status === "valid") {
            validCount += 1;
            totalAmountCents += r.amountCents;
        } else if (r.status === "error") {
            errorCount += 1;
        } else {
            skippedCount += 1;
        }
    }

    return {
        detectedFormat: isNubank ? "nubank_invoice" : "pfm_standard",
        fileName: cleanFileName,
        suggestedDueDate: isNubank ? suggestedDueDate : null,
        headerErrors: [],
        summary: {
            totalRows: rows.length,
            validCount,
            errorCount,
            skippedCount,
            totalAmountCents,
        },
        rows,
    };
}
