import type { fetchCashflowReport } from "@/database/tables/finance/finance.reports";
import {
    buildOoxmlZipBuffer,
    colIndexToLetters,
    escapeXmlText,
} from "@/lib/finance/xlsxImport";

export type CashflowReportData = Awaited<ReturnType<typeof fetchCashflowReport>>;

/**
 * Style indices referencing `xl/styles.xml` `<cellXfs>`:
 * 0: default text
 * 1..8: colored header fills (white bold Calibri 11pt, wrapText, border)
 *   1 = Slate (#1E293B)       — Período / Datas / Descrição
 *   2 = Deep Blue (#1D4ED8)   — Saldo Inicial / Previsto / Categoria / Conta
 *   3 = Emerald (#15803D)     — Entradas / Realizado
 *   4 = Crimson (#B91C1C)     — Saídas
 *   5 = Amber (#B45309)       — Estornos / Taxas Gateway / Situação
 *   6 = Teal (#0F766E)        — Fluxo Líquido / Total Projetado / Origem
 *   7 = Navy (#0F172A)        — Saldo Final Acumulado / Valor
 *   8 = Muted Slate (#334155) — Qtd. / Tipo / Contraparte
 * 9..14: standard white body cells
 *   9  = text white
 *   10 = currency BRL white
 *   11 = integer count white
 *   12 = text zebra (#F8FAFC)
 *   13 = currency BRL zebra (#F8FAFC)
 *   14 = integer count zebra (#F8FAFC)
 * 15..16: currency tinted (green/red)
 *   15 = currency positive bold (#DCFCE7 / #14532D)
 *   16 = currency negative/rupture bold (#FEE2E2 / #991B1B)
 * 17..19: DFC group row (#E2E8F0 bold)
 *   17 = group text bold (#E2E8F0)
 *   18 = group currency bold (#E2E8F0)
 *   19 = group text muted italic (empty line)
 * 20..22: Summary / Total row (#DCFCE7 / #14532D bold)
 *   20 = total text bold
 *   21 = total currency bold
 *   22 = total integer bold
 */
const STYLE = {
    DEFAULT: 0,
    HDR_SLATE: 1,
    HDR_BLUE: 2,
    HDR_GREEN: 3,
    HDR_RED: 4,
    HDR_AMBER: 5,
    HDR_TEAL: 6,
    HDR_NAVY: 7,
    HDR_MUTED: 8,
    TXT_WHITE: 9,
    CUR_WHITE: 10,
    INT_WHITE: 11,
    TXT_ZEBRA: 12,
    CUR_ZEBRA: 13,
    INT_ZEBRA: 14,
    CUR_POS: 15,
    CUR_NEG: 16,
    GRP_TXT: 17,
    GRP_CUR: 18,
    EMPTY_TXT: 19,
    TOT_TXT: 20,
    TOT_CUR: 21,
    TOT_INT: 22,
} as const;

type StyledCell =
    | { kind: "string"; value: string; style: number }
    | { kind: "number"; value: number; style: number }
    | { kind: "currency"; cents: number; style: number };

type StyledRow = {
    cells: StyledCell[];
    height?: number;
};

function sCell(value: string, style: number): StyledCell {
    return { kind: "string", value, style };
}

function cCell(cents: number, style: number): StyledCell {
    return { kind: "currency", cents, style };
}

function nCell(value: number, style: number): StyledCell {
    return { kind: "number", value, style };
}

/**
 * Neutraliza prefixos de fórmula em células de texto para evitar CSV/Excel formula injection.
 */
export function sanitizeSpreadsheetText(value: string): string {
    const clean = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
    if (/^\s*[=+\-@\t\r]/.test(clean)) {
        return `'${clean}`;
    }
    return clean;
}

function formatDateBr(isoDate: string): string {
    const [y, m, d] = isoDate.split("-");
    if (!y || !m || !d) return isoDate;
    return `${d}/${m}/${y}`;
}

function centsToExcelNumber(cents: number): string {
    const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
    return (safe / 100).toFixed(2);
}

