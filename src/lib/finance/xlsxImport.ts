import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
    PFM_IMPORT_HEADERS,
    type ImportCategoryOption,
    type ImportCostCenterOption,
} from "@/lib/finance/csvImport";

const MAX_ZIP_ENTRIES = 200;
const MAX_UNCOMPRESSED_ENTRY_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_SHEET_ROWS = 1000;
const MAX_SHEET_COLS = 40;

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let crc = i;
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
        }
        table[i] = crc >>> 0;
    }
    return table;
})();

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i += 1) {
        crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

export type ZipEntry = {
    name: string;
    data: Buffer;
};

/**
 * Empacota entradas XML OOXML preservando nomes exatos (ex.: [Content_Types].xml).
 */
export function buildOoxmlZipBuffer(entries: ZipEntry[]): Buffer {
    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let offset = 0;

    const now = new Date();
    const dosTime =
        ((now.getHours() & 0x1f) << 11) |
        ((now.getMinutes() & 0x3f) << 5) |
        ((now.getSeconds() >> 1) & 0x1f);
    const dosDate =
        (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
        (((now.getMonth() + 1) & 0x0f) << 5) |
        (now.getDate() & 0x1f);

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, "utf8");
        const uncompressed = entry.data;
        const compressed = deflateRawSync(uncompressed);
        const useDeflate = compressed.length < uncompressed.length;
        const payload = useDeflate ? compressed : uncompressed;
        const method = useDeflate ? 8 : 0;
        const checksum = crc32(uncompressed);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(payload.length, 18);
        localHeader.writeUInt32LE(uncompressed.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localChunks.push(localHeader, nameBuf, payload);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0x0800, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt16LE(dosTime, 12);
        centralHeader.writeUInt16LE(dosDate, 14);
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(payload.length, 20);
        centralHeader.writeUInt32LE(uncompressed.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralChunks.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + payload.length;
    }

    const centralDirSize = centralChunks.reduce((sum, buf) => sum + buf.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

export function escapeXmlText(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function decodeXmlEntities(value: string): string {
    return value
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
        })
        .replace(/&#(\d+);/g, (_m, dec: string) => {
            const code = Number.parseInt(dec, 10);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
        })
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
}

export function colIndexToLetters(indexZeroBased: number): string {
    let n = indexZeroBased + 1;
    let out = "";
    while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

function lettersToColIndex(letters: string): number {
    let idx = 0;
    const upper = letters.toUpperCase();
    for (let i = 0; i < upper.length; i += 1) {
        idx = idx * 26 + (upper.charCodeAt(i) - 64);
    }
    return idx - 1;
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

function inlineCell(ref: string, text: string, styleIndex: number): string {
    const safe = escapeXmlText(text);
    const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : "";
    return `<c r="${ref}" t="inlineStr" s="${styleIndex}"><is><t${preserve}>${safe}</t></is></c>`;
}

function buildWorksheetXml(input: {
    rows: Array<{
        cells: Array<{ value: string; style: number }>;
        height?: number;
    }>;
    colWidths: number[];
    freezeFirstRow?: boolean;
}): string {
    const colsXml = input.colWidths
        .map(
            (w, idx) =>
                `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`,
        )
        .join("");

    const rowsXml = input.rows
        .map((row, rIdx) => {
            const rNum = rIdx + 1;
            const htAttr = row.height ? ` ht="${row.height}" customHeight="1"` : "";
            const cellsXml = row.cells
                .map((cell, cIdx) => {
                    if (!cell.value && cell.style === 0) return "";
                    const ref = `${colIndexToLetters(cIdx)}${rNum}`;
                    return inlineCell(ref, cell.value, cell.style);
                })
                .filter(Boolean)
                .join("");
            return `<row r="${rNum}"${htAttr}>${cellsXml}</row>`;
        })
        .join("");

    const sheetViewsXml = input.freezeFirstRow
        ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';

    return [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        sheetViewsXml,
        '<sheetFormatPr defaultRowHeight="20"/>',
        `<cols>${colsXml}</cols>`,
        `<sheetData>${rowsXml}</sheetData>`,
        "</worksheet>",
    ].join("");
}

/**
 * Gera planilha Excel (.xlsx) oficial com 2 abas:
 * - Aba 1 (`Lancamentos`): colunas A–J reais na linha 1 + 2 exemplos limpos nas linhas 2–3.
 * - Aba 2 (`Instrucoes_e_Codigos`): instruções claras e tabela com códigos ativos da conta.
 */
export function buildImportTemplateXlsx(input: {
    categories: ImportCategoryOption[];
    costCenters: ImportCostCenterOption[];
    accountType: "business" | "personal";
}): Buffer {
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

    const headerRowCells = PFM_IMPORT_HEADERS.map((title, idx) => ({
        value: title,
        style: idx < 5 ? 1 : 2, // 1 = Obrigatório (verde), 2 = Opcional (cinza/slate)
    }));

    const sampleRow1 = [
        "A Pagar",
        "Combustivel frota - exemplo",
        "150,00",
        exampleDueBr,
        expenseCat?.code ?? "3.02",
        exampleCompBr,
        "Posto Avenida Brasil",
        input.costCenters[0]?.code ?? "",
        "NF-1025",
        "Exemplo de despesa (substitua ou apague)",
    ].map((value) => ({ value, style: 3 }));

    const sampleRow2 = [
        "A Receber",
        "Mensalidade de servico - exemplo",
        "1200,00",
        exampleDueBr,
        revenueCat?.code ?? "1.01",
        exampleCompBr,
        "Cliente Exemplo Ltda",
        input.costCenters[0]?.code ?? "",
        "FAT-2026-01",
        "Exemplo de receita (substitua ou apague)",
    ].map((value) => ({ value, style: 3 }));

    const sheet1Xml = buildWorksheetXml({
        freezeFirstRow: true,
        colWidths: [22, 34, 24, 26, 28, 26, 28, 28, 26, 38],
        rows: [
            { cells: headerRowCells, height: 26 },
            { cells: sampleRow1 },
            { cells: sampleRow2 },
        ],
    });

    const kindLabels: Record<string, string> = {
        revenue: "Receita",
        deduction: "Dedução / Imposto",
        direct_cost: "Custo Direto",
        operating_expense: "Despesa Operacional",
        financial_result: "Resultado Financeiro",
        other: "Outro",
    };

    const instrRows: Array<{ cells: Array<{ value: string; style: number }>; height?: number }> = [
        {
            height: 24,
            cells: [
                {
                    value: `MODELO OFICIAL DE IMPORTACAO FINANCEIRA - PFM (${input.accountType === "personal" ? "Uso Pessoal CPF" : "Empresa CNPJ"})`,
                    style: 1,
                },
                { value: "", style: 1 },
                { value: "", style: 1 },
            ],
        },
        {
            cells: [
                { value: "1. Onde preencher", style: 4 },
                {
                    value: "Preencha seus lançamentos na aba 'Lancamentos' a partir da linha 2. Apague ou substitua as 2 linhas de exemplo.",
                    style: 0,
                },
            ],
        },
        {
            cells: [
                { value: "2. Cabeçalho (Linha 1)", style: 4 },
                {
                    value: "NÃO altere nem apague os títulos das colunas da linha 1 na aba 'Lancamentos'.",
                    style: 0,
                },
            ],
        },
        {
            cells: [
                { value: "3. Colunas OBRIGATÓRIAS (A até E)", style: 4 },
                {
                    value: "tipo (A Pagar | A Receber), descricao, valor_reais (ex.: 150,00 ou 150.00), data_vencimento (DD/MM/AAAA ou AAAA-MM-DD), categoria_codigo.",
                    style: 0,
                },
            ],
        },
        {
            cells: [
                { value: "4. Colunas OPCIONAIS (F até J)", style: 4 },
                {
                    value: "data_competencia (se vazio usa o vencimento), contraparte, centro_custo_codigo, numero_documento, observacoes.",
                    style: 0,
                },
            ],
        },
        { cells: [] },
        {
            height: 22,
            cells: [
                { value: "CODIGO CATEGORIA", style: 1 },
                { value: "NOME DA CATEGORIA", style: 1 },
                { value: "CLASSIFICACAO", style: 1 },
            ],
        },
        ...(input.categories.length > 0
            ? input.categories.map((c) => ({
                  cells: [
                      { value: c.code, style: 3 },
                      { value: c.name, style: 3 },
                      { value: kindLabels[c.kind] ?? c.kind, style: 3 },
                  ],
              }))
            : [
                  {
                      cells: [
                          { value: "—", style: 3 },
                          { value: "Nenhuma categoria ativa cadastrada", style: 3 },
                          { value: "—", style: 3 },
                      ],
                  },
              ]),
        { cells: [] },
        {
            height: 22,
            cells: [
                { value: "CODIGO CENTRO CUSTO", style: 2 },
                { value: "NOME DO CENTRO DE CUSTO", style: 2 },
                { value: "OBSERVACAO", style: 2 },
            ],
        },
        ...(input.costCenters.length > 0
            ? input.costCenters.map((cc) => ({
                  cells: [
                      { value: cc.code, style: 3 },
                      { value: cc.name, style: 3 },
                      { value: "Opcional na coluna centro_custo_codigo", style: 3 },
                  ],
              }))
            : [
                  {
                      cells: [
                          { value: "(vazio)", style: 3 },
                          { value: "Nenhum centro de custo ativo cadastrado", style: 3 },
                          { value: "Deixe a coluna H em branco", style: 3 },
                      ],
                  },
              ]),
    ];

    const sheet2Xml = buildWorksheetXml({
        colWidths: [28, 56, 32],
        rows: instrRows,
    });

    const contentTypesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        "</Types>";

    const rootRelsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        "</Relationships>";

    const workbookXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        "<sheets>" +
        '<sheet name="Lancamentos" sheetId="1" r:id="rId1"/>' +
        '<sheet name="Instrucoes_e_Codigos" sheetId="2" r:id="rId2"/>' +
        "</sheets>" +
        "</workbook>";

    const workbookRelsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        "</Relationships>";

    // Estilos OOXML mínimos e compatíveis com Excel Desktop/Web, LibreOffice Calc e Google Sheets
    const stylesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="3">' +
        '<font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        "</fonts>" +
        '<fills count="5">' +
        '<fill><patternFill patternType="none"/></fill>' +
        '<fill><patternFill patternType="gray125"/></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FF15803D"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>' +
        "</fills>" +
        '<borders count="2">' +
        "<border><left/><right/><top/><bottom/><diagonal/></border>" +
        '<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
        "</borders>" +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="5">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>' +
        '<xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
        "</cellXfs>" +
        "</styleSheet>";

    return buildOoxmlZipBuffer([
        { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
        { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
        { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
        { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRelsXml, "utf8") },
        { name: "xl/styles.xml", data: Buffer.from(stylesXml, "utf8") },
        { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet1Xml, "utf8") },
        { name: "xl/worksheets/sheet2.xml", data: Buffer.from(sheet2Xml, "utf8") },
    ]);
}

export function isXlsxBuffer(buffer: Buffer): boolean {
    return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
    );
}

type CentralZipEntryMeta = {
    name: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
};

function readCentralDirectoryEntries(buffer: Buffer): CentralZipEntryMeta[] {
    // Procura assinatura End of Central Directory (0x06054b50) a partir do fim
    const minOffset = Math.max(0, buffer.length - 65557);
    let eocdOffset = -1;
    for (let pos = buffer.length - 22; pos >= minOffset; pos -= 1) {
        if (buffer.readUInt32LE(pos) === 0x06054b50) {
            eocdOffset = pos;
            break;
        }
    }
    if (eocdOffset < 0) {
        throw new Error("Arquivo .xlsx inválido ou corrompido (EOCD ausente).");
    }

    const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
    const cdSize = buffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

    if (totalEntries > MAX_ZIP_ENTRIES) {
        throw new Error("Arquivo .xlsx excede o limite máximo de entradas permitido.");
    }
    if (cdOffset + cdSize > buffer.length) {
        throw new Error("Arquivo .xlsx corrompido (diretório central inválido).");
    }

    const entries: CentralZipEntryMeta[] = [];
    let cursor = cdOffset;
    let totalUncompressed = 0;

    for (let i = 0; i < totalEntries; i += 1) {
        if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error("Arquivo .xlsx corrompido (entrada ZIP inválida).");
        }
        const compressionMethod = buffer.readUInt16LE(cursor + 10);
        const compressedSize = buffer.readUInt32LE(cursor + 20);
        const uncompressedSize = buffer.readUInt32LE(cursor + 24);
        const nameLen = buffer.readUInt16LE(cursor + 28);
        const extraLen = buffer.readUInt16LE(cursor + 30);
        const commentLen = buffer.readUInt16LE(cursor + 32);
        const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

        if (uncompressedSize > MAX_UNCOMPRESSED_ENTRY_BYTES) {
            throw new Error("Entrada interna do arquivo .xlsx excede 5 MB.");
        }
        totalUncompressed += uncompressedSize;
        if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
            throw new Error("Conteúdo descompactado do .xlsx excede o limite de 10 MB.");
        }

        const nameStart = cursor + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > buffer.length) {
            throw new Error("Nome de entrada inválido no arquivo .xlsx.");
        }
        const name = buffer.subarray(nameStart, nameEnd).toString("utf8");
        if (name.includes("..") || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
            throw new Error("Entrada inválida no arquivo .xlsx (caminho não permitido).");
        }

        entries.push({
            name,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            localHeaderOffset,
        });

        cursor = nameEnd + extraLen + commentLen;
    }

    return entries;
}

function readZipEntryBuffer(zipBuffer: Buffer, meta: CentralZipEntryMeta): Buffer {
    const off = meta.localHeaderOffset;
    if (off + 30 > zipBuffer.length || zipBuffer.readUInt32LE(off) !== 0x04034b50) {
        throw new Error("Cabeçalho local inválido no arquivo .xlsx.");
    }
    const localNameLen = zipBuffer.readUInt16LE(off + 26);
    const localExtraLen = zipBuffer.readUInt16LE(off + 28);
    const dataStart = off + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > zipBuffer.length) {
        throw new Error("Tamanho compactado inválido no arquivo .xlsx.");
    }

    const slice = zipBuffer.subarray(dataStart, dataEnd);
    if (meta.compressionMethod === 0) {
        if (slice.length > MAX_UNCOMPRESSED_ENTRY_BYTES) {
            throw new Error("Entrada descompactada excede o limite permitido.");
        }
        return slice;
    }
    if (meta.compressionMethod === 8) {
        return inflateRawSync(slice, { maxOutputLength: MAX_UNCOMPRESSED_ENTRY_BYTES });
    }
    throw new Error(`Método de compressão ZIP não suportado (${meta.compressionMethod}).`);
}

