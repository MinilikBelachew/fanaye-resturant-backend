import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { WAITING_BUTCHER } from '../shared/stations-constants';
import { ticketInclude } from '../shared/stations-format';

@Injectable()
export class StationsAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async loadForMutation(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
  ) {
    const context = await this.requireBranch(userId);
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      include: ticketInclude,
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    const stationId = item.currentPreparationStationId;
    if (!stationId) {
      throw new UnprocessableEntityException(
        'This item has no kitchen station.',
      );
    }
    await this.requireStation(userId, stationId);
    if (item.version !== expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: item.version,
      });
    }
    return {
      context,
      item: { ...item, currentPreparationStationId: stationId },
    };
  }

  async assertNotWaitingButcher(userId: string, orderItemId: string) {
    const context = await this.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      select: { state: true },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (item.state === WAITING_BUTCHER) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'WAITING_BUTCHER',
        message:
          'Meat is still with the butcher. Wait until they mark it ready.',
      });
    }
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireStation(userId: string, stationId: string) {
    const context = await this.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        branchId: context.branchId!,
      },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    if (station.status !== 'ACTIVE') {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_OFFLINE',
        message:
          'This station is offline. A manager must turn it back on before tickets can be worked.',
      });
    }
    this.assertStationQueueAccess(context, station.id);
    return { context, station };
  }

  assertStationQueueAccess(
    context: AuthContextDto,
    stationId: string,
  ): void {
    if (this.casl.can(context, 'operate', 'Station')) {
      if (
        context.roleCode === 'STATION_OPERATOR' &&
        context.stationId !== stationId
      ) {
        throw new ForbiddenException('This is not your station.');
      }
      return;
    }
    this.casl.assertCan(
      context,
      'manage',
      'Station',
      'Station queue is for station staff.',
    );
  }

  async requireManager(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Station',
      'Station management is for managers and admins.',
    );
    return context;
  }
}
