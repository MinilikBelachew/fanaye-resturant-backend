import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';

@Injectable()
export class DailyCloseAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  /**
   * Blocks new orders, payments, and cash drops once the business day is locked.
   */
  async assertBusinessDayNotLocked(
    branchId: string,
    businessDate: Date,
  ): Promise<void> {
    const close = await this.prisma.operationalDailyClose.findUnique({
      where: {
        branchId_businessDate: {
          branchId,
          businessDate,
        },
      },
      select: { status: true },
    });
    if (close?.status === 'LOCKED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BUSINESS_DAY_LOCKED',
        errors: { businessDate: 'BUSINESS_DAY_LOCKED' },
      });
    }
  }

  async requireClose(context: AuthContextDto, dailyCloseId: string) {
    const close = await this.prisma.operationalDailyClose.findFirst({
      where: { id: dailyCloseId, branchId: context.branchId! },
    });
    if (!close) throw new NotFoundException('Daily close not found.');
    return close;
  }

  parseBusinessDate(raw: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { businessDate: 'invalid' },
      });
    }
    const date = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { businessDate: 'invalid' },
      });
    }
    return date;
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requirePrepare(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'prepare',
      'DailyClose',
      'Daily close is for managers/cashiers.',
    );
    return context;
  }

  async requireApprove(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'approve',
      'DailyClose',
      'Approve daily close is for managers.',
    );
    return context;
  }

  async requireLock(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'lock',
      'DailyClose',
      'Lock daily close is for managers.',
    );
    return context;
  }
}
