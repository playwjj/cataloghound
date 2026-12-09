import ExcelJS from 'exceljs';
import { parseDelimited } from './csv.js';

/**
 * Spreadsheet input (v2.2 file channel): .xlsx and .csv files, and tables
 * pasted from Excel / Google Sheets (tab separated). Everything comes back as
 * text: codes, SKUs and barcodes must never go through numbers - a number
 * drops leading zeros and turns long digit runs into scientific notation,
 * the classic import accident. Numeric cells become their exact digits;
 * where Excel already stored a code as a number, the cell is flagged so the
 * preview can warn that leading zeros may have been lost before the file
 * reached us.
 */
export interface SheetData {
  name: string;
  rows: string[][];
  /** "row:col" (0-based) of cells Excel stored as numbers. */
  numericCells: Set<string>;
}

export const MAX_SHEET_ROWS = 100_000;
export const MAX_COLUMNS = 200;

function numberText(n: number): string {
  if (Number.isInteger(n)) {
    // Exact digits, never 1.23e+21 (precision beyond 15-16 digits was lost in the file already).
    return Math.abs(n) < 1e21 ? n.toFixed(0) : BigInt(Math.round(n)).toString();
  }
  // Shortest round-trip decimal, without exponent for normal magnitudes.
  const s = String(n);
  return /e/i.test(s) ? n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '') : s;
}

function dateText(d: Date): string {
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
}

/** One cell value (any exceljs shape) as text, and whether Excel held a number. */
export function cellText(v: unknown): { text: string; numeric: boolean } {
  if (v === null || v === undefined) return { text: '', numeric: false };
  if (typeof v === 'number') return { text: numberText(v), numeric: true };
  if (typeof v === 'boolean') return { text: v ? 'true' : 'false', numeric: false };
  if (typeof v === 'string') return { text: v, numeric: false };
  if (v instanceof Date) return { text: dateText(v), numeric: false };
  if (typeof v === 'object') {
    const o = v as Record<string, any>;
    if ('result' in o) return cellText(o.result); // formula: the computed value
    if ('formula' in o || 'sharedFormula' in o) return { text: '', numeric: false };
    if (Array.isArray(o.richText)) return { text: o.richText.map((r: { text: string }) => r.text).join(''), numeric: false };
    if ('text' in o) return cellText(o.text); // hyperlink
    if ('error' in o) return { text: '', numeric: false };
  }
  return { text: String(v), numeric: false };
}

export async function readXlsx(buffer: Buffer): Promise<SheetData[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheets: SheetData[] = [];
  wb.eachSheet((ws) => {
    if (ws.state && ws.state !== 'visible') return;
    const rows: string[][] = [];
    const numericCells = new Set<string>();
    ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      if (rowNumber > MAX_SHEET_ROWS + 50) return;
      const out: string[] = [];
      const count = Math.min(row.cellCount, MAX_COLUMNS);
      for (let c = 1; c <= count; c++) {
        const { text, numeric } = cellText(row.getCell(c).value);
        out[c - 1] = text.trim();
        if (numeric) numericCells.add(`${rowNumber - 1}:${c - 1}`);
      }
      rows[rowNumber - 1] = out;
    });
    for (let i = 0; i < rows.length; i++) rows[i] ??= [];
    sheets.push({ name: ws.name, rows: trimTrailingEmpty(rows), numericCells });
  });
  return sheets;
}

function trimTrailingEmpty(rows: string[][]): string[][] {
  let end = rows.length;
  while (end > 0 && !rows[end - 1]!.some((c) => c !== '')) end--;
  return rows.slice(0, end);
}

/**
 * Text encoding of a CSV: UTF-16 ("Unicode text" exports), UTF-8 (with or
 * without BOM), else GB18030 / GBK - what Excel on Chinese Windows writes
 * by default for "CSV" - when the bytes are not valid UTF-8.
 */
export function decode(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le').slice(1);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buffer);
    } catch {
      return buffer.toString('utf8');
    }
  }
}

/** Read any supported upload into sheets. */
export async function readSpreadsheet(filename: string, buffer: Buffer): Promise<SheetData[]> {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.xlsx') || (buffer[0] === 0x50 && buffer[1] === 0x4b)) {
    try {
      return await readXlsx(buffer);
    } catch (e) {
      throw new Error(`Cannot read the Excel file: ${(e as Error).message}`);
    }
  }
  if (lower.endsWith('.xls')) throw new Error('Old .xls files are not supported; save the file as .xlsx or .csv in Excel');
  const text = decode(buffer);
  const delimiter = lower.endsWith('.tsv') || lower.endsWith('.txt') ? '\t' : sniffDelimiter(text);
  return [{ name: filename.replace(/\.[^.]+$/, '') || 'Sheet1', rows: parseDelimited(text, delimiter), numericCells: new Set() }];
}

/** Text pasted from a spreadsheet: tab separated (or comma, if there are no tabs). */
export function readPasted(text: string): SheetData[] {
  return [{ name: 'Pasted', rows: parseDelimited(text, text.includes('\t') ? '\t' : sniffDelimiter(text)), numericCells: new Set() }];
}

function sniffDelimiter(text: string): ',' | ';' | '\t' {
  const firstLine = text.slice(0, 4096).split(/\r?\n/, 1)[0] ?? '';
  const count = (ch: string) => firstLine.split(ch).length - 1;
  const best = (['\t', ',', ';'] as const).map((d) => [d, count(d)] as const).sort((a, b) => b[1] - a[1])[0]!;
  return best[1] > 0 ? best[0] : ',';
}
