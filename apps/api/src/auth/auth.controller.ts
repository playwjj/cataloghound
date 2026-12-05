import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import type { Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { clientIp, CurrentActor, type Actor } from './actor.js';
import { AuthService, SESSION_COOKIE, type LoginResult } from './auth.service.js';
import { LoginResponseView, MeView } from '../common/responses.js';
import { TwoFactorService } from './two-factor.service.js';
import { AllowPendingAccountSetup, Public } from './decorators.js';

class LoginDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(64) username: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(256) password: string;
}

class SecondFactorDto {
  @ApiProperty({ description: 'The challenge from POST /auth/login' }) @IsString() @MaxLength(128) challenge: string;
  @ApiProperty({ description: '6-digit code from the authenticator app' }) @IsString() @MaxLength(16) code: string;
}

class CodeDto {
  @ApiProperty() @IsString() @MaxLength(32) code: string;
}

class PasswordDto {
  @ApiProperty() @IsString() @MaxLength(256) password: string;
}

class ChangePasswordDto {
  @ApiProperty() @IsString() currentPassword: string;
  @ApiProperty() @IsString() @MaxLength(256) newPassword: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly twoFactor: TwoFactorService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  /** Sets the session cookie, or passes on the request for the second step. */
  private finish(result: LoginResult, res: Response) {
    if (result.twoFactorRequired) {
      return { twoFactorRequired: true, challenge: result.challenge, challengeExpiresAt: result.challengeExpiresAt };
    }
    res.cookie(SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: this.cfg.cookieSecure,
      path: '/',
      maxAge: this.cfg.sessionTtlHours * 3600_000,
    });
    return { expiresAt: result.expiresAt, mustChangePassword: result.mustChangePassword };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: LoginResponseView })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.auth.login(dto.username, dto.password, clientIp(req), req.headers['user-agent'] ?? null);
    return this.finish(result, res);
  }

  /** Second step when the account uses two-factor sign-in. */
  @Public()
  @Post('login/second-factor')
  @HttpCode(200)
  @ApiOkResponse({ type: LoginResponseView })
  async secondFactor(@Body() dto: SecondFactorDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.auth.loginSecondFactor(dto.challenge, dto.code, clientIp(req), req.headers['user-agent'] ?? null);
    return this.finish(result, res);
  }

  @AllowPendingAccountSetup()
  @Get('two-factor')
  twoFactorStatus(@CurrentActor() actor: Actor) {
    return this.twoFactor.status(actor);
  }

  /** Start setup: returns the secret and an otpauth:// link for the QR code. */
  @AllowPendingAccountSetup()
  @Post('two-factor/setup')
  @HttpCode(200)
  twoFactorSetup(@CurrentActor() actor: Actor) {
    return this.twoFactor.setup(actor);
  }

  /** Finish setup with a code from the app. */
  @AllowPendingAccountSetup()
  @Post('two-factor/enable')
  @HttpCode(200)
  twoFactorEnable(@CurrentActor() actor: Actor, @Body() dto: CodeDto) {
    return this.twoFactor.enable(actor, dto.code);
  }

  /** Turn two-factor sign-in off for yourself (not while the settings require it). */
  @Delete('two-factor')
  @HttpCode(204)
  async twoFactorDisable(@CurrentActor() actor: Actor, @Body() dto: PasswordDto) {
    await this.twoFactor.disable(actor, dto.password);
  }

  /** Your signed-in sessions (browsers / devices); `current` marks this one. */
  @Get('sessions')
  sessions(@CurrentActor() actor: Actor) {
    return this.auth.sessions(actor);
  }

  /** Sign out every other session of yours. */
  @Delete('sessions')
  async revokeOtherSessions(@CurrentActor() actor: Actor) {
    return { signedOut: await this.auth.revokeSessions(actor) };
  }

  /** Sign out one other session of yours. */
  @Delete('sessions/:id')
  @HttpCode(204)
  async revokeSession(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.auth.revokeSessions(actor, id);
  }

  @AllowPendingAccountSetup()
  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response) {
    if (actor.sessionId) await this.auth.logout(actor.sessionId);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  @AllowPendingAccountSetup()
  @Get('me')
  @ApiOkResponse({ type: MeView })
  me(@CurrentActor() actor: Actor) {
    return this.auth.me(actor);
  }

  @AllowPendingAccountSetup()
  @Put('password')
  @HttpCode(204)
  async changePassword(@CurrentActor() actor: Actor, @Body() dto: ChangePasswordDto) {
    await this.auth.changePassword(actor, dto.currentPassword, dto.newPassword);
  }
}
