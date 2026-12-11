import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { readFile, writeFile } from 'node:fs/promises';
import { can, type Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import type { ImportSessionsTable } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { toCsv } from './csv.js';
import {
  applyMapping,
  detectHeaderRow,
  FIELDS,
  headerSignature,
  suggestMapping,
  validateTargets,
  type ColumnMapping,
  type Entity,
} from './mapping.js';
import { MAX_SHEET_ROWS, readPasted, readSpreadsheet, type SheetData } from './sheet.js';
import { writeXlsx } from './xlsx.js';

export const WRITE_PERMISSION: Record<Entity, string> = {
  products: 'catalog.write',
  inventory: 'inventory.write',
  prices: 'pricing.write',
  orders: 'orders.fulfill',
  tracking: 'orders.fulfill',
};

/** Outcome of one source row in the last check or import. */
export interface RowOutcome {
  /** unchanged (v3.2): the row matches what the library already has. */
  status: 'created' | 'updated' | 'unchanged' | 'skipped' | 'error';
  /** Check (dry run) of an update (v3.2): what would change, old and new value. */
  changes?: Array<{ field: string; from: string | null; to: string | null }>;
  message?: string;
  /** Import column the problem is in, when known. */
  column?: string;
  /** Saved by a real (not dry-run) import. */
  applied?: boolean;
}

interface StoredSheets {
  sheets: Array<{ name: string; rows: string[][]; numericCells: string[] }>;
}

interface StoredOutcomes {
  jobId: string;
  dryRun: boolean;
  at: string;
  rows: Record<string, RowOutcome>;
}

export function requirePermission(actor: Actor, permission: string) {
  if (!can(actor, permission)) {
    throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', `Missing permission ${permission}`, { missing: [permission] });
  }
}

const PREVIEW_ROWS = 20;

/**
 * Import sessions: map, check and correct a table online before saving it.
 * Mapped rows are handed to the existing import jobs as canonical CSV, so
 * a session's check is exactly the import's dry run and its import is the
 * same code that has always run for CSV files; the jobs report every row's
 * outcome back to the session.
 */
@Injectable()
export class ImportSessionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------- storage

  private async loadSheets(s: ImportSessionsTable): Promise<StoredSheets> {
    return JSON.parse(await readFile(this.jobs.filePath(s.data_key), 'utf8')) as StoredSheets;
  }

  private async saveSheets(s: ImportSessionsTable, data: StoredSheets) {
    await writeFile(this.jobs.filePath(s.data_key), JSON.stringify(data));
  }

  async outcomes(s: Pick<ImportSessionsTable, 'outcomes_key'>): Promise<StoredOutcomes | null> {
    if (!s.outcomes_key) return null;
    try {
      return JSON.parse(await readFile(this.jobs.filePath(s.outcomes_key), 'utf8')) as StoredOutcomes;
    } catch {
      return null;
    }
  }

  private async session(actor: Actor, id: string) {
    const s = await this.db.selectFrom('import_sessions').selectAll().where('id', '=', id).executeTakeFirst();
    if (!s || (s.created_by_id !== (actor.kind === 'system' ? null : actor.id) && !can(actor, 'users.manage'))) throw notFound('Import session');
    requirePermission(actor, WRITE_PERMISSION[s.entity as Entity]);
    return s;
  }

  private async attributes(entity: Entity) {
    if (entity !== 'products') return [];
    return this.db.selectFrom('attributes').select(['code', 'name']).where('archived_at', 'is', null).execute();
  }

  // -------------------------------------------------------------- create

  async create(actor: Actor, entity: Entity, input: { filename: string; buffer?: Buffer; text?: string }) {
    requirePermission(actor, WRITE_PERMISSION[entity]);
    let sheets: SheetData[];
    try {
      sheets = input.text !== undefined ? readPasted(input.text) : await readSpreadsheet(input.filename, input.buffer!);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    sheets = sheets.filter((s) => s.rows.length);
    if (!sheets.length) throw invalid('The table is empty');
    for (const s of sheets) {
      if (s.rows.length > MAX_SHEET_ROWS + 50) throw invalid(`Sheet "${s.name}" has more than ${MAX_SHEET_ROWS} rows; split the file`);
    }
    const stored: StoredSheets = { sheets: sheets.map((s) => ({ name: s.name, rows: s.rows, numericCells: [...s.numericCells] })) };
    const dataKey = await this.jobs.saveFile('imports/sessions', `${newId()}.json`, JSON.stringify(stored));
    const sheet = stored.sheets[0]!;
    const headerRow = detectHeaderRow(entity, sheet.rows);
    const { columns, templateId } = await this.initialMapping(entity, sheet.rows, headerRow);
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('import_sessions')
      .values({
        id,
        entity,
        filename: input.filename.slice(0, 255),
        data_key: dataKey,
        sheet_index: 0,
        header_row: templateId ? (await this.template(templateId)).header_row : headerRow,
        columns: JSON.stringify(columns),
        template_id: templateId,
        outcomes_key: null,
        last_job_id: null,
        status: 'open',
        created_by_id: actor.kind === 'system' ? null : actor.id,
        created_by_name: actor.name,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return this.view(actor, id);
  }

  private async template(id: string) {
    const t = await this.db.selectFrom('import_templates').selectAll().where('id', '=', id).executeTakeFirst();
    if (!t) throw notFound('Import template');
    return t;
  }

  /** A saved template whose header layout matches, else a fresh guess. */
  private async initialMapping(entity: Entity, rows: string[][], headerRow: number): Promise<{ columns: ColumnMapping[]; templateId: string | null }> {
    const templates = await this.db.selectFrom('import_templates').selectAll().where('entity', '=', entity).execute();
    for (const t of templates) {
      const header = rows[t.header_row] ?? [];
      if (headerSignature(header) === t.signature) return { columns: this.fromTemplate(header, parseJson(t.columns, [])), templateId: t.id };
    }
    const header = rows[headerRow] ?? [];
    return { columns: suggestMapping(entity, header, rows.slice(headerRow + 1, headerRow + 21), await this.attributes(entity)), templateId: null };
  }

  private fromTemplate(header: string[], cols: Array<{ header: string; target: string | null }>): ColumnMapping[] {
    return header.map((h, index) => {
      const t = cols.find((c) => c.header === h);
      return { index, header: h, target: t?.target ?? null, confidence: t?.target ? 1 : 0 };
    });
  }

  // ---------------------------------------------------------------- view

  async view(actor: Actor, id: string) {
    const s = await this.session(actor, id);
    const data = await this.loadSheets(s);
    const sheet = data.sheets[s.sheet_index] ?? data.sheets[0]!;
    const columns = parseJson<ColumnMapping[]>(s.columns, []);
    const entity = s.entity as Entity;
    const attrs = (await this.attributes(entity)).map((a) => a.code);
    const outcomes = await this.outcomes(s);
    const counts: Record<string, number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, error: 0, applied: 0 };
    for (const o of Object.values(outcomes?.rows ?? {})) {
      counts[o.status] = (counts[o.status] ?? 0) + 1;
      if (o.applied) counts.applied!++;
    }
    const dataRows = sheet.rows.slice(s.header_row + 1).filter((r) => r.some((c) => c !== '')).length;
    return {
      id: s.id,
      entity,
      filename: s.filename,
      status: s.status,
      sheets: data.sheets.map((x, i) => ({ index: i, name: x.name, rows: x.rows.length })),
      sheetIndex: s.sheet_index,
      headerRow: s.header_row,
      /** The first rows of the sheet as they are, to choose the header row. */
      head: sheet.rows.slice(0, 8),
      columns: columns.map((c) => ({ ...c, samples: sheet.rows.slice(s.header_row + 1, s.header_row + 4).map((r) => r[c.index] ?? '') })),
      fields: FIELDS[entity].map((f) => ({ key: f.key, required: !!f.required })),
      attributes: attrs,
      mappingErrors: validateTargets(entity, columns, attrs),
      warnings: this.warnings(entity, sheet, columns, s.header_row),
      templateId: s.template_id,
      dataRows,
      lastCheck: outcomes ? { jobId: outcomes.jobId, dryRun: outcomes.dryRun, at: outcomes.at, counts } : null,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    };
  }

  /** Code columns whose cells Excel stored as numbers (leading zeros may be gone already). */
  private warnings(entity: Entity, sheet: StoredSheets['sheets'][number], columns: ColumnMapping[], headerRow: number) {
    const codeCols = columns.filter((c) => c.target && FIELDS[entity].find((f) => f.key === c.target)?.code);
    const out: string[] = [];
    if (!codeCols.length || !sheet.numericCells.length) return out;
    const numeric = new Set(sheet.numericCells);
    for (const c of codeCols) {
      let n = 0;
      for (let r = headerRow + 1; r < sheet.rows.length; r++) if (numeric.has(`${r}:${c.index}`)) n++;
      if (n) {
        out.push(
          `${n} cells in "${c.header}" (${c.target}) were stored by Excel as numbers: leading zeros may already be lost. Format that column as Text in Excel and type the codes again, or fix them below.`,
        );
      }
    }
    return out;
  }

  // -------------------------------------------------------------- update

  async update(actor: Actor, id: string, dto: { sheetIndex?: number; headerRow?: number; columns?: Array<{ index: number; target?: string | null }>; templateId?: string | null }) {
    const s = await this.session(actor, id);
    if (s.status !== 'open') throw invalid('The session was already imported');
    const entity = s.entity as Entity;
    const data = await this.loadSheets(s);
    const sheetIndex = dto.sheetIndex ?? s.sheet_index;
    const sheet = data.sheets[sheetIndex];
    if (!sheet) throw invalid('No such sheet');
    let headerRow = dto.headerRow ?? (dto.sheetIndex !== undefined && dto.sheetIndex !== s.sheet_index ? detectHeaderRow(entity, sheet.rows) : s.header_row);
    if (headerRow < 0 || headerRow >= sheet.rows.length) throw invalid('The header row is outside the sheet');
    let columns: ColumnMapping[];
    let templateId = s.template_id;
    if (dto.templateId) {
      const t = await this.template(dto.templateId);
      if (t.entity !== entity) throw invalid('The template is for another kind of import');
      headerRow = dto.headerRow ?? t.header_row;
      columns = this.fromTemplate(sheet.rows[headerRow] ?? [], parseJson(t.columns, []));
      templateId = t.id;
    } else if (dto.columns) {
      const header = sheet.rows[headerRow] ?? [];
      columns = header.map((h, index) => {
        const c = dto.columns!.find((x) => x.index === index);
        return { index, header: h, target: c?.target ?? null, confidence: c?.target ? 1 : 0 };
      });
    } else if (headerRow !== s.header_row || sheetIndex !== s.sheet_index) {
      const header = sheet.rows[headerRow] ?? [];
      columns = suggestMapping(entity, header, sheet.rows.slice(headerRow + 1, headerRow + 21), await this.attributes(entity));
      templateId = null;
    } else columns = parseJson(s.columns, []);
    if (dto.templateId === null) templateId = null;
    await this.db
      .updateTable('import_sessions')
      .set({
        sheet_index: sheetIndex,
        header_row: headerRow,
        columns: JSON.stringify(columns),
        template_id: templateId,
        // Row numbers or columns may have changed: earlier outcomes no longer apply.
        outcomes_key: null,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    return this.view(actor, id);
  }

  // ---------------------------------------------------------------- rows

  /** Mapped rows with their outcome; filter all | errors | pending (not yet imported). */
  async rows(actor: Actor, id: string, q: { page: number; pageSize: number; filter?: string }) {
    const s = await this.session(actor, id);
    const data = await this.loadSheets(s);
    const sheet = data.sheets[s.sheet_index]!;
    const columns = parseJson<ColumnMapping[]>(s.columns, []);
    const mapped = applyMapping(s.entity as Entity, columns, sheet.rows, s.header_row + 1);
    const outcomes = (await this.outcomes(s))?.rows ?? {};
    let idx = mapped.sourceRows.map((src, i) => ({ src, i }));
    if (q.filter === 'errors') idx = idx.filter((x) => outcomes[x.src]?.status === 'error');
    else if (q.filter === 'changes') idx = idx.filter((x) => ['created', 'updated'].includes(outcomes[x.src]?.status ?? ''));
    else if (q.filter === 'pending') idx = idx.filter((x) => !outcomes[x.src]?.applied);
    const slice = idx.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    return {
      header: mapped.header,
      sourceColumns: columns.filter((c) => c.target).map((c) => ({ index: c.index, header: c.header, target: c.target })),
      data: slice.map(({ src, i }) => ({
        row: src,
        /** Line in the source file (1-based), as the merchant sees it in Excel. */
        line: src + 1,
        values: mapped.rows[i],
        source: sheet.rows[src] ?? [],
        outcome: outcomes[src] ?? null,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: idx.length,
    };
  }

  /** Correct cells online (source coordinates). Edited rows lose their old outcome. */
  async edit(actor: Actor, id: string, edits: Array<{ row: number; index: number; value: string }>) {
    const s = await this.session(actor, id);
    if (s.status !== 'open') throw invalid('The session was already imported');
    const data = await this.loadSheets(s);
    const sheet = data.sheets[s.sheet_index]!;
    const touched = new Set<number>();
    for (const e of edits) {
      if (e.row <= s.header_row || e.row >= sheet.rows.length) throw invalid(`Row ${e.row + 1} is not a data row`);
      if (e.index < 0 || e.index >= 200) throw invalid('Column out of range');
      const row = sheet.rows[e.row]!;
      while (row.length <= e.index) row.push('');
      row[e.index] = String(e.value ?? '').trim();
      sheet.numericCells = sheet.numericCells.filter((k) => k !== `${e.row}:${e.index}`);
      touched.add(e.row);
    }
    await this.saveSheets(s, data);
    const out = await this.outcomes(s);
    if (out) {
      for (const r of touched) if (!out.rows[r]?.applied) delete out.rows[r];
      await writeFile(this.jobs.filePath(s.outcomes_key!), JSON.stringify(out));
    }
    await this.db.updateTable('import_sessions').set({ updated_at: new Date() }).where('id', '=', id).execute();
    return { edited: touched.size };
  }

  // ------------------------------------------------------- check & import

  /**
   * Run the import (dryRun: only check) over the mapped rows. "pending" sends
   * only rows not imported yet - after fixing errors, only those are re-imported.
   */
  async run(actor: Actor, id: string, opts: { dryRun: boolean; only?: 'all' | 'pending'; mode?: string }) {
    const s = await this.session(actor, id);
    if (s.status !== 'open' && !opts.dryRun) throw invalid('The session was already fully imported');
    const entity = s.entity as Entity;
    const columns = parseJson<ColumnMapping[]>(s.columns, []);
    const errors = validateTargets(entity, columns, (await this.attributes(entity)).map((a) => a.code));
    if (errors.length) throw invalid('Fix the column mapping first', errors);
    const running = s.last_job_id
      ? await this.db.selectFrom('jobs').select('status').where('id', '=', s.last_job_id).executeTakeFirst()
      : undefined;
    if (running && ['queued', 'running'].includes(running.status)) throw conflict('A check or import of this session is still running');
    const data = await this.loadSheets(s);
    const mapped = applyMapping(entity, columns, data.sheets[s.sheet_index]!.rows, s.header_row + 1);
    const outcomes = (await this.outcomes(s))?.rows ?? {};
    let rows = mapped.rows;
    let sourceRows = mapped.sourceRows;
    if (opts.only === 'pending') {
      const keep = mapped.sourceRows.map((src, i) => (outcomes[src]?.applied ? -1 : i)).filter((i) => i >= 0);
      rows = keep.map((i) => mapped.rows[i]!);
      sourceRows = keep.map((i) => mapped.sourceRows[i]!);
    }
    if (!rows.length) throw invalid(opts.only === 'pending' ? 'Every row is imported already' : 'No data rows');
    // The job always gets canonical CSV, whatever the merchant uploaded.
    const mappedName = `${s.filename.replace(/\.[^.]+$/, '')}-mapped.csv`;
    const fileKey = await this.jobs.saveFile('imports', mappedName, toCsv(mapped.header, rows));
    const job = await this.jobs.enqueue(
      actor,
      `import.${entity}`,
      { fileKey, filename: mappedName, mode: opts.mode ?? 'upsert', dryRun: opts.dryRun, sessionId: id, sourceRows },
      { fileKey },
    );
    await this.db.updateTable('import_sessions').set({ last_job_id: job.id, updated_at: new Date() }).where('id', '=', id).execute();
    if (!opts.dryRun) {
      await this.audit.record(actor, { action: 'import.session_run', entityType: 'import_session', entityId: id, changes: { entity, rows: rows.length, jobId: job.id } });
    }
    return job;
  }

  /**
   * Called by the import jobs: record each row's outcome (by CSV line, header
   * = line 1) against the session's source rows, merged with earlier outcomes
   * so rows imported before stay marked as imported.
   */
  async recordOutcomes(sessionId: string, jobId: string, dryRun: boolean, sourceRows: number[], byLine: Map<number, RowOutcome>) {
    const s = await this.db.selectFrom('import_sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();
    if (!s) return;
    const prev = (await this.outcomes(s))?.rows ?? {};
    const rows: Record<string, RowOutcome> = dryRun ? Object.fromEntries(Object.entries(prev).filter(([, o]) => o.applied)) : { ...prev };
    for (const [line, o] of byLine) {
      const src = sourceRows[line - 2];
      if (src === undefined) continue;
      // A check never un-marks a row that was imported already.
      if (dryRun && prev[src]?.applied) continue;
      rows[src] = dryRun || o.status === 'error' ? { ...o } : { ...o, applied: true };
    }
    const stored: StoredOutcomes = { jobId, dryRun, at: new Date().toISOString(), rows };
    const key = s.outcomes_key ?? (await this.jobs.saveFile('imports/sessions', `${sessionId}-outcomes.json`, '{}'));
    await writeFile(this.jobs.filePath(key), JSON.stringify(stored));
    let status = s.status;
    if (!dryRun) {
      const data = await this.loadSheets(s);
      const mapped = applyMapping(s.entity as Entity, parseJson(s.columns, []), data.sheets[s.sheet_index]!.rows, s.header_row + 1);
      if (mapped.sourceRows.every((src) => rows[src]?.applied)) status = 'committed';
    }
    await this.db.updateTable('import_sessions').set({ outcomes_key: key, status, updated_at: new Date() }).where('id', '=', sessionId).execute();
  }

  /** The rows with errors, as the merchant's own columns plus the reason (xlsx: problem cells in red). */
  async errorFile(actor: Actor, id: string, format: 'xlsx' | 'csv') {
    const s = await this.session(actor, id);
    const data = await this.loadSheets(s);
    const sheet = data.sheets[s.sheet_index]!;
    const outcomes = (await this.outcomes(s))?.rows ?? {};
    const columns = parseJson<ColumnMapping[]>(s.columns, []);
    const header = sheet.rows[s.header_row] ?? [];
    const errorRows = Object.entries(outcomes)
      .filter(([, o]) => o.status === 'error')
      .map(([r, o]) => ({ src: Number(r), o }))
      .sort((a, b) => a.src - b.src);
    if (!errorRows.length) throw invalid('No rows with errors');
    const width = Math.max(header.length, ...errorRows.map((e) => (sheet.rows[e.src] ?? []).length));
    const head = [...Array.from({ length: width }, (_, i) => header[i] ?? ''), 'Error'];
    const body = errorRows.map((e) => [...Array.from({ length: width }, (_, i) => sheet.rows[e.src]?.[i] ?? ''), e.o.message ?? 'Error']);
    const base = s.filename.replace(/\.[^.]+$/, '');
    if (format === 'csv') return { filename: `${base}-errors.csv`, content: Buffer.from(toCsv(head, body)), type: 'text/csv; charset=utf-8' };
    const bad = errorRows.map((e, i) => {
      const col = columns.find((c) => c.target === e.o.column);
      return col ? { row: i, col: col.index } : { row: i, col: -1 };
    });
    const content = await writeXlsx({
      sheetName: 'Errors',
      header: head,
      rows: body,
      textColumns: head.map((_, i) => i),
      highlight: bad,
      highlightColumn: width,
    });
    return { filename: `${base}-errors.xlsx`, content, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  }

  // ------------------------------------------------------------ templates

  async listTemplates(entity?: string) {
    let q = this.db.selectFrom('import_templates').selectAll().orderBy('entity').orderBy('name');
    if (entity) q = q.where('entity', '=', entity);
    return (await q.execute()).map((t) => ({
      id: t.id,
      entity: t.entity,
      name: t.name,
      headerRow: t.header_row,
      columns: parseJson(t.columns, []),
      createdBy: t.created_by_name,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    }));
  }

  /** Save the session's mapping as a named template (same name: replaced). */
  async saveTemplate(actor: Actor, sessionId: string, name: string) {
    const s = await this.session(actor, sessionId);
    const data = await this.loadSheets(s);
    const header = data.sheets[s.sheet_index]!.rows[s.header_row] ?? [];
    const columns = parseJson<ColumnMapping[]>(s.columns, []).map((c) => ({ header: c.header, target: c.target }));
    const clean = name.trim().slice(0, 120);
    if (!clean) throw invalid('Give the template a name');
    const now = new Date();
    const existing = await this.db.selectFrom('import_templates').select('id').where('entity', '=', s.entity).where('name', '=', clean).executeTakeFirst();
    const values = { signature: headerSignature(header).slice(0, 2048), header_row: s.header_row, columns: JSON.stringify(columns), updated_at: now };
    let id = existing?.id;
    if (id) await this.db.updateTable('import_templates').set(values).where('id', '=', id).execute();
    else {
      id = newId();
      await this.db.insertInto('import_templates').values({ id, entity: s.entity, name: clean, created_by_name: actor.name, created_at: now, ...values }).execute();
    }
    await this.db.updateTable('import_sessions').set({ template_id: id }).where('id', '=', sessionId).execute();
    await this.audit.record(actor, { action: 'import.template_saved', entityType: 'import_template', entityId: id, changes: { entity: s.entity, name: clean } });
    return (await this.listTemplates(s.entity)).find((t) => t.id === id)!;
  }

  async deleteTemplate(actor: Actor, id: string) {
    const t = await this.template(id);
    requirePermission(actor, WRITE_PERMISSION[t.entity as Entity]);
    await this.db.deleteFrom('import_templates').where('id', '=', id).execute();
    await this.db.updateTable('import_sessions').set({ template_id: null }).where('template_id', '=', id).execute();
    await this.audit.record(actor, { action: 'import.template_deleted', entityType: 'import_template', entityId: id, changes: { name: t.name } });
  }
}
