/**
 * Standalone job worker: runs imports, exports and sync jobs without serving
 * HTTP. Use it to move background work out of the API process (set
 * WORKER_ENABLED=false on the API). Several workers can run side by side.
 */
process.env.WORKER_ENABLED = 'true';

const { NestFactory } = await import('@nestjs/core');
const { AppModule } = await import('./app.module.js');

const ctx = await NestFactory.createApplicationContext(AppModule, { logger: ['log', 'warn', 'error'] });
ctx.enableShutdownHooks();
console.log('CatalogHound worker started');