function extractXmlAttr(attrs: string, attrName: string): string | null {
    const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
    const m = re.exec(attrs);
    return m ? (m[1] ?? m[2] ?? "") : null;
}

function parseSharedStringsXml(xml: string): string[] {
    const strings: string[] = [];
    const siRe = /<(?:[a-zA-Z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRe.exec(xml)) !== null) {
        const inner = siMatch[1] ?? "";
        const tRe = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
        let tMatch: RegExpExecArray | null;
        let combined = "";
        while ((tMatch = tRe.exec(inner)) !== null) {
            combined += decodeXmlEntities(tMatch[1] ?? "");
        }
        strings.push(combined);
    }
    return strings;
}

function isCustomExcelDateFormat(fmtCode: string): boolean {
    const stripped = fmtCode.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
    return /(yyyy|yy|dd|mm)/i.test(stripped) && !/#|0\.0/.test(stripped);
}

function parseDateStyleIndices(stylesXml: string): Set<number> {
    const dateNumFmtIds = new Set<number>([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
    const numFmtRe = /<(?:[a-zA-Z0-9_]+:)?numFmt\b([^>]*)\/?>/g;
    let nfMatch: RegExpExecArray | null;
    while ((nfMatch = numFmtRe.exec(stylesXml)) !== null) {
        const attrs = nfMatch[1] ?? "";
        const idRaw = extractXmlAttr(attrs, "numFmtId");
        const codeRaw = extractXmlAttr(attrs, "formatCode");
        if (idRaw && codeRaw) {
            const id = Number(idRaw);
            if (Number.isInteger(id) && isCustomExcelDateFormat(decodeXmlEntities(codeRaw))) {
                dateNumFmtIds.add(id);
            }
        }
    }

    const dateStyleIndices = new Set<number>();
    const cellXfsMatch =
        /<(?:[a-zA-Z0-9_]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?cellXfs>/.exec(
            stylesXml,
        );
    if (!cellXfsMatch) return dateStyleIndices;

    const xfRe = /<(?:[a-zA-Z0-9_]+:)?xf\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_]+:)?xf>)/g;
    let xfMatch: RegExpExecArray | null;
    let idx = 0;
    while ((xfMatch = xfRe.exec(cellXfsMatch[1] ?? "")) !== null) {
        const numFmtId = Number(extractXmlAttr(xfMatch[1] ?? "", "numFmtId") ?? "0");
        if (dateNumFmtIds.has(numFmtId)) {
            dateStyleIndices.add(idx);
        }
        idx += 1;
    }

    return dateStyleIndices;
}

