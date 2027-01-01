jest.mock('@nestjs/event-emitter', () => ({
  EventEmitter2: class {},
  OnEvent: () => () => {},
}));

import {
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  adjustBillLineQuantity,
  cancelCharge,
  correctPaymentChannel,
  lockItem,
  voidBillPayments,
} from '../billing/financial-guard';
import { BillingPaymentsService } from '../billing/payments/billing-payments.service';
import { BillingReadsService } from '../billing/reads/billing-reads.service';
import { InventoryRecipesService } from '../inventory/recipes/inventory-recipes.service';
import { ManagerReportsFbService } from '../manager-dashboard/fb/manager-reports-fb.service';
import { OrderItemMutationsAccessService } from './mutations/access/order-item-mutations-access.service';
import { OrderItemMutationsCancelService } from './mutations/cancel/order-item-mutations-cancel.service';
import { OrderItemMutationsChangeService } from './mutations/change/order-item-mutations-change.service';
import { OrderItemMutationsDecisionsService } from './mutations/decisions/order-item-mutations-decisions.service';

const dec = (v: number | string) => new Prisma.Decimal(v);

describe('Order Quantity Adjustment, Billing, Inventory & F&B Matrix', () => {
  describe('Inventory partial reversal & cooked waste ledger', () => {
    function makeRecipesWithLedger(initialEntries: Array<{
      id: string;
      entryType: string;
      ingredientId: string;
      locationId: string | null;
      quantityDelta: Prisma.Decimal;
    }>) {
      const ledger = [...initialEntries];
      const stock = {
        applyDelta: jest.fn().mockImplementation(
          (_tx: any, ctx: any, ingredientId: string, delta: Prisma.Decimal, meta: any) => {
            const entry = {
              id: `le-${ledger.length + 1}`,
              entryType: meta.entryType,
              ingredientId,
              locationId: ctx.locationId ?? null,
              quantityDelta: delta,
              orderItemId: meta.orderItemId,
              note: meta.note,
            };
            ledger.push(entry);
            return Promise.resolve(entry);
          },
        ),
      };
      const tx = {
        inventoryLedgerEntry: {
          findMany: jest.fn().mockImplementation(({ where }: any) => {
            return Promise.resolve(
              ledger.filter((e: any) => {
                if (where?.orderItemId && e.orderItemId && e.orderItemId !== where.orderItemId) {
                  return false;
                }
                if (where?.entryType?.in) {
                  return where.entryType.in.includes(e.entryType);
                }
                return true;
              }),
            );
          }),
        },
      };
      const service = new InventoryRecipesService({} as any, {} as any, stock as any);
      return { service, ledger, stock, tx };
    }

    it('should reverse 1 of 2 on Case A (NOT_COOKED) and cancel remaining 1 without double-reversing', async () => {
      const { service, ledger, tx } = makeRecipesWithLedger([
        {
          id: 'le-1',
          entryType: 'SALE_DEPLETE',
          ingredientId: 'beef',
          locationId: 'kitchen-loc',
          quantityDelta: dec(-0.5), // 2 servings * 0.25kg
        },
      ]);
      // Attach orderItemId match
      (ledger[0] as any).orderItemId = 'oi-1';

      // Step 1: reduce 2 -> 1 (reverse 1 of 2 = +0.25kg)
      await service.reverseQuantityForOrderItem(
        tx as any,
        { id: 'oi-1', tenantId: 't1', branchId: 'b1' },
        { previousQty: 2, reduceQty: 1, note: 'Human error' },
        'mgr-1',
      );

      const afterStep1 = ledger
        .filter((e) => e.ingredientId === 'beef')
        .reduce((s, e) => s.plus(e.quantityDelta), dec(0));
      expect(afterStep1.toNumber()).toBeCloseTo(-0.25, 4);

      // Step 2: later cancel remaining 1 -> reverses ONLY remaining -0.25 -> +0.25 = 0
      await service.reverseForOrderItem(
        tx as any,
        { id: 'oi-1', tenantId: 't1', branchId: 'b1' },
        'mgr-1',
      );

      const afterStep2 = ledger
        .filter((e) => e.ingredientId === 'beef')
        .reduce((s, e) => s.plus(e.quantityDelta), dec(0));
      expect(afterStep2.toNumber()).toBeCloseTo(0, 4);

      // Step 3: calling reverseForOrderItem again is idempotent (no 3rd entry)
      const countBefore = ledger.length;
      await service.reverseForOrderItem(
        tx as any,
        { id: 'oi-1', tenantId: 't1', branchId: 'b1' },
        'mgr-1',
      );
      expect(ledger.length).toBe(countBefore);
    });

    it('should keep total inventory at -2x on Case B (COOKED_WASTE) via REVERSAL on source and WASTE on split item', async () => {
      const { service, ledger, tx } = makeRecipesWithLedger([
        {
          id: 'le-1',
          entryType: 'SALE_DEPLETE',
          ingredientId: 'beef',
          locationId: 'kitchen-loc',
          quantityDelta: dec(-0.5), // 2 servings
        },
      ]);
      (ledger[0] as any).orderItemId = 'oi-active';

      await service.recordWasteForOrderItemAdjustment(
        tx as any,
        { id: 'oi-active', tenantId: 't1', branchId: 'b1' },
        'oi-waste',
        { previousQty: 2, wasteQty: 1, note: '[COOKED_WASTE] Kitchen made 2' },
        'mgr-1',
      );

      // Net inventory balance across both active & waste remains -0.50kg (-2 servings)
      const totalStockDelta = ledger.reduce((s, e) => s.plus(e.quantityDelta), dec(0));
      expect(totalStockDelta.toNumber()).toBeCloseTo(-0.5, 4);

      // Active item net SALE_DEPLETE + REVERSAL = -0.25kg (-1 serving)
      const activeSaleNet = ledger
        .filter((e: any) => e.orderItemId === 'oi-active' && ['SALE_DEPLETE', 'REVERSAL'].includes(e.entryType))
        .reduce((s, e) => s.plus(e.quantityDelta), dec(0));
      expect(activeSaleNet.toNumber()).toBeCloseTo(-0.25, 4);

      // Split cancelled waste item has NO SALE_DEPLETE/REVERSAL (passes reconciliation.ts) and -0.25kg WASTE
      const wasteReversalNet = ledger.filter(
        (e: any) => e.orderItemId === 'oi-waste' && ['SALE_DEPLETE', 'REVERSAL'].includes(e.entryType),
      );
      expect(wasteReversalNet).toHaveLength(0);
      const wasteEntries = ledger.filter(
        (e: any) => e.orderItemId === 'oi-waste' && e.entryType === 'WASTE',
      );
      expect(wasteEntries).toHaveLength(1);
      expect(wasteEntries[0].quantityDelta.toNumber()).toBeCloseTo(-0.25, 4);
    });
  });

  describe('Financial Guard: bill subtotal/cancelled/total & payment edge cases', () => {
    function makeBillTx(opts: {
      billStatus?: string;
      subtotal?: number;
      cancelled?: number;
      total?: number;
      amountPaid?: number;
      itemPrice?: number;
      modDelta?: number;
      qty?: number;
      roomSessionId?: string | null;
      postedFolio?: boolean;
    }) {
      const billUpdates: any[] = [];
      const lineUpdates: any[] = [];
      const lineCreates: any[] = [];
      const audits: any[] = [];
      const sessionUpdates: any[] = [];

      const qty = opts.qty ?? 2;
      const unitPrice = dec(opts.itemPrice ?? 400);
      const mod = dec(opts.modDelta ?? 50);
      const lineTotal = unitPrice.plus(mod).mul(qty);
      const subtotal = dec(opts.subtotal ?? lineTotal.toNumber());
      const cancelled = dec(opts.cancelled ?? 0);
      const total = dec(opts.total ?? lineTotal.toNumber());
      const amountPaid = dec(opts.amountPaid ?? 0);

      const billObj = {
        id: 'bill-1',
        tenantId: 't1',
        branchId: 'b1',
        status: opts.billStatus ?? 'GENERATED',
        subtotalAmount: subtotal,
        cancelledAmount: cancelled,
        totalAmount: total,
        amountPaid,
        version: 1,
        tableSessionId: opts.roomSessionId ? null : 'ts-1',
        roomSessionId: opts.roomSessionId ?? null,
        outsideOrderId: null,
      };

      const tx = {
        orderItem: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'oi-1',
            branchId: 'b1',
            tenantId: 't1',
            orderId: 'o-1',
            unitPriceSnapshot: unitPrice,
            modifiers: opts.modDelta === 0 ? [] : [{ priceDeltaSnapshot: mod }],
          }),
        },
        billLine: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'bl-1',
              billId: 'bill-1',
              orderItemId: 'oi-1',
              itemNameSnapshot: 'Special Burger',
              quantity: qty,
              unitPriceSnapshot: unitPrice,
              modifierTotalSnapshot: mod,
              lineTotal,
              currencyCode: 'ETB',
              sortOrder: 0,
              bill: billObj,
            },
          ]),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(lineUpdates.push(arg))),
          create: jest.fn().mockImplementation((arg) => Promise.resolve(lineCreates.push(arg))),
          delete: jest.fn().mockResolvedValue({}),
        },
        roomFolioCharge: {
          findFirst: jest.fn().mockResolvedValue(opts.postedFolio ? { id: 'rfc-1' } : null),
        },
        bill: {
          updateMany: jest.fn().mockImplementation((arg) => {
            billUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        tableSession: {
          update: jest.fn().mockImplementation((arg) => Promise.resolve(sessionUpdates.push(arg))),
        },
        roomSession: { update: jest.fn() },
        outsideOrder: { update: jest.fn() },
        auditEvent: {
          create: jest.fn().mockImplementation((arg) => Promise.resolve(audits.push(arg))),
        },
      };
      return { tx, billUpdates, lineUpdates, lineCreates, audits, sessionUpdates };
    }

    it('should drop BOTH subtotalAmount and totalAmount accurately on Case A (NOT_COOKED) with modifier (450 * 2 -> 450)', async () => {
      const { tx, billUpdates, lineUpdates, lineCreates, audits } = makeBillTx({
        itemPrice: 400,
        modDelta: 50,
        qty: 2,
      });

      const res = await adjustBillLineQuantity(tx as any, {
        orderItemId: 'oi-1',
        oldQuantity: 2,
        newQuantity: 1,
        actor: 'cashier-1',
        reason: 'Key-in mistake',
        disposition: 'NOT_COOKED',
      });

      expect(res.amountReduced.toFixed(2)).toBe('450.00');
      expect(lineUpdates[0].data.quantity).toBe(1);
      expect(lineUpdates[0].data.lineTotal.toFixed(2)).toBe('450.00');
      expect(lineCreates).toHaveLength(0);
      expect(billUpdates[0].data.subtotalAmount.decrement.toFixed(2)).toBe('450.00');
      expect(billUpdates[0].data.cancelledAmount).toBeUndefined();
      expect(billUpdates[0].data.totalAmount.toFixed(2)).toBe('450.00');
      expect(audits[0].data.action).toBe('ORDER_ITEM_QUANTITY_ADJUSTED');
    });

    it('should preserve subtotalAmount, increment cancelledAmount, lower totalAmount, and split CANCELLED_NO_CHARGE line on Case B (COOKED_WASTE)', async () => {
      const { tx, billUpdates, lineUpdates, lineCreates } = makeBillTx({
        itemPrice: 500,
        modDelta: 0,
        qty: 2,
      });

      await adjustBillLineQuantity(tx as any, {
        orderItemId: 'oi-1',
        wasteOrderItemId: 'oi-waste',
        oldQuantity: 2,
        newQuantity: 1,
        actor: 'mgr-1',
        reason: 'Kitchen cooked 2 by mistake',
        disposition: 'COOKED_WASTE',
      });

      expect(lineUpdates[0].data.quantity).toBe(1);
      expect(lineUpdates[0].data.lineTotal.toFixed(2)).toBe('500.00');
      expect(lineCreates).toHaveLength(1);
      expect(lineCreates[0].data).toMatchObject({
        orderItemId: 'oi-waste',
        quantity: 1,
        chargeStatus: 'CANCELLED_NO_CHARGE',
      });
      expect(lineCreates[0].data.lineTotal.toFixed(2)).toBe('500.00');
      expect(billUpdates[0].data.subtotalAmount).toBeUndefined();
      expect(billUpdates[0].data.cancelledAmount.increment.toFixed(2)).toBe('500.00');
      expect(billUpdates[0].data.totalAmount.toFixed(2)).toBe('500.00');
    });

    it('should mark Bill + TableSession PAID automatically on partial payment exact match', async () => {
      const { tx, billUpdates, sessionUpdates } = makeBillTx({
        billStatus: 'PAYMENT_PENDING',
        itemPrice: 500,
        modDelta: 0,
        qty: 2,
        amountPaid: 500,
      });

      await adjustBillLineQuantity(tx as any, {
        orderItemId: 'oi-1',
        oldQuantity: 2,
        newQuantity: 1,
        actor: 'mgr-1',
        reason: 'Mistake',
        disposition: 'NOT_COOKED',
      });

      expect(billUpdates[0].data.status).toBe('PAID');
      expect(sessionUpdates).toHaveLength(1);
      expect(sessionUpdates[0].data.status).toBe('PAID');
    });

    it('should throw AUTHORIZED_REFUND_REQUIRED on overpayment after reduction', async () => {
      const { tx } = makeBillTx({
        billStatus: 'PAYMENT_PENDING',
        itemPrice: 500,
        modDelta: 0,
        qty: 2,
        amountPaid: 700,
      });

      await expect(
        adjustBillLineQuantity(tx as any, {
          orderItemId: 'oi-1',
          oldQuantity: 2,
          newQuantity: 1,
          actor: 'mgr-1',
          reason: 'Mistake',
          disposition: 'NOT_COOKED',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should block adjustment (AUTHORIZED_ADJUSTMENT_REQUIRED) on already PAID bill or posted room folio', async () => {
      const paid = makeBillTx({ billStatus: 'PAID', itemPrice: 500, modDelta: 0, qty: 2 });
      await expect(
        adjustBillLineQuantity(paid.tx as any, {
          orderItemId: 'oi-1',
          oldQuantity: 2,
          newQuantity: 1,
          actor: 'mgr-1',
          reason: 'Mistake',
          disposition: 'NOT_COOKED',
        }),
      ).rejects.toThrow(ConflictException);

      const folio = makeBillTx({
        billStatus: 'GENERATED',
        itemPrice: 500,
        modDelta: 0,
        qty: 2,
        roomSessionId: 'rs-1',
        postedFolio: true,
      });
      await expect(
        adjustBillLineQuantity(folio.tx as any, {
          orderItemId: 'oi-1',
          oldQuantity: 2,
          newQuantity: 1,
          actor: 'mgr-1',
          reason: 'Mistake',
          disposition: 'NOT_COOKED',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should preserve SERVED block in lockItem by default and permit SERVED when allowServed=true', async () => {
      const tx = {
        $executeRaw: jest.fn(),
        operationalDailyClose: { findUnique: jest.fn().mockResolvedValue(null) },
        orderItem: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'oi-1',
            branchId: 'b1',
            businessDate: new Date(),
            tableSessionId: 'ts-1',
            version: 3,
            cancelledAt: null,
            state: 'SERVED',
          }),
        },
      };

      await expect(lockItem(tx as any, 'oi-1', 3)).rejects.toThrow(ConflictException);
      const locked = await lockItem(tx as any, 'oi-1', 3, true);
      expect(locked.state).toBe('SERVED');
    });

    it('should keep legacy behavior in cancelCharge by default and shrink subtotal on NOT_COOKED', async () => {
      const legacy = makeBillTx({ itemPrice: 300, modDelta: 0, qty: 1 });
      await cancelCharge(legacy.tx as any, 'oi-1', 'mgr-1', 'Legacy cancel');
      expect(legacy.billUpdates[0].data.cancelledAmount.increment.toFixed(2)).toBe('300.00');
      expect(legacy.tx.billLine.update).toHaveBeenCalled();

      const humanErr = makeBillTx({ itemPrice: 300, modDelta: 0, qty: 1 });
      await cancelCharge(humanErr.tx as any, 'oi-1', 'mgr-1', 'Not cooked', 'NOT_COOKED');
      expect(humanErr.billUpdates[0].data.subtotalAmount.decrement.toFixed(2)).toBe('300.00');
      expect(humanErr.tx.billLine.delete).toHaveBeenCalled();
    });
  });

  describe('Access, Permissions & Existing Flow Guards', () => {
    it('should block SERVED items in directCancel (preserving current rule)', async () => {
      const access = {
        requireWaiterOnShift: jest.fn().mockResolvedValue({
          tenantId: 't1',
          branchId: 'b1',
          staffMembershipId: 'w1',
          roleCode: 'WAITER',
        }),
        loadOwnedItem: jest.fn().mockResolvedValue({
          id: 'oi-1',
          state: 'SERVED',
          version: 1,
        }),
        assertVersion: jest.fn(),
      };
      const service = new OrderItemMutationsCancelService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        access as any,
      );

      await expect(
        service.directCancel('u1', 'oi-1', { expectedVersion: 1, reason: 'oops' }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('should block dish swap (menuItemId) on SERVED while queuing newQuantity on SERVED for approval', async () => {
      const prisma: any = {
        billLine: { findFirst: jest.fn().mockResolvedValue(null) },
        orderChangeRequest: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'cr-1', status: 'PENDING' }),
        },
        orderItem: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'oi-1',
            branchId: 'b1',
            businessDate: new Date(),
            tableSessionId: 'ts-1',
            state: 'SERVED',
            version: 2,
            cancelledAt: null,
          }),
          update: jest.fn().mockResolvedValue({
            id: 'oi-1',
            state: 'CHANGE_REQUESTED',
            version: 3,
            itemNameSnapshot: 'Tibs',
            quantity: 2,
          }),
        },
        operationalDailyClose: { findUnique: jest.fn().mockResolvedValue(null) },
        $executeRaw: jest.fn(),
      };
      prisma.$transaction = jest.fn((cb: any) => Promise.resolve(cb(prisma)));

      const identity = {
        getByUserId: jest.fn().mockResolvedValue({
          userId: 'u-w',
          tenantId: 't1',
          branchId: 'b1',
          staffMembershipId: 'w1',
          shiftSessionId: 's1',
          roleCode: 'WAITER',
        }),
      };
      const casl = { assertCan: jest.fn() };
      const access = new OrderItemMutationsAccessService(prisma, identity as any, casl as any);
      jest.spyOn(access, 'requireWaiterOnShift').mockResolvedValue({
        userId: 'u-w',
        tenantId: 't1',
        branchId: 'b1',
        staffMembershipId: 'w1',
        shiftSessionId: 's1',
        roleCode: 'WAITER',
      } as any);
      jest.spyOn(access, 'loadOwnedItem').mockResolvedValue({
        id: 'oi-1',
        state: 'SERVED',
        version: 2,
        quantity: 2,
        tableSessionId: 'ts-1',
        roomSessionId: null,
        outsideOrderId: null,
      } as any);

      const opsNotify = { notify: jest.fn().mockResolvedValue(undefined) };
      const changeService = new OrderItemMutationsChangeService(
        prisma,
        opsNotify as any,
        access,
        {} as any,
      );

      // Dish swap blocked when SERVED
      await expect(
        changeService.requestChange('u-w', 'oi-1', {
          expectedVersion: 2,
          requestedChange: { menuItemId: '11111111-1111-4111-8111-111111111111' },
        }),
      ).rejects.toThrow(UnprocessableEntityException);

      // Quantity reduction 2 -> 1 allowed on SERVED and queued for Manager/Cashier approval
      const res = await changeService.requestChange('u-w', 'oi-1', {
        expectedVersion: 2,
        reason: 'Ordered 2 by mistake',
        requestedChange: { newQuantity: 1 },
      });

      expect(res.data.state).toBe('CHANGE_REQUESTED');
      expect(res.data.applied).toBe(false);
      expect(res.data.changeRequestId).toBe('cr-1');
    });

    it('should block Cashier when setting is OFF and allow when Cashier cancellation approval setting is ON', async () => {
      const makeAccess = (settingEnabled: boolean) => {
        const prisma = {
          tenantEntitlement: {
            findFirst: jest.fn().mockResolvedValue({
              valueJson: { 'b1': settingEnabled },
            }),
          },
        };
        const identity = {
          getByUserId: jest.fn().mockResolvedValue({
            userId: 'u-c',
            tenantId: 't1',
            branchId: 'b1',
            staffMembershipId: 'c1',
            roleCode: 'CASHIER',
          }),
        };
        return new OrderItemMutationsAccessService(
          prisma as any,
          identity as any,
          { assertCan: jest.fn() } as any,
        );
      };

      await expect(makeAccess(false).requireApprover('u-c')).rejects.toThrow(
        ForbiddenException,
      );
      const allowedCtx = await makeAccess(true).requireApprover('u-c');
      expect(allowedCtx.roleCode).toBe('CASHIER');
    });

    it('should restore SERVED state and update OrderChangeRequest when Manager approves CHANGE reduction on SERVED item', async () => {
      const orderChangeUpdates: any[] = [];
      const prisma = {
        orderChangeRequest: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'cr-1',
            branchId: 'b1',
            orderItemId: 'oi-1',
            status: 'PENDING',
            stateAtRequest: 'SERVED',
            reason: 'Human mistake',
            requestedByMembershipId: 'w1',
            requestedChangeJson: { newQuantity: 1, previousQuantity: 2 },
            orderItem: {
              id: 'oi-1',
              tenantId: 't1',
              branchId: 'b1',
              orderId: 'o-1',
              businessDate: new Date(),
              tableSessionId: 'ts-1',
              roomSessionId: null,
              outsideOrderId: null,
              menuItemId: 'm-1',
              itemNameSnapshot: 'Tibs',
              unitPriceSnapshot: dec(500),
              priceRuleId: null,
              priceRuleNameSnapshot: null,
              currencyCode: 'ETB',
              quantity: 2,
              state: 'CHANGE_REQUESTED',
              version: 3,
              specialInstruction: null,
            },
          }),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(orderChangeUpdates.push(arg))),
        },
      };
      const access = {
        requireApprover: jest.fn().mockResolvedValue({
          tenantId: 't1',
          branchId: 'b1',
          staffMembershipId: 'mgr-1',
          roleCode: 'MANAGER',
        }),
        assertVersion: jest.fn(),
      };
      const change = {
        applyQuantityAdjustment: jest.fn().mockResolvedValue({
          orderItemId: 'oi-1',
          state: 'SERVED',
          version: 4,
          itemName: 'Tibs',
          quantity: 1,
          applied: true,
        }),
      };
      const opsNotify = { notify: jest.fn().mockResolvedValue(undefined) };
      const service = new OrderItemMutationsDecisionsService(
        prisma as any,
        opsNotify as any,
        {} as any,
        access as any,
        change as any,
      );

      const res = await service.approveChange('u-m', 'cr-1', {
        expectedOrderItemVersion: 3,
        disposition: 'NOT_COOKED',
      });

      expect(change.applyQuantityAdjustment).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(Object),
        expect.objectContaining({
          newQuantity: 1,
          disposition: 'NOT_COOKED',
          restoreState: 'SERVED',
        }),
      );
      expect(res.data.state).toBe('SERVED');
      expect(res.data.quantity).toBe(1);
      expect(orderChangeUpdates[0].data.status).toBe('APPLIED');
      expect(orderChangeUpdates[0].data.requestedChangeJson.disposition).toBe('NOT_COOKED');
    });
  });

  describe('Direct Quantity Adjustment Service (adjustQuantityDirectly)', () => {
    it('should split cancelled OrderItem, copy modifiers, record WASTE, adjust bill, and log APPLIED change request on Case B (COOKED_WASTE, 2 -> 1)', async () => {
      const billUpdates: any[] = [];
      const lineUpdates: any[] = [];
      const lineCreates: any[] = [];
      const itemUpdates: any[] = [];
      const createdItems: any[] = [];
      const createdMods: any[] = [];
      const changeCreates: any[] = [];

      const now = new Date('2026-12-31T10:00:00.000Z');
      const sourceItem = {
        id: 'oi-1',
        tenantId: 't1',
        branchId: 'b1',
        orderId: 'o-1',
        businessDate: new Date('2026-12-31'),
        tableSessionId: 'ts-1',
        roomSessionId: null,
        outsideOrderId: null,
        menuItemId: 'm-1',
        itemNameSnapshot: 'House Burger',
        unitPriceSnapshot: dec(400),
        priceRuleId: null,
        priceRuleNameSnapshot: null,
        currencyCode: 'ETB',
        quantity: 2,
        originalPreparationStationId: 'st-1',
        currentPreparationStationId: 'st-1',
        stationNameSnapshot: 'Kitchen',
        expectedPrepMinutesSnapshot: 15,
        confirmedAt: now,
        queuedAt: now,
        acknowledgedAt: now,
        preparationStartedAt: now,
        readyAt: now,
        servedAt: now,
        state: 'SERVED',
        version: 4,
        cancelledAt: null,
        specialInstruction: 'No onions',
      };

      const tx: any = {
        $executeRaw: jest.fn(),
        operationalDailyClose: { findUnique: jest.fn().mockResolvedValue(null) },
        orderItem: {
          findFirst: jest.fn().mockResolvedValue(sourceItem),
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            ...sourceItem,
            modifiers: [{ priceDeltaSnapshot: dec(50) }],
          }),
          create: jest.fn().mockImplementation((arg) => {
            createdItems.push(arg);
            return Promise.resolve({ id: 'oi-waste-1', ...arg.data });
          }),
          update: jest.fn().mockImplementation((arg) => {
            itemUpdates.push(arg);
            return Promise.resolve({ ...sourceItem, quantity: 1, version: 5 });
          }),
        },
        orderItemModifier: {
          findMany: jest.fn().mockResolvedValue([
            {
              tenantId: 't1',
              orderItemId: 'oi-1',
              modifierGroupId: 'mg-1',
              modifierOptionId: 'mo-1',
              groupNameSnapshot: 'Extras',
              optionNameSnapshot: 'Extra Cheese',
              priceDeltaSnapshot: dec(50),
              currencyCode: 'ETB',
              sortOrder: 0,
            },
          ]),
          createMany: jest.fn().mockImplementation((arg) => {
            createdMods.push(arg);
            return Promise.resolve();
          }),
        },
        billLine: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'bl-1',
              billId: 'bill-1',
              orderItemId: 'oi-1',
              itemNameSnapshot: 'House Burger',
              quantity: 2,
              unitPriceSnapshot: dec(400),
              modifierTotalSnapshot: dec(50),
              lineTotal: dec(900),
              currencyCode: 'ETB',
              sortOrder: 0,
              bill: {
                id: 'bill-1',
                status: 'GENERATED',
                version: 1,
                subtotalAmount: dec(900),
                cancelledAmount: dec(0),
                discountAmount: dec(0),
                taxAmount: dec(0),
                serviceChargeAmount: dec(0),
                totalAmount: dec(900),
                amountPaid: dec(0),
                tableSessionId: 'ts-1',
                roomSessionId: null,
                outsideOrderId: null,
              },
            },
          ]),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(lineUpdates.push(arg))),
          create: jest.fn().mockImplementation((arg) => Promise.resolve(lineCreates.push(arg))),
        },
        roomFolioCharge: { findFirst: jest.fn().mockResolvedValue(null) },
        bill: {
          updateMany: jest.fn().mockImplementation((arg) => {
            billUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        auditEvent: { create: jest.fn().mockResolvedValue({}) },
        orderChangeRequest: {
          create: jest.fn().mockImplementation((arg) => Promise.resolve(changeCreates.push(arg))),
        },
      };
      tx.$transaction = jest.fn((cb: any) => Promise.resolve(cb(tx)));

      const access = {
        requireApprover: jest.fn().mockResolvedValue({
          userId: 'u-m',
          tenantId: 't1',
          branchId: 'b1',
          staffMembershipId: 'mgr-1',
          roleCode: 'MANAGER',
        }),
        assertVersion: jest.fn(),
        assertBillEditableForItem: jest.fn().mockResolvedValue(undefined),
      };
      const inventory = {
        recordWasteForOrderItemAdjustment: jest.fn().mockResolvedValue(undefined),
        reverseQuantityForOrderItem: jest.fn(),
        reverseForOrderItem: jest.fn(),
      };
      const opsNotify = { notify: jest.fn().mockResolvedValue(undefined) };

      const service = new OrderItemMutationsChangeService(
        tx,
        opsNotify as any,
        access as any,
        inventory as any,
      );

      const res = await service.adjustQuantityDirectly('u-m', 'oi-1', {
        expectedVersion: 4,
        newQuantity: 1,
        disposition: 'COOKED_WASTE',
        reason: 'Kitchen cooked 2 plates by mistake',
      });

      expect(res.data.applied).toBe(true);
      expect(res.data.quantity).toBe(1);
      expect(res.data.state).toBe('SERVED');

      // Split cancelled OrderItem + modifier copy created
      expect(createdItems).toHaveLength(1);
      expect(createdItems[0].data).toMatchObject({
        quantity: 1,
        state: 'CANCELLED',
        cancellationReason: '[COOKED_WASTE] Kitchen cooked 2 plates by mistake',
      });
      expect(createdMods).toHaveLength(1);
      expect(createdMods[0].data[0]).toMatchObject({
        orderItemId: 'oi-waste-1',
        optionNameSnapshot: 'Extra Cheese',
      });

      // Source item reduced to 1 and kept SERVED
      expect(itemUpdates[0].data).toMatchObject({
        quantity: 1,
        state: 'SERVED',
      });

      // Bill line split and inventory waste recorded
      expect(lineUpdates[0].data.quantity).toBe(1);
      expect(lineCreates[0].data).toMatchObject({
        orderItemId: 'oi-waste-1',
        chargeStatus: 'CANCELLED_NO_CHARGE',
      });
      expect(billUpdates[0].data.cancelledAmount.increment.toFixed(2)).toBe('450.00');
      expect(billUpdates[0].data.totalAmount.toFixed(2)).toBe('450.00');
      expect(inventory.recordWasteForOrderItemAdjustment).toHaveBeenCalledWith(
        tx,
        { id: 'oi-1', tenantId: 't1', branchId: 'b1' },
        'oi-waste-1',
        expect.objectContaining({ previousQty: 2, wasteQty: 1 }),
        'mgr-1',
      );
      expect(changeCreates[0].data.status).toBe('APPLIED');
    });

    it('should cancel item off bill, reverse inventory, and reopen empty TableSession on Case A (NOT_COOKED, newQuantity: 0)', async () => {
      const billUpdates: any[] = [];
      const lineDeletes: any[] = [];
      const sessionUpdates: any[] = [];

      const now = new Date('2026-12-31T10:00:00.000Z');
      const sourceItem = {
        id: 'oi-2',
        tenantId: 't1',
        branchId: 'b1',
        orderId: 'o-2',
        businessDate: new Date('2026-12-31'),
        tableSessionId: 'ts-2',
        roomSessionId: null,
        outsideOrderId: null,
        menuItemId: 'm-2',
        itemNameSnapshot: 'Doro Wat',
        unitPriceSnapshot: dec(600),
        priceRuleId: null,
        priceRuleNameSnapshot: null,
        currencyCode: 'ETB',
        quantity: 1,
        originalPreparationStationId: 'st-1',
        currentPreparationStationId: 'st-1',
        stationNameSnapshot: 'Kitchen',
        expectedPrepMinutesSnapshot: 20,
        confirmedAt: now,
        queuedAt: now,
        acknowledgedAt: now,
        preparationStartedAt: now,
        readyAt: now,
        servedAt: now,
        state: 'SERVED',
        version: 2,
        cancelledAt: null,
        specialInstruction: null,
      };

      const tx: any = {
        $executeRaw: jest.fn(),
        operationalDailyClose: { findUnique: jest.fn().mockResolvedValue(null) },
        orderItem: {
          findFirst: jest.fn().mockResolvedValue(sourceItem),
          findUniqueOrThrow: jest.fn().mockResolvedValue({ ...sourceItem, modifiers: [] }),
          update: jest.fn().mockResolvedValue({
            ...sourceItem,
            state: 'CANCELLED',
            cancelledAt: now,
            version: 3,
          }),
          count: jest.fn().mockResolvedValue(0),
        },
        billLine: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'bl-2',
              billId: 'bill-2',
              orderItemId: 'oi-2',
              quantity: 1,
              lineTotal: dec(600),
              bill: {
                id: 'bill-2',
                status: 'GENERATED',
                version: 1,
                subtotalAmount: dec(600),
                cancelledAmount: dec(0),
                discountAmount: dec(0),
                taxAmount: dec(0),
                serviceChargeAmount: dec(0),
                totalAmount: dec(600),
                amountPaid: dec(0),
                tableSessionId: 'ts-2',
                roomSessionId: null,
                outsideOrderId: null,
              },
            },
          ]),
          delete: jest.fn().mockImplementation((arg) => Promise.resolve(lineDeletes.push(arg))),
        },
        roomFolioCharge: { findFirst: jest.fn().mockResolvedValue(null) },
        bill: {
          updateMany: jest.fn().mockImplementation((arg) => {
            billUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        tableSession: {
          update: jest.fn().mockResolvedValue({ id: 'ts-2', status: 'PAID' }),
          updateMany: jest.fn().mockImplementation((arg) => {
            sessionUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        auditEvent: { create: jest.fn().mockResolvedValue({}) },
      };
      tx.$transaction = jest.fn((cb: any) => Promise.resolve(cb(tx)));

      const access = {
        requireApprover: jest.fn().mockResolvedValue({
          userId: 'u-c',
          tenantId: 't1',
          branchId: 'b1',
          staffMembershipId: 'cash-1',
          roleCode: 'CASHIER',
        }),
        assertVersion: jest.fn(),
        assertBillEditableForItem: jest.fn().mockResolvedValue(undefined),
      };
      const inventory = {
        reverseForOrderItem: jest.fn().mockResolvedValue(undefined),
        recordWasteForOrderItemAdjustment: jest.fn(),
      };
      const opsNotify = { notify: jest.fn().mockResolvedValue(undefined) };

      const service = new OrderItemMutationsChangeService(
        tx,
        opsNotify as any,
        access as any,
        inventory as any,
      );

      const res = await service.adjustQuantityDirectly('u-c', 'oi-2', {
        expectedVersion: 2,
        newQuantity: 0,
        disposition: 'NOT_COOKED',
        reason: 'Wrong table order',
      });

      expect(res.data.applied).toBe(true);
      expect(res.data.state).toBe('CANCELLED');
      expect(lineDeletes).toHaveLength(1);
      expect(billUpdates[0].data.subtotalAmount.decrement.toFixed(2)).toBe('600.00');
      expect(billUpdates[0].data.totalAmount.toFixed(2)).toBe('0.00');
      expect(billUpdates[0].data.status).toBe('PAID');
      expect(tx.tableSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ts-2' } }),
      );
      expect(inventory.reverseForOrderItem).toHaveBeenCalledWith(
        tx,
        { id: 'oi-2', tenantId: 't1', branchId: 'b1' },
        'cash-1',
        'Not cooked cancel: Wrong table order',
      );
      expect(sessionUpdates[0].data.status).toBe('OPEN');
    });
  });

  describe('F&B Report integration for Case A vs Case B', () => {
    it('should show 1 sold + 1 cooked mistake = 2 totalPrepared while subtracting REVERSAL from theoreticalQty in F&B Report', async () => {
      const prisma = {
        branch: { findUnique: jest.fn().mockResolvedValue({ name: 'Bole' }) },
        tenant: {
          findUnique: jest.fn().mockResolvedValue({ displayName: 'Restorch', currencyCode: 'ETB' }),
        },
        inventoryUnitConversion: { findMany: jest.fn().mockResolvedValue([]) },
        orderItem: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'oi-active',
              orderId: 'o-1',
              menuItemId: 'm-1',
              itemNameSnapshot: 'House Burger',
              stationNameSnapshot: 'Hot Kitchen',
              quantity: 1,
              unitPriceSnapshot: 500,
              confirmedAt: new Date('2026-12-31T10:00:00.000Z'),
              readyAt: null,
              expectedPrepMinutesSnapshot: 15,
              state: 'SERVED',
              specialInstruction: null,
              modifiers: [],
              order: { id: 'o-1', createdBy: { employeeDisplayName: 'Dawit' } },
              tableSession: {
                sessionKind: 'DINE_IN',
                table: { displayName: 'Table 4', displayNumber: 4 },
                bill: {
                  billNumber: 'B-1',
                  status: 'PAID',
                  totalAmount: 500,
                  amountPaid: 500,
                  payments: [{ method: 'CASH', amount: 500, status: 'SETTLED' }],
                },
              },
              roomSession: null,
              outsideOrder: null,
              menuItem: {
                id: 'm-1',
                name: 'House Burger',
                category: { id: 'c1', name: 'Burgers' },
                station: { id: 'st-1', name: 'Hot Kitchen', code: 'KITCHEN', workflowMode: 'FULL_PREP' },
                recipeLines: [
                  {
                    quantityPerServing: 0.25,
                    unit: 'kg',
                    ingredient: { id: 'ing-1', name: 'Beef', unit: 'kg', unitCost: 800, standardYieldPercent: 100 },
                  },
                ],
              },
            },
            {
              id: 'oi-waste',
              orderId: 'o-1',
              menuItemId: 'm-1',
              itemNameSnapshot: 'House Burger',
              stationNameSnapshot: 'Hot Kitchen',
              quantity: 1,
              unitPriceSnapshot: 500,
              confirmedAt: new Date('2026-12-31T10:00:00.000Z'),
              state: 'CANCELLED',
              cancellationReason: '[COOKED_WASTE] Waiter sent 2 by mistake',
              menuItem: {
                id: 'm-1',
                name: 'House Burger',
                category: { id: 'c1', name: 'Burgers' },
                station: { id: 'st-1', name: 'Hot Kitchen' },
              },
            },
          ]),
        },
        inventoryLedgerEntry: {
          findMany: jest.fn().mockResolvedValue([
            {
              entryType: 'SALE_DEPLETE',
              ingredientId: 'ing-1',
              quantityDelta: -0.5,
              unitCostSnapshot: 800,
              ingredient: { id: 'ing-1', name: 'Beef', unit: 'kg', unitCost: 800 },
            },
            {
              entryType: 'REVERSAL',
              ingredientId: 'ing-1',
              quantityDelta: 0.25,
              unitCostSnapshot: 800,
              ingredient: { id: 'ing-1', name: 'Beef', unit: 'kg', unitCost: 800 },
            },
            {
              entryType: 'WASTE',
              ingredientId: 'ing-1',
              quantityDelta: -0.25,
              unitCostSnapshot: 800,
              ingredient: { id: 'ing-1', name: 'Beef', unit: 'kg', unitCost: 800 },
            },
          ]),
        },
      };

      const access = {
        requireAdmin: jest.fn().mockResolvedValue({
          tenantId: 't1',
          branchId: 'b1',
          roleCode: 'MANAGER',
        }),
      };

      const fb = new ManagerReportsFbService(prisma as any, access as any);
      const report = await fb.getFbReport('u-m', 'day', '2026-12-31', '2026-12-31');

      expect(report.data.totalRevenue).toBe('500.00');
      expect(report.data.totalWasteCost).toBe('200.00');
      expect(report.data.soldItems[0]).toMatchObject({
        name: 'House Burger',
        quantitySold: 1,
        quantityWastedMistake: 1,
        totalPrepared: 2,
        revenue: '500.00',
      });
      // Theoretical = 0.50 - 0.25 = 0.25kg; Waste = 0.25kg; Actual = 0.50kg consumed
      expect(report.data.stockVariance[0]).toMatchObject({
        theoreticalQty: 0.25,
        wasteQty: 0.25,
        actualQty: 0.5,
      });
    });
  });

  describe('Post-Close / Paid Bill Settlement & Void Flow', () => {
    it('should reduce bill total + payment amount on REFUND_EXCESS for CLOSED bill and keep bill CLOSED', async () => {
      const paymentUpdates: any[] = [];
      const billUpdates: any[] = [];
      const lineUpdates: any[] = [];
      const audits: any[] = [];
      const cashLedgerCreates: any[] = [];

      const closedBill = {
        id: 'bill-closed-1',
        tenantId: 't1',
        branchId: 'b1',
        businessDate: new Date('2026-12-31'),
        status: 'CLOSED',
        version: 3,
        subtotalAmount: dec(1000),
        cancelledAmount: dec(0),
        totalAmount: dec(1000),
        amountPaid: dec(1000),
        paidAt: new Date('2026-12-31T12:00:00.000Z'),
        tableSessionId: 'ts-closed-1',
        roomSessionId: null,
        outsideOrderId: null,
      };

      const tx: any = {
        orderItem: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'oi-closed-1',
            branchId: 'b1',
            tenantId: 't1',
            orderId: 'o-1',
            unitPriceSnapshot: dec(500),
            modifiers: [],
          }),
        },
        billLine: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'bl-closed-1',
              billId: 'bill-closed-1',
              orderItemId: 'oi-closed-1',
              itemNameSnapshot: 'Tibs',
              quantity: 2,
              unitPriceSnapshot: dec(500),
              modifierTotalSnapshot: dec(0),
              lineTotal: dec(1000),
              currencyCode: 'ETB',
              sortOrder: 0,
              bill: closedBill,
            },
          ]),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(lineUpdates.push(arg))),
        },
        payment: {
          findMany: jest.fn().mockImplementation((arg) => {
            if (arg?.where?.billId === 'bill-closed-1') {
              return Promise.resolve([
                {
                  id: 'pay-cash-1',
                  method: 'CASH',
                  status: 'SETTLED',
                  amount: dec(1000),
                  collectorShiftSessionId: 'waiter-shift-1',
                },
              ]);
            }
            return Promise.resolve([{ amount: dec(500) }]);
          }),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(paymentUpdates.push(arg))),
        },
        cashierFinancialSession: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue({ id: 'drawer-1' }),
        },
        cashDrop: {
          findMany: jest.fn().mockResolvedValue([
            {
              cashierFinancialSessionId: 'drawer-1',
              resolutionAmount: null,
              countedAmount: dec(1000),
              declaredAmount: dec(1000),
            },
          ]),
        },
        cashLedgerEntry: {
          create: jest.fn().mockImplementation((arg) => Promise.resolve(cashLedgerCreates.push(arg))),
        },
        bill: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({ tenantId: 't1' }),
          updateMany: jest.fn().mockImplementation((arg) => {
            billUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        roomFolioCharge: { findFirst: jest.fn().mockResolvedValue(null) },
        auditEvent: {
          create: jest.fn().mockImplementation((arg) => Promise.resolve(audits.push(arg))),
        },
      };

      const res = await adjustBillLineQuantity(tx, {
        orderItemId: 'oi-closed-1',
        oldQuantity: 2,
        newQuantity: 1,
        actor: 'mgr-1',
        actorUserId: 'u-m',
        reason: 'Keyed 2 on closed table by mistake',
        disposition: 'NOT_COOKED',
        settlementAction: 'REFUND_EXCESS',
        refundMethod: 'CASH',
      });

      expect(res.refundedAmount.toFixed(2)).toBe('500.00');
      expect(lineUpdates[0].data.quantity).toBe(1);
      expect(lineUpdates[0].data.lineTotal.toFixed(2)).toBe('500.00');
      expect(paymentUpdates[0].data.amount.toFixed(2)).toBe('500.00');
      expect(billUpdates[0].data.status).toBe('CLOSED');
      expect(billUpdates[0].data.amountPaid.toFixed(2)).toBe('500.00');
      expect(billUpdates[0].data.totalAmount.toFixed(2)).toBe('500.00');
      expect(cashLedgerCreates[0].data.entryType).toBe('APPROVED_ADJUSTMENT');
      expect(cashLedgerCreates[0].data.amountDelta.toFixed(2)).toBe('-500.00');
      expect(audits.some((a) => a.data.action === 'BILL_PAYMENT_REFUNDED')).toBe(true);
    });

    it('should cancel full payments, reopen unpaid GENERATED bill + PAID session in voidBillPayments, and throw 409 when Daily Close locked', async () => {
      const paymentUpdates: any[] = [];
      const billUpdates: any[] = [];
      const sessionUpdates: any[] = [];

      const paidBill = {
        id: 'bill-paid-1',
        tenantId: 't1',
        branchId: 'b1',
        businessDate: new Date('2026-12-31'),
        status: 'PAID',
        version: 2,
        totalAmount: dec(600),
        amountPaid: dec(600),
        paidAt: new Date('2026-12-31T11:00:00.000Z'),
        tableSessionId: 'ts-paid-1',
        roomSessionId: null,
        outsideOrderId: null,
      };

      const tx: any = {
        $executeRaw: jest.fn(),
        operationalDailyClose: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        bill: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(paidBill),
          updateMany: jest.fn().mockImplementation((arg) => {
            billUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        roomFolioCharge: { findFirst: jest.fn().mockResolvedValue(null) },
        payment: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'pay-tx-1',
              method: 'TRANSFER',
              status: 'SETTLED',
              amount: dec(600),
              collectorShiftSessionId: 'shift-w-1',
            },
          ]),
          update: jest.fn().mockImplementation((arg) => Promise.resolve(paymentUpdates.push(arg))),
        },
        tableSession: {
          updateMany: jest.fn().mockImplementation((arg) => {
            sessionUpdates.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        auditEvent: { create: jest.fn().mockResolvedValue({}) },
      };

      const res = await voidBillPayments(tx, {
        billId: 'bill-paid-1',
        actorMembershipId: 'mgr-1',
        actorUserId: 'u-m',
        reason: 'Guest disputed wrong transfer',
        refundMethod: 'TRANSFER',
      });

      expect(res.status).toBe('GENERATED');
      expect(res.refundedAmount.toFixed(2)).toBe('600.00');
      expect(paymentUpdates[0].data.status).toBe('CANCELLED');
      expect(paymentUpdates[0].data.amount).toBeUndefined(); // preserves ck_payments__amount (> 0)
      expect(billUpdates[0].data.status).toBe('GENERATED');
      expect(billUpdates[0].data.amountPaid.toFixed(2)).toBe('0.00');
      expect(sessionUpdates[0].data.status).toBe('BILL_REQUESTED');

      // Locked Daily Close must block voiding
      tx.operationalDailyClose.findUnique.mockResolvedValue({ status: 'LOCKED' });
      await expect(
        voidBillPayments(tx, {
          billId: 'bill-paid-1',
          actorMembershipId: 'mgr-1',
          reason: 'Late retry',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should forbid Cashier / Supervisor from voiding or adjusting settled bills (403 Forbidden)', async () => {
      const access = new OrderItemMutationsAccessService(
        { billLine: { findFirst: jest.fn().mockResolvedValue(null) } } as any,
        {} as any,
        {} as any,
      );

      await expect(
        access.assertBillAdjustableByActor(
          { roleCode: 'CASHIER' } as any,
          { id: 'oi-1', tableSessionId: 'ts-1', roomSessionId: null, outsideOrderId: null },
          'REFUND_EXCESS',
        ),
      ).rejects.toThrow(ForbiddenException);

      const paymentsService = new BillingPaymentsService(
        {} as any,
        {
          requireBranch: jest.fn().mockResolvedValue({
            tenantId: 't1',
            branchId: 'b1',
            roleCode: 'CASHIER',
          }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      await expect(
        paymentsService.voidBillPaymentsAndReopen('u-c', 'bill-1', 'Attempt void'),
      ).rejects.toThrow(ForbiddenException);

      const readsService = new BillingReadsService(
        {} as any,
        {
          requireBranch: jest.fn().mockResolvedValue({
            tenantId: 't1',
            branchId: 'b1',
            roleCode: 'SUPERVISOR',
          }),
        } as any,
        {} as any,
        {} as any,
      );
      await expect(
        readsService.listSettledBillsForAdjustment('u-s', {}),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Manager Payment Channel Correction (Cash <-> Digital Bank)', () => {
    it('should switch CASH payment on CLOSED bill to CBE without requiring receipt image, clear cash fields, adjust dropped Cashier drawer, and log audit', async () => {
      const paymentUpdates: any[] = [];
      const audits: any[] = [];
      const cashLedgerCreates: any[] = [];
      const receiptCreates: any[] = [];

      const basePayment = {
        id: 'pay-cash-9',
        tenantId: 't1',
        branchId: 'b1',
        businessDate: new Date('2027-01-01'),
        billId: 'bill-9',
        method: 'CASH',
        transferChannel: null,
        bankProvider: null,
        status: 'SETTLED',
        amount: dec(900),
        collectorShiftSessionId: 'waiter-shift-9',
        verifiedAt: null,
        settledAt: new Date('2027-01-01T10:00:00.000Z'),
        bill: {
          id: 'bill-9',
          billNumber: 'C1-20270101-0009',
          branchId: 'b1',
          businessDate: new Date('2027-01-01'),
          tableSessionId: 'ts-9',
          roomSessionId: null,
          outsideOrderId: null,
        },
      };

      const tx: any = {
        $executeRaw: jest.fn(),
        operationalDailyClose: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        payment: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(basePayment),
          update: jest.fn().mockImplementation((arg) => {
            paymentUpdates.push(arg);
            return Promise.resolve({ ...basePayment, ...arg.data });
          }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        transferReceipt: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation((arg) => {
            receiptCreates.push(arg);
            return Promise.resolve(arg.data);
          }),
        },
        cashierFinancialSession: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue({ id: 'drawer-9' }),
        },
        cashDrop: {
          findMany: jest.fn().mockResolvedValue([
            {
              cashierFinancialSessionId: 'drawer-9',
              resolutionAmount: null,
              countedAmount: dec(900),
              declaredAmount: dec(900),
            },
          ]),
        },
        cashLedgerEntry: {
          create: jest.fn().mockImplementation((arg) => {
            cashLedgerCreates.push(arg);
            return Promise.resolve(arg.data);
          }),
        },
        bill: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({ tenantId: 't1' }),
        },
        auditEvent: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation((arg) => {
            audits.push(arg);
            return Promise.resolve(arg.data);
          }),
        },
      };

      const res = await correctPaymentChannel(tx, {
        paymentId: 'pay-cash-9',
        actorMembershipId: 'mgr-1',
        actorUserId: 'u-m',
        targetMethod: 'TRANSFER',
        bankProvider: 'cbe',
        transferChannel: 'BANK',
        fileId: null,
        reference: null,
        verifiedAmount: null,
        reason: 'Waiter clicked Cash by mistake; guest paid via CBE',
      });

      expect(res.method).toBe('TRANSFER');
      expect(res.bankProvider).toBe('cbe');
      expect(res.transferChannel).toBe('BANK');
      expect(paymentUpdates[0].data).toMatchObject({
        method: 'TRANSFER',
        bankProvider: 'cbe',
        transferChannel: 'BANK',
        cashTenderedAmount: null,
        cashChangeAmount: null,
        status: 'SETTLED',
      });
      expect(receiptCreates).toHaveLength(0);
      expect(cashLedgerCreates[0].data.entryType).toBe('APPROVED_ADJUSTMENT');
      expect(cashLedgerCreates[0].data.amountDelta.toFixed(2)).toBe('-900.00');
      expect(
        audits.some(
          (a) =>
            a.data.action === 'PAYMENT_CHANNEL_CORRECTED' &&
            a.data.metadataJson.previousMethod === 'CASH' &&
            a.data.metadataJson.newBankProvider === 'cbe',
        ),
      ).toBe(true);
    });

    it('should attach optional receipt file + reference + verifiedAmount on CASH -> TELEBIRR and support switching back to CASH with Daily Close LOCKED guard', async () => {
      const paymentUpdates: any[] = [];
      const receiptCreates: any[] = [];
      const receiptDeletes: any[] = [];
      const audits: any[] = [];

      const cashPayment = {
        id: 'pay-10',
        tenantId: 't1',
        branchId: 'b1',
        businessDate: new Date('2027-01-01'),
        billId: 'bill-10',
        method: 'CASH',
        transferChannel: null,
        bankProvider: null,
        status: 'SETTLED',
        amount: dec(1000),
        collectorShiftSessionId: 'w-shift-10',
        verifiedAt: null,
        settledAt: new Date('2027-01-01T10:00:00.000Z'),
        bill: {
          id: 'bill-10',
          billNumber: 'C1-20270101-0010',
          branchId: 'b1',
          businessDate: new Date('2027-01-01'),
          tableSessionId: 'ts-10',
          roomSessionId: null,
          outsideOrderId: null,
        },
      };

      const tx: any = {
        $executeRaw: jest.fn(),
        operationalDailyClose: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        payment: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(cashPayment),
          update: jest.fn().mockImplementation((arg) => {
            paymentUpdates.push(arg);
            return Promise.resolve({ ...cashPayment, ...arg.data });
          }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        transferReceipt: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation((arg) => {
            receiptCreates.push(arg);
            return Promise.resolve(arg.data);
          }),
          deleteMany: jest.fn().mockImplementation((arg) => {
            receiptDeletes.push(arg);
            return Promise.resolve({ count: 1 });
          }),
        },
        cashierFinancialSession: { findUnique: jest.fn().mockResolvedValue(null) },
        cashDrop: { findMany: jest.fn().mockResolvedValue([]) },
        cashLedgerEntry: { create: jest.fn() },
        auditEvent: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation((arg) => {
            audits.push(arg);
            return Promise.resolve(arg.data);
          }),
        },
      };

      const res = await correctPaymentChannel(tx, {
        paymentId: 'pay-10',
        actorMembershipId: 'mgr-1',
        actorUserId: 'u-m',
        targetMethod: 'TRANSFER',
        bankProvider: 'telebirr',
        transferChannel: 'TELEBIRR',
        fileId: 'file-receipt-1',
        reference: 'DJ58FLU9JE',
        verifiedAmount: dec(1050),
        reason: 'Guest showed Telebirr slip',
      });

      expect(res.bankProvider).toBe('telebirr');
      expect(res.verifiedAmount).toBe('1050.00');
      expect(res.extraGap).toBe('50.00');
      expect(receiptCreates).toHaveLength(1);
      expect(receiptCreates[0].data.fileId).toBe('file-receipt-1');
      expect(
        audits.some(
          (a) =>
            a.data.action === 'TRANSFER_PAYMENT_VERIFIED' &&
            a.data.metadataJson.bank === 'telebirr' &&
            a.data.metadataJson.tipAmount === '50.00',
        ),
      ).toBe(true);

      // Switch back TRANSFER -> CASH removes transferReceipt & restores cashTenderedAmount
      tx.payment.findUniqueOrThrow.mockResolvedValue({
        ...cashPayment,
        method: 'TRANSFER',
        bankProvider: 'telebirr',
        transferChannel: 'TELEBIRR',
      });
      const backRes = await correctPaymentChannel(tx, {
        paymentId: 'pay-10',
        actorMembershipId: 'mgr-1',
        targetMethod: 'CASH',
        reason: 'Reverted after audit check',
      });
      expect(backRes.method).toBe('CASH');
      expect(paymentUpdates[1].data.cashTenderedAmount.toFixed(2)).toBe('1000.00');
      expect(receiptDeletes).toHaveLength(1);

      // Daily Close LOCKED blocks corrections
      tx.operationalDailyClose.findUnique.mockResolvedValue({ status: 'LOCKED' });
      await expect(
        correctPaymentChannel(tx, {
          paymentId: 'pay-10',
          actorMembershipId: 'mgr-1',
          targetMethod: 'TRANSFER',
          bankProvider: 'cbe',
          reason: 'Late fix',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should forbid Cashier from changing payment channel and validate enabled branch banks in BillingPaymentsService', async () => {
      const cashierPayments = new BillingPaymentsService(
        {} as any,
        {
          requireBranch: jest.fn().mockResolvedValue({
            tenantId: 't1',
            branchId: 'b1',
            roleCode: 'CASHIER',
          }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      await expect(
        cashierPayments.correctPaymentChannel('u-c', 'pay-1', {
          method: 'TRANSFER',
          bankProvider: 'cbe',
          reason: 'Test',
        }),
      ).rejects.toThrow(ForbiddenException);

      const managerPayments = new BillingPaymentsService(
        {
          payment: {
            findFirst: jest.fn().mockResolvedValue({
              id: 'pay-1',
              amount: dec(500),
              bill: { id: 'b-1', billNumber: 'B-1' },
            }),
          },
        } as any,
        {
          requireBranch: jest.fn().mockResolvedValue({
            tenantId: 't1',
            branchId: 'b1',
            roleCode: 'MANAGER',
          }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          assertBankEnabledForBranch: jest
            .fn()
            .mockRejectedValue(new UnprocessableEntityException('Bank disabled')),
        } as any,
        {} as any,
      );
      await expect(
        managerPayments.correctPaymentChannel('u-m', 'pay-1', {
          method: 'TRANSFER',
          bankProvider: 'disabled_bank',
          reason: 'Test disabled bank',
        }),
      ).rejects.toThrow(UnprocessableEntityException);
    });
  });
});
