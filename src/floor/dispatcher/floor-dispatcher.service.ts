import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  DispatcherCallOpenedDto,
  OpenCallPickupDto,
} from '../dto/open-call-pickup.dto';
import { FloorAccessService } from '../access/floor-access.service';

@Injectable()
export class FloorDispatcherService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FloorAccessService,
  ) {}

  async openCallPickup(
    userId: string,
    dto: OpenCallPickupDto,
  ): Promise<DispatcherCallOpenedDto> {
    const context = await this.access.requireDispatcherOnShift(userId);
    const customerName = dto.customerName.trim();
    const customerPhone = dto.customerPhone?.trim() || null;

    const day = await this.access.resolveBranchBusinessDay(context.branchId);
    const created = await this.prisma.outsideOrder.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: day.businessDate,
        source: 'DISPATCHER',
        destinationType: 'OTHER',
        destinationName: customerName,
        customerName,
        customerPhone,
        createdByMembershipId: context.staffMembershipId!,
        waiterShiftSessionId: context.shiftSessionId!,
        requiresMaterialReturn: false,
        status: 'OPEN',
      },
    });

    return {
      outsideOrderId: created.id,
      destinationName: created.destinationName,
      customerName: created.customerName || customerName,
      customerPhone: created.customerPhone,
      status: created.status,
      version: created.version,
      openedAt: created.openedAt,
      mine: true,
    };
  }
}
