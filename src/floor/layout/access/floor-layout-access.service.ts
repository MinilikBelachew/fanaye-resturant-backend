import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../../casl/casl.service';
import { PrismaService } from '../../../database/prisma.service';
import { IdentityContextService } from '../../../identity/identity-context.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';

@Injectable()
export class FloorLayoutAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async assertUniqueTableNumber(
    branchId: string,
    displayNumber: string,
    excludeTableId?: string,
  ) {
    const clash = await this.prisma.diningTable.findFirst({
      where: {
        branchId,
        archivedAt: null,
        displayNumber,
        ...(excludeTableId ? { id: { not: excludeTableId } } : {}),
      },
      select: { id: true, displayName: true },
    });
    if (clash) {
      throw new ConflictException(
        `Table number "${displayNumber}" is already used by ${clash.displayName}.`,
      );
    }
  }

  async assertUniqueTableName(
    branchId: string,
    displayName: string,
    excludeTableId?: string,
  ) {
    const clash = await this.prisma.diningTable.findFirst({
      where: {
        branchId,
        archivedAt: null,
        displayName: { equals: displayName, mode: 'insensitive' },
        ...(excludeTableId ? { id: { not: excludeTableId } } : {}),
      },
      select: { id: true, displayName: true, displayNumber: true },
    });
    if (clash) {
      throw new ConflictException(
        `Table name "${displayName}" is already used${clash.displayNumber ? ` by table #${clash.displayNumber}` : ''}.`,
      );
    }
  }

  async requireLocation(context: AuthContextDto, locationId: string) {
    const location = await this.prisma.tableLocation.findFirst({
      where: {
        id: locationId,
        branchId: context.branchId!,
        archivedAt: null,
        status: 'ACTIVE',
      },
    });
    if (!location) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { locationId: 'invalid' },
      });
    }
    return location;
  }

  async requireWaiter(context: AuthContextDto, membershipId: string) {
    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: {
            branchId: context.branchId!,
            status: 'ACTIVE',
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            role: { code: 'WAITER' },
          },
        },
      },
    });
    if (!waiter) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { assignedWaiterMembershipId: 'invalid' },
      });
    }
    return waiter;
  }

  async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Floor',
      'Floor layout is for managers.',
    );
    return context;
  }
}
