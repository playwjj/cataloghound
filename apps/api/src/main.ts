import { createApp } from './app.js';
import { loadConfig } from './config.js';

const app = await createApp();
app.enableShutdownHooks();
const { port } = loadConfig();
await app.listen(port);
console.log(`CatalogHound API listening on :${port} (docs at /v1/docs)`);
