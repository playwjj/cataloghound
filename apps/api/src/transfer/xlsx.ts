import ExcelJS from 'exceljs';

/**
 * .xlsx output for merchants (v2.2): text columns are stored as Text so codes
 * keep their leading zeros when the file is edited and imported again; the
 * header carries notes, enumerated columns get dropdowns, an optional
 * instructions sheet explains the columns, and error reports mark problem
 * cells in red with the reason in a last column.
 */
export interface XlsxSpec {
  sheetName: string;
  header: string[];
  rows: unknown[][];
  /** Column indexes stored as text (codes, SKUs, barcodes). */
  textColumns?: number[];
  /** Header notes by column index. */
  notes?: Record<number, string>;
  /** Dropdown values by column index. */
  validations?: Record<number, string[]>;
  /** Rows of an "Instructions" sheet added first. */
  instructions?: string[][];
  /** Cells to mark as errors (row index in `rows`; col -1 = the whole row). */
  highlight?: Array<{ row: number; col: number }>;
  /** Column (index) holding the error reason, styled in red. */
  highlightColumn?: number;
}

const RED = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } } as const;

export async function writeXlsx(spec: XlsxSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CatalogHound';
  if (spec.instructions?.length) {
    const info = wb.addWorksheet('Instructions');
    for (const r of spec.instructions) info.addRow(r);
    info.getColumn(1).width = 24;
    info.getColumn(2).width = 90;
    info.getRow(1).font = { bold: true };
  }
  const ws = wb.addWorksheet(spec.sheetName.slice(0, 31) || 'Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
  const text = new Set(spec.textColumns ?? []);
  ws.columns = spec.header.map((h, i) => ({ header: h, key: String(i), width: Math.min(40, Math.max(10, h.length + 4)), ...(text.has(i) && { style: { numFmt: '@' } }) }));
  const headRow = ws.getRow(1);
  headRow.font = { bold: true };
  for (const [i, note] of Object.entries(spec.notes ?? {})) headRow.getCell(Number(i) + 1).note = note;
  for (const r of spec.rows) {
    ws.addRow(r.map((v, i) => (v === null || v === undefined ? '' : text.has(i) ? String(v) : v)));
  }
  const last = Math.max(spec.rows.length + 1, 1000);
  for (const [i, values] of Object.entries(spec.validations ?? {})) {
    const list = `"${values.join(',')}"`;
    if (list.length > 255) continue;
    const col = ws.getColumn(Number(i) + 1).letter;
    for (let r = 2; r <= last; r++) {
      ws.getCell(`${col}${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [list], showErrorMessage: true };
    }
  }
  for (const h of spec.highlight ?? []) {
    const row = ws.getRow(h.row + 2);
    if (h.col >= 0) row.getCell(h.col + 1).fill = RED;
    else for (let c = 1; c <= spec.header.length; c++) row.getCell(c).fill = RED;
  }
  if (spec.highlightColumn !== undefined) {
    const col = ws.getColumn(spec.highlightColumn + 1);
    col.width = 60;
    col.font = { color: { argb: 'FFC00000' } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
