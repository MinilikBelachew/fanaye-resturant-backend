import {
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import { createHash } from 'crypto';
import Redis from 'ioredis';
import os from 'os';
import { businessDateUtc, calendarYmd } from '../common/business-date';
import { PrismaService } from '../database/prisma.service';
import {
  isRedisQueueEnabled,
  ORDER_SLA_QUEUE_NAME,
} from '../orders/queues/order-sla.constants';
import {
  BulkResolveSystemErrorsDto,
  ListSystemErrorsQueryDto,
} from './dto/system-monitoring.dto';
import { OpsGateway } from '../realtime/ops.gateway';
import { PublicFeedGateway } from '../realtime/public-feed.gateway';
import { SuperAdminService } from './super-admin.service';

export interface RecordSystemErrorInput {
  severity?: 'CRITICAL' | 'ERROR' | 'WARN';
  source:
    | 'BACKEND_API'
    | 'BULLMQ_WORKER'
    | 'CRON_SYNC'
    | 'FRONTEND_UI'
    | 'INTEGRATION';
  statusCode?: number | null;
  method?: string | null;
  path?: string | null;
  errorCode?: string | null;
  message: string;
  stackTrace?: string | null;
  metadata?: Record<string, unknown> | null;
  tenantId?: string | null;
  branchId?: string | null;
  userId?: string | null;
}

@Injectable()
export class SystemMonitoringService implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly superAdminService: SuperAdminService,
    private readonly opsGateway: OpsGateway,
    private readonly publicFeedGateway: PublicFeedGateway,
  ) {}

  private resourceTimer: ReturnType<typeof setInterval> | null = null;
  private lastCpuSample = this.readCpuTotals();
  private lastProcessCpu = process.cpuUsage();
  private lastResourceAt = Date.now();
  private lastOverviewAt = 0;
  private readonly viewerIdleMs = 8000;
  private resourceHistory: Array<{
    at: string;
    label: string;
    hostCpuPct: number;
    processCpuPct: number;
    hostMemPct: number;
    hostMemUsedMb: number;
    hostMemTotalMb: number;
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    opsSockets: number;
    publicSockets: number;
  }> = [];

  onModuleInit() {
    this.captureResourceSample();
  }

  onModuleDestroy() {
    this.stopResourceSampling();
  }

  private ensureResourceSampling() {
    this.lastOverviewAt = Date.now();
    if (this.resourceTimer) return;
    this.captureResourceSample();
    this.resourceTimer = setInterval(() => {
      if (Date.now() - this.lastOverviewAt > this.viewerIdleMs) {
        this.stopResourceSampling();
        return;
      }
      this.captureResourceSample();
    }, 2000);
  }

  private stopResourceSampling() {
    if (!this.resourceTimer) return;
    clearInterval(this.resourceTimer);
    this.resourceTimer = null;
  }

  private readCpuTotals() {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus()) {
      idle += cpu.times.idle;
      total +=
        cpu.times.user +
        cpu.times.nice +
        cpu.times.sys +
        cpu.times.idle +
        cpu.times.irq;
    }
    return { idle, total };
  }

  private captureResourceSample() {
    const now = Date.now();
    const cpu = this.readCpuTotals();
    const idleDelta = cpu.idle - this.lastCpuSample.idle;
    const totalDelta = cpu.total - this.lastCpuSample.total;
    const hostCpuPct =
      totalDelta > 0
        ? Number(
            Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)).toFixed(
              1,
            ),
          )
        : 0;

    const processCpu = process.cpuUsage();
    const elapsedUs = Math.max(1, (now - this.lastResourceAt) * 1000);
    const usedUs =
      processCpu.user -
      this.lastProcessCpu.user +
      (processCpu.system - this.lastProcessCpu.system);
    const cores = Math.max(1, os.cpus().length);
    const processCpuPct = Number(
      Math.max(0, Math.min(100, (usedUs / elapsedUs / cores) * 100)).toFixed(1),
    );

    const mem = process.memoryUsage();
    const hostMemTotalMb = Math.round(os.totalmem() / 1024 / 1024);
    const hostMemUsedMb = Math.round(
      (os.totalmem() - os.freemem()) / 1024 / 1024,
    );
    const hostMemPct =
      hostMemTotalMb > 0
        ? Number(((hostMemUsedMb / hostMemTotalMb) * 100).toFixed(1))
        : 0;
    const stamp = new Date(now);

    this.resourceHistory.push({
      at: stamp.toISOString(),
      label: stamp.toLocaleTimeString('en-GB', { hour12: false }),
      hostCpuPct,
      processCpuPct,
      hostMemPct,
      hostMemUsedMb,
      hostMemTotalMb,
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      opsSockets: this.safeOpsStats().connected,
      publicSockets: this.safePublicStats().connected,
    });
    if (this.resourceHistory.length > 90) {
      this.resourceHistory.splice(0, this.resourceHistory.length - 90);
    }

    this.lastCpuSample = cpu;
    this.lastProcessCpu = processCpu;
    this.lastResourceAt = now;
  }

  private latestResources() {
    const latest = this.resourceHistory[this.resourceHistory.length - 1];
    const hostMemTotalMb = Math.round(os.totalmem() / 1024 / 1024);
    const hostMemFreeMb = Math.round(os.freemem() / 1024 / 1024);
    return {
      host: {
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.arch()}`,
        cpuCount: os.cpus().length,
        cpuModel: os.cpus()[0]?.model?.trim() || 'CPU',
        cpuPct: latest?.hostCpuPct ?? 0,
        memTotalMb: hostMemTotalMb,
        memUsedMb: latest?.hostMemUsedMb ?? hostMemTotalMb - hostMemFreeMb,
        memFreeMb: hostMemFreeMb,
        memPct: latest?.hostMemPct ?? 0,
        load1m: Number((os.loadavg()[0] ?? 0).toFixed(2)),
      },
      processCpuPct: latest?.processCpuPct ?? 0,
      history: this.resourceHistory,
    };
  }

  private safeOpsStats() {
    try {
      return this.opsGateway.getStats();
    } catch {
      return {
        namespace: '/ops',
        status: 'DOWN' as const,
        feed: 'DOWN' as const,
        connected: 0,
        rooms: 0,
        websocket: 0,
        polling: 0,
        roles: {} as Record<string, number>,
        transports: {} as Record<string, number>,
        clients: [] as Array<{
          displayName: string | null;
          branchName: string | null;
          id: string;
          roleCode: string;
          tenantId: string | null;
          branchId: string | null;
          stationId: string | null;
          transport: string;
          connectedAt: string | null;
        }>,
        acceptedCount: 0,
        rejectedCount: 0,
        disconnectCount: 0,
        emitCount: 0,
        lastEventAt: null,
        lastEventType: null,
        recentEvents: [],
      };
    }
  }

  private safePublicStats() {
    try {
      return this.publicFeedGateway.getStats();
    } catch {
      return {
        namespace: '/public',
        status: 'DOWN' as const,
        feed: 'DOWN' as const,
        connected: 0,
        websocket: 0,
        polling: 0,
        connectCount: 0,
        disconnectCount: 0,
        broadcastCount: 0,
        lastEventAt: null,
        lastEventType: null,
        recentEvents: [],
      };
    }
  }

  private normalizePath(rawPath?: string | null): string {
    if (!rawPath) return '';
    const withoutQuery = rawPath.split('?')[0] ?? rawPath;
    return withoutQuery
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        ':id',
      )
      .replace(/\/\d+(?=\/|$)/g, '/:num');
  }

  private extractTopFrame(stackTrace?: string | null): string {
    if (!stackTrace) return '';
    const lines = stackTrace.split(/\r?\n/).map((l) => l.trim());
    const appLine = lines.find(
      (l) =>
        l.startsWith('at ') &&
        !l.includes('node_modules') &&
        !l.includes('node:internal'),
    );
    return appLine || lines[1] || '';
  }

  private buildFingerprint(input: RecordSystemErrorInput): string {
    const normalizedPath = this.normalizePath(input.path);
    const topFrame = this.extractTopFrame(input.stackTrace);
    const raw = [
      input.source,
      input.errorCode ?? '',
      input.statusCode ?? '',
      input.method ?? '',
      normalizedPath,
      topFrame || input.message.slice(0, 140),
    ].join('|');
    return createHash('sha256').update(raw).digest('hex');
  }

  async recordError(input: RecordSystemErrorInput): Promise<void> {
    try {
      const fingerprint = this.buildFingerprint(input);
      const now = new Date();
      const severity = input.severity ?? 'ERROR';
      const cleanMessage = (input.message || 'Unknown error').slice(0, 4000);
      const cleanStack = input.stackTrace
        ? input.stackTrace.slice(0, 12000)
        : null;
      const metaValue = input.metadata
        ? (input.metadata as Prisma.InputJsonValue)
        : Prisma.JsonNull;

      await this.prisma.systemErrorEvent.upsert({
        where: { fingerprint },
        create: {
          fingerprint,
          severity,
          source: input.source,
          status: 'OPEN',
          statusCode: input.statusCode ?? null,
          method: input.method ?? null,
          path: input.path ? input.path.slice(0, 500) : null,
          errorCode: input.errorCode ? input.errorCode.slice(0, 120) : null,
          message: cleanMessage,
          stackTrace: cleanStack,
          metadata: metaValue,
          tenantId: input.tenantId ?? null,
          branchId: input.branchId ?? null,
          userId: input.userId ?? null,
          occurrenceCount: 1,
          firstSeenAt: now,
          lastSeenAt: now,
        },
        update: {
          severity,
          status: 'OPEN',
          resolvedAt: null,
          resolvedByUserId: null,
          message: cleanMessage,
          stackTrace: cleanStack,
          metadata: metaValue,
          tenantId: input.tenantId ?? undefined,
          branchId: input.branchId ?? undefined,
          userId: input.userId ?? undefined,
          occurrenceCount: { increment: 1 },
          lastSeenAt: now,
        },
      });
    } catch {
      // Never throw from error telemetry
    }
  }

  private getRedisConnectionConfig() {
    return {
      host:
        this.configService.get<string>('REDIS_HOST', { infer: true }) ||
        'localhost',
      port:
        Number(
          this.configService.get<string>('REDIS_PORT', { infer: true }),
        ) || 6379,
      connectTimeout: 1500,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      retryStrategy: () => null,
    };
  }

  private async checkPostgresHealth() {
    const started = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        status: 'UP' as const,
        latencyMs: Date.now() - started,
        error: null,
      };
    } catch (err) {
      return {
        status: 'DOWN' as const,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Database unreachable',
      };
    }
  }

  private async checkRedisAndQueues() {
    if (!isRedisQueueEnabled()) {
      return {
        redis: {
          status: 'DISABLED' as const,
          latencyMs: null,
          error: 'REDIS_QUEUE_ENABLED is disabled',
        },
        queues: [] as Array<{
          name: string;
          waiting: number;
          active: number;
          failed: number;
          delayed: number;
          completed: number;
        }>,
      };
    }

    const cfg = this.getRedisConnectionConfig();
    const client = new Redis(cfg);
    client.on('error', () => undefined);
    const started = Date.now();
    try {
      await client.connect();
      await client.ping();
      const latencyMs = Date.now() - started;

      const queue = new Queue(ORDER_SLA_QUEUE_NAME, {
        connection: {
          host: cfg.host,
          port: cfg.port,
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
        },
      });
      try {
        const counts = await queue.getJobCounts(
          'waiting',
          'active',
          'failed',
          'delayed',
          'completed',
        );
        return {
          redis: { status: 'UP' as const, latencyMs, error: null },
          queues: [
            {
              name: ORDER_SLA_QUEUE_NAME,
              waiting: counts.waiting ?? 0,
              active: counts.active ?? 0,
              failed: counts.failed ?? 0,
              delayed: counts.delayed ?? 0,
              completed: counts.completed ?? 0,
            },
          ],
        };
      } finally {
        await queue.close().catch(() => undefined);
      }
    } catch (err) {
      return {
        redis: {
          status: 'DOWN' as const,
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : 'Redis unreachable',
        },
        queues: [],
      };
    } finally {
      client.disconnect();
    }
  }

  private async checkIntegrations(probe: boolean) {
    const verifyEtUrl =
      this.configService.get<string>('VERIFY_ET_API_URL', { infer: true }) ||
      process.env.VERIFY_ET_API_URL ||
      'https://verify.et';
    const hasVerifyEtKey = Boolean(
      this.configService.get<string>('VERIFY_ET_API_KEY', { infer: true }) ||
        process.env.VERIFY_ET_API_KEY,
    );
    const cloudinaryCloud =
      this.configService.get<string>('CLOUDINARY_CLOUD_NAME', {
        infer: true,
      }) ||
      process.env.CLOUDINARY_CLOUD_NAME ||
      null;

    const results: Array<{
      name: string;
      configured: boolean;
      status: 'UP' | 'DOWN' | 'UNCHECKED' | 'NOT_CONFIGURED';
      latencyMs: number | null;
      detail: string;
    }> = [
      {
        name: 'Cloudinary Media',
        configured: Boolean(cloudinaryCloud),
        status: cloudinaryCloud ? 'UNCHECKED' : 'NOT_CONFIGURED',
        latencyMs: null,
        detail: cloudinaryCloud
          ? `Cloud: ${cloudinaryCloud}`
          : 'CLOUDINARY_CLOUD_NAME not set',
      },
      {
        name: 'Verify.et (Banks/Telebirr)',
        configured: hasVerifyEtKey,
        status: hasVerifyEtKey ? 'UNCHECKED' : 'NOT_CONFIGURED',
        latencyMs: null,
        detail: hasVerifyEtKey ? verifyEtUrl : 'VERIFY_ET_API_KEY not set',
      },
    ];

    if (probe) {
      const verifyTarget = results[1];
      if (verifyTarget.configured) {
        const started = Date.now();
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3000);
          const res = await fetch(verifyEtUrl, {
            method: 'HEAD',
            signal: controller.signal,
          });
          clearTimeout(timer);
          verifyTarget.latencyMs = Date.now() - started;
          verifyTarget.status = res.status < 500 ? 'UP' : 'DOWN';
          verifyTarget.detail = `HTTP ${res.status} (${verifyTarget.latencyMs}ms)`;
        } catch (err) {
          verifyTarget.latencyMs = Date.now() - started;
          verifyTarget.status = 'DOWN';
          verifyTarget.detail =
            err instanceof Error ? err.message : 'Probe failed';
        }
      }
    }

    return results;
  }

  async getOverview(userId: string, probe = false) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    this.ensureResourceSampling();

    const now = new Date();
    const todayDate = businessDateUtc(now);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const [
      postgres,
      redisAndQueues,
      integrations,
      syncOutboxPending,
      staleOpenShifts,
      staleUnpaidTables,
      unverifiedTransfers,
      openErrorsCount,
      criticalErrorsCount,
      acknowledgedErrorsCount,
      resolvedErrorsCount,
      recentEvents,
    ] = await Promise.all([
      this.checkPostgresHealth(),
      this.checkRedisAndQueues(),
      this.checkIntegrations(probe),
      this.prisma.syncOutbox.count({ where: { syncedAt: null } }),
      this.prisma.shiftSession.count({
        where: {
          state: 'OPEN',
          clockOutAt: null,
          businessDate: { lt: todayDate },
        },
      }),
      this.prisma.tableSession.count({
        where: {
          sessionKind: 'DINE_IN',
          closedAt: null,
          status: { not: 'CLOSED' },
          businessDate: { lt: todayDate },
        },
      }),
      this.prisma.payment.count({
        where: {
          method: { not: 'CASH' },
          verifiedAt: null,
          cancelledAt: null,
          status: { notIn: ['CANCELLED', 'VOIDED'] },
        },
      }),
      this.prisma.systemErrorEvent.count({ where: { status: 'OPEN' } }),
      this.prisma.systemErrorEvent.count({
        where: { status: 'OPEN', severity: 'CRITICAL' },
      }),
      this.prisma.systemErrorEvent.count({
        where: { status: 'ACKNOWLEDGED' },
      }),
      this.prisma.systemErrorEvent.count({ where: { status: 'RESOLVED' } }),
      this.prisma.systemErrorEvent.findMany({
        where: { lastSeenAt: { gte: sevenDaysAgo } },
        select: { lastSeenAt: true, severity: true, occurrenceCount: true },
      }),
    ]);

    const mem = process.memoryUsage();
    const resources = this.latestResources();
    let totalFailedJobs = 0;
    for (const q of redisAndQueues.queues) {
      totalFailedJobs += q.failed;
    }

    let overallStatus: 'HEALTHY' | 'DEGRADED' | 'CRITICAL' = 'HEALTHY';
    if (postgres.status === 'DOWN' || criticalErrorsCount > 0) {
      overallStatus = 'CRITICAL';
    } else if (
      redisAndQueues.redis.status === 'DOWN' ||
      openErrorsCount > 0 ||
      totalFailedJobs > 0
    ) {
      overallStatus = 'DEGRADED';
    }

    // Build 7-day trend buckets
    const trendMap = new Map<
      string,
      { date: string; critical: number; error: number; warn: number }
    >();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const ymd = calendarYmd(d);
      trendMap.set(ymd, { date: ymd, critical: 0, error: 0, warn: 0 });
    }
    for (const ev of recentEvents) {
      const ymd = calendarYmd(ev.lastSeenAt);
      const bucket = trendMap.get(ymd);
      if (!bucket) continue;
      if (ev.severity === 'CRITICAL') bucket.critical += ev.occurrenceCount;
      else if (ev.severity === 'WARN') bucket.warn += ev.occurrenceCount;
      else bucket.error += ev.occurrenceCount;
    }

    return {
      overallStatus,
      checkedAt: now.toISOString(),
      infrastructure: {
        postgres,
        redis: redisAndQueues.redis,
        process: {
          uptimeSec: Math.round(process.uptime()),
          memoryRssMb: Math.round(mem.rss / 1024 / 1024),
          heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
          cpuLoad1m: Number((os.loadavg()[0] ?? 0).toFixed(2)),
          cpuPct: resources.processCpuPct,
          nodeVersion: process.version,
          dockerImage: process.env.DOCKER_IMAGE ?? null,
        },
        host: resources.host,
      },
      resourceHistory: resources.history,
      sockets: {
        ops: this.safeOpsStats(),
        publicFeed: this.safePublicStats(),
      },
      queues: redisAndQueues.queues,
      sync: {
        pendingOutboxCount: syncOutboxPending,
      },
      integrations,
      dataHealth: {
        staleOpenShifts,
        staleUnpaidTables,
        unverifiedTransfers,
      },
      errorsSummary: {
        open: openErrorsCount,
        critical: criticalErrorsCount,
        acknowledged: acknowledgedErrorsCount,
        resolved: resolvedErrorsCount,
      },
      trend: Array.from(trendMap.values()),
    };
  }

  async listErrors(userId: string, query: ListSystemErrorsQueryDto) {
    await this.superAdminService.verifySuperAdminAccess(userId);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.SystemErrorEventWhereInput = {};

    if (query.status) where.status = query.status;
    if (query.severity) where.severity = query.severity;
    if (query.source) where.source = query.source;
    if (query.tenantId) where.tenantId = query.tenantId;

    if (query.from || query.to) {
      where.lastSeenAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(query.to) } : {}),
      };
    }

    if (query.search?.trim()) {
      const term = query.search.trim();
      where.OR = [
        { message: { contains: term, mode: 'insensitive' } },
        { path: { contains: term, mode: 'insensitive' } },
        { errorCode: { contains: term, mode: 'insensitive' } },
        { stackTrace: { contains: term, mode: 'insensitive' } },
      ];
    }

    const orderBy: Prisma.SystemErrorEventOrderByWithRelationInput =
      query.sortBy === 'occurrenceCount'
        ? { occurrenceCount: 'desc' }
        : { lastSeenAt: 'desc' };

    const [total, rows] = await Promise.all([
      this.prisma.systemErrorEvent.count({ where }),
      this.prisma.systemErrorEvent.findMany({
        where,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const tenantIds = Array.from(
      new Set(rows.map((r) => r.tenantId).filter(Boolean) as string[]),
    );
    const tenants = tenantIds.length
      ? await this.prisma.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, displayName: true },
        })
      : [];
    const tenantMap = new Map(tenants.map((t) => [t.id, t.displayName]));

    return {
      data: rows.map((row) => ({
        ...row,
        tenantName: row.tenantId ? (tenantMap.get(row.tenantId) ?? null) : null,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getErrorDetail(userId: string, id: string) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    const row = await this.prisma.systemErrorEvent.findUnique({
      where: { id },
    });
    if (!row) {
      throw new NotFoundException('System error event not found.');
    }

    const [tenant, branch, user] = await Promise.all([
      row.tenantId
        ? this.prisma.tenant.findUnique({
            where: { id: row.tenantId },
            select: { id: true, displayName: true },
          })
        : null,
      row.branchId
        ? this.prisma.branch.findUnique({
            where: { id: row.branchId },
            select: { id: true, name: true },
          })
        : null,
      row.userId
        ? this.prisma.appUser.findUnique({
            where: { id: row.userId },
            select: { id: true, displayName: true, email: true, phone: true },
          })
        : null,
    ]);

    return {
      ...row,
      tenantName: tenant?.displayName ?? null,
      branchName: branch?.name ?? null,
      userDisplayName: user?.displayName ?? null,
      userContact: user?.email ?? user?.phone ?? null,
    };
  }

  async updateErrorStatus(userId: string, id: string, status: string) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    const existing = await this.prisma.systemErrorEvent.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('System error event not found.');
    }
    return this.prisma.systemErrorEvent.update({
      where: { id },
      data: {
        status,
        resolvedAt: status === 'RESOLVED' ? new Date() : null,
        resolvedByUserId: status === 'RESOLVED' ? userId : null,
      },
    });
  }

  async bulkResolveErrors(userId: string, dto: BulkResolveSystemErrorsDto) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    const where: Prisma.SystemErrorEventWhereInput = {
      status: { not: 'RESOLVED' },
    };
    if (dto.ids?.length) where.id = { in: dto.ids };
    if (dto.severity) where.severity = dto.severity;
    if (dto.source) where.source = dto.source;

    const result = await this.prisma.systemErrorEvent.updateMany({
      where,
      data: {
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolvedByUserId: userId,
      },
    });

    return { resolvedCount: result.count };
  }

  async listFailedQueueJobs(userId: string) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    if (!isRedisQueueEnabled()) {
      return { enabled: false, jobs: [] };
    }
    const cfg = this.getRedisConnectionConfig();
    const queue = new Queue(ORDER_SLA_QUEUE_NAME, {
      connection: {
        host: cfg.host,
        port: cfg.port,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      },
    });
    try {
      const failed = await queue.getFailed(0, 29);
      return {
        enabled: true,
        jobs: failed.map((job) => ({
          id: job.id ?? '',
          queue: ORDER_SLA_QUEUE_NAME,
          name: job.name,
          failedReason: job.failedReason,
          attemptsMade: job.attemptsMade,
          timestamp: job.timestamp,
          finishedOn: job.finishedOn ?? null,
        })),
      };
    } catch {
      return { enabled: true, jobs: [] };
    } finally {
      await queue.close().catch(() => undefined);
    }
  }

  async retryFailedQueueJobs(userId: string, queueName: string) {
    await this.superAdminService.verifySuperAdminAccess(userId);
    if (!isRedisQueueEnabled() || queueName !== ORDER_SLA_QUEUE_NAME) {
      return { retried: 0 };
    }
    const cfg = this.getRedisConnectionConfig();
    const queue = new Queue(ORDER_SLA_QUEUE_NAME, {
      connection: {
        host: cfg.host,
        port: cfg.port,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      },
    });
    try {
      const failed = await queue.getFailed(0, 50);
      let retried = 0;
      for (const job of failed) {
        await job.retry();
        retried += 1;
      }
      return { retried };
    } finally {
      await queue.close().catch(() => undefined);
    }
  }
}