function serializeCellXml(ref: string, cell: StyledCell): string {
    if (cell.kind === "currency") {
        return `<c r="${ref}" s="${cell.style}"><v>${centsToExcelNumber(cell.cents)}</v></c>`;
    }
    if (cell.kind === "number") {
        const val = Number.isFinite(cell.value) ? Math.trunc(cell.value) : 0;
        return `<c r="${ref}" s="${cell.style}"><v>${val}</v></c>`;
    }
    const safeText = sanitizeSpreadsheetText(cell.value);
    const escaped = escapeXmlText(safeText);
    const preserve = /^\s|\s$/.test(safeText) ? ' xml:space="preserve"' : "";
    return `<c r="${ref}" t="inlineStr" s="${cell.style}"><is><t${preserve}>${escaped}</t></is></c>`;
}

function buildWorksheetXml(input: {
    rows: StyledRow[];
    colWidths: number[];
    freezeFirstRow?: boolean;
    autoFilter?: boolean;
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
                    const ref = `${colIndexToLetters(cIdx)}${rNum}`;
                    return serializeCellXml(ref, cell);
                })
                .join("");
            return `<row r="${rNum}"${htAttr}>${cellsXml}</row>`;
        })
        .join("");

    const sheetViewsXml = input.freezeFirstRow
        ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';

    const lastCol = colIndexToLetters(Math.max(0, input.colWidths.length - 1));
    const autoFilterXml =
        input.autoFilter && input.rows.length > 0
            ? `<autoFilter ref="A1:${lastCol}${input.rows.length}"/>`
            : "";

    return [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        sheetViewsXml,
        '<sheetFormatPr defaultRowHeight="20"/>',
        `<cols>${colsXml}</cols>`,
        `<sheetData>${rowsXml}</sheetData>`,
        autoFilterXml,
        "</worksheet>",
    ].join("");
}

function buildStylesXml(): string {
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<numFmts count="1">' +
        '<numFmt numFmtId="164" formatCode="&quot;R$ &quot;#,##0.00;[Red]-&quot;R$ &quot;#,##0.00"/>' +
        "</numFmts>" +
        '<fonts count="5">' +
        // 0: regular dark
        '<font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        // 1: bold white (colored headers)
        '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
        // 2: bold dark (group / labels)
        '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        // 3: bold emerald (totals / positive)
        '<font><b/><sz val="11"/><color rgb="FF14532D"/><name val="Calibri"/></font>' +
        // 4: bold red (rupture / negative) + italic muted via separate index below
        '<font><b/><sz val="11"/><color rgb="FF991B1B"/><name val="Calibri"/></font>' +
        "</fonts>" +
        '<fills count="14">' +
        '<fill><patternFill patternType="none"/></fill>' + // 0
        '<fill><patternFill patternType="gray125"/></fill>' + // 1
        '<fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/></patternFill></fill>' + // 2 Slate
        '<fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill>' + // 3 Blue
        '<fill><patternFill patternType="solid"><fgColor rgb="FF15803D"/></patternFill></fill>' + // 4 Green
        '<fill><patternFill patternType="solid"><fgColor rgb="FFB91C1C"/></patternFill></fill>' + // 5 Red
        '<fill><patternFill patternType="solid"><fgColor rgb="FFB45309"/></patternFill></fill>' + // 6 Amber
        '<fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/></patternFill></fill>' + // 7 Teal
        '<fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/></patternFill></fill>' + // 8 Navy
        '<fill><patternFill patternType="solid"><fgColor rgb="FF334155"/></patternFill></fill>' + // 9 Muted Slate
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>' + // 10 Zebra
        '<fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>' + // 11 Positive soft
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>' + // 12 Negative soft
        '<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>' + // 13 Group tint
        "</fills>" +
        '<borders count="3">' +
        "<border><left/><right/><top/><bottom/><diagonal/></border>" + // 0
        '<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' + // 1
        '<border><left style="thin"><color rgb="FF94A3B8"/></left><right style="thin"><color rgb="FF94A3B8"/></right><top style="medium"><color rgb="FF0F172A"/></top><bottom style="double"><color rgb="FF0F172A"/></bottom><diagonal/></border>' + // 2
        "</borders>" +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="23">' +
        // 0: default
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        // 1..8: colored headers (bold white, center-v, wrapText, thin border)
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="9" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        // 9..11: white body (text, currency BRL, integer)
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        '<xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 12..14: zebra body (text, currency BRL, integer)
        '<xf numFmtId="0" fontId="0" fillId="10" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="164" fontId="0" fillId="10" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        '<xf numFmtId="1" fontId="0" fillId="10" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 15: positive tinted currency bold
        '<xf numFmtId="164" fontId="3" fillId="11" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 16: negative/rupture tinted currency bold
        '<xf numFmtId="164" fontId="4" fillId="12" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 17..19: DFC group rows + muted empty row
        '<xf numFmtId="0" fontId="2" fillId="13" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="164" fontId="2" fillId="13" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment indent="2" vertical="center"/></xf>' +
        // 20..22: Summary / Total row
        '<xf numFmtId="0" fontId="3" fillId="11" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
        '<xf numFmtId="164" fontId="3" fillId="11" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        '<xf numFmtId="1" fontId="3" fillId="11" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        "</cellXfs>" +
        "</styleSheet>"
    );
}

