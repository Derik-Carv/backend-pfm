import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildSafeNfArchivePath } from "@/lib/archivePath";
import type { NfCreateInput } from "../nf.schemas";

export const MAX_NF_PDF_BYTES = 10 * 1024 * 1024;
const MAX_NF_PDF_PAGES = 20;
const PDF_PARSE_TIMEOUT_MS = 10_000;
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

type NfPdfField = "numberNf" | "acessKey" | "emissionDate" | "totalValue";

export function assertValidPdfBuffer(buffer: Buffer): void {
    if (buffer.length === 0) {
        throw new Error("EMPTY_FILE");
    }
    if (buffer.length > MAX_NF_PDF_BYTES) {
        throw new Error("PDF_FILE_TOO_LARGE");
    }
    if (buffer.length < PDF_MAGIC.length || !buffer.subarray(0, 5).equals(PDF_MAGIC)) {
        throw new Error("INVALID_FILE_TYPE");
    }
}

export class NfPdfInconsistencyError extends Error {
    constructor(
        public readonly inconsistencies: Array<{
            field: NfPdfField;
            sentValue: string | number;
            pdfValue: string | number | null;
        }>,
    ) {
        super("NF_PDF_INCONSISTENT");
    }
}

function normalizeDocumentNumber(value: string): string {
    const cleaned = value.trim();
    const digitsAndDotsRemoved = cleaned.replace(/[.\s]/g, "");
    if (/^\d+$/.test(digitsAndDotsRemoved)) {
        return digitsAndDotsRemoved.replace(/^0+(?=\d)/, "");
    }
    return cleaned.toUpperCase();
}

