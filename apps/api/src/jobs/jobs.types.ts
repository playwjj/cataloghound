import type { Actor } from '../auth/actor.js';

export interface JobContext<P = any> {
  job: { id: string; type: string; payload: P; attempt: number; connectionId: string | null; fileKey: string | null };
  /** The user or token that created the job; used for audit trails. */
  actor: Actor;
  log(level: 'info' | 'warn' | 'error', message: string): Promise<void>;
  /** Report progress; also a heartbeat and a cancellation checkpoint (throws JobCancelled). */
  progress(done: number, total?: number): Promise<void>;
  /** Absolute path of a stored file. */
  filePath(fileKey: string): string;
  /** Store an output file for download and attach it to the job. */
  writeOutput(filename: string, content: string | Buffer): Promise<string>;
}

export interface JobHandler<P = any> {
  type: string;
  maxAttempts?: number;
  run(ctx: JobContext<P>): Promise<unknown>;
}

/** Thrown when cancellation was requested; the job ends as cancelled. */
export class JobCancelled extends Error {
  constructor() {
    super('Job cancelled');
  }
}

/** Not a failure: run again later without using up an attempt (e.g. the connection is busy). */
export class JobDeferred extends Error {
  constructor(
    message: string,
    readonly delayMs = 5000,
  ) {
    super(message);
  }
}

/** A failure that retrying cannot fix (bad input): the job fails without retries. */
export class PermanentJobError extends Error {}

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
