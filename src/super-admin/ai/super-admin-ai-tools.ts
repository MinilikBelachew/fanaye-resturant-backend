import OpenAI from 'openai';
import { addCalendarDays, businessYmd, localDayRange } from '../../common/business-date';

export const SUPER_ADMIN_AI_TOOLS: OpenAI.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'find_restaurants',
      description:
        'Find restaurants (tenants) on the platform by name, legal name, status, or list all restaurants with their branches, plan, and settings.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Optional partial restaurant or branch name (e.g. "Abebe", "Fanaye"). Omit to list all restaurants.',
          },
          status: {
            type: 'string',
            enum: ['ACTIVE', 'SUSPENDED', 'ALL'],
            description: 'Filter by tenant status (default ALL).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_platform_daily_summary',
      description:
        'Get a platform-wide financial, sales, Cash vs Telebirr/bank mix, open mismatch/reconciliation variance, and system error summary across ALL restaurants for a date or date range.',
      parameters: {
        type: 'object',
        properties: {
          date: {
            type: 'string',
            description:
              'Start date ("today", "yesterday", or YYYY-MM-DD in Africa/Addis_Ababa). Defaults to today.',
          },
          endDate: {
            type: 'string',
            description: 'Optional inclusive end date (YYYY-MM-DD).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_restaurant_daily_sales',
      description:
        'Get detailed daily sales for a specific restaurant: paid bills, pending/unpaid bills, cancelled bills, outside orders, butchery sales, hotel room folio charges, branch breakdown, and top dishes sold.',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          date: {
            type: 'string',
            description:
              'Date ("today", "yesterday", or YYYY-MM-DD in Africa/Addis_Ababa). Defaults to today.',
          },
          endDate: {
            type: 'string',
            description: 'Optional inclusive end date (YYYY-MM-DD).',
          },
          branchId: {
            type: 'string',
            description: 'Optional branch UUID filter.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_payment_and_mismatch_audit',
      description:
        'Inspect exact collections by payment channel (Cash, Telebirr, CBE, CBE Birr, Dashen, Awash, BOA, Other), pending vs verified transfers, OperationalDailyClose variance (cashierVariance, undroppedWaiterCash, suspiciousTransferAmount), CashierReconciliation, CashDropDispute, and manual expenses for a restaurant on a date.',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          date: {
            type: 'string',
            description:
              'Date ("today", "yesterday", or YYYY-MM-DD in Africa/Addis_Ababa). Defaults to today.',
          },
          endDate: {
            type: 'string',
            description: 'Optional inclusive end date (YYYY-MM-DD).',
          },
          branchId: {
            type: 'string',
            description: 'Optional branch UUID filter.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_audit_and_creation_logs',
      description:
        'Read audit_events (who created, modified, approved, suspended, or deleted records with actor name/role and reason) PLUS recent entity creation activity (orders, bills, payments, menu items, ingredients, staff memberships) across any or all restaurants.',
      parameters: {
        type: 'object',
        properties: {
          tenantId: {
            type: 'string',
            description: 'Optional restaurant UUID. Omit for platform-wide logs.',
          },
          action: {
            type: 'string',
            description: 'Optional action keyword (e.g. CREATED, UPDATED, DELETED, CANCEL).',
          },
          entityType: {
            type: 'string',
            description:
              'Optional entity filter (e.g. TENANT, MENU_ITEM, ORDER, BILL, PAYMENT, INVENTORY, STAFF).',
          },
          search: {
            type: 'string',
            description: 'Optional text filter matching actor, entity, item name, or reason.',
          },
          date: {
            type: 'string',
            description: 'Optional date ("today", "yesterday", or YYYY-MM-DD).',
          },
          endDate: {
            type: 'string',
            description: 'Optional end date (YYYY-MM-DD).',
          },
          limit: {
            type: 'number',
            description: 'Max rows per source (default 25, max 50).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_cash_and_inventory_ledger_logs',
      description:
        'Read immutable ledger movement logs for a restaurant: inventory stock changes (opening, purchase, transfer, sale deplete, adjustment, wastage) and cash custody movements (waiter collection, cash drop, cashier handover, variance).',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          ledgerType: {
            type: 'string',
            enum: ['both', 'inventory', 'cash'],
            description: 'Which ledger to inspect (default both).',
          },
          date: {
            type: 'string',
            description: 'Optional date ("today", "yesterday", or YYYY-MM-DD).',
          },
          endDate: {
            type: 'string',
            description: 'Optional end date (YYYY-MM-DD).',
          },
          limit: {
            type: 'number',
            description: 'Max entries per ledger (default 25, max 50).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_restaurant_inventory_and_transfers',
      description:
        'Check in-store and warehouse ingredient stock balances, negative stock items, low-stock items below par, pending station transfers, supply requests, and inventory count sessions.',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          branchId: {
            type: 'string',
            description: 'Optional branch UUID filter.',
          },
          lowStockOnly: {
            type: 'boolean',
            description: 'Return only ingredients at or below par level.',
          },
          negativeOnly: {
            type: 'boolean',
            description: 'Return only balances below zero (< 0).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_staff_orders_and_cancellations',
      description:
        'Inspect order cancellations, order edit/change requests, kitchen production exceptions, bill reopen requests, waiter/staff bill totals, and recent guest feedback for a restaurant.',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          date: {
            type: 'string',
            description: 'Optional date ("today", "yesterday", or YYYY-MM-DD).',
          },
          endDate: {
            type: 'string',
            description: 'Optional end date (YYYY-MM-DD).',
          },
          branchId: {
            type: 'string',
            description: 'Optional branch UUID filter.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_staff_and_hr_summary',
      description:
        'Read active staff roster (names, roles, branch assignments—never passwords or PINs), shift sessions, leave requests, staff advances, and payroll runs for a restaurant.',
      parameters: {
        type: 'object',
        required: ['tenantId'],
        properties: {
          tenantId: {
            type: 'string',
            description: 'UUID of the restaurant tenant.',
          },
          branchId: {
            type: 'string',
            description: 'Optional branch UUID filter.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_system_errors_and_sync',
      description:
        'Read SystemErrorEvent telemetry (5xx API failures, stack trace top frames, occurrence counts, OPEN/ACKNOWLEDGED/RESOLVED status) and pending SyncOutbox backlog.',
      parameters: {
        type: 'object',
        properties: {
          tenantId: {
            type: 'string',
            description: 'Optional restaurant UUID filter.',
          },
          status: {
            type: 'string',
            enum: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'ALL'],
            description: 'Filter errors by status (default OPEN).',
          },
          severity: {
            type: 'string',
            enum: ['CRITICAL', 'ERROR', 'WARN', 'ALL'],
            description: 'Optional severity filter.',
          },
          limit: {
            type: 'number',
            description: 'Max error rows (default 20, max 50).',
          },
        },
      },
    },
  },
];

export interface DateWindow {
  startYmd: string;
  endYmd: string;
  startBusinessDate: Date;
  endBusinessDate: Date;
  startInstant: Date;
  endInstant: Date;
}

export function resolveAiDateWindow(
  dateArg?: string,
  endDateArg?: string,
  defaultToday = true,
): DateWindow | null {
  const todayYmd = businessYmd();
  const rawStart = dateArg?.trim().toLowerCase();
  const rawEnd = endDateArg?.trim().toLowerCase();

  if (!rawStart && !rawEnd && !defaultToday) {
    return null;
  }

  const parseSingle = (raw?: string): string | null => {
    if (!raw || raw === 'today') return todayYmd;
    if (raw === 'yesterday') return addCalendarDays(todayYmd, -1);
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    return todayYmd;
  };

  let startYmd = parseSingle(rawStart) ?? todayYmd;
  let endYmd = rawEnd ? (parseSingle(rawEnd) ?? startYmd) : startYmd;
  if (endYmd < startYmd) {
    const tmp = startYmd;
    startYmd = endYmd;
    endYmd = tmp;
  }

  return {
    startYmd,
    endYmd,
    startBusinessDate: new Date(`${startYmd}T00:00:00.000Z`),
    endBusinessDate: new Date(`${endYmd}T00:00:00.000Z`),
    startInstant: localDayRange(startYmd).start,
    endInstant: localDayRange(endYmd).end,
  };
}

export function round2(value: unknown): number {
  return Number(Number(value || 0).toFixed(2));
}

export function safeJsonStringify(data: unknown): string {
  return JSON.stringify(
    data,
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  );
}