/**
 * Gera pasta de trabalho Excel (.xlsx) estilizada com 3 abas e cabeçalhos coloridos:
 * 1. `Fluxo_de_Caixa`: série temporal completa com saldo acumulado, ruptura e linha de total.
 * 2. `DFC_CPC03`: Demonstração dos Fluxos de Caixa pelo Método Direto (FCO, FCI, FCF) + conciliação.
 * 3. `Movimentos`: detalhamento individual (drill-down) de todas as baixas, estornos e previsões.
 */
export function buildCashflowXlsx(report: CashflowReportData): Buffer {
    // ---------------- Sheet 1: Fluxo_de_Caixa ----------------
    const cfHeader: StyledRow = {
        height: 32,
        cells: [
            sCell("Período", STYLE.HDR_SLATE),
            sCell("Início", STYLE.HDR_SLATE),
            sCell("Fim", STYLE.HDR_SLATE),
            sCell("Saldo Inicial (R$)", STYLE.HDR_BLUE),
            sCell("Entrada Realizada (R$)", STYLE.HDR_GREEN),
            sCell("Saída Realizada (R$)", STYLE.HDR_RED),
            sCell("Entrada Prevista (R$)", STYLE.HDR_GREEN),
            sCell("Saída Prevista (R$)", STYLE.HDR_RED),
            sCell("Estornos (R$)", STYLE.HDR_AMBER),
            sCell("Taxas Gateway (R$)", STYLE.HDR_AMBER),
            sCell("Fluxo Líquido (R$)", STYLE.HDR_TEAL),
            sCell("Saldo Final Acumulado (R$)", STYLE.HDR_NAVY),
            sCell("Qtd. Movimentos", STYLE.HDR_MUTED),
        ],
    };

    let totalRealIn = 0;
    let totalRealOut = 0;
    let totalProjIn = 0;
    let totalProjOut = 0;
    let totalReversals = 0;
    let totalFees = 0;
    let totalNet = 0;
    let totalItemsCount = 0;

    const cfDataRows: StyledRow[] = report.series.map((row, idx) => {
        const isZebra = idx % 2 === 1;
        const txt = isZebra ? STYLE.TXT_ZEBRA : STYLE.TXT_WHITE;
        const cur = isZebra ? STYLE.CUR_ZEBRA : STYLE.CUR_WHITE;
        const intStyle = isZebra ? STYLE.INT_ZEBRA : STYLE.INT_WHITE;
        const closingStyle =
            row.closingBalanceCents < 0 ? STYLE.CUR_NEG : cur;

        totalRealIn += row.realizedInflowCents;
        totalRealOut += row.realizedOutflowCents;
        totalProjIn += row.projectedInflowCents;
        totalProjOut += row.projectedOutflowCents;
        totalReversals += row.reversalAdjustmentCents;
        totalFees += row.gatewayFeeCents;
        totalNet += row.netCents;
        totalItemsCount += row.itemsCount;

        return {
            height: 21,
            cells: [
                sCell(row.label, txt),
                sCell(formatDateBr(row.periodStart), txt),
                sCell(formatDateBr(row.periodEnd), txt),
                cCell(row.openingBalanceCents, cur),
                cCell(row.realizedInflowCents, cur),
                cCell(row.realizedOutflowCents, cur),
                cCell(row.projectedInflowCents, cur),
                cCell(row.projectedOutflowCents, cur),
                cCell(row.reversalAdjustmentCents, cur),
                cCell(row.gatewayFeeCents, cur),
                cCell(row.netCents, cur),
                cCell(row.closingBalanceCents, closingStyle),
                nCell(row.itemsCount, intStyle),
            ],
        };
    });

    const cfTotalRow: StyledRow = {
        height: 24,
        cells: [
            sCell("Resumo / Total do Período", STYLE.TOT_TXT),
            sCell(formatDateBr(report.period.from), STYLE.TOT_TXT),
            sCell(formatDateBr(report.period.to), STYLE.TOT_TXT),
            cCell(report.summary.openingBalanceCents, STYLE.TOT_CUR),
            cCell(totalRealIn, STYLE.TOT_CUR),
            cCell(totalRealOut, STYLE.TOT_CUR),
            cCell(totalProjIn, STYLE.TOT_CUR),
            cCell(totalProjOut, STYLE.TOT_CUR),
            cCell(totalReversals, STYLE.TOT_CUR),
            cCell(totalFees, STYLE.TOT_CUR),
            cCell(
                totalNet,
                totalNet < 0 ? STYLE.CUR_NEG : STYLE.TOT_CUR,
            ),
            cCell(
                report.summary.closingBalanceCents,
                report.summary.closingBalanceCents < 0 ? STYLE.CUR_NEG : STYLE.TOT_CUR,
            ),
            nCell(totalItemsCount, STYLE.TOT_INT),
        ],
    };

    const sheet1Xml = buildWorksheetXml({
        freezeFirstRow: true,
        autoFilter: true,
        colWidths: [20, 14, 14, 19, 20, 20, 20, 20, 16, 18, 19, 23, 16],
        rows: [cfHeader, ...cfDataRows, cfTotalRow],
    });

    // ---------------- Sheet 2: DFC_CPC03 ----------------
    const dfcHeader: StyledRow = {
        height: 32,
        cells: [
            sCell("Atividade / Categoria (CPC 03)", STYLE.HDR_SLATE),
            sCell("Tipo", STYLE.HDR_MUTED),
            sCell("Realizado (R$)", STYLE.HDR_GREEN),
            sCell("Previsto (R$)", STYLE.HDR_BLUE),
            sCell("Total Projetado (R$)", STYLE.HDR_TEAL),
        ],
    };

    const dfcRows: StyledRow[] = [];
    for (const act of report.dfc.activities) {
        dfcRows.push({
            height: 22,
            cells: [
                sCell(act.label, STYLE.GRP_TXT),
                sCell("Grupo DFC", STYLE.GRP_TXT),
                cCell(act.realizedCents, STYLE.GRP_CUR),
                cCell(act.projectedCents, STYLE.GRP_CUR),
                cCell(act.totalCents, STYLE.GRP_CUR),
            ],
        });

        if (act.categories.length === 0) {
            dfcRows.push({
                height: 20,
                cells: [
                    sCell("Sem movimentações classificadas nesta atividade.", STYLE.EMPTY_TXT),
                    sCell("—", STYLE.TXT_WHITE),
                    cCell(0, STYLE.CUR_WHITE),
                    cCell(0, STYLE.CUR_WHITE),
                    cCell(0, STYLE.CUR_WHITE),
                ],
            });
        } else {
            act.categories.forEach((cat, idx) => {
                const isZebra = idx % 2 === 1;
                const txt = isZebra ? STYLE.TXT_ZEBRA : STYLE.TXT_WHITE;
                const cur = isZebra ? STYLE.CUR_ZEBRA : STYLE.CUR_WHITE;
                const catLabel = cat.categoryCode
                    ? `${cat.categoryCode} · ${cat.categoryName}`
                    : cat.categoryName;
                dfcRows.push({
                    height: 20,
                    cells: [
                        sCell(catLabel, txt),
                        sCell(cat.entryType === "receivable" ? "Entrada" : "Saída", txt),
                        cCell(cat.realizedCents, cur),
                        cCell(cat.projectedCents, cur),
                        cCell(cat.totalCents, cur),
                    ],
                });
            });
        }
    }

    const totalDfcNet =
        report.summary.realizedNetCents + report.summary.projectedNetCents;

    dfcRows.push(
        {
            height: 24,
            cells: [
                sCell("Variação Líquida de Caixa (FCO + FCI + FCF)", STYLE.TOT_TXT),
                sCell("Conciliação", STYLE.TOT_TXT),
                cCell(report.summary.realizedNetCents, STYLE.TOT_CUR),
                cCell(report.summary.projectedNetCents, STYLE.TOT_CUR),
                cCell(
                    totalDfcNet,
                    totalDfcNet < 0 ? STYLE.CUR_NEG : STYLE.TOT_CUR,
                ),
            ],
        },
        {
            height: 21,
            cells: [
                sCell(`Saldo Inicial (${formatDateBr(report.period.from)})`, STYLE.GRP_TXT),
                sCell("Abertura", STYLE.GRP_TXT),
                sCell("", STYLE.GRP_TXT),
                sCell("", STYLE.GRP_TXT),
                cCell(report.summary.openingBalanceCents, STYLE.GRP_CUR),
            ],
        },
        {
            height: 24,
            cells: [
                sCell(`Saldo Final Acumulado (${formatDateBr(report.period.to)})`, STYLE.TOT_TXT),
                sCell("Fechamento", STYLE.TOT_TXT),
                sCell("", STYLE.TOT_TXT),
                sCell("", STYLE.TOT_TXT),
                cCell(
                    report.summary.closingBalanceCents,
                    report.summary.closingBalanceCents < 0 ? STYLE.CUR_NEG : STYLE.CUR_POS,
                ),
            ],
        },
    );

    const sheet2Xml = buildWorksheetXml({
        freezeFirstRow: true,
        autoFilter: true,
        colWidths: [48, 16, 20, 20, 22],
        rows: [dfcHeader, ...dfcRows],
    });

    // ---------------- Sheet 3: Movimentos ----------------
    const movHeader: StyledRow = {
        height: 32,
        cells: [
            sCell("Período", STYLE.HDR_SLATE),
            sCell("Data", STYLE.HDR_SLATE),
            sCell("Origem", STYLE.HDR_TEAL),
            sCell("Tipo", STYLE.HDR_MUTED),
            sCell("Descrição", STYLE.HDR_SLATE),
            sCell("Contraparte", STYLE.HDR_MUTED),
            sCell("Categoria", STYLE.HDR_BLUE),
            sCell("Conta Bancária", STYLE.HDR_BLUE),
            sCell("Situação", STYLE.HDR_AMBER),
            sCell("Valor (R$)", STYLE.HDR_NAVY),
        ],
    };

    const sourceLabels: Record<string, string> = {
        settlement: "Baixa",
        reversal: "Estorno",
        entry: "Previsto",
    };

    const movRows: StyledRow[] = [];
    for (const bucket of report.series) {
        for (const item of bucket.items) {
            const isZebra = movRows.length % 2 === 1;
            const txt = isZebra ? STYLE.TXT_ZEBRA : STYLE.TXT_WHITE;
            const cur = isZebra ? STYLE.CUR_ZEBRA : STYLE.CUR_WHITE;
            const catText = item.categoryCode
                ? `${item.categoryCode} · ${item.categoryName ?? "Sem categoria"}`
                : item.categoryName ?? "Sem categoria";

            movRows.push({
                height: 20,
                cells: [
                    sCell(bucket.label, txt),
                    sCell(formatDateBr(item.date), txt),
                    sCell(sourceLabels[item.source] ?? item.source, txt),
                    sCell(item.entryType === "receivable" ? "A Receber" : "A Pagar", txt),
                    sCell(item.description, txt),
                    sCell(item.counterpartyName ?? "—", txt),
                    sCell(catText, txt),
                    sCell(item.accountName ?? "—", txt),
                    sCell(item.status, txt),
                    cCell(item.amountCents, cur),
                ],
            });
        }
    }

    const sheet3Xml = buildWorksheetXml({
        freezeFirstRow: true,
        autoFilter: true,
        colWidths: [19, 13, 12, 13, 42, 28, 34, 24, 14, 18],
        rows: [movHeader, ...movRows],
    });

    // ---------------- OOXML Package ----------------
    const contentTypesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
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
        '<sheet name="Fluxo_de_Caixa" sheetId="1" r:id="rId1"/>' +
        '<sheet name="DFC_CPC03" sheetId="2" r:id="rId2"/>' +
        '<sheet name="Movimentos" sheetId="3" r:id="rId3"/>' +
        "</sheets>" +
        "</workbook>";

    const workbookRelsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>' +
        '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        "</Relationships>";

    return buildOoxmlZipBuffer([
        { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
        { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
        { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
        { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRelsXml, "utf8") },
        { name: "xl/styles.xml", data: Buffer.from(buildStylesXml(), "utf8") },
        { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet1Xml, "utf8") },
        { name: "xl/worksheets/sheet2.xml", data: Buffer.from(sheet2Xml, "utf8") },
        { name: "xl/worksheets/sheet3.xml", data: Buffer.from(sheet3Xml, "utf8") },
    ]);
}
