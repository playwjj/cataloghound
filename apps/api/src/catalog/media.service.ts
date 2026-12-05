import { Inject, Injectable } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import type { MediaAssetsTable } from '../db/schema.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import type { Page } from '../common/pagination.js';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const ALLOWED_MIME = /^(image\/(png|jpeg|gif|webp|avif|svg\+xml)|application\/pdf)$/;

/**
 * Make an uploaded file name safe to carry in a public URL path: keep only
 * the base name and URL-safe characters. The extension survives, which
 * channels that judge a file by its name (WordPress) require.
 */
function publicFileName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  return base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
}

function view(m: MediaAssetsTable) {
  return {
    id: m.id,
    filename: m.filename,
    mimeType: m.mime_type,
    sizeBytes: Number(m.size_bytes),
    checksum: m.checksum,
    alt: m.alt,
    url: `/v1/media/${m.id}/file`,
    archivedAt: m.archived_at,
    createdAt: m.created_at,
  };
}

@Injectable()
export class MediaService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly audit: AuditService,
  ) {}

  private signature(id: string, exp: number, filename?: string) {
    const data = filename ? `${id}.${filename}.${exp}` : `${id}.${exp}`;
    return createHmac('sha256', `cataloghound:media:${this.cfg.secretKey}`).update(data).digest('base64url');
  }

  /**
   * Time-limited public URL so a sales channel can download the file (needs
   * PUBLIC_URL). Returns null when no public URL is configured. When the
   * file name is known it rides in the path (signed as well): some channels
   * refuse to fetch a file whose URL has no extension. URLs signed without
   * a name keep the legacy shape and keep verifying.
   */
  signedUrl(id: string, filename?: string, ttlSeconds = 7 * 86400): string | null {
    if (!this.cfg.publicUrl) return null;
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const name = filename ? publicFileName(filename) : '';
    if (name) {
      return `${this.cfg.publicUrl}/v1/media/${id}/public/${encodeURIComponent(name)}?exp=${exp}&sig=${this.signature(id, exp, name)}`;
    }
    return `${this.cfg.publicUrl}/v1/media/${id}/public?exp=${exp}&sig=${this.signature(id, exp)}`;
  }

  verifySignature(id: string, exp: string, sig: string, filename?: string): boolean {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < Date.now() / 1000) return false;
    const expected = Buffer.from(this.signature(id, e, filename));
    const given = Buffer.from(String(sig));
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  async upload(
    actor: Actor,
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
    alt?: string,
  ) {
    if (!ALLOWED_MIME.test(file.mimetype)) throw invalid(`Unsupported file type ${file.mimetype}`);
    const checksum = createHash('sha256').update(file.buffer).digest('hex');
    // Same bytes uploaded again: reuse the asset instead of storing a copy.
    const dup = await this.db
      .selectFrom('media_assets')
      .selectAll()
      .where('checksum', '=', checksum)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (dup) return { ...view(dup), deduplicated: true };

    const id = newId();
    const now = new Date();
    const ext = extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10);
    const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}${ext}`;
    const path = this.pathFor(key);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, file.buffer);
    await this.db
      .insertInto('media_assets')
      .values({
        id,
        filename: file.originalname.slice(0, 255),
        mime_type: file.mimetype,
        size_bytes: file.size,
        storage_key: key,
        checksum,
        alt: alt ?? null,
        archived_at: null,
        created_at: now,
      })
      .execute();
    await this.audit.record(actor, {
      action: 'media.uploaded',
      entityType: 'media',
      entityId: id,
      changes: { filename: file.originalname, sizeBytes: file.size },
    });
    return { ...(await this.get(id)), deduplicated: false };
  }

  pathFor(storageKey: string): string {
    return resolve(this.cfg.mediaDir, storageKey);
  }

  async list(q: { page: number; pageSize: number; q?: string }): Promise<Page<ReturnType<typeof view>>> {
    let query = this.db.selectFrom('media_assets').where('archived_at', 'is', null);
    if (q.q) query = query.where('filename', 'like', `%${q.q}%`);
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy('created_at', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(view), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async row(id: string) {
    const m = await this.db.selectFrom('media_assets').selectAll().where('id', '=', id).executeTakeFirst();
    if (!m) throw notFound('Media asset');
    return m;
  }

  async get(id: string) {
    return view(await this.row(id));
  }

  async update(actor: Actor, id: string, dto: { alt?: string | null }) {
    await this.row(id);
    await this.db.updateTable('media_assets').set({ alt: dto.alt ?? null }).where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'media.updated', entityType: 'media', entityId: id, changes: dto });
    return this.get(id);
  }
}
