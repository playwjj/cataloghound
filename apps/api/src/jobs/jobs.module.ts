import { Global, Module } from '@nestjs/common';
import { JobWorker } from './job-worker.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';

@Global()
@Module({
  controllers: [JobsController],
  providers: [JobsService, JobWorker],
  exports: [JobsService, JobWorker],
})
export class JobsModule {}
