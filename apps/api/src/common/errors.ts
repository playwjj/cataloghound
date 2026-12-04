import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';

/** Uniform error body: { error: { code, message, details? } } */
export class ApiError extends HttpException {
  constructor(status: number, code: string, message: string, details?: unknown) {
    super({ error: { code, message, details } }, status);
  }
}

export const notFound = (what: string) =>
  new ApiError(HttpStatus.NOT_FOUND, 'not_found', `${what} not found`);
export const conflict = (message: string, details?: unknown) =>
  new ApiError(HttpStatus.CONFLICT, 'conflict', message, details);
export const invalid = (message: string, details?: unknown) =>
  new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_failed', message, details);

const STATUS_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'validation_failed',
  429: 'too_many_requests',
};

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ErrorFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse() as any;
      if (body && typeof body === 'object' && body.error?.code) {
        res.status(status).json(body);
        return;
      }
      const message = Array.isArray(body?.message)
        ? 'Request validation failed'
        : (body?.message ?? exception.message);
      res.status(status).json({
        error: {
          code: STATUS_CODES[status] ?? 'error',
          message,
          details: Array.isArray(body?.message) ? body.message : undefined,
        },
      });
      return;
    }
    const err = exception as { code?: string; sqlMessage?: string };
    if (err?.code === 'ER_DUP_ENTRY') {
      res.status(409).json({
        error: { code: 'conflict', message: 'A record with the same unique value already exists' },
      });
      return;
    }
    this.logger.error(exception);
    res
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json({ error: { code: 'internal_error', message: 'Internal server error' } });
  }
}