function resolveFirstWorksheetPath(
    workbookXml: string | null,
    workbookRelsXml: string | null,
): string {
    if (workbookXml && workbookRelsXml) {
        const sheetMatch = /<(?:[a-zA-Z0-9_]+:)?sheet\b([^>]*)\/?>/.exec(workbookXml);
        if (sheetMatch) {
            const rId =
                extractXmlAttr(sheetMatch[1] ?? "", "r:id") ??
                extractXmlAttr(sheetMatch[1] ?? "", "id");
            if (rId) {
                const relRe = /<Relationship\b([^>]*)\/?>/g;
                let relMatch: RegExpExecArray | null;
                while ((relMatch = relRe.exec(workbookRelsXml)) !== null) {
                    const id = extractXmlAttr(relMatch[1] ?? "", "Id");
                    const target = extractXmlAttr(relMatch[1] ?? "", "Target");
                    if (id === rId && target) {
                        const cleanTarget = target.replace(/^\/+/, "");
                        return cleanTarget.startsWith("xl/")
                            ? cleanTarget
                            : `xl/${cleanTarget}`;
                    }
                }
            }
        }
    }
    return "xl/worksheets/sheet1.xml";
}

function excelSerialToIsoDate(serial: number): string | null {
    if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) {
        return null;
    }
    const utcMs = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
    const d = new Date(utcMs);
    if (Number.isNaN(d.getTime())) return null;
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function formatNumericCellValue(rawVal: string): string {
    const trimmed = rawVal.trim();
    if (!trimmed) return "";
    // Evita artefatos IEEE-754 do Excel (ex.: 150.59999999999999)
    if (/\.\d{7,}$/.test(trimmed) || /e/i.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) {
            const rounded = Math.round(num * 1_000_000) / 1_000_000;
            return String(rounded);
        }
    }
    return trimmed;
}

