import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, loadConfig, type AppConfig } from './config.js';
import { createDatabase, DATABASE, type Database } from './db/database.js';

@Global()
@Module({
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    {
      provide: DATABASE,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig) => createDatabase(cfg.db),
    },
  ],
  exports: [APP_CONFIG, DATABASE],
})
export class CoreModule implements OnApplicationShutdown {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async onApplicationShutdown() {
    await this.db.destroy();
  }
}
