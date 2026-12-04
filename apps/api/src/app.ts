import 'reflect-metadata';
import { RequestMethod, ValidationPipe, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppModule } from './app.module.js';
import { ErrorFilter } from './common/errors.js';
import { APP_CONFIG, type AppConfig } from './config.js';
import { securityHeaders } from './common/security-headers.js';

export async function createApp(opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Webhook signatures are computed over the exact request bytes.
    rawBody: true,
    logger: opts.logger === false ? false : ['log', 'warn', 'error'],
  });
  const cfg = app.get<AppConfig>(APP_CONFIG);

  app.set('trust proxy', cfg.trustProxy);
  app.disable('x-powered-by');
  app.use(securityHeaders);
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