function sanitizeCsvField(cell: string): string {
    const clean = cell.replace(/\r?\n/g, " ").trim();
    if (clean.includes(";") || clean.includes('"')) {
        return `"${clean.replace(/"/g, '""')}"`;
    }
    return clean;
}

function assertSafeOoxmlXml(xml: string): string {
    if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
        throw new Error(
            "Planilha .xlsx bloqueada: declarações XML DOCTYPE/ENTITY não são permitidas.",
        );
    }
    return xml;
}

/**
 * Extrai a primeira aba de um arquivo Excel (.xlsx) e converte para texto CSV separado por ';'
 * pronto para entrar no pipeline `parseAndValidateImportCsv`.
 */
export function extractCsvFromXlsxBuffer(buffer: Buffer): string {
    if (!isXlsxBuffer(buffer)) {
        throw new Error("Arquivo inválido: não é uma planilha Excel (.xlsx) válida.");
    }

    const entries = readCentralDirectoryEntries(buffer);
    const byName = new Map<string, CentralZipEntryMeta>();
    for (const entry of entries) {
        byName.set(entry.name.toLowerCase(), entry);
    }

    const readOptionalText = (path: string): string | null => {
        const meta = byName.get(path.toLowerCase());
        if (!meta) return null;
        return assertSafeOoxmlXml(readZipEntryBuffer(buffer, meta).toString("utf8"));
    };

    const workbookXml = readOptionalText("xl/workbook.xml");
    const workbookRelsXml = readOptionalText("xl/_rels/workbook.xml.rels");
    const sheetPath = resolveFirstWorksheetPath(workbookXml, workbookRelsXml);

    let sheetXml = readOptionalText(sheetPath);
    if (!sheetXml) {
        const fallbackSheet = entries.find((e) =>
            /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name),
        );
        if (fallbackSheet) {
            sheetXml = assertSafeOoxmlXml(
                readZipEntryBuffer(buffer, fallbackSheet).toString("utf8"),
            );
        }
    }
    if (!sheetXml) {
        throw new Error("A planilha .xlsx não contém nenhuma aba legível.");
    }

    const sharedStringsXml = readOptionalText("xl/sharedStrings.xml");
    const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : [];
    const stylesXml = readOptionalText("xl/styles.xml");
    const dateStyles = stylesXml ? parseDateStyleIndices(stylesXml) : new Set<number>();

    const rows: string[][] = [];
    const dateColIndices = new Set<number>();

    const rowRe = /<(?:[a-zA-Z0-9_]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?row>/g;
    let rowMatch: RegExpExecArray | null;

    while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
        if (rows.length >= MAX_SHEET_ROWS) break;
        const rowBody = rowMatch[1] ?? "";
        const rowCells: string[] = [];
        let fallbackColIdx = 0;

        const cellRe =
            /<(?:[a-zA-Z0-9_]+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?c>)/g;
        let cellMatch: RegExpExecArray | null;

        while ((cellMatch = cellRe.exec(rowBody)) !== null) {
            const attrs = cellMatch[1] ?? "";
            const body = cellMatch[2] ?? "";

            const refAttr = extractXmlAttr(attrs, "r");
            const colMatch = refAttr ? /^([A-Za-z]+)\d+$/.exec(refAttr) : null;
            const colIdx = colMatch ? lettersToColIndex(colMatch[1]) : fallbackColIdx;
            fallbackColIdx = colIdx + 1;

            if (colIdx < 0 || colIdx >= MAX_SHEET_COLS) continue;
            while (rowCells.length <= colIdx) rowCells.push("");

            const cellType = (extractXmlAttr(attrs, "t") ?? "").toLowerCase();
            const styleIdx = Number(extractXmlAttr(attrs, "s") ?? "-1");
            let value = "";

            if (cellType === "inlinestr") {
                const tRe = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
                let tMatch: RegExpExecArray | null;
                while ((tMatch = tRe.exec(body)) !== null) {
                    value += decodeXmlEntities(tMatch[1] ?? "");
                }
            } else {
                const vMatch =
                    /<(?:[a-zA-Z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?v>/.exec(body);
                const rawV = vMatch ? decodeXmlEntities(vMatch[1] ?? "").trim() : "";

                if (cellType === "s") {
                    const idx = Number.parseInt(rawV, 10);
                    value = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? "") : "";
                } else if (cellType === "str" || cellType === "e") {
                    value = rawV;
                } else if (cellType === "b") {
                    value = rawV === "1" ? "TRUE" : "FALSE";
                } else if (rawV) {
                    const asNum = Number(rawV);
                    const isDateStyle = Number.isInteger(styleIdx) && dateStyles.has(styleIdx);
                    const isDateColSerial =
                        dateColIndices.has(colIdx) &&
                        Number.isInteger(asNum) &&
                        asNum >= 25000 &&
                        asNum <= 75000;

                    if ((isDateStyle || isDateColSerial) && Number.isFinite(asNum)) {
                        value = excelSerialToIsoDate(asNum) ?? formatNumericCellValue(rawV);
                    } else {
                        value = formatNumericCellValue(rawV);
                    }
                }
            }

            rowCells[colIdx] = value.trim();
        }

        const hasNonEmpty = rowCells.some((c) => c.length > 0);
        if (!hasNonEmpty) continue;

        // Detecta colunas de data na primeira linha útil (cabeçalho) para suportar seriais Excel
        if (rows.length === 0) {
            rowCells.forEach((h, idx) => {
                const norm = h
                    .normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "")
                    .toLowerCase();
                if (
                    norm.includes("data_vencimento") ||
                    norm.includes("data_competencia") ||
                    norm === "date"
                ) {
                    dateColIndices.add(idx);
                }
            });
        }

        rows.push(rowCells);
    }

    if (rows.length === 0) {
        return "";
    }

    const maxCols = Math.max(...rows.map((r) => r.length));
    return rows
        .map((r) => {
            const padded = Array.from({ length: maxCols }, (_v, idx) =>
                sanitizeCsvField(r[idx] ?? ""),
            );
            return padded.join(";");
        })
        .join("\r\n");
}
