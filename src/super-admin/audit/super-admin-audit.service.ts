import {
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  ListPlatformAuditQueryDto,
  PlatformAuditEventDto,
  PlatformAuditListResponseDto,
} from '../dto/super-admin-dashboard.dto';

@Injectable()
export class SuperAdminAuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async listAuditEvents(
    userId: string,
    query: ListPlatformAuditQueryDto = {},
  ): Promise<PlatformAuditListResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
    const skip = (page - 1) * limit;

    const where: Prisma.AuditEventWhereInput = {};

    if (query.tenantId?.trim()) {
      where.tenantId = query.tenantId.trim();
    }

    if (query.action?.trim()) {
      where.action = { contains: query.action.trim(), mode: 'insensitive' };
    }

    if (query.startDate || query.endDate) {
      where.occurredAt = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: new Date(query.endDate) } : {}),
      };
    }

    if (query.search?.trim()) {
      const s = query.search.trim();
      const isUuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          s,
        );

      where.OR = [
        { action: { contains: s, mode: 'insensitive' } },
        { reason: { contains: s, mode: 'insensitive' } },
        { entityType: { contains: s, mode: 'insensitive' } },
        ...(isUuid ? [{ id: s }, { entityId: s }, { tenantId: s }] : []),
        { tenant: { displayName: { contains: s, mode: 'insensitive' } } },
        { actorUser: { displayName: { contains: s, mode: 'insensitive' } } },
        { actorUser: { email: { contains: s, mode: 'insensitive' } } },
      ];
    }

    if (query.category && query.category !== 'all') {
      const cat = query.category.toLowerCase();
      if (cat === 'orders') {
        where.entityType = {
          in: ['ORDER', 'ORDER_ITEM', 'TABLE_SESSION', 'DINING_TABLE'],
        };
      } else if (cat === 'payments') {
        where.entityType = {
          in: ['BILL', 'PAYMENT', 'CASH_DROP', 'RECONCILIATION', 'DAILY_CLOSE'],
        };
      } else if (cat === 'staff' || cat === 'security') {
        where.entityType = {
          in: [
            'STAFF',
            'STAFF_MEMBERSHIP',
            'USER',
            'ROLE',
            'PERMISSION',
            'AUTH',
          ],
        };
      } else if (cat === 'system' || cat === 'platform') {
        where.entityType = {
          in: ['TENANT', 'BRANCH', 'FEATURE_FLAG', 'SUBSCRIPTION', 'SITE'],
        };
      }
    }

    const [total, events, todayCount] = await Promise.all([
      this.prisma.auditEvent.count({ where }),
      this.prisma.auditEvent.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        include: {
          tenant: true,
          actorUser: {
            include: {
              staffMemberships: {
                where: { status: 'ACTIVE' },
                include: {
                  roleAssignments: {
                    where: { status: 'ACTIVE' },
                    include: { role: true },
                  },
                },
              },
            },
          },
        },
      }),
      (() => {
        const startOfToday = new Date();
        startOfToday.setUTCHours(0, 0, 0, 0);
        return this.prisma.auditEvent.count({
          where: { occurredAt: { gte: startOfToday } },
        });
      })(),
    ]);

    const data: PlatformAuditEventDto[] = events.map((event) => {
      const severity =
        event.action.includes('SUSPEND') ||
          event.action.includes('CANCEL') ||
          event.action.includes('DISPUTE')
          ? 'warning'
          : event.action.includes('DELETE') || event.action.includes('FAIL')
            ? 'error'
            : event.action.includes('PROVISION') ||
              event.action.includes('PAID') ||
              event.action.includes('CLOSE')
              ? 'success'
              : 'info';

      const membership =
        event.actorUser?.staffMemberships?.find(
          (m) => m.tenantId === event.tenantId,
        ) || event.actorUser?.staffMemberships?.[0];
      const actorRole =
        membership?.roleAssignments?.[0]?.role?.code || 'PLATFORM_USER';

      let category = 'system';
      const entity = (event.entityType || '').toUpperCase();
      if (
        ['ORDER', 'ORDER_ITEM', 'TABLE_SESSION', 'DINING_TABLE'].includes(
          entity,
        )
      ) {
        category = 'orders';
      } else if (
        [
          'BILL',
          'PAYMENT',
          'CASH_DROP',
          'RECONCILIATION',
          'DAILY_CLOSE',
        ].includes(entity)
      ) {
        category = 'payments';
      } else if (
        [
          'STAFF',
          'STAFF_MEMBERSHIP',
          'USER',
          'ROLE',
          'PERMISSION',
          'AUTH',
        ].includes(entity)
      ) {
        category = 'staff';
      }

      return {
        id: event.id,
        action: event.action,
        category,
        entityName: event.tenant?.displayName || event.entityType || 'Platform',
        entityType: event.entityType,
        entityId: event.entityId,
        tenantId: event.tenantId,
        tenantName:
          event.tenant?.displayName ||
          (event.tenantId ? 'Restaurant' : 'Platform System'),
        actorName: event.actorUser?.displayName || 'System Automated',
        actorRole,
        description:
          event.reason ||
          `${event.action} on ${event.entityType}${event.actorUser?.displayName
            ? ` by ${event.actorUser.displayName}`
            : ''
          }`,
        occurredAt: event.occurredAt.toISOString(),
        severity,
        metadataJson: event.metadataJson,
      };
    });

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
      summary: await this.buildAuditSummary(todayCount),
    };
  }

  private async buildAuditSummary(totalToday: number) {
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const todayWhere = { occurredAt: { gte: startOfToday } };

    const [operationsToday, securityToday, systemToday] = await Promise.all([
      this.prisma.auditEvent.count({
        where: {
          ...todayWhere,
          entityType: {
            in: ['ORDER', 'ORDER_ITEM', 'TABLE_SESSION', 'DINING_TABLE'],
          },
        },
      }),
      this.prisma.auditEvent.count({
        where: {
          ...todayWhere,
          entityType: {
            in: [
              'STAFF',
              'STAFF_MEMBERSHIP',
              'USER',
              'ROLE',
              'PERMISSION',
              'AUTH',
            ],
          },
        },
      }),
      this.prisma.auditEvent.count({
        where: {
          ...todayWhere,
          entityType: {
            in: ['TENANT', 'BRANCH', 'FEATURE_FLAG', 'SUBSCRIPTION', 'SITE'],
          },
        },
      }),
    ]);

    return {
      totalToday,
      securityToday,
      operationsToday,
      systemToday,
    };
  }

  async exportAuditCsv(
    userId: string,
    query: ListPlatformAuditQueryDto = {},
  ): Promise<string> {
    await this.access.verifySuperAdminAccess(userId);
    const pageQuery = { ...query, page: 1, limit: 5000 };
    const { data } = await this.listAuditEvents(userId, pageQuery);

    const escape = (value: unknown) => {
      const raw = value == null ? '' : String(value);
      if (/[",\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
      return raw;
    };

    const header = [
      'id',
      'occurredAt',
      'action',
      'category',
      'tenant',
      'entityType',
      'entityId',
      'actor',
      'actorRole',
      'severity',
      'description',
    ].join(',');

    const rows = data.map((row) =>
      [
        row.id,
        row.occurredAt,
        row.action,
        row.category || '',
        row.tenantName || '',
        row.entityType || '',
        row.entityId || '',
        row.actorName || '',
        row.actorRole || '',
        row.severity,
        row.description,
      ]
        .map(escape)
        .join(','),
    );

    return [header, ...rows].join('\n');
  }
}
