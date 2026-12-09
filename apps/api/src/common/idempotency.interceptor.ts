import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import { Reflector } from '@nestjs/core';
import { catchError, from, mergeMap, Observable, of, throwError } from 'rxjs';
import type { Response } from 'express';
import type { AuthedRequest } from '../auth/actor.js';
import { DATABASE, type Database } from '../db/database.js';
import { ApiError } from './errors.js';
import { sha256 } from './ids.js';

const HTTP_CODE_METADATA = '__httpCode__';
const RETENTION_MS = 24 * 3600_000;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const UPLOAD_ROUTE = 'idempotency:upload';
/** Set on the request by the global instance when it leaves an upload route to the route-level one. */
const DEFERRED = Symbol('idempotency-deferred');

type UploadedFile = { originalname?: string; mimetype?: string; buffer?: Buffer };
type FileInterceptorOptions = Parameters<typeof FileInterceptor>[1];

/**
 * A single-file upload whose Idempotency-Key also covers the file's contents:
 * the key is checked after the file is parsed, not before like other routes.
 */
export function IdempotentUpload(field: string, options?: FileInterceptorOptions) {
  return applyDecorators(
    SetMetadata(UPLOAD_ROUTE, true),
    UseInterceptors(FileInterceptor(field, options), Utf8FileNameInterceptor, IdempotencyInterceptor),
  );
}

/**
 * The multipart parser reads file names as Latin-1, so a UTF-8 name such as
 * "12月商品.xlsx" arrives garbled. Re-read it as UTF-8 when that decodes
 * cleanly (a genuine Latin-1 name is left as it is).
 */
export function utf8FileName(name: string): string {
  if (!/[\u0080-\u00ff]/.test(name) || /[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

@Injectable()
export class Utf8FileNameInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler) {
    const file = ctx.switchToHttp().getRequest<{ file?: UploadedFile }>().file;
    if (file?.originalname) file.originalname = utf8FileName(file.originalname);
    return next.handle();
  }
}

function fileDigest(file: UploadedFile | undefined): string | null {
  if (!file) return null;
  const h = createHash('sha256');
  h.update(`${file.originalname ?? ''}\n${file.mimetype ?? ''}\n`);
  if (file.buffer) h.update(file.buffer);
  return h.digest('hex');
}

/**
 * Idempotency-Key support for every authenticated write.
 *
 * The first request with a key runs and its response (success or 4xx) is
 * stored for 24h. A retry with the same key and the same body replays that
 * response without running the handler again; the same key with a different
 * body is rejected. Keys are scoped per caller (session user or API token).
 * On upload routes (see IdempotentUpload) the uploaded file is part of the body.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private lastCleanup = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly reflector: Reflector,
  ) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const raw = req.headers['idempotency-key'];
    const key = Array.isArray(raw) ? raw[0] : raw;
    if (!key || !WRITE_METHODS.has(req.method) || !req.actor) return next.handle();
    const upload = this.reflector.get<boolean>(UPLOAD_ROUTE, ctx.getHandler()) === true;
    const r = req as AuthedRequest & { [DEFERRED]?: boolean; file?: UploadedFile };
    if (upload && !r[DEFERRED]) {
      // The global instance runs before the file is parsed: the route-level one handles it.
      r[DEFERRED] = true;
      return next.handle();
    }
    if (key.length > 128) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_failed', 'Idempotency-Key is too long (max 128)');
    }

    const actorKey = `${req.actor.kind}:${req.actor.id}`;
    const path = req.originalUrl.split('?')[0]!.slice(0, 512);
    const file = upload ? `\n${fileDigest(r.file)}` : '';
    const hash = sha256(`${req.method} ${path}\n${JSON.stringify(req.body ?? null)}${file}`);
    await this.cleanup();

    const inserted = await this.db
      .insertInto('idempotency_keys')
      .ignore()
      .values({
        actor_key: actorKey,
        key,
        method: req.method,
        path,
        request_hash: hash,
        state: 'processing',
        response_status: null,
        response_body: null,
        created_at: new Date(),
      })
      .executeTakeFirst();

    if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 0) {
      const row = await this.db
        .selectFrom('idempotency_keys')
        .selectAll()
        .where('actor_key', '=', actorKey)
        .where('key', '=', key)
        .executeTakeFirstOrThrow();
      if (row.request_hash !== hash) {
        throw new ApiError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'idempotency_key_reused',
          'This Idempotency-Key was already used for a different request',
        );
      }
      if (row.state !== 'done') {
        throw new ApiError(HttpStatus.CONFLICT, 'idempotency_in_progress', 'A request with this Idempotency-Key is still in progress');
      }
      ctx.switchToHttp().getResponse<Response>().setHeader('Idempotent-Replayed', 'true');
      const body = row.response_body === null ? undefined : JSON.parse(row.response_body);
      if (row.response_status! >= 400) throw new HttpException(body, row.response_status!);
      return of(body);
    }

    const status =
      this.reflector.get<number>(HTTP_CODE_METADATA, ctx.getHandler()) ?? (req.method === 'POST' ? 201 : 200);
    const finish = (code: number, body: unknown) =>
      this.db
        .updateTable('idempotency_keys')
        .set({ state: 'done', response_status: code, response_body: body === undefined ? null : JSON.stringify(body) })
        .where('actor_key', '=', actorKey)
        .where('key', '=', key)
        .execute();

    return next.handle().pipe(
      mergeMap((body) => from(finish(status, body).then(() => body))),
      catchError((err) => {
        // Deterministic client errors are stored and replayed; anything else frees the key for a retry.
        const store =
          err instanceof HttpException && err.getStatus() < 500
            ? finish(err.getStatus(), err.getResponse())
            : this.db
                .deleteFrom('idempotency_keys')
                .where('actor_key', '=', actorKey)
                .where('key', '=', key)
                .execute();
        return from(store).pipe(mergeMap(() => throwError(() => err)));
      }),
    );
  }

  private async cleanup() {
    const now = Date.now();
    if (now - this.lastCleanup < 3600_000) return;
    this.lastCleanup = now;
    await this.db
      .deleteFrom('idempotency_keys')
      .where('created_at', '<', new Date(now - RETENTION_MS))
      .execute();
  }
}
