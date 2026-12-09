/**
 * RFC 4180 CSV. Output starts with a UTF-8 BOM so Excel opens Chinese text
 * correctly. Text cells that a spreadsheet would run as a formula are written
 * with a leading apostrophe (CSV injection guard) and read back without it.
 */
const BOM = '﻿';
const FORMULA_START = /^[=+@\t\r]|^-(?!\d)/;

export function parseCsv(input: string): string[][] {
  return parseDelimited(input, ',').filter((r) => r.some((cell) => cell !== ''));
}

/**
 * Delimited text (RFC 4180 quoting) with any single-character delimiter:
 * "," for CSV, "\t" for text pasted from a spreadsheet. Blank rows are kept
 * (callers locate the header row themselves); cells are trimmed of the
 * formula guard only by parseCsv.
 */
export function parseDelimited(input: string, delimiter: string): string[][] {
  const text = input.startsWith(BOM) ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let i = 0;
  let quoted = false;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      i++;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
      i++;
    } else if (c === '\n' || c === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (quoted) throw new Error('Unterminated quoted field');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  let end = rows.length;
  while (end > 0 && !rows[end - 1]!.some((cell) => cell.trim() !== '')) end--;
  return rows.slice(0, end).map((r) => r.map((cell) => unguard(cell.trim())));
}

function unguard(cell: string): string {
  return cell.startsWith("'") && FORMULA_START.test(cell.slice(1)) ? cell.slice(1) : cell;
}

function escapeCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (typeof value === 'string' && FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return BOM + [header, ...rows].map((r) => r.map(escapeCell).join(',')).join('\r\n') + '\r\n';
}

/** Rows as objects keyed by trimmed header names. */
export function csvRecords(input: string): { header: string[]; records: Array<Record<string, string>> } {
  const rows = parseCsv(input);
  if (!rows.length) return { header: [], records: [] };
  const header = rows[0]!.map((h) => h.trim());
  if (new Set(header).size !== header.length) throw new Error('Duplicate column names in header');
  const records = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { header, records };
}