function normalizeAccessKey(value: string): string {
    return value.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function extractTextValue(text: string, label: string, pattern: RegExp) {
    const labelIndex = text.indexOf(label);
    if (labelIndex < 0) return null;

    return text.slice(labelIndex + label.length).match(pattern)?.[1] ?? null;
}

function extractRegexAfterLabel(
    text: string,
    labelPattern: RegExp,
    valuePattern: RegExp,
): string | null {
    const match = labelPattern.exec(text);
    if (!match) return null;
    const start = match.index + match[0].length;
    return text.slice(start, start + 180).match(valuePattern)?.[1] ?? null;
}

function normalizePdfDate(value: string) {
    const match = value.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (match) return `${match[3]}-${match[2]}-${match[1]}`;
    const isoMatch = value.match(/(\d{4})-(\d{2})-(\d{2})/);
    return isoMatch ? `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}` : value;
}

function normalizePdfMoney(value: string) {
    const cleaned = value.trim();
    if (!cleaned) return Number.NaN;
    const normalized = cleaned.includes(",")
        ? cleaned.replace(/\./g, "").replace(",", ".")
        : /^\d{1,3}(?:\.\d{3})+$/.test(cleaned)
          ? cleaned.replace(/\./g, "")
          : cleaned;
    return Number(normalized);
}

function toCents(value: number): number {
    return Math.round(value * 100);
}

function formatMoneyVariants(value: number): string[] {
    const fixed = value.toFixed(2);
    const [intPart, decPart] = fixed.split(".");
    const intWithDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
    return Array.from(
        new Set([`${intWithDots},${decPart}`, `${intPart},${decPart}`, fixed]),
    );
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNationalNfseText(text: string): boolean {
    const upper = text.toUpperCase();
    return (
        upper.includes("NÚMERO DA NFS-E") ||
        upper.includes("NUMERO DA NFS-E") ||
        upper.includes("DANFSE")
    );
}

function extractMultiDocNumber(text: string): string | null {
    const nfseNum = extractTextValue(text, "NÚMERO DA NFS-e", /\s*(\d+)/);
    if (nfseNum) return nfseNum;

    return (
        extractRegexAfterLabel(
            text,
            /(?:DANFE|DACTE|NÚMERO DA NFS-e|NUMERO DA NFS-e|NÚMERO DA NOTA|NUMERO DA NOTA|NÚMERO|NUMERO)\s*(?:N[º°o.]\s*)?/i,
            /^\s*[:#-]?\s*(\d{1,3}(?:\.\d{3})+|\d+)/,
        ) ??
        text.match(/\bN[º°]\s*[:#]?\s*(\d{1,3}(?:\.\d{3})+|\d+)\b/i)?.[1] ??
        null
    );
}

function extractMultiDocAccessKey(text: string): string | null {
    const nfseKey = extractTextValue(
        text,
        "CHAVE DE ACESSO DA NFS-e",
        /\s*([A-Za-z0-9]{50}|[A-Za-z0-9]{44})(?![A-Za-z0-9])/,
    );
    if (nfseKey) return normalizeAccessKey(nfseKey);

    const labeledKey = extractRegexAfterLabel(
        text,
        /CHAVE DE ACESSO(?:\s+DA\s+[A-Z0-9-]+)?\s*[:#-]?\s*/i,
        /^\s*((?:[A-Za-z0-9]{4}\s+){10}[A-Za-z0-9]{4}|[A-Za-z0-9]{50}|[A-Za-z0-9]{44})(?![A-Za-z0-9])/,
    );
    if (labeledKey) return normalizeAccessKey(labeledKey);

    const grouped44 = text.match(/(?<!\d)((?:\d{4}\s+){10}\d{4})(?!\d)/)?.[1];
    if (grouped44) return normalizeAccessKey(grouped44);

    const plain44or50 = text.match(
        /(?<![A-Za-z0-9])([A-Za-z0-9]{50}|\d{44})(?![A-Za-z0-9])/,
    )?.[1];
    return plain44or50 ? normalizeAccessKey(plain44or50) : null;
}

function extractMultiDocEmissionDate(text: string): string {
    const nfseDate = extractTextValue(
        text,
        "DATA E HORA DA EMISSÃO DA NFS-e",
        /\s*(\d{2}\/\d{2}\/\d{4})/,
    );
    if (nfseDate) return normalizePdfDate(nfseDate);

    const labeledDate = extractRegexAfterLabel(
        text,
        /DATA\s+(?:E\s+HORA\s+)?(?:DA\s+|DE\s+)?EMISS[ÃA]O(?:\s+DA\s+[A-Z0-9-]+)?\s*[:#-]?\s*/i,
        /(\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2})/,
    );
    if (labeledDate) return normalizePdfDate(labeledDate);

    const shortLabelDate = extractRegexAfterLabel(
        text,
        /\bEMISS[ÃA]O\s*[:#-]\s*/i,
        /(\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2})/,
    );
    return shortLabelDate ? normalizePdfDate(shortLabelDate) : "";
}

function extractMultiDocTotalValue(text: string): number {
    const candidates: Array<string | null> = [
        extractTextValue(
            text,
            "VALOR TOTAL DA NFS-e VALOR DA OPERAÇÃO / SERVIÇO",
            /R\$\s*([\d.,]+)/,
        ),
        extractRegexAfterLabel(
            text,
            /VALOR\s+TOTAL\s+DA\s+NOTA\s*[:#-]?\s*/i,
            /(?:R\$\s*)?([\d.,]+)/i,
        ),
        extractRegexAfterLabel(
            text,
            /VALOR\s+TOTAL\s+DO\s+SERVI[ÇC]O\s*[:#-]?\s*/i,
            /(?:R\$\s*)?([\d.,]+)/i,
        ),
        extractRegexAfterLabel(
            text,
            /VALOR\s+A\s+RECEBER\s*[:#-]?\s*/i,
            /(?:R\$\s*)?([\d.,]+)/i,
        ),
        extractRegexAfterLabel(
            text,
            /VALOR\s+A\s+PAGAR\s*[:#-]?\s*/i,
            /(?:R\$\s*)?([\d.,]+)/i,
        ),
        extractRegexAfterLabel(
            text,
            /VALOR\s+TOTAL\s*[:#-]?\s*/i,
            /(?:R\$\s*)?([\d.,]+)/i,
        ),
    ];
    for (const raw of candidates) {
        if (raw) {
            const parsed = normalizePdfMoney(raw);
            if (!Number.isNaN(parsed) && parsed > 0) return parsed;
        }
    }
    return Number.NaN;
}

function textCorroboratesField(
    text: string,
    field: NfPdfField,
    sentValue: string | number,
): boolean {
    if (field === "acessKey") {
        const sentKey = normalizeAccessKey(String(sentValue));
        const compactText = text.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        return sentKey.length > 0 && compactText.includes(sentKey);
    }

    if (field === "numberNf") {
        const normalizedSent = normalizeDocumentNumber(String(sentValue));
        if (!normalizedSent) return false;
        if (/^\d+$/.test(normalizedSent)) {
            const withOptionalDots = normalizedSent
                .split("")
                .join("\\.?");
            const pattern = new RegExp(
                `(?<![\\d.])0*(?:${escapeRegExp(normalizedSent)}|${withOptionalDots})(?!\\d)`,
            );
            return pattern.test(text);
        }
        return text.toUpperCase().includes(normalizedSent);
    }

    if (field === "emissionDate") {
        const iso = String(sentValue).trim();
        const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return false;
        const brDate = `${m[3]}/${m[2]}/${m[1]}`;
        return text.includes(brDate) || text.includes(iso);
    }

    const numericValue = Number(sentValue);
    if (!Number.isFinite(numericValue) || numericValue <= 0) return false;
    return formatMoneyVariants(numericValue).some((variant) =>
        new RegExp(`(?<!\\d)${escapeRegExp(variant)}(?!\\d)`).test(text),
    );
}

export function validateNfPdfText(
    rawText: string,
    data: Pick<NfCreateInput, "numberNf" | "acessKey" | "emissionDate" | "totalValue">,
): void {
    const text = rawText.replace(/\s+/g, " ").trim();
    if (!text) {
        throw new Error("PDF_TEXT_NOT_FOUND");
    }

    const strictNfse = isNationalNfseText(text);

    const pdfValues = strictNfse
        ? {
              numberNf: extractTextValue(text, "NÚMERO DA NFS-e", /\s*(\d+)/),
              acessKey:
                  extractTextValue(
                      text,
                      "CHAVE DE ACESSO DA NFS-e",
                      /\s*([A-Za-z0-9]{50}|[A-Za-z0-9]{44})(?![A-Za-z0-9])/,
                  )?.toUpperCase() ?? null,
              emissionDate: normalizePdfDate(
                  extractTextValue(
                      text,
                      "DATA E HORA DA EMISSÃO DA NFS-e",
                      /\s*(\d{2}\/\d{2}\/\d{4})/,
                  ) ?? "",
              ),
              totalValue: normalizePdfMoney(
                  extractTextValue(
                      text,
                      "VALOR TOTAL DA NFS-e VALOR DA OPERAÇÃO / SERVIÇO",
                      /R\$\s*([\d.,]+)/,
                  ) ?? "NaN",
              ),
          }
        : {
              numberNf: extractMultiDocNumber(text),
              acessKey: extractMultiDocAccessKey(text),
              emissionDate: extractMultiDocEmissionDate(text),
              totalValue: extractMultiDocTotalValue(text),
          };

    const inconsistencies = (
        Object.keys(pdfValues) as NfPdfField[]
    ).flatMap((field) => {
        const pdfValue = pdfValues[field];
        const sentValue = data[field];

        const hasExtracted =
            pdfValue !== null &&
            pdfValue !== "" &&
            !(typeof pdfValue === "number" && Number.isNaN(pdfValue));

        if (!hasExtracted) {
            // Nunca pula a validação: em outros layouts (NF-e/DANFE, CT-e/DACTE, NFC-e, NF3e/NFCom)
            // exige corroboração exata do valor enviado no texto do PDF.
            if (!strictNfse && textCorroboratesField(text, field, sentValue)) {
                return [];
            }
            return [{ field, sentValue, pdfValue }];
        }

        const matches = (() => {
            if (field === "acessKey") {
                return (
                    normalizeAccessKey(String(sentValue)) ===
                    normalizeAccessKey(String(pdfValue))
                );
            }
            if (field === "numberNf") {
                return (
                    normalizeDocumentNumber(String(sentValue)) ===
                    normalizeDocumentNumber(String(pdfValue))
                );
            }
            if (field === "totalValue") {
                return toCents(Number(sentValue)) === toCents(Number(pdfValue));
            }
            return String(sentValue).trim() === String(pdfValue).trim();
        })();

        if (!matches) {
            return [{ field, sentValue, pdfValue }];
        }

        return [];
    });

    if (inconsistencies.length > 0) {
        throw new NfPdfInconsistencyError(inconsistencies);
    }
}

export function resolvePdfWorkerSrc(): string {
    const candidates = [
        path.join(process.cwd(), "dist/pdf.worker.min.mjs"),
        path.join(
            process.cwd(),
            "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
        ),
        path.join(
            process.cwd(),
            "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
        ),
    ];
    const resolved = candidates.find((candidate) => existsSync(candidate)) ?? candidates[2];
    return pathToFileURL(resolved).href;
}

export async function validateNfPdf(file: File, data: NfCreateInput) {
    const rawBuffer = Buffer.from(await file.arrayBuffer());
    assertValidPdfBuffer(rawBuffer);

    pdfjs.GlobalWorkerOptions.workerSrc = resolvePdfWorkerSrc();
    const loadingTask = pdfjs.getDocument({
        data: new Uint8Array(rawBuffer),
        useWorkerFetch: false,
        disableFontFace: true,
        // Defense-in-depth: never parse XFA (active form content). pdf.js 6.x has
        // no eval/new Function code path (CVE-2024-4367 fixed since 4.2.67).
        enableXfa: false,
    });

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
        const parsePromise = (async () => {
            const pdf = await loadingTask.promise;
            if (pdf.numPages > MAX_NF_PDF_PAGES) {
                throw new Error("PDF_PAGE_LIMIT_EXCEEDED");
            }

            const pageTexts: string[] = [];

            for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
                const page = await pdf.getPage(pageNumber);
                const content = await page.getTextContent();
                pageTexts.push(
                    content.items
                        .map((item) =>
                            "str" in item && typeof item.str === "string"
                                ? item.str
                                : "",
                        )
                        .filter(Boolean)
                        .join(" "),
                );
            }

            return pageTexts.join(" ").replace(/\s+/g, " ").trim();
        })();

        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
                void loadingTask.destroy();
                reject(new Error("PDF_PARSE_TIMEOUT"));
            }, PDF_PARSE_TIMEOUT_MS);
        });

        const text = await Promise.race([parsePromise, timeoutPromise]);
        validateNfPdfText(text, data);
    } finally {
        if (timeoutHandle) {
            clearTimeout(timeoutHandle);
        }
        await loadingTask.destroy().catch(() => {});
    }
}

export async function updateNfPdf(
    file: File,
    companyId: string,
    typeName: string,
    acessKey: string,
) {
    const buffer = Buffer.from(await file.arrayBuffer());
    assertValidPdfBuffer(buffer);

    const { absoluteDir, absolutePath, relativePath } = buildSafeNfArchivePath(
        companyId,
        typeName,
        acessKey,
    );

    await fs.mkdir(absoluteDir, { recursive: true });
    await fs.writeFile(absolutePath, buffer);
    return relativePath;
}
