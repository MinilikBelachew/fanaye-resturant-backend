import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { businessDateUtc } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { ButcheryAccessService } from '../access/butchery-access.service';
import { formatHandoverRow } from '../shared/butchery-shared';

@Injectable()
export class ButcheryCashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly access: ButcheryAccessService,
  ) {}

  async createCashHandover(
    userId: string,
    dto: { amount: number; note?: string },
  ) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const amount = Math.round(Number(dto.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Handover amount must be greater than 0.');
    }

    const tz = await this.access.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);

    const created = await this.prisma.butcheryCashHandover.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: today,
        amount: new Prisma.Decimal(amount.toFixed(2)),
        note: dto.note?.trim() || null,
        status: 'PENDING',
        handedOverByMembershipId: ctx.staffMembershipId!,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });

    this.opsNotify.broadcast({
      type: OpsEventType.CASH_DROP_PENDING,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'ATTENTION',
      title: 'Butchery Cash Handover Pending',
      body: `${created.handedOverBy?.employeeDisplayName || 'Butcher'} handed over ETB ${amount.toFixed(2)} for cashier confirmation.`,
      relatedEntityType: 'ButcheryCashHandover',
      relatedEntityId: created.id,
      payload: { handoverId: created.id, amount },
    });

    return { data: formatHandoverRow(created) };
  }

  async confirmCashHandover(userId: string, handoverId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    if (!['OWNER_ADMIN', 'MANAGER', 'CASHIER'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Cashier, Manager, or Owner can confirm butchery cash handovers.',
      );
    }

    const existing = await this.prisma.butcheryCashHandover.findFirst({
      where: {
        id: handoverId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!existing) {
      throw new NotFoundException('Butchery cash handover not found.');
    }
    if (existing.status === 'CONFIRMED') {
      throw new ConflictException('Butchery cash handover already confirmed.');
    }

    const updated = await this.prisma.butcheryCashHandover.update({
      where: { id: existing.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        receivedByMembershipId: ctx.staffMembershipId ?? null,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });

    this.opsNotify.broadcast({
      type: OpsEventType.CASH_DROP_RESOLVED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: 'Butchery Cash Handover Confirmed',
      body: `Confirmed receipt of ETB ${Number(updated.amount).toFixed(2)}.`,
      relatedEntityType: 'ButcheryCashHandover',
      relatedEntityId: updated.id,
      payload: { handoverId: updated.id, status: 'CONFIRMED' },
    });

    return { data: formatHandoverRow(updated) };
  }
}
