import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { SHIFT_OWNER_ROLES } from '../billing/shared/billing-constants';
import { money } from '../billing/shared/billing-format';
import {
  ConnectBillCreditDto,
  CreateCreditCustomerDto,
  DecideCreditApprovalDto,
  ListCreditApprovalsQueryDto,
  ListCreditBillsQueryDto,
  ListCreditCustomersQueryDto,
  MarkBillCreditDto,
  UpdateCreditCustomerDto,
} from './dto/credit.dto';

const MANAGE_ROLES = new Set(['OWNER_ADMIN', 'MANAGER', 'CASHIER']);
const DESK_ROLES = new Set([
  'OWNER_ADMIN',
  'MANAGER',
  'CASHIER',
  'SUPERVISOR',
]);
const OPEN_CREDIT = ['UNASSIGNED', 'PENDING_APPROVAL', 'ON_CREDIT'];
const PAYABLE_BILL = ['GENERATED', 'PAYMENT_PENDING', 'ON_CREDIT'];

@Injectable()
export class CreditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
  ) {}

  async listCustomers(userId: string, query: ListCreditCustomersQueryDto) {
    const context = await this.requireBranch(userId);
    this.assertCanReadCustomers(context);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const q = query.q?.trim();
    const waiterView = SHIFT_OWNER_ROLES.includes(context.roleCode ?? '');
    const status =
      waiterView || !query.status || query.status === 'ACTIVE'
        ? 'ACTIVE'
        : query.status === 'ALL'
          ? undefined
          : query.status;

    const where: Prisma.CreditCustomerWhereInput = {
      branchId: context.branchId!,
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              { tinNumber: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.creditCustomer.count({ where }),
      this.prisma.creditCustomer.findMany({
        where,
        orderBy: [{ name: 'asc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((row) => this.toCustomerDto(row)),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async createCustomer(userId: string, dto: CreateCreditCustomerDto) {
    const context = await this.requireBranch(userId);
    this.assertCanManageCustomers(context);
    await this.requireFeatureOn(context);
    const phone = this.normalizePhone(dto.phone);
    try {
      const row = await this.prisma.creditCustomer.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          customerType: dto.customerType,
          name: dto.name.trim(),
          phone,
          tinNumber: dto.tinNumber?.trim() || null,
          creditLimit:
            dto.creditLimit === undefined
              ? null
              : new Prisma.Decimal(dto.creditLimit),
          createdByMembershipId: context.staffMembershipId!,
        },
      });
      return this.toCustomerDto(row);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          status: 409,
          code: 'CREDIT_CUSTOMER_PHONE_TAKEN',
          message: 'A credit customer with this phone is already registered.',
        });
      }
      throw err;
    }
  }

  async updateCustomer(
    userId: string,
    customerId: string,
    dto: UpdateCreditCustomerDto,
  ) {
    const context = await this.requireBranch(userId);
    this.assertCanManageCustomers(context);
    const existing = await this.prisma.creditCustomer.findFirst({
      where: { id: customerId, branchId: context.branchId! },
    });
    if (!existing) throw new NotFoundException('Credit customer not found.');
    const phone = dto.phone ? this.normalizePhone(dto.phone) : undefined;
    try {
      const row = await this.prisma.creditCustomer.update({
        where: { id: existing.id },
        data: {
          ...(dto.customerType ? { customerType: dto.customerType } : {}),
          ...(dto.name ? { name: dto.name.trim() } : {}),
          ...(phone ? { phone } : {}),
          ...(dto.tinNumber !== undefined
            ? { tinNumber: dto.tinNumber?.trim() || null }
            : {}),
          ...(dto.creditLimit !== undefined
            ? {
                creditLimit:
                  dto.creditLimit === null
                    ? null
                    : new Prisma.Decimal(dto.creditLimit),
              }
            : {}),
          ...(dto.status ? { status: dto.status } : {}),
        },
      });
      return this.toCustomerDto(row);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          status: 409,
          code: 'CREDIT_CUSTOMER_PHONE_TAKEN',
          message: 'A credit customer with this phone is already registered.',
        });
      }
      throw err;
    }
  }

  async listBills(userId: string, query: ListCreditBillsQueryDto) {
    const context = await this.requireBranch(userId);
    this.assertCanDesk(context);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const q = query.q?.trim();
    const status = query.status ?? 'OPEN';
    const creditStatus =
      status === 'ALL'
        ? { not: 'NONE' }
        : status === 'OPEN'
          ? { in: OPEN_CREDIT }
          : status;

    const where: Prisma.BillWhereInput = {
      branchId: context.branchId!,
      creditStatus,
      ...(q
        ? {
            OR: [
              { billNumber: { contains: q, mode: 'insensitive' } },
              {
                creditCustomer: {
                  OR: [
                    { name: { contains: q, mode: 'insensitive' } },
                    { phone: { contains: q, mode: 'insensitive' } },
                    { tinNumber: { contains: q, mode: 'insensitive' } },
                  ],
                },
              },
              {
                tableSession: {
                  table: {
                    displayName: { contains: q, mode: 'insensitive' },
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.bill.count({ where }),
      this.prisma.bill.findMany({
        where,
        include: this.billInclude(),
        orderBy: [{ creditOpenedAt: 'desc' }, { generatedAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((row) => this.toBillRow(row)),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async listApprovals(userId: string, query: ListCreditApprovalsQueryDto) {
    const context = await this.requireBranch(userId);
    this.assertCanDecide(context);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const q = query.q?.trim();
    const status =
      !query.status || query.status === 'PENDING'
        ? 'PENDING'
        : query.status === 'ALL'
          ? undefined
          : query.status;

    const where: Prisma.CreditApprovalRequestWhereInput = {
      branchId: context.branchId!,
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { bill: { billNumber: { contains: q, mode: 'insensitive' } } },
              {
                creditCustomer: {
                  OR: [
                    { name: { contains: q, mode: 'insensitive' } },
                    { phone: { contains: q, mode: 'insensitive' } },
                    { tinNumber: { contains: q, mode: 'insensitive' } },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.creditApprovalRequest.count({ where }),
      this.prisma.creditApprovalRequest.findMany({
        where,
        include: {
          bill: { include: this.billInclude() },
          creditCustomer: true,
          requestedBy: { select: { employeeDisplayName: true } },
          decidedBy: { select: { employeeDisplayName: true } },
        },
        orderBy: { requestedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((row) => ({
        requestId: row.id,
        status: row.status,
        requestedAt: row.requestedAt,
        decidedAt: row.decidedAt,
        decisionReason: row.decisionReason,
        requestedByName: row.requestedBy.employeeDisplayName,
        decidedByName: row.decidedBy?.employeeDisplayName ?? null,
        customer: this.toCustomerDto(row.creditCustomer),
        bill: this.toBillRow(row.bill),
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async markBillCredit(userId: string, billId: string, dto: MarkBillCreditDto) {
    const context = await this.requireBranch(userId);
    await this.requireFeatureOn(context);
    const bill = await this.loadOpenBill(context, billId);
    this.assertCanActOnBill(context, bill);

    if (dto.creditCustomerId) {
      return this.connectCustomer(context, bill, dto.creditCustomerId);
    }

    if (!SHIFT_OWNER_ROLES.includes(context.roleCode ?? '') &&
      !MANAGE_ROLES.has(context.roleCode ?? '') &&
      context.roleCode !== 'OWNER_ADMIN') {
      throw new ForbiddenException('You cannot mark this bill as credit.');
    }

    if (MANAGE_ROLES.has(context.roleCode ?? '')) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CREDIT_CUSTOMER_REQUIRED',
        message: 'Cashier or manager must pick a registered customer.',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      await this.cancelPendingApprovals(tx, bill.id);
      const updated = await tx.bill.update({
        where: { id: bill.id },
        data: {
          status: 'ON_CREDIT',
          creditStatus: 'UNASSIGNED',
          creditCustomerId: null,
          creditOpenedAt: new Date(),
          creditApprovedByMembershipId: context.staffMembershipId,
          version: { increment: 1 },
        },
        include: this.billInclude(),
      });
      await this.markSessionCredit(tx, updated);
      return this.toBillRow(updated);
    });
  }

  async connectBillCustomer(
    userId: string,
    billId: string,
    dto: ConnectBillCreditDto,
  ) {
    const context = await this.requireBranch(userId);
    await this.requireFeatureOn(context);
    const bill = await this.loadOpenBill(context, billId);
    this.assertCanActOnBill(context, bill);
    return this.connectCustomer(context, bill, dto.creditCustomerId);
  }

  async approveRequest(userId: string, requestId: string) {
    const context = await this.requireBranch(userId);
    this.assertCanDecide(context);
    const request = await this.prisma.creditApprovalRequest.findFirst({
      where: { id: requestId, branchId: context.branchId! },
      include: { bill: true, creditCustomer: true },
    });
    if (!request) throw new NotFoundException('Credit request not found.');
    if (request.status !== 'PENDING') {
      throw new ConflictException({
        status: 409,
        code: 'CREDIT_REQUEST_ALREADY_DECIDED',
        message: 'This credit request was already decided.',
      });
    }
    await this.assertCustomerCanTake(request.creditCustomer, request.bill);

    return this.prisma.$transaction(async (tx) => {
      const decided = await tx.creditApprovalRequest.updateMany({
        where: { id: request.id, status: 'PENDING' },
        data: {
          status: 'APPROVED',
          decidedByMembershipId: context.staffMembershipId,
          decidedAt: new Date(),
        },
      });
      if (decided.count !== 1) {
        throw new ConflictException({
          status: 409,
          code: 'CREDIT_REQUEST_ALREADY_DECIDED',
          message: 'This credit request was already decided.',
        });
      }
      const updated = await tx.bill.update({
        where: { id: request.billId },
        data: {
          status: 'ON_CREDIT',
          creditStatus: 'ON_CREDIT',
          creditCustomerId: request.creditCustomerId,
          creditOpenedAt: request.bill.creditOpenedAt ?? new Date(),
          creditApprovedByMembershipId: context.staffMembershipId,
          version: { increment: 1 },
        },
        include: this.billInclude(),
      });
      await this.markSessionCredit(tx, updated);
      return this.toBillRow(updated);
    });
  }

  async rejectRequest(
    userId: string,
    requestId: string,
    dto: DecideCreditApprovalDto,
  ) {
    const context = await this.requireBranch(userId);
    this.assertCanDecide(context);
    const request = await this.prisma.creditApprovalRequest.findFirst({
      where: { id: requestId, branchId: context.branchId! },
      include: { bill: true },
    });
    if (!request) throw new NotFoundException('Credit request not found.');
    if (request.status !== 'PENDING') {
      throw new ConflictException({
        status: 409,
        code: 'CREDIT_REQUEST_ALREADY_DECIDED',
        message: 'This credit request was already decided.',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const decided = await tx.creditApprovalRequest.updateMany({
        where: { id: request.id, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          decidedByMembershipId: context.staffMembershipId,
          decidedAt: new Date(),
          decisionReason: dto.reason?.trim() || null,
        },
      });
      if (decided.count !== 1) {
        throw new ConflictException({
          status: 409,
          code: 'CREDIT_REQUEST_ALREADY_DECIDED',
          message: 'This credit request was already decided.',
        });
      }
      const updated = await tx.bill.update({
        where: { id: request.billId },
        data: {
          creditStatus: request.bill.status === 'ON_CREDIT' ? 'UNASSIGNED' : 'NONE',
          creditCustomerId: null,
          version: { increment: 1 },
        },
        include: this.billInclude(),
      });
      return this.toBillRow(updated);
    });
  }

  private async connectCustomer(
    context: AuthContextDto,
    bill: Awaited<ReturnType<CreditService['loadOpenBill']>>,
    creditCustomerId: string,
  ) {
    const customer = await this.prisma.creditCustomer.findFirst({
      where: { id: creditCustomerId, branchId: context.branchId! },
    });
    if (!customer) throw new NotFoundException('Credit customer not found.');
    await this.assertCustomerCanTake(customer, bill);

    const waiterPick = SHIFT_OWNER_ROLES.includes(context.roleCode ?? '');
    if (waiterPick) {
      return this.prisma.$transaction(async (tx) => {
        await this.cancelPendingApprovals(tx, bill.id);
        await tx.creditApprovalRequest.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            billId: bill.id,
            creditCustomerId: customer.id,
            requestedByMembershipId: context.staffMembershipId!,
          },
        });
        const updated = await tx.bill.update({
          where: { id: bill.id },
          data: {
            creditStatus: 'PENDING_APPROVAL',
            creditCustomerId: customer.id,
            version: { increment: 1 },
          },
          include: this.billInclude(),
        });
        return this.toBillRow(updated);
      });
    }

    this.assertCanDecide(context);
    return this.prisma.$transaction(async (tx) => {
      await this.cancelPendingApprovals(tx, bill.id);
      const updated = await tx.bill.update({
        where: { id: bill.id },
        data: {
          status: 'ON_CREDIT',
          creditStatus: 'ON_CREDIT',
          creditCustomerId: customer.id,
          creditOpenedAt: bill.creditOpenedAt ?? new Date(),
          creditApprovedByMembershipId: context.staffMembershipId,
          version: { increment: 1 },
        },
        include: this.billInclude(),
      });
      await this.markSessionCredit(tx, updated);
      return this.toBillRow(updated);
    });
  }

  private async loadOpenBill(context: AuthContextDto, billId: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        tableSession: true,
        roomSession: true,
        outsideOrder: true,
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    if (!PAYABLE_BILL.includes(bill.status) && bill.creditStatus !== 'UNASSIGNED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_NOT_CREDITABLE',
        message: 'This bill cannot be put on credit.',
      });
    }
    if (['PAID', 'CLOSED'].includes(bill.status) && bill.creditStatus !== 'UNASSIGNED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_NOT_CREDITABLE',
        message: 'This bill cannot be put on credit.',
      });
    }
    return bill;
  }

  private assertCanActOnBill(
    context: AuthContextDto,
    bill: {
      tableSession: { primaryWaiterMembershipId: string } | null;
      roomSession: { primaryWaiterMembershipId: string } | null;
      outsideOrder: { createdByMembershipId: string } | null;
    },
  ) {
    if (DESK_ROLES.has(context.roleCode ?? '') || context.roleCode === 'OWNER_ADMIN') {
      return;
    }
    if (!SHIFT_OWNER_ROLES.includes(context.roleCode ?? '')) {
      throw new ForbiddenException('You cannot change credit on this bill.');
    }
    const ownerId =
      bill.tableSession?.primaryWaiterMembershipId ??
      bill.roomSession?.primaryWaiterMembershipId ??
      bill.outsideOrder?.createdByMembershipId ??
      null;
    if (ownerId !== context.staffMembershipId) {
      throw new ForbiddenException('This is not your seating.');
    }
  }

  private async assertCustomerCanTake(
    customer: {
      id: string;
      status: string;
      creditLimit: Prisma.Decimal | null;
    },
    bill: { id: string; totalAmount: Prisma.Decimal; amountPaid: Prisma.Decimal },
  ) {
    if (customer.status !== 'ACTIVE') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CREDIT_CUSTOMER_BLOCKED',
        message: 'This credit customer is blocked.',
      });
    }
    if (!customer.creditLimit) return;
    const open = await this.prisma.bill.findMany({
      where: {
        creditCustomerId: customer.id,
        creditStatus: { in: ['ON_CREDIT', 'PENDING_APPROVAL'] },
        id: { not: bill.id },
      },
      select: { totalAmount: true, amountPaid: true },
    });
    const outstanding = open.reduce(
      (sum, row) => sum.plus(row.totalAmount.minus(row.amountPaid)),
      new Prisma.Decimal(0),
    );
    const next = outstanding.plus(bill.totalAmount.minus(bill.amountPaid));
    if (next.gt(customer.creditLimit)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CREDIT_LIMIT_EXCEEDED',
        message: 'This bill would exceed the customer credit limit.',
      });
    }
  }

  private async markSessionCredit(
    tx: Prisma.TransactionClient,
    bill: { tableSessionId: string | null; roomSessionId: string | null },
  ) {
    if (bill.tableSessionId) {
      await tx.tableSession.updateMany({
        where: { id: bill.tableSessionId, closedAt: null },
        data: { status: 'CREDIT', version: { increment: 1 } },
      });
    }
    if (bill.roomSessionId) {
      await tx.roomSession.updateMany({
        where: { id: bill.roomSessionId, closedAt: null },
        data: { status: 'CREDIT', version: { increment: 1 } },
      });
    }
  }

  private async cancelPendingApprovals(
    tx: Prisma.TransactionClient,
    billId: string,
  ) {
    await tx.creditApprovalRequest.updateMany({
      where: { billId, status: 'PENDING' },
      data: { status: 'CANCELLED', decidedAt: new Date() },
    });
  }

  private async requireFeatureOn(context: AuthContextDto) {
    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId: context.branchId! },
      select: { customerCreditEnabled: true },
    });
    if (!settings?.customerCreditEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'CUSTOMER_CREDIT_DISABLED',
        message: 'Customer credit is turned off in settings.',
      });
    }
  }

  private async requireBranch(userId: string) {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private assertCanReadCustomers(context: AuthContextDto) {
    const role = context.roleCode ?? '';
    if (
      SHIFT_OWNER_ROLES.includes(role) ||
      DESK_ROLES.has(role) ||
      role === 'OWNER_ADMIN'
    ) {
      return;
    }
    throw new ForbiddenException('You cannot view credit customers.');
  }

  private assertCanManageCustomers(context: AuthContextDto) {
    if (!MANAGE_ROLES.has(context.roleCode ?? '')) {
      throw new ForbiddenException(
        'Only cashier, manager, or owner can register credit customers.',
      );
    }
  }

  private assertCanDesk(context: AuthContextDto) {
    if (!DESK_ROLES.has(context.roleCode ?? '')) {
      throw new ForbiddenException('Credit bills are for cashier and manager.');
    }
  }

  private assertCanDecide(context: AuthContextDto) {
    if (!MANAGE_ROLES.has(context.roleCode ?? '')) {
      throw new ForbiddenException(
        'Only cashier or manager can approve credit.',
      );
    }
  }

  private normalizePhone(phone: string) {
    return phone.replace(/\s+/g, '').trim();
  }

  private billInclude() {
    return {
      creditCustomer: true,
      tableSession: {
        include: { table: { select: { displayName: true } } },
      },
      generatedBy: { select: { employeeDisplayName: true } },
    } satisfies Prisma.BillInclude;
  }

  private toCustomerDto(row: {
    id: string;
    customerType: string;
    name: string;
    phone: string;
    tinNumber: string | null;
    creditLimit: Prisma.Decimal | null;
    status: string;
    createdAt: Date;
  }) {
    return {
      customerId: row.id,
      customerType: row.customerType,
      name: row.name,
      phone: row.phone,
      tinNumber: row.tinNumber,
      creditLimit: row.creditLimit ? money(row.creditLimit) : null,
      status: row.status,
      createdAt: row.createdAt,
    };
  }

  private toBillRow(bill: {
    id: string;
    billNumber: string;
    status: string;
    creditStatus: string;
    totalAmount: Prisma.Decimal;
    amountPaid: Prisma.Decimal;
    currencyCode: string;
    generatedAt: Date;
    creditOpenedAt: Date | null;
    version: number;
    tableSessionId: string | null;
    creditCustomer: {
      id: string;
      customerType: string;
      name: string;
      phone: string;
      tinNumber: string | null;
      creditLimit: Prisma.Decimal | null;
      status: string;
      createdAt: Date;
    } | null;
    tableSession: { table: { displayName: string } | null } | null;
    generatedBy: { employeeDisplayName: string } | null;
  }) {
    return {
      billId: bill.id,
      billNumber: bill.billNumber,
      status: bill.status,
      creditStatus: bill.creditStatus,
      total: money(bill.totalAmount),
      amountPaid: money(bill.amountPaid),
      remaining: money(bill.totalAmount.minus(bill.amountPaid)),
      currencyCode: bill.currencyCode,
      generatedAt: bill.generatedAt,
      creditOpenedAt: bill.creditOpenedAt,
      version: bill.version,
      tableSessionId: bill.tableSessionId,
      tableName: bill.tableSession?.table?.displayName ?? null,
      waiterName: bill.generatedBy?.employeeDisplayName ?? null,
      customer: bill.creditCustomer
        ? this.toCustomerDto(bill.creditCustomer)
        : null,
    };
  }
}
