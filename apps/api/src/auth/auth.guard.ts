import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../common/errors.js';
import { can, clientIp, type AuthedRequest } from './actor.js';
import { AuthService, SESSION_COOKIE } from './auth.service.js';
import { PERMISSIONS_KEY, PUBLIC_KEY } from './decorators.js';

/** Global guard: every route needs a session or API token unless marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const ip = clientIp(req);
    const header = req.headers.authorization;
    let actor = null;
    if (header?.startsWith('Bearer ')) {
      actor = await this.auth.actorFromApiToken(header.slice(7).trim(), ip);
    } else {
      const cookie = (req as any).cookies?.[SESSION_COOKIE] as string | undefined;
      if (cookie) actor = await this.auth.actorFromSession(cookie, ip);
    }
    if (!actor) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, 'unauthorized', 'Authentication required');
    }
    req.actor = actor;

    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, targets) ?? [];
    const missing = required.filter((p) => !can(actor, p));
    if (missing.length) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Missing permission', { missing });
    }
    return true;
  }
}
