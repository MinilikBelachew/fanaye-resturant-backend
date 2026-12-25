import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AllConfigType } from '../../config/config.type';
import { Request as ExpressRequest } from 'express';
import * as crypto from 'crypto';
import {
  buildDesktopLeaseExpiry,
  DESKTOP_DEVICE_LICENSE_KEY,
  signDesktopLicense,
  SignedDesktopLicense,
} from '../desktop-license.util';
import { SYNC_ALLOWED_ROLES } from '../shared/sync.constants';
import { SyncStateService } from '../state/sync-state.service';

@Injectable()
export class SyncAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly identityContext: IdentityContextService,
    private readonly jwtService: JwtService,
    private readonly state: SyncStateService,
  ) {}

  async requireLocalAdmin(userId?: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required.');
    }
    const ctx = await this.identityContext.getByUserId(String(userId));
    if (!ctx || !SYNC_ALLOWED_ROLES.has(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only restaurant owners or managers can manage cloud sync.',
      );
    }
  }

  private async authenticateSyncRequest(
    req: ExpressRequest,
    targetTenantId?: string,
  ): Promise<{ actorUserId: string | null }> {
    if (!targetTenantId) {
      throw new BadRequestException('tenantId is required.');
    }

    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';
    const headerSyncToken =
      typeof req.headers['x-sync-token'] === 'string'
        ? req.headers['x-sync-token'].trim()
        : '';
    const token = bearer || headerSyncToken;

    if (!token) {
      throw new UnauthorizedException('Missing sync authentication token.');
    }

    const configuredSecret = this.state.getCloudSyncToken();
    if (configuredSecret && this.timingSafeEquals(token, configuredSecret)) {
      return { actorUserId: null };
    }

    const jwtSecret = this.configService.get('auth.secret', { infer: true });
    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(token, {
        secret: jwtSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired sync token.');
    }

    if (payload?.scope === 'sync-node') {
      if (String(payload.tenantId) !== String(targetTenantId)) {
        throw new ForbiddenException(
          'Sync node token does not match tenant.',
        );
      }
      return { actorUserId: payload.id ? String(payload.id) : null };
    }

    if (!payload?.id) {
      throw new UnauthorizedException('Invalid sync token payload.');
    }

    const ctx = await this.identityContext.getByUserId(String(payload.id));
    if (!ctx || !SYNC_ALLOWED_ROLES.has(ctx.roleCode)) {
      throw new ForbiddenException('Insufficient role for tenant sync.');
    }
    if (
      ctx.roleCode !== 'PLATFORM_SUPER_ADMIN' &&
      String(ctx.tenantId) !== String(targetTenantId)
    ) {
      throw new ForbiddenException('Tenant mismatch for sync request.');
    }
    return { actorUserId: ctx.userId };
  }

  private signTenantLicensePayload(params: {
    tenantId: string;
    hardwareHash: string;
    deviceLabel: string;
    suspended?: boolean;
    suspendedReason?: string | null;
  }): SignedDesktopLicense {
    return signDesktopLicense({
      version: 2,
      tenantId: String(params.tenantId),
      hardwareHash: params.hardwareHash,
      deviceLabel: params.deviceLabel || 'POS-PC',
      issuedAt: new Date().toISOString(),
      suspended: Boolean(params.suspended),
      suspendedReason: params.suspendedReason || null,
      expiresAt: buildDesktopLeaseExpiry(),
    });
  }

  private async touchDesktopLicenseLastSeen(
    binding: { id: string; valueJson: any },
    boundData: Record<string, any>,
  ): Promise<void> {
    const prevSeen = boundData?.lastSeenAt
      ? Date.parse(String(boundData.lastSeenAt))
      : 0;
    if (prevSeen && Date.now() - prevSeen < 5 * 60 * 1000) {
      return;
    }
    await this.prisma.tenantEntitlement
      .update({
        where: { id: binding.id },
        data: {
          valueJson: {
            ...boundData,
            lastSeenAt: new Date().toISOString(),
          },
        },
      })
      .catch(() => { });
  }

  /**
   * Authorizes Cloud Sync requests (`export-tenant`, `push`) using:
   * 1. A static `CLOUD_SYNC_TOKEN` (if configured on the server), OR
   * 2. A valid `sync-node` JWT issued for `tenantId`, OR
   * 3. A valid user Bearer JWT belonging to `OWNER_ADMIN` / `MANAGER` of `tenantId`, or `PLATFORM_SUPER_ADMIN`.
   * Returns a long-lived `sync-node` JWT when authenticated as a user so offline nodes can keep syncing.
   */
  async authorizeRemoteTenantSync(
    req: ExpressRequest,
    targetTenantId?: string,
    bindDesktopLicense = false,
  ): Promise<{
    nodeSyncToken: string | null;
    signedLicenseHeader: string | null;
  }> {
    const { actorUserId } = await this.authenticateSyncRequest(
      req,
      targetTenantId,
    );

    const hardwareHash =
      typeof req.headers['x-hardware-hash'] === 'string'
        ? req.headers['x-hardware-hash'].trim()
        : '';
    const deviceLabel =
      typeof req.headers['x-device-label'] === 'string'
        ? req.headers['x-device-label'].trim().slice(0, 120)
        : 'POS-PC';

    const existingBinding = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId: String(targetTenantId),
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    const boundData = (existingBinding?.valueJson ?? {}) as {
      hardwareHash?: string;
      deviceLabel?: string;
      activatedAt?: string;
      suspended?: boolean;
      suspendedReason?: string;
      lastSeenAt?: string;
    };

    if (boundData?.suspended) {
      throw new ForbiddenException(
        boundData.suspendedReason ||
        'Offline POS access for this restaurant has been suspended by Super Admin.',
      );
    }

    let signedLicenseHeader: string | null = null;
    if (hardwareHash) {
      if (
        existingBinding &&
        boundData?.hardwareHash &&
        boundData.hardwareHash !== hardwareHash
      ) {
        throw new ForbiddenException(
          'This restaurant is already activated on another PC. Reset the Desktop Device License in Super Admin to activate a new computer.',
        );
      }

      if (
        !bindDesktopLicense &&
        (!existingBinding || !boundData?.hardwareHash)
      ) {
        throw new ForbiddenException(
          'Desktop device license is not bound or was reset. Re-activate this PC.',
        );
      }

      if (existingBinding && boundData?.hardwareHash === hardwareHash) {
        await this.touchDesktopLicenseLastSeen(existingBinding, boundData);
      }

      if (bindDesktopLicense) {
        const nowIso = new Date().toISOString();
        if (!existingBinding) {
          await this.prisma.tenantEntitlement.create({
            data: {
              tenantId: String(targetTenantId),
              entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
              valueJson: {
                hardwareHash,
                deviceLabel: deviceLabel || 'POS-PC',
                activatedAt: nowIso,
                lastSeenAt: nowIso,
                suspended: false,
              },
              effectiveFrom: new Date(),
              changedByUserId: actorUserId,
            },
          });
        } else if (!boundData?.hardwareHash) {
          await this.prisma.tenantEntitlement.update({
            where: { id: existingBinding.id },
            data: {
              valueJson: {
                ...boundData,
                hardwareHash,
                deviceLabel: deviceLabel || 'POS-PC',
                activatedAt: boundData.activatedAt || nowIso,
                lastSeenAt: nowIso,
                suspended: false,
              },
              changedByUserId: actorUserId,
            },
          });
        }

        try {
          const signed = this.signTenantLicensePayload({
            tenantId: String(targetTenantId),
            hardwareHash,
            deviceLabel: deviceLabel || 'POS-PC',
            suspended: false,
          });
          signedLicenseHeader = Buffer.from(
            JSON.stringify(signed),
            'utf8',
          ).toString('base64');
        } catch (err: any) {
          throw new InternalServerErrorException(
            err?.message || 'Unable to sign desktop license.',
          );
        }
      }
    }

    const jwtSecret = this.configService.get('auth.secret', { infer: true });
    const nodeSyncToken =
      bindDesktopLicense && actorUserId
        ? await this.jwtService.signAsync(
          {
            id: actorUserId,
            tenantId: String(targetTenantId),
            scope: 'sync-node',
          },
          { secret: jwtSecret, expiresIn: '365d' },
        )
        : null;

    return { nodeSyncToken, signedLicenseHeader };
  }

  /**
   * CLOUD SERVER ENDPOINT:
   * Issues a freshly signed Desktop License (Allowed or Suspended) so offline nodes stay in lockstep.
   */
  async checkDesktopLicenseStatus(
    req: ExpressRequest,
    targetTenantId?: string,
  ): Promise<{
    allowed: boolean;
    status: 'ALLOWED' | 'SUSPENDED' | 'UNBOUND' | 'MISMATCH';
    reason?: string;
    signedLicense?: SignedDesktopLicense | null;
  }> {
    await this.authenticateSyncRequest(req, targetTenantId);

    const hardwareHash =
      typeof req.headers['x-hardware-hash'] === 'string'
        ? req.headers['x-hardware-hash'].trim()
        : '';
    const deviceLabel =
      typeof req.headers['x-device-label'] === 'string'
        ? req.headers['x-device-label'].trim().slice(0, 120)
        : 'POS-PC';

    if (!hardwareHash) {
      throw new BadRequestException('x-hardware-hash header is required.');
    }

    const existingBinding = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId: String(targetTenantId),
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    const boundData = (existingBinding?.valueJson ?? {}) as {
      hardwareHash?: string;
      deviceLabel?: string;
      activatedAt?: string;
      suspended?: boolean;
      suspendedReason?: string;
      lastSeenAt?: string;
    };

    if (boundData?.suspended) {
      await this.touchDesktopLicenseLastSeen(existingBinding!, boundData);
      const targetHash = boundData.hardwareHash || hardwareHash;
      let signedLicense: SignedDesktopLicense | null = null;
      if (targetHash === hardwareHash) {
        try {
          signedLicense = this.signTenantLicensePayload({
            tenantId: String(targetTenantId),
            hardwareHash,
            deviceLabel: boundData.deviceLabel || deviceLabel,
            suspended: true,
            suspendedReason:
              boundData.suspendedReason ||
              'Offline POS access has been suspended by the platform administrator.',
          });
        } catch {
          signedLicense = null;
        }
      }
      return {
        allowed: false,
        status: 'SUSPENDED',
        reason:
          boundData.suspendedReason ||
          'Offline POS access has been suspended by the platform administrator.',
        signedLicense,
      };
    }

    if (!existingBinding || !boundData?.hardwareHash) {
      return {
        allowed: false,
        status: 'UNBOUND',
        reason:
          'Desktop device license is not bound or was reset. Re-activate this PC.',
        signedLicense: null,
      };
    }

    if (boundData.hardwareHash !== hardwareHash) {
      return {
        allowed: false,
        status: 'MISMATCH',
        reason:
          'This restaurant is activated on a different POS computer hardware ID.',
        signedLicense: null,
      };
    }

    await this.touchDesktopLicenseLastSeen(existingBinding, boundData);
    try {
      const signedLicense = this.signTenantLicensePayload({
        tenantId: String(targetTenantId),
        hardwareHash,
        deviceLabel: boundData.deviceLabel || deviceLabel,
        suspended: false,
      });
      return {
        allowed: true,
        status: 'ALLOWED',
        signedLicense,
      };
    } catch (err: any) {
      throw new InternalServerErrorException(
        err?.message || 'Unable to sign desktop license.',
      );
    }
  }

  private timingSafeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }
}
