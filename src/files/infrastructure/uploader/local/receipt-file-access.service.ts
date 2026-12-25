import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AllConfigType } from '../../../../config/config.type';
import { IdentityContextService } from '../../../../identity/identity-context.service';
import { PLATFORM_ROLE_CODE } from '../../../../identity/identity.constants';
import { JwtPayloadType } from '../../../../auth/strategies/types/jwt-payload.type';

@Injectable()
export class ReceiptFileAccessService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly identity: IdentityContextService,
  ) {}

  async assertCanDownloadReceipt(
    authorizationHeader: string | undefined,
    receiptTenantId: string,
  ): Promise<void> {
    const token = this.readBearerToken(authorizationHeader);
    const payload = await this.verifyAccessToken(token);
    const context = await this.identity.getByUserId(
      String(payload.id),
      payload.impersonatedBy
        ? {
            ignorePlatformRoles: true,
            membershipId: payload.impersonatedMembershipId,
            impersonatedBy: payload.impersonatedBy,
          }
        : undefined,
    );

    if (context.roleCode === PLATFORM_ROLE_CODE) {
      return;
    }

    if (!context.tenantId || context.tenantId !== receiptTenantId) {
      throw new ForbiddenException(
        'You cannot download this payment receipt.',
      );
    }
  }

  private readBearerToken(authorizationHeader: string | undefined): string {
    const header = String(authorizationHeader || '');
    if (!header.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Authentication required to download this file.',
      );
    }

    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      throw new UnauthorizedException(
        'Authentication required to download this file.',
      );
    }

    return token;
  }

  private async verifyAccessToken(token: string): Promise<JwtPayloadType> {
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayloadType>(token, {
        secret: this.configService.getOrThrow('auth.secret', { infer: true }),
      });
      if (!payload?.id) {
        throw new UnauthorizedException();
      }
      return payload;
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      throw new UnauthorizedException(
        'Authentication required to download this file.',
      );
    }
  }
}
