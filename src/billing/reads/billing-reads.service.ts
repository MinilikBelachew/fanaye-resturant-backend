import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { BillingAccessService } from '../access/billing-access.service';
import { CaslService } from '../../casl/casl.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import {
  businessDateUtc,
  calendarYmd,
} from '../../common/business-date';
import {
  BillDto,
  CashierActiveBillsResponseDto,
  CashierBillRequestDto,
  CashierBillRequestsResponseDto,
  PublicReceiptDto,
  SessionBillResponseDto,
} from '../dto/billing-response.dto';
import { OpsEventType } from '../../realtime/ops-events';
import {
  CHARGEABLE_ITEM,
} from '../shared/billing-constants';
import {
  lineTotal,
  money,
  toBillDto,
  toPaymentDto,
} from '../shared/billing-format';
import { formatTableSessionDisplayName } from '../../floor/shared/floor-session-label.util';

@Injectable()
export class BillingReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BillingAccessService,
    private readonly casl: CaslService,
    private readonly opsNotify: OpsNotifyService,
  ) {}

  async listCashierBillRequests(
    userId: string,
  ): Promise<CashierBillRequestsResponseDto> {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Bill request queue is for cashiers.',
    );

    const requests = await this.prisma.billRequest.findMany({
      where: {
        branchId: context.branchId!,
        status: 'PENDING',
      },
      include: {
        requestedBy: true,
        tableSession: {
          include: {
            table: true,
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
        outsideOrder: {
          include: {
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
      },
      orderBy: { requestedAt: 'asc' },
      take: 100,
    });

    const now = Date.now();
    const data: CashierBillRequestDto[] = requests.map((request) => {
      const seating =
        request.tableSession ?? request.roomSession ?? request.outsideOrder;
      const orders = seating?.orders ?? [];
      const rawItems = orders.flatMap((order) => order.items);
      const items = rawItems.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      );
      const estimated = items.reduce(
        (sum, item) => sum.plus(lineTotal(item)),
        new Prisma.Decimal(0),
      );
      const warnings: string[] = [];
      if (
        items.some((item) =>
          ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION', 'READY'].includes(
            item.state,
          ),
        )
      ) {
        warnings.push('UNSERVED_ITEMS');
      }
      if (rawItems.some((item) => item.state === 'CANNOT_PREPARE')) {
        warnings.push('PRODUCTION_EXCEPTION');
      }
      if (items.some((item) => item.state === 'CANCELLATION_REQUESTED')) {
        warnings.push('PENDING_CANCELLATION');
      }
      if (items.some((item) => item.state === 'CHANGE_REQUESTED')) {
        warnings.push('PENDING_CHANGE');
      }
      const table = request.tableSession?.table;
      const room = request.roomSession?.hotelRoom;
      const outside = request.outsideOrder;
      return {
        billRequestId: request.id,
        tableSessionId: request.tableSessionId,
        roomSessionId: request.roomSessionId,
        outsideOrderId: request.outsideOrderId,
        tableDisplayName: table
          ? formatTableSessionDisplayName(
              table,
              request.tableSession?.customerName,
            )
          : room
            ? `Room ${room.roomNumber}`
            : outside
              ? outside.destinationType === 'BAR_COUNTER'
                ? `Counter · ${outside.destinationName}`
                : `Outside · ${outside.destinationName}`
              : 'Seating',
        customerName:
          request.tableSession?.customerName?.trim() ||
          outside?.customerName?.trim() ||
          null,
        waiter: {
          membershipId: request.requestedByMembershipId,
          displayName: request.requestedBy.employeeDisplayName,
        },
        requestedAt: request.requestedAt,
        requestAgeSeconds: Math.max(
          0,
          Math.floor((now - request.requestedAt.getTime()) / 1000),
        ),
        estimatedAmount: money(estimated),
        currencyCode: 'ETB',
        expectedTableSessionVersion: request.tableSession?.version,
        expectedRoomSessionVersion: request.roomSession?.version,
        expectedOutsideOrderVersion: request.outsideOrder?.version,
        warnings,
      };
    });

    return { data };
  }

  async listCashierActiveBills(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<CashierActiveBillsResponseDto> {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Bill queue is for cashiers.',
    );

    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));
    const where: Prisma.BillWhereInput = {
      branchId: context.branchId!,
      status: { in: ['GENERATED', 'PAYMENT_PENDING'] },
    };

    const [total, bills] = await Promise.all([
      this.prisma.bill.count({ where }),
      this.prisma.bill.findMany({
        where,
        include: {
          tenant: {
            include: {
              entitlements: {
                where: { entitlementKey: 'TENANT_PROFILE' },
              },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
          tableSession: {
            include: {
              table: true,
              primaryWaiter: { include: { user: true } },
            },
          },
          roomSession: {
            include: {
              hotelRoom: true,
              primaryWaiter: { include: { user: true } },
            },
          },
          outsideOrder: {
            include: {
              createdBy: { include: { user: true } },
            },
          },
          lines: {
            where: { chargeStatus: { not: 'CANCELLED_NO_CHARGE' } },
            orderBy: { sortOrder: 'asc' },
            include: { orderItem: { select: { version: true } } },
          },
        },
        orderBy: { generatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: bills.map((bill) => {
        const table = bill.tableSession?.table;
        const room = bill.roomSession?.hotelRoom;
        const outside = bill.outsideOrder;
        const waiter =
          bill.tableSession?.primaryWaiter?.employeeDisplayName ??
          bill.tableSession?.primaryWaiter?.user?.displayName ??
          bill.roomSession?.primaryWaiter?.employeeDisplayName ??
          bill.roomSession?.primaryWaiter?.user?.displayName ??
          outside?.createdBy?.employeeDisplayName ??
          outside?.createdBy?.user?.displayName ??
          'Server';

        const tableDisplayName = table
          ? formatTableSessionDisplayName(
              table,
              bill.tableSession?.customerName,
            )
          : room
            ? ('Room ' + room.roomNumber)
            : outside
              ? outside.destinationType === 'BAR_COUNTER'
                ? 'Counter · ' + outside.destinationName
                : 'Outside · ' + outside.destinationName
              : 'Counter';

        return {
          ...toBillDto(bill),
          tableDisplayName,
          customerName:
            bill.tableSession?.customerName?.trim() ||
            outside?.customerName?.trim() ||
            null,
          waiterName: waiter,
          tableSessionVersion:
            bill.tableSession?.version ??
            bill.roomSession?.version ??
            outside?.version ??
            1,
        };
      }),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listCashierLiveTables(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
    search?: string,
    filter?: string,
  ) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Live table cross-check is for cashiers and managers.',
    );

    const page = Number.isSafeInteger(pageRaw) && pageRaw! > 0 ? pageRaw! : 1;
    const limit = Number.isSafeInteger(limitRaw)
      ? Math.min(100, Math.max(1, limitRaw!))
      : 25;
    const term = search?.trim() || '';
    const { stats, sessions } = await this.prisma.$transaction(
      async (tx) => {
        // Match lineTotal: modifiers are per unit and cancelled lines never contribute.
        const [stats] = await tx.$queryRaw<
          Array<{
            ids: string[];
            total: number;
            open: number;
            value: string;
            mismatch: number;
            unbilled: number;
          }>
        >(Prisma.sql`
        WITH live AS (
          SELECT s.id,s.opened_at,amount,
            CASE WHEN b.id IS NULL THEN 'NO_BILL' WHEN amount=round(b.total_amount,2) THEN 'MATCHED' ELSE 'MISMATCH' END AS check_status,
            coalesce(t.display_number,t.display_name,s.customer_name,'Table') AS label,
            coalesce(l.name,'Main Floor') AS location,
            coalesce(w.employee_display_name,u.display_name,'Server') AS waiter,b.bill_number
          FROM table_sessions s
          LEFT JOIN dining_tables t ON t.id=s.table_id
          LEFT JOIN table_locations l ON l.id=t.location_id
          LEFT JOIN tenant_staff_memberships w ON w.id=s.primary_waiter_membership_id
          LEFT JOIN app_users u ON u.id=w.user_id
          LEFT JOIN bills b ON b.table_session_id=s.id
          CROSS JOIN LATERAL (
            SELECT round(coalesce(sum(i.quantity*(i.unit_price_snapshot + coalesce(
              (SELECT sum(m.price_delta_snapshot) FROM order_item_modifiers m WHERE m.order_item_id=i.id),0))),0),2) amount
            FROM orders o JOIN order_items i ON i.order_id=o.id
            WHERE o.table_session_id=s.id AND i.cancelled_at IS NULL AND i.state<>'CANCELLED'
          ) sums
          WHERE s.branch_id=${context.branchId}::uuid AND s.closed_at IS NULL AND s.status<>'CLOSED'
        ), matched AS (
          SELECT * FROM live WHERE true
            ${filter && filter !== 'ALL' ? Prisma.sql`AND check_status=${filter}` : Prisma.empty}
            ${
              term
                ? Prisma.sql`AND (strpos(lower(label),lower(${term}))>0 OR strpos(lower(coalesce(s.customer_name,'')),lower(${term}))>0 OR strpos(lower(location),lower(${term}))>0
              OR strpos(lower(waiter),lower(${term}))>0 OR strpos(lower(bill_number),lower(${term}))>0)`
                : Prisma.empty
            }
        )
        SELECT count(*)::int AS open,coalesce(sum(amount),0)::text AS value,
          (count(*) FILTER (WHERE check_status='MISMATCH'))::int mismatch,
          (count(*) FILTER (WHERE check_status='NO_BILL'))::int unbilled,
          (SELECT count(*)::int FROM matched) total,
          ARRAY(SELECT id FROM matched ORDER BY opened_at DESC,id LIMIT ${limit} OFFSET ${(page - 1) * limit}) ids
        FROM live`);
        const sessions = await tx.tableSession.findMany({
          where: { branchId: context.branchId!, id: { in: stats.ids } },
          select: {
            id: true,
            tableId: true,
            customerName: true,
            sessionKind: true,
            status: true,
            openedAt: true,
            table: {
              select: {
                displayName: true,
                displayNumber: true,
                location: { select: { name: true } },
              },
            },
            primaryWaiter: {
              select: {
                employeeDisplayName: true,
                user: { select: { displayName: true } },
              },
            },
            orders: {
              select: {
                items: {
                  select: {
                    id: true,
                    itemNameSnapshot: true,
                    quantity: true,
                    state: true,
                    cancelledAt: true,
                    unitPriceSnapshot: true,
                    modifiers: { select: { priceDeltaSnapshot: true } },
                    menuItem: {
                      select: { imageFile: { select: { path: true } } },
                    },
                  },
                  orderBy: { createdAt: 'asc' },
                },
              },
              orderBy: { createdAt: 'asc' },
            },
            bill: {
              select: {
                id: true,
                billNumber: true,
                status: true,
                subtotalAmount: true,
                cancelledAmount: true,
                totalAmount: true,
                amountPaid: true,
                generatedAt: true,
              },
            },
          },
          orderBy: [{ openedAt: 'desc' }, { id: 'asc' }],
        });
        return { stats, sessions };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    const data = sessions.map((session) => {
      const allItems = session.orders.flatMap((o) => o.items);
      let orderTotalDec = new Prisma.Decimal(0);
      let activeItemCount = 0;
      let cancelledItemCount = 0;

      const items = allItems.map((item) => {
        const cancelled = Boolean(
          item.cancelledAt || item.state === 'CANCELLED',
        );
        const totalDec = lineTotal(item);
        if (cancelled) {
          cancelledItemCount += item.quantity;
        } else {
          activeItemCount += item.quantity;
          orderTotalDec = orderTotalDec.plus(totalDec);
        }
        return {
          id: item.id,
          name: item.itemNameSnapshot,
          quantity: item.quantity,
          unitPrice: Number(
            new Prisma.Decimal(item.unitPriceSnapshot).toFixed(2),
          ),
          lineTotal: Number(totalDec.toFixed(2)),
          state: item.state,
          cancelled,
          imageUrl: item.menuItem?.imageFile?.path ?? null,
        };
      });

      const orderTotal = Number(orderTotalDec.toFixed(2));
      const bill = session.bill
        ? {
            id: session.bill.id,
            billNumber: session.bill.billNumber,
            status: session.bill.status,
            subtotalAmount: Number(
              new Prisma.Decimal(session.bill.subtotalAmount).toFixed(2),
            ),
            cancelledAmount: Number(
              new Prisma.Decimal(session.bill.cancelledAmount).toFixed(2),
            ),
            totalAmount: Number(
              new Prisma.Decimal(session.bill.totalAmount).toFixed(2),
            ),
            amountPaid: Number(
              new Prisma.Decimal(session.bill.amountPaid).toFixed(2),
            ),
            generatedAt: session.bill.generatedAt.toISOString(),
          }
        : null;

      const difference = bill
        ? Number((orderTotal - bill.totalAmount).toFixed(2))
        : 0;
      const crossCheckStatus: 'NO_BILL' | 'MATCHED' | 'MISMATCH' = !bill
        ? 'NO_BILL'
        : Math.abs(difference) < 0.01
          ? 'MATCHED'
          : 'MISMATCH';

      return {
        tableSessionId: session.id,
        tableId: session.tableId,
        tableDisplayName: session.table
          ? formatTableSessionDisplayName(session.table, session.customerName)
          : (session.customerName ?? 'Table'),
        customerName: session.customerName?.trim() || null,
        locationName: session.table?.location?.name ?? 'Main Floor',
        sessionKind: session.sessionKind,
        status: session.status,
        openedAt: session.openedAt.toISOString(),
        waiterName:
          session.primaryWaiter?.employeeDisplayName ??
          session.primaryWaiter?.user?.displayName ??
          'Server',
        activeItemCount,
        cancelledItemCount,
        orderTotal,
        bill,
        difference,
        crossCheckStatus,
        items,
      };
    });

    const total = stats.total;
    return {
      summary: {
        openTablesCount: stats.open,
        totalOrdersValue: Number(stats.value),
        mismatchCount: stats.mismatch,
        unbilledCount: stats.unbilled,
      },
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getSessionBill(
    userId: string,
    tableSessionId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        bill: {
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
            tenant: {
              include: {
                entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
              },
            },
            branch: true,
            generatedBy: { include: { user: true } },
            creditCustomer: true,
          },
        },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
        table: { include: { location: true } },
      },
    });
    if (!session) throw new NotFoundException('Table session not found.');

    const payments = session.bill
      ? await this.prisma.payment.findMany({
          where: { billId: session.bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = session.billRequests[0] ?? null;
    const seatingVip = Boolean(
      session.table.isVip || session.table.location?.isVip,
    );
    return {
      bill: session.bill ? toBillDto(session.bill, seatingVip) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      tableSession: {
        tableSessionId: session.id,
        status: session.status,
        version: session.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getRoomSessionBill(
    userId: string,
    roomSessionId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        bill: { include: { lines: { orderBy: { sortOrder: 'asc' } } } },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    const payments = session.bill
      ? await this.prisma.payment.findMany({
          where: { billId: session.bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = session.billRequests[0] ?? null;
    return {
      bill: session.bill ? toBillDto(session.bill) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      roomSession: {
        roomSessionId: session.id,
        status: session.status,
        version: session.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getOutsideOrderBill(
    userId: string,
    outsideOrderId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.access.requireBranch(userId);
    const order = await this.prisma.outsideOrder.findFirst({
      where: { id: outsideOrderId, branchId: context.branchId! },
      include: {
        bills: {
          take: 1,
          include: { lines: { orderBy: { sortOrder: 'asc' } } },
        },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!order) throw new NotFoundException('Outside order not found.');

    const bill = order.bills[0] ?? null;
    const payments = bill
      ? await this.prisma.payment.findMany({
          where: { billId: bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = order.billRequests[0] ?? null;
    return {
      bill: bill ? toBillDto(bill) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      outsideOrder: {
        outsideOrderId: order.id,
        status: order.status,
        version: order.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getBill(userId: string, billId: string): Promise<BillDto> {
    const context = await this.access.requireBranch(userId);
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        lines: {
          orderBy: { sortOrder: 'asc' },
          include: { orderItem: { select: { version: true } } },
        },
        tenant: {
          include: {
            entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
          },
        },
        branch: true,
        generatedBy: { include: { user: true } },
        creditCustomer: true,
        tableSession: {
          include: { table: { include: { location: true } } },
        },
        roomSession: { include: { hotelRoom: true } },
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    const seating = bill.tableSession?.table;
    const seatingVip = Boolean(seating?.isVip || seating?.location?.isVip);
    return toBillDto(bill, seatingVip);
  }

  /** Guest-facing receipt for QR scan — no auth, safe fields only. */

  async getPublicReceipt(billId: string): Promise<PublicReceiptDto> {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId },
      include: {
        tenant: {
          include: {
            entitlements: {
              where: { entitlementKey: 'TENANT_PROFILE' },
            },
          },
        },
        branch: true,
        lines: {
          where: { chargeStatus: { not: 'CANCELLED_NO_CHARGE' } },
          orderBy: { sortOrder: 'asc' },
        },
        payments: {
          orderBy: { initiatedAt: 'asc' },
        },
        tableSession: {
          include: { table: { include: { location: true } } },
        },
        roomSession: { include: { hotelRoom: true } },
      },
    });
    if (!bill) throw new NotFoundException('Receipt not found.');

    const seating = bill.tableSession?.table;
    const room = bill.roomSession?.hotelRoom;
    return {
      billId: bill.id,
      billNumber: bill.billNumber,
      status: bill.status,
      currencyCode: bill.currencyCode,
      restaurantName: bill.tenant.displayName,
      address:
        ((bill.tenant as any).entitlements?.[0]?.valueJson as any)?.address ??
        null,
      phone:
        ((bill.tenant as any).entitlements?.[0]?.valueJson as any)
          ?.contactPhone ?? null,
      branchName: bill.branch.name,
      tableName: seating
        ? formatTableSessionDisplayName(
            seating,
            bill.tableSession?.customerName,
            true,
          )
        : room
          ? `Room ${room.roomNumber}`
          : null,
      isVip: Boolean(seating?.isVip || seating?.location?.isVip),
      subtotal: money(bill.subtotalAmount),
      total: money(bill.totalAmount),
      amountPaid: money(bill.amountPaid),
      generatedAt: bill.generatedAt,
      paidAt: bill.paidAt,
      lines: bill.lines.map((line) => ({
        itemName: line.itemNameSnapshot,
        quantity: line.quantity,
        unitPrice: money(line.unitPriceSnapshot),
        lineTotal: money(line.lineTotal),
      })),
      payments: bill.payments.map((payment) => ({
        method: payment.method,
        amount: money(payment.amount),
        channel: payment.transferChannel,
        status: payment.status,
      })),
    };
  }

  async sendBillToWaiter(
    userId: string,
    billId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.access.requireBranch(userId);

    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        tableSession: {
          include: {
            table: true,
            primaryWaiter: true,
          },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            primaryWaiter: true,
          },
        },
        outsideOrder: {
          include: {
            createdBy: true,
          },
        },
      },
    });

    if (!bill) {
      throw new NotFoundException('Bill not found.');
    }

    const waiterId =
      bill.tableSession?.primaryWaiterMembershipId ??
      bill.roomSession?.primaryWaiterMembershipId ??
      bill.outsideOrder?.createdByMembershipId ??
      null;
    if (!waiterId) {
      throw new UnprocessableEntityException(
        'No waiter assigned to this seating.',
      );
    }

    const seatingLabel = bill.tableSession?.table
      ? formatTableSessionDisplayName(
          bill.tableSession.table,
          bill.tableSession.customerName,
          true,
        )
      : bill.roomSession
        ? `Room ${bill.roomSession.hotelRoom.roomNumber}`
        : bill.outsideOrder
          ? `Outside · ${bill.outsideOrder.destinationName}`
          : 'Seating';
    const created = await this.prisma.notification.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        recipientStaffMembershipId: waiterId,
        type: 'BILL_READY',
        severity: 'URGENT',
        title: `Bill Ready · ${seatingLabel}`,
        body: `Bill #${bill.billNumber} for ${money(bill.totalAmount)} ETB is ready at the cashier. Please deliver to guest.`,
        payloadJson: {
          billId: bill.id,
          billNumber: bill.billNumber,
          tableSessionId: bill.tableSessionId,
          roomSessionId: bill.roomSessionId,
          outsideOrderId: bill.outsideOrderId,
          total: money(bill.totalAmount),
        },
      },
    });

    await this.opsNotify.notify({
      type: OpsEventType.BILL_READY,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Bill Ready · ${seatingLabel}`,
      body: `Bill #${bill.billNumber} for ${money(bill.totalAmount)} ETB is ready at the cashier.`,
      recipientMembershipId: waiterId,
      notificationId: created.id,
      relatedEntityType: 'Bill',
      relatedEntityId: bill.id,
      payload: {
        billId: bill.id,
        billNumber: bill.billNumber,
        tableSessionId: bill.tableSessionId,
        roomSessionId: bill.roomSessionId,
        outsideOrderId: bill.outsideOrderId,
        total: money(bill.totalAmount),
      },
    });

    const waiterName =
      bill.tableSession?.primaryWaiter?.employeeDisplayName ??
      bill.roomSession?.primaryWaiter?.employeeDisplayName ??
      bill.outsideOrder?.createdBy?.employeeDisplayName ??
      'waiter';
    return {
      success: true,
      message: `Bill notification sent to ${waiterName}.`,
    };
  }

  async listSettledBillsForAdjustment(
    userId: string,
    query: {
      from?: string;
      to?: string;
      tableId?: string;
      status?: string;
      q?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const context = await this.access.requireBranch(userId);
    if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only a Manager or Owner can view settled bill adjustments.',
      );
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
      select: { timezone: true },
    });
    const tz = branch?.timezone || 'Africa/Addis_Ababa';
    const todayYmd = calendarYmd(new Date(), tz);
    const validYmd = /^\d{4}-\d{2}-\d{2}$/;
    const fromYmd = validYmd.test(query.from?.trim() || '')
      ? query.from!.trim()
      : todayYmd;
    const toYmd = validYmd.test(query.to?.trim() || '')
      ? query.to!.trim()
      : fromYmd;
    const startYmd = fromYmd <= toYmd ? fromYmd : toYmd;
    const endYmd = fromYmd <= toYmd ? toYmd : fromYmd;
    const fromDate = businessDateUtc(new Date(`${startYmd}T12:00:00.000Z`), tz);
    const toDate = businessDateUtc(new Date(`${endYmd}T12:00:00.000Z`), tz);

    const statusFilter = (query.status || 'SETTLED').trim().toUpperCase();
    const andClauses: Prisma.BillWhereInput[] = [
      { branchId: context.branchId! },
      { businessDate: { gte: fromDate, lte: toDate } },
    ];

    if (statusFilter === 'PAID') {
      andClauses.push({ status: 'PAID' });
    } else if (statusFilter === 'CLOSED') {
      andClauses.push({ status: 'CLOSED' });
    } else if (statusFilter === 'REOPENED') {
      andClauses.push({
        OR: [{ status: 'REOPENED' }, { reopenedAt: { not: null } }],
      });
    } else if (statusFilter === 'ALL') {
      andClauses.push({
        status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
      });
    } else {
      // Default: SETTLED (PAID, CLOSED, or previously reopened bills)
      andClauses.push({
        OR: [
          { status: { in: ['PAID', 'CLOSED', 'REOPENED'] } },
          { reopenedAt: { not: null } },
          { tableSession: { status: { in: ['PAID', 'CLOSED'] } } },
        ],
      });
    }

    const tableFilter = query.tableId?.trim();
    if (tableFilter && tableFilter !== 'ALL') {
      if (tableFilter === 'COUNTER') {
        andClauses.push({ outsideOrderId: { not: null } });
      } else if (tableFilter === 'ROOM') {
        andClauses.push({ roomSessionId: { not: null } });
      } else {
        andClauses.push({ tableSession: { tableId: tableFilter } });
      }
    }

    const search = query.q?.trim();
    if (search) {
      andClauses.push({
        OR: [
          { billNumber: { contains: search, mode: 'insensitive' } },
          {
            tableSession: {
              OR: [
                { customerName: { contains: search, mode: 'insensitive' } },
                {
                  table: {
                    OR: [
                      { displayName: { contains: search, mode: 'insensitive' } },
                      { displayNumber: { contains: search, mode: 'insensitive' } },
                    ],
                  },
                },
                {
                  primaryWaiter: {
                    employeeDisplayName: { contains: search, mode: 'insensitive' },
                  },
                },
              ],
            },
          },
          {
            lines: {
              some: {
                itemNameSnapshot: { contains: search, mode: 'insensitive' },
              },
            },
          },
        ],
      });
    }

    const where: Prisma.BillWhereInput = { AND: andClauses };
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));

    const [total, bills, diningTables, lockedCloses] = await Promise.all([
      this.prisma.bill.count({ where }),
      this.prisma.bill.findMany({
        where,
        include: {
          tableSession: {
            include: {
              table: { include: { location: { select: { name: true } } } },
              primaryWaiter: { include: { user: true } },
            },
          },
          roomSession: {
            include: {
              hotelRoom: true,
              primaryWaiter: { include: { user: true } },
            },
          },
          outsideOrder: {
            include: { createdBy: { include: { user: true } } },
          },
          payments: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              method: true,
              transferChannel: true,
              bankProvider: true,
              status: true,
              amount: true,
              settledAt: true,
              cancelledAt: true,
            },
          },
          roomFolioCharge: { select: { id: true, voidedAt: true } },
        },
        orderBy: [{ paidAt: 'desc' }, { generatedAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.diningTable.findMany({
        where: { branchId: context.branchId!, NOT: { status: 'ARCHIVED' } },
        include: { location: { select: { name: true } } },
        orderBy: [{ displayNumber: 'asc' }, { displayName: 'asc' }],
      }),
      this.prisma.operationalDailyClose.findMany({
        where: {
          branchId: context.branchId!,
          businessDate: { gte: fromDate, lte: toDate },
          status: 'LOCKED',
        },
        select: { businessDate: true },
      }),
    ]);

    const lockedYmds = new Set(
      lockedCloses.map((c) => c.businessDate.toISOString().slice(0, 10)),
    );

    const data = bills.map((bill) => {
      const bDate = bill.businessDate.toISOString().slice(0, 10);
      const table = bill.tableSession?.table;
      const room = bill.roomSession?.hotelRoom;
      const outside = bill.outsideOrder;
      const waiterName =
        bill.tableSession?.primaryWaiter?.employeeDisplayName ??
        bill.tableSession?.primaryWaiter?.user?.displayName ??
        bill.roomSession?.primaryWaiter?.employeeDisplayName ??
        bill.roomSession?.primaryWaiter?.user?.displayName ??
        outside?.createdBy?.employeeDisplayName ??
        outside?.createdBy?.user?.displayName ??
        'Server';

      const seatingKind: 'table' | 'room' | 'outside' = table
        ? 'table'
        : room
          ? 'room'
          : 'outside';

      const tableDisplayName = table
        ? formatTableSessionDisplayName(table, bill.tableSession?.customerName)
        : room
          ? `Room ${room.roomNumber}`
          : outside
            ? outside.customerName?.trim()
              ? `${outside.destinationType === 'BAR_COUNTER' ? 'Counter' : 'Outside'} · ${outside.customerName.trim()}`
              : `${outside.destinationType === 'BAR_COUNTER' ? 'Counter' : 'Outside'} · ${outside.destinationName}`
            : 'Counter';

      const sessionStatus =
        bill.tableSession?.status ??
        bill.roomSession?.status ??
        outside?.status ??
        bill.status;

      return {
        billId: bill.id,
        billNumber: bill.billNumber,
        businessDate: bDate,
        status: bill.status,
        sessionStatus,
        seatingKind,
        tableId: bill.tableSession?.tableId ?? null,
        tableDisplayName,
        customerName:
          bill.tableSession?.customerName?.trim() ||
          outside?.customerName?.trim() ||
          null,
        waiterName,
        subtotal: money(bill.subtotalAmount),
        cancelledAmount: money(bill.cancelledAmount),
        total: money(bill.totalAmount),
        amountPaid: money(bill.amountPaid),
        generatedAt: bill.generatedAt,
        paidAt: bill.paidAt,
        closedAt:
          bill.closedAt ??
          bill.tableSession?.closedAt ??
          bill.roomSession?.closedAt ??
          outside?.closedAt ??
          null,
        reopenedAt: bill.reopenedAt,
        version: bill.version,
        dailyCloseLocked: lockedYmds.has(bDate),
        roomFolioPosted: Boolean(
          bill.roomFolioCharge && !bill.roomFolioCharge.voidedAt,
        ),
        payments: bill.payments.map((p) => ({
          paymentId: p.id,
          method: p.method,
          transferChannel: p.transferChannel,
          bankProvider: p.bankProvider,
          status: p.status,
          amount: money(p.amount),
          settledAt: p.settledAt,
          cancelledAt: p.cancelledAt,
        })),
      };
    });

    return {
      data,
      tables: diningTables.map((t) => ({
        tableId: t.id,
        displayNumber: t.displayNumber,
        displayName: t.displayName,
        locationName: t.location?.name ?? 'Main Floor',
      })),
      range: { from: startYmd, to: endYmd },
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getBillAdjustmentDetail(userId: string, billId: string) {
    const context = await this.access.requireBranch(userId);
    if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only a Manager or Owner can view bill adjustment details.',
      );
    }

    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        tenant: {
          include: {
            entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
          },
        },
        branch: true,
        generatedBy: { include: { user: true } },
        tableSession: {
          include: {
            table: true,
            primaryWaiter: { include: { user: true } },
          },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            primaryWaiter: { include: { user: true } },
          },
        },
        outsideOrder: {
          include: { createdBy: { include: { user: true } } },
        },
        lines: {
          orderBy: { sortOrder: 'asc' },
          include: { orderItem: { select: { version: true } } },
        },
        payments: {
          orderBy: { createdAt: 'asc' },
          include: {
            collector: { select: { employeeDisplayName: true } },
            receipt: { select: { file: { select: { path: true } } } },
          },
        },
        roomFolioCharge: { select: { id: true, voidedAt: true } },
      },
    });
    if (!bill) {
      throw new NotFoundException('Bill not found.');
    }

    const itemWhere: Prisma.OrderItemWhereInput = bill.tableSessionId
      ? { tableSessionId: bill.tableSessionId }
      : bill.roomSessionId
        ? { roomSessionId: bill.roomSessionId }
        : bill.outsideOrderId
          ? { outsideOrderId: bill.outsideOrderId }
          : {
              id: {
                in: bill.lines
                  .map((l) => l.orderItemId)
                  .filter((id): id is string => Boolean(id)),
              },
            };

    const [orderItems, dailyClose] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: itemWhere,
        include: { modifiers: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.operationalDailyClose.findUnique({
        where: {
          branchId_businessDate: {
            branchId: bill.branchId,
            businessDate: bill.businessDate,
          },
        },
        select: { status: true },
      }),
    ]);

    const entityIds = [
      bill.id,
      ...orderItems.map((i) => i.id),
      ...bill.payments.map((p) => p.id),
    ];

    const auditEvents = await this.prisma.auditEvent.findMany({
      where: {
        branchId: bill.branchId,
        entityId: { in: entityIds },
        action: {
          in: [
            'ORDER_ITEM_QUANTITY_ADJUSTED',
            'ORDER_ITEM_CANCELLED',
            'BILL_PAYMENT_REFUNDED',
            'BILL_PAYMENT_VOIDED',
            'PAYMENT_CHANNEL_CORRECTED',
            'TRANSFER_PAYMENT_VERIFIED',
          ],
        },
      },
      include: {
        actorStaff: { select: { employeeDisplayName: true } },
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 30,
    });

    const table = bill.tableSession?.table;
    const room = bill.roomSession?.hotelRoom;
    const outside = bill.outsideOrder;
    const tableDisplayName = table
      ? formatTableSessionDisplayName(table, bill.tableSession?.customerName)
      : room
        ? `Room ${room.roomNumber}`
        : outside
          ? outside.customerName?.trim()
            ? `${outside.destinationType === 'BAR_COUNTER' ? 'Counter' : 'Outside'} · ${outside.customerName.trim()}`
            : `${outside.destinationType === 'BAR_COUNTER' ? 'Counter' : 'Outside'} · ${outside.destinationName}`
          : 'Counter';
    const waiterName =
      bill.tableSession?.primaryWaiter?.employeeDisplayName ??
      bill.tableSession?.primaryWaiter?.user?.displayName ??
      bill.roomSession?.primaryWaiter?.employeeDisplayName ??
      bill.roomSession?.primaryWaiter?.user?.displayName ??
      outside?.createdBy?.employeeDisplayName ??
      outside?.createdBy?.user?.displayName ??
      'Server';

    return {
      bill: toBillDto(bill),
      businessDate: bill.businessDate.toISOString().slice(0, 10),
      cancelledAmount: money(bill.cancelledAmount),
      closedAt:
        bill.closedAt ??
        bill.tableSession?.closedAt ??
        bill.roomSession?.closedAt ??
        outside?.closedAt ??
        null,
      reopenedAt: bill.reopenedAt,
      sessionStatus:
        bill.tableSession?.status ??
        bill.roomSession?.status ??
        outside?.status ??
        bill.status,
      tableDisplayName,
      customerName:
        bill.tableSession?.customerName?.trim() ||
        outside?.customerName?.trim() ||
        null,
      waiterName,
      dailyCloseLocked: dailyClose?.status === 'LOCKED',
      roomFolioPosted: Boolean(
        bill.roomFolioCharge && !bill.roomFolioCharge.voidedAt,
      ),
      orderItems: orderItems.map((item) => {
        const modPerUnit = item.modifiers.reduce(
          (s, m) => s.plus(m.priceDeltaSnapshot),
          new Prisma.Decimal(0),
        );
        const unitWithMod = new Prisma.Decimal(item.unitPriceSnapshot).plus(
          modPerUnit,
        );
        return {
          orderItemId: item.id,
          itemName: item.itemNameSnapshot,
          quantity: item.quantity,
          unitPrice: money(item.unitPriceSnapshot),
          modifierTotal: money(modPerUnit),
          unitWithModifiers: money(unitWithMod),
          lineTotal: money(unitWithMod.mul(item.quantity)),
          state: item.state,
          version: item.version,
          cancelledAt: item.cancelledAt,
          cancellationReason: item.cancellationReason,
          modifiers: item.modifiers.map((m) => ({
            optionName: m.optionNameSnapshot,
            priceDelta: money(m.priceDeltaSnapshot),
          })),
        };
      }),
      payments: bill.payments.map((p) => ({
        ...toPaymentDto(p),
        bankProvider: p.bankProvider,
        receiptImagePath: p.receipt?.file?.path ?? null,
        collectorName: p.collector?.employeeDisplayName ?? null,
        cancelledAt: p.cancelledAt,
      })),
      auditEvents: auditEvents.map((ev) => ({
        id: ev.id,
        entityType: ev.entityType,
        action: ev.action,
        reason: ev.reason,
        actorName: ev.actorStaff?.employeeDisplayName ?? 'Manager',
        occurredAt: ev.occurredAt,
        metadata: ev.metadataJson,
      })),
    };
  }
}
