import { ForbiddenException, Injectable } from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { IdentityContextService } from '../../identity/identity-context.service';

@Injectable()
export class RoomsAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async assertWaiterCanServeRoom(
    context: AuthContextDto,
    room: {
      id: string;
      floor: string | null;
      defaultWaiterMembershipId: string | null;
    },
  ) {
    if (room.defaultWaiterMembershipId === context.staffMembershipId) return;
    if (room.floor) {
      const coverage = await this.prisma.roomFloorCoverage.findFirst({
        where: {
          branchId: context.branchId!,
          floor: room.floor,
          waiterMembershipId: context.staffMembershipId!,
        },
      });
      if (coverage) return;
    }
    throw new ForbiddenException('This room is not assigned to you.');
  }

  async requireRoomServiceEnabled(context: AuthContextDto) {
    const settings = await this.ensureSettings(context.tenantId!);
    if (
      !settings.roomServiceEnabled &&
      !this.casl.can(context, 'manage', 'Room')
    ) {
      throw new ForbiddenException(
        'Room service is disabled for this restaurant.',
      );
    }
    return settings;
  }

  async assertRoomServiceOrAdmin(context: AuthContextDto) {
    const settings = await this.ensureSettings(context.tenantId!);
    if (
      !settings.roomServiceEnabled &&
      !this.casl.can(context, 'manage', 'Room')
    ) {
      throw new ForbiddenException(
        'Room service is disabled for this restaurant.',
      );
    }
  }

  async ensureSettings(tenantId: string) {
    return this.prisma.tenantSettings.upsert({
      where: { tenantId },
      create: { tenantId },
      update: {},
    });
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiter(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (
      !['WAITER', 'MANAGER', 'OWNER_ADMIN'].includes(context.roleCode ?? '')
    ) {
      throw new ForbiddenException('Waiter access required.');
    }
    return context;
  }
}
