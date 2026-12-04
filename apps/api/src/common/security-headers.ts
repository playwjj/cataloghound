import type { NextFunction, Request, Response } from 'express';

/** Admin console: own scripts only; Element Plus needs inline styles; product images may be remote. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Swagger UI at /v1/docs ships inline bootstrap code. */
const DOCS_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Uploaded files (media, export downloads) are served from this origin. An
 * uploaded SVG or PDF opened directly must not run script as the console, so
 * they get a sandbox with nothing allowed but showing the file itself.
 */
const FILE_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";

const FILE_PATH = /^\/v1\/(media\/[^/]+\/(file|public)|jobs\/[^/]+\/file)$/;

export function cspFor(path: string): string {
  if (FILE_PATH.test(path)) return FILE_CSP;
  if (path === '/v1/docs' || path.startsWith('/v1/docs/')) return DOCS_CSP;
  return APP_CSP;
}

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.setHeader('Content-Security-Policy', cspFor(req.path));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  // Only over HTTPS (directly, or via a trusted proxy's X-Forwarded-Proto).
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
}
