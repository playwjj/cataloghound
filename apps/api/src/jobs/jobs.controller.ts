import { Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import type { Response } from 'express';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses, JobLogView, JobView, PageDto } from '../common/responses.js';
import { JobsService } from './jobs.service.js';
import { JOB_STATUSES } from './jobs.types.js';

class JobListQuery extends PageQuery {
  @ApiPropertyOptional({ enum: JOB_STATUSES }) @IsOptional() @IsIn(JOB_STATUSES) status?: string;
  @ApiPropertyOptional({ description: 'Type prefix, e.g. import.' }) @IsOptional() @IsString() type?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() connectionId?: string;
}

class LogQuery {
  @ApiPropertyOptional({ description: 'Only logs with id greater than this' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  after?: number;
}

/** Background jobs: imports, exports and (from M4) channel sync. */
@ApiTags('jobs')
@ApiErrorResponses()
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Get()
  @ApiOkResponse({ type: PageDto(JobView, 'JobPage') })
  list(@CurrentActor() actor: Actor, @Query() q: JobListQuery) {
    return this.jobs.list(actor, q);
  }

  @Get(':id')
  @ApiOkResponse({ type: JobView })
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.jobs.get(actor, id);
  }

  @Get(':id/logs')
  @ApiOkResponse({ type: [JobLogView] })
  logs(@CurrentActor() actor: Actor, @Param('id') id: string, @Query() q: LogQuery) {
    return this.jobs.logs(actor, id, q.after ?? 0);
  }

  /** Download the job's output file (exports). */
  @Get(':id/file')
  @ApiOkResponse({ description: 'The export file (CSV or XLSX download)' })
  async file(@CurrentActor() actor: Actor, @Param('id') id: string, @Res() res: Response) {
    const f = await this.jobs.file(actor, id);
    res.setHeader(
      'Content-Type',
      f.filename.toLowerCase().endsWith('.xlsx') ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.sendFile(f.path, { dotfiles: 'allow' });
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOkResponse({ type: JobView })
  cancel(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.jobs.cancel(actor, id);
  }

  @Post(':id/retry')
  @HttpCode(200)
  @ApiOkResponse({ type: JobView })
  retry(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.jobs.retry(actor, id);
  }
}
