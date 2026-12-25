import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Request,
  Post,
  UseGuards,
  Patch,
  Delete,
  SerializeOptions,
  Res,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { AuthEmailLoginDto } from './dto/auth-email-login.dto';
import { AuthForgotPasswordDto } from './dto/auth-forgot-password.dto';
import { AuthConfirmEmailDto } from './dto/auth-confirm-email.dto';
import { AuthResetPasswordDto } from './dto/auth-reset-password.dto';
import { AuthUpdateDto } from './dto/auth-update.dto';
import { AuthGuard } from '@nestjs/passport';
import { AuthRegisterLoginDto } from './dto/auth-register-login.dto';
import { LoginResponseDto } from './dto/login-response.dto';
import { NullableType } from '../utils/types/nullable.type';
import { User } from '../users/domain/user';
import { RefreshResponseDto } from './dto/refresh-response.dto';
import { AuthIdentifierLoginDto } from './dto/auth-identifier-login.dto';
import { AuthPinLoginDto } from './dto/auth-pin-login.dto';
import { AuthMeResponseDto } from './dto/auth-me-response.dto';
import { AuthCookiesService, readRefreshCookie } from './auth-cookies.service';
import { Request as ExpressRequest, Response } from 'express';

@ApiTags('Auth')
@Controller({
  path: 'auth',
  version: '1',
})
export class AuthController {
  constructor(
    private readonly service: AuthService,
    private readonly cookies: AuthCookiesService,
  ) {}

  @SerializeOptions({
    groups: ['me'],
  })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('email/login')
  @ApiOkResponse({
    type: LoginResponseDto,
  })
  @HttpCode(HttpStatus.OK)
  public async login(
    @Body() loginDto: AuthEmailLoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDto> {
    const result = await this.service.validateLogin(loginDto);
    return this.attachRefreshCookie(res, result, loginDto.remember ?? true);
  }

  @SerializeOptions({
    groups: ['me'],
  })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @ApiOkResponse({
    type: LoginResponseDto,
  })
  @HttpCode(HttpStatus.OK)
  public async loginWithIdentifier(
    @Body() loginDto: AuthIdentifierLoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDto> {
    const result = await this.service.validateIdentifierLogin(loginDto);
    return this.attachRefreshCookie(res, result, loginDto.remember ?? true);
  }

  @SerializeOptions({
    groups: ['me'],
  })
  @Throttle({ default: { limit: 100, ttl: 300_000 } })
  @Post('pin-login')
  @ApiOkResponse({
    type: LoginResponseDto,
  })
  @HttpCode(HttpStatus.OK)
  public async loginWithPin(
    @Body() loginDto: AuthPinLoginDto,
    @Req() req: ExpressRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDto> {
    const result = await this.service.validatePinLogin(
      loginDto,
      this.clientIp(req),
    );
    return this.attachRefreshCookie(res, result, loginDto.remember ?? true);
  }

  @Post('verify-tenant')
  @HttpCode(HttpStatus.OK)
  public async verifyTenant(@Body('identifier') identifier: string) {
    return this.service.verifyTenant(identifier);
  }

  @Get('verify-tenant')
  @HttpCode(HttpStatus.OK)
  public async verifyTenantGet(@Query('identifier') identifier: string) {
    return this.service.verifyTenant(identifier);
  }

  @Post('email/register')
  @HttpCode(HttpStatus.NO_CONTENT)
  async register(@Body() createUserDto: AuthRegisterLoginDto): Promise<void> {
    return this.service.register(createUserDto);
  }

  @Post('email/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmEmail(
    @Body() confirmEmailDto: AuthConfirmEmailDto,
  ): Promise<void> {
    return this.service.confirmEmail(confirmEmailDto.hash);
  }

  @Post('email/confirm/new')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmNewEmail(
    @Body() confirmEmailDto: AuthConfirmEmailDto,
  ): Promise<void> {
    return this.service.confirmNewEmail(confirmEmailDto.hash);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('forgot/password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotPassword(
    @Body() forgotPasswordDto: AuthForgotPasswordDto,
  ): Promise<void> {
    return this.service.forgotPassword(forgotPasswordDto.email);
  }

  @Post('reset/password')
  @HttpCode(HttpStatus.NO_CONTENT)
  resetPassword(@Body() resetPasswordDto: AuthResetPasswordDto): Promise<void> {
    return this.service.resetPassword(
      resetPasswordDto.hash,
      resetPasswordDto.password,
    );
  }

  @ApiBearerAuth()
  @SerializeOptions({
    groups: ['me'],
  })
  @Get('me')
  @UseGuards(AuthGuard('jwt'))
  @ApiOkResponse({
    type: AuthMeResponseDto,
  })
  @HttpCode(HttpStatus.OK)
  public me(@Request() request): Promise<AuthMeResponseDto> {
    return this.service.me(request.user);
  }

  @ApiBearerAuth()
  @Get('ability')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(HttpStatus.OK)
  public ability(@Request() request) {
    return this.service.getAbility(request.user);
  }

  @ApiOkResponse({
    type: RefreshResponseDto,
  })
  @SerializeOptions({
    groups: ['me'],
  })
  @Post('refresh')
  @UseGuards(AuthGuard('jwt-refresh'))
  @HttpCode(HttpStatus.OK)
  public async refresh(
    @Request() request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RefreshResponseDto> {
    try {
      const result = await this.service.refreshToken({
        sessionId: request.user.sessionId,
        hash: request.user.hash,
        remember: request.user.remember,
      });
      this.cookies.setRefreshCookie(res, result.refreshToken, result.remember);
      return {
        token: result.token,
        tokenExpires: result.tokenExpires,
      };
    } catch (error) {
      // Stale/revoked refresh cookie — clear it so the client stops retrying.
      this.cookies.clearRefreshCookie(res);
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  public async logout(
    @Request() request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.service.logoutByRefreshToken(readRefreshCookie(request));
    this.cookies.clearRefreshCookie(res);
  }

  @ApiBearerAuth()
  @SerializeOptions({
    groups: ['me'],
  })
  @Patch('me')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: User,
  })
  public update(
    @Request() request,
    @Body() userDto: AuthUpdateDto,
  ): Promise<NullableType<User>> {
    return this.service.update(request.user, userDto);
  }

  @ApiBearerAuth()
  @Delete('me')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(HttpStatus.NO_CONTENT)
  public async delete(@Request() request): Promise<void> {
    return this.service.softDelete(request.user);
  }

  private clientIp(req: ExpressRequest): string {
    const candidates = [
      req.ip,
      req.socket?.remoteAddress,
      req.connection?.remoteAddress,
    ];
    for (const candidate of candidates) {
      const value = String(candidate || '').trim();
      if (value) return value;
    }
    return 'unknown';
  }

  private attachRefreshCookie(
    res: Response,
    result: LoginResponseDto & { refreshToken: string },
    remember: boolean,
  ): LoginResponseDto {
    this.cookies.setRefreshCookie(res, result.refreshToken, remember);
    return {
      token: result.token,
      tokenExpires: result.tokenExpires,
      user: result.user,
      context: result.context,
    };
  }
}
