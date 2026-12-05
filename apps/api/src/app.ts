import 'reflect-metadata';
import { RequestMethod, ValidationPipe, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppModule } from './app.module.js';
import { clientIp } from './auth/actor.js';
import { AuthService, SESSION_COOKIE } from './auth/auth.service.js';
import { PERMISSIONS_KEY, PUBLIC_KEY } from './auth/decorators.js';
import { ErrorFilter } from './common/errors.js';
import { APP_CONFIG, type AppConfig } from './config.js';
import { securityHeaders } from './common/security-headers.js';

type ReqWithRaw = express.Request & { rawBody?: Buffer };

/**
 * Body parsing is wired by hand instead of Nest's defaults so that a
 * malformed body surfaces as a clean API error (400 invalid_json) rather
 * than a framework parser page, and so webhook routes keep access to the
 * exact request bytes for signature checks.
 */
function bodyParserErrors(err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) {
  const e = err as { type?: string } | null;
  if (e?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON' } });
    return;
  }
  if (e?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'payload_too_large', message: 'Request body is too large' } });
    return;
  }
  next(err);
}

/**
 * The API is JSON-only. A form-encoded body used to sail past the JSON
 * parser and fail later as a confusing validation error full of parser
 * fragments; reject it up front with the same invalid_json code. Channel
 * webhooks are exempt: platforms post what they post, signatures decide.
 */
function rejectFormBodies(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method) || !req.path.startsWith('/v1/')) return next();
  if (req.path.includes('/webhook')) return next();
  const ct = String(req.headers['content-type'] ?? '');
  if (!ct.includes('application/x-www-form-urlencoded')) return next();
  const raw = (req as ReqWithRaw).rawBody;
  if (!raw || raw.length === 0) return next();
  res
    .status(400)
    .json({ error: { code: 'invalid_json', message: 'This API expects a JSON body (Content-Type: application/json)' } });
}

/**
 * The OpenAPI document is the full API map, so by default it requires the
 * same authentication as the API itself (session cookie or API token).
 * API_DOCS_PUBLIC=true restores anonymous access.
 */
function docsGate(app: INestApplication) {
  const auth = app.get(AuthService, { strict: false });
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const p = req.path;
    if (p !== '/v1/docs' && !p.startsWith('/v1/docs/') && p !== '/v1/openapi.json') return next();
    try {
      const ip = clientIp(req);
      const header = req.headers.authorization;
      let actor = null;
      if (header?.startsWith('Bearer ')) {
        actor = await auth.actorFromApiToken(header.slice(7).trim(), ip);
      } else {
        const cookie = (req as { cookies?: Record<string, string> }).cookies?.[SESSION_COOKIE];
        if (cookie) actor = await auth.actorFromSession(cookie, ip);
      }
      if (actor) return next();
    } catch {
      // An invalid credential gets the same 401 as no credential.
    }
    res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required' } });
  };
}

/**
 * Post-process the generated document: API tokens are opaque chk_ strings,
 * not JWTs, and every operation records the permissions the guard will
 * demand (x-required-permissions) or that it is public (x-public), read
 * from the same decorators the guard uses. Best-effort: a reflection
 * failure must never block boot.
 */
function annotateDocument(app: INestApplication, document: OpenAPIObject) {
  try {
    const bearer = (document.components?.securitySchemes as Record<string, Record<string, unknown>> | undefined)
      ?.bearer;
    if (bearer) delete bearer.bearerFormat;
    const container = app.get(ModulesContainer, { strict: false });
    for (const moduleRef of container.values()) {
      for (const wrapper of moduleRef.controllers.values()) {
        const cls = wrapper.metatype as (new (...args: never[]) => object) | undefined;
        if (!cls) continue;
        const base = (Reflect.getMetadata(PATH_METADATA, cls) as string | undefined) ?? '';
        const classPerms = Reflect.getMetadata(PERMISSIONS_KEY, cls) as string[] | undefined;
        const classPublic = Reflect.getMetadata(PUBLIC_KEY, cls) === true;
        const proto = cls.prototype as Record<string, unknown>;
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name === 'constructor') continue;
          const fn = proto[name];
          if (typeof fn !== 'function') continue;
          const method = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
          if (method === undefined || method === RequestMethod.ALL) continue;
          const sub = (Reflect.getMetadata(PATH_METADATA, fn) as string | undefined) ?? '';
          const full = ('/v1/' + [base, sub].filter((s) => s && s !== '/').join('/')).replace(
            /:([A-Za-z0-9_]+)/g,
            '{$1}',
          );
          const op = (document.paths as Record<string, Record<string, Record<string, unknown>>> | undefined)?.[
            full
          ]?.[RequestMethod[method].toLowerCase()];
          if (!op) continue;
          const isPublic = Reflect.getMetadata(PUBLIC_KEY, fn) === true || classPublic;
          const perms = (Reflect.getMetadata(PERMISSIONS_KEY, fn) as string[] | undefined) ?? classPerms;
          if (isPublic) op['x-public'] = true;
          else if (perms?.length) op['x-required-permissions'] = perms;
        }
      }
    }
  } catch {
    // Annotations are documentation sugar; never block boot on them.
  }
}

export async function createApp(opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Body parsers are registered manually below (raw bytes are captured
    // there for webhook signature checks).
    bodyParser: false,
    logger: opts.logger === false ? false : ['log', 'warn', 'error'],
  });
  const cfg = app.get<AppConfig>(APP_CONFIG);

  app.set('trust proxy', cfg.trustProxy);
  app.disable('x-powered-by');
  app.use(securityHeaders);
  const captureRaw = (req: express.Request, _res: express.Response, buf: Buffer) => {
    (req as ReqWithRaw).rawBody = buf;
  };
  app.use(express.json({ limit: '2mb', verify: captureRaw }));
  app.use(express.urlencoded({ extended: true, limit: '2mb', verify: captureRaw }));
  app.use(bodyParserErrors);
  app.use(rejectFormBodies);
  app.use(cookieParser());
  app.setGlobalPrefix('v1', { exclude: [{ path: '/', method: RequestMethod.GET }] });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      errorHttpStatusCode: 422,
    }),
  );
  app.useGlobalFilters(new ErrorFilter());

  const doc = new DocumentBuilder()
    .setTitle('CatalogHound API')
    .setDescription(
      'One standard product library for the whole company. The admin console uses this same API.',
    )
    .setVersion('1')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'API token (chk_...)' })
    .addCookieAuth('ch_session')
    .build();
  const document = SwaggerModule.createDocument(app, doc);
  document.security = [{ bearer: [] }, { cookie: [] }];
  annotateDocument(app, document);
  if (!cfg.apiDocsPublic) app.use(docsGate(app));
  SwaggerModule.setup('v1/docs', app, document, { jsonDocumentUrl: 'v1/openapi.json' });

  // Admin console: static SPA served from the same origin.
  const webDir = resolve(cfg.webDir);
  if (existsSync(resolve(webDir, 'index.html'))) {
    app.use(express.static(webDir, { index: false, maxAge: '1h' }));
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/v1/') || req.path === '/v1') return next();
      res.sendFile(resolve(webDir, 'index.html'));
    });
  }
  return app;
}
