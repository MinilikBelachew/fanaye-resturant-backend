import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { ResolvedScope } from '../shared/finance-constants';

@Injectable()
export class FinanceAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  // ---------------------------------------------------------------------------
  // Scope + access
  // ---------------------------------------------------------------------------

  async requireRead(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('No restaurant account on this user.');
    }
    this.casl.assertCan(
      context,
      'read',
      'Finance',
      'Finance reports are for managers and owners.',
    );
    return context;
  }

  async requireManage(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('No restaurant account on this user.');
    }
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'Staff membership required to record finance entries.',
      );
    }
    this.casl.assertCan(
      context,
      'manage',
      'Finance',
      'Only managers and owners can record finance entries.',
    );
    return context;
  }

  /**
   * Managers are locked to their session branch — any client-supplied branch
   * id is ignored. Owners / platform admins may pick any branch of their tenant
   * or the whole tenant.
   */

  /**
   * Managers are locked to their session branch — any client-supplied branch
   * id is ignored. Owners / platform admins may pick any branch of their tenant
   * or the whole tenant.
   */
  async resolveScope(
    context: AuthContextDto,
    requestedBranchId?: string,
  ): Promise<ResolvedScope> {
    const tenantId = context.tenantId!;
    const elevated = this.casl.isElevated(context);

    if (!elevated) {
      if (!context.branchId) {
        throw new ForbiddenException('No branch assigned to this account.');
      }
      const branch = await this.prisma.branch.findUnique({
        where: { id: context.branchId },
        select: { name: true },
      });
      return {
        tenantId,
        scope: 'BRANCH',
        branchIds: [context.branchId],
        branchId: context.branchId,
        branchName: branch?.name ?? context.branchName ?? null,
        includeTenantWidePayroll: false,
        includeWarehouseLedger: false,
      };
    }

    const wantsAll =
      !requestedBranchId ||
      requestedBranchId === 'all' ||
      requestedBranchId === '';

    if (wantsAll) {
      const branches = await this.prisma.branch.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: { id: true },
        orderBy: { name: 'asc' },
      });
      return {
        tenantId,
        scope: 'TENANT',
        branchIds: branches.map((b) => b.id),
        branchId: null,
        branchName: null,
        includeTenantWidePayroll: true,
        includeWarehouseLedger: true,
      };
    }

    const branch = await this.prisma.branch.findFirst({
      where: { id: requestedBranchId, tenantId },
      select: { id: true, name: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found for this restaurant.');
    }
    return {
      tenantId,
      scope: 'BRANCH',
      branchIds: [branch.id],
      branchId: branch.id,
      branchName: branch.name,
      includeTenantWidePayroll: false,
      includeWarehouseLedger: false,
    };
  }

  async loadEntry(context: AuthContextDto, entryId: string) {
    const entry = await this.prisma.manualFinanceEntry.findFirst({
      where: { id: entryId, tenantId: context.tenantId! },
    });
    if (!entry) {
      throw new NotFoundException('Finance entry not found.');
    }
    const elevated = this.casl.isElevated(context);
    if (!elevated && entry.branchId !== context.branchId) {
      throw new ForbiddenException('This entry belongs to another branch.');
    }
    return entry;
  }
}
