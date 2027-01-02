import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { AllConfigType } from '../config/config.type';
import { IdentityContextService } from '../identity/identity-context.service';
import { PLATFORM_ROLE_CODE } from '../identity/identity.constants';
import { createCorsOriginCallback } from '../config/cors';
import { JwtPayloadType } from '../auth/strategies/types/jwt-payload.type';
import { OpsNotifyPayload } from './ops-events';
import {
  branchRoom,
  cashierRoom,
  managerRoom,
  staffRoom,
  stationRoom,
  superAdminRoom,
  tenantRoom,
} from './ops-rooms';

type OpsSocketData = {
  displayName?: string | null;
  branchName?: string | null;
  userId: string;
  tenantId: string | null;
  branchId: string | null;
  staffMembershipId: string | null;
  roleCode: string;
  stationId: string | null;
  connectedAt: string;
};

@Injectable()
@WebSocketGateway({
  namespace: '/ops',
  transports: ['websocket'],
  cors: {
    origin: createCorsOriginCallback(),
    credentials: true,
  },
})
export class OpsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(OpsGateway.name);
  private acceptedCount = 0;
  private rejectedCount = 0;
  private disconnectCount = 0;
  private emitCount = 0;
  private lastEventAt: string | null = null;
  private lastEventType: string | null = null;
  private recentEvents: Array<{
    at: string;
    kind: 'connect' | 'disconnect' | 'reject' | 'emit';
    detail: string;
  }> = [];

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly identity: IdentityContextService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const token = this.extractToken(client);
      if (!token) {
        this.recordReject('missing token');
        client.disconnect(true);
        return;
      }

      const secret = this.configService.getOrThrow('auth.secret', {
        infer: true,
      });
      const payload = await this.jwtService.verifyAsync<
        JwtPayloadType & {
          isFloorKiosk?: boolean;
          tenantId?: string;
          branchId?: string;
        }
      >(token, {
        secret,
      });

      if (payload?.isFloorKiosk && payload?.branchId && payload?.tenantId) {
        client.data = {
          userId: 'floor-kiosk',
          tenantId: String(payload.tenantId),
          branchId: String(payload.branchId),
          staffMembershipId: null,
          roleCode: 'FLOOR_KIOSK',
          stationId: null,
          connectedAt: new Date().toISOString(),
        } satisfies OpsSocketData;
        await client.join(tenantRoom(String(payload.tenantId)));
        await client.join(branchRoom(String(payload.branchId)));
        client.emit('ops.connected', {
          ok: true,
          tenantId: payload.tenantId,
          branchId: payload.branchId,
          roleCode: 'FLOOR_KIOSK',
        });
        this.recordConnect(client, 'FLOOR_KIOSK');
        return;
      }

      if (!payload?.id) {
        this.recordReject('invalid token');
        client.disconnect(true);
        return;
      }

      const context = await this.identity.getByUserId(String(payload.id));
      const data: OpsSocketData = {
        userId: context.userId,
        displayName: context.displayName?.trim() || null,
        branchName: context.branchName?.trim() || null,
        tenantId: context.tenantId,
        branchId: context.branchId,
        staffMembershipId: context.staffMembershipId,
        roleCode: context.roleCode,
        stationId: context.stationId,
        connectedAt: new Date().toISOString(),
      };
      client.data = data;

      if (context.tenantId) {
        await client.join(tenantRoom(context.tenantId));
      }
      if (context.branchId) {
        // Managers/cashiers/waiters + station tablets all need live board events.
        await client.join(branchRoom(context.branchId));
      }
      if (context.staffMembershipId) {
        await client.join(staffRoom(context.staffMembershipId));
      }
      if (context.branchId && context.roleCode === 'CASHIER') {
        await client.join(cashierRoom(context.branchId));
      }
      if (
        context.branchId &&
        (context.roleCode === 'MANAGER' || context.roleCode === 'OWNER_ADMIN')
      ) {
        await client.join(managerRoom(context.branchId));
        await client.join(cashierRoom(context.branchId));
      }
      if (context.branchId && context.roleCode === 'FNB_MANAGER') {
        await client.join(managerRoom(context.branchId));
      }
      if (context.stationId) {
        await client.join(stationRoom(context.stationId));
      }
      if (
        context.roleCode === PLATFORM_ROLE_CODE ||
        context.roleCode === 'PLATFORM_ADMIN' ||
        context.roleCode === 'SUPER_ADMIN'
      ) {
        await client.join(superAdminRoom());
      }

      client.emit('ops.connected', {
        ok: true,
        roleCode: context.roleCode,
        branchId: context.branchId,
        stationId: context.stationId,
      });
      this.recordConnect(client, context.roleCode);
    } catch (error) {
      this.logger.warn(
        `Socket auth failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      this.recordReject(
        error instanceof Error ? error.message : 'auth failed',
      );
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const data = client.data as OpsSocketData | undefined;
    this.disconnectCount += 1;
    this.pushRecent(
      'disconnect',
      data?.roleCode
        ? `${data.roleCode}${data.branchId ? ` · ${data.branchId.slice(0, 8)}` : ''}`
        : 'unknown client',
    );
    if (data?.userId) {
      this.logger.debug(`ops disconnect user=${data.userId}`);
    }
  }

  @SubscribeMessage('ops.ping')
  handlePing(@ConnectedSocket() client: Socket, @MessageBody() body?: unknown) {
    client.emit('ops.pong', {
      at: new Date().toISOString(),
      echo: body ?? null,
    });
  }

  dispatch(event: OpsNotifyPayload) {
    const envelope = {
      id: event.notificationId ?? null,
      type: event.type,
      tenantId: event.tenantId,
      branchId: event.branchId,
      severity: event.severity,
      title: event.title,
      body: event.body ?? null,
      relatedEntityType: event.relatedEntityType ?? null,
      relatedEntityId: event.relatedEntityId ?? null,
      payload: event.payload ?? null,
      createdAt: event.createdAt ?? new Date().toISOString(),
      recipientMembershipId: event.recipientMembershipId ?? null,
    };

    const rooms = event.rooms?.length
      ? event.rooms
      : event.recipientMembershipId
        ? [staffRoom(event.recipientMembershipId)]
        : [];

    if (rooms.length === 0) {
      return;
    }

    // A socket can belong to several target rooms. Socket.IO unions them per emit.
    const tenant = tenantRoom(event.tenantId);
    let detailRooms = rooms;
    if (event.type.startsWith('inventory.') && rooms.includes(tenant)) {
      detailRooms = rooms.filter((room) => room !== tenant);
      // Other branches can have related queues, but must fetch details under
      // their own permissions. Never send them a branch's inventory payload.
      this.server.to(tenant).except(detailRooms).emit('ops.inventory.changed');
    }
    if (detailRooms.length) {
      const target = this.server.to(detailRooms);
      target.emit('ops.notification', envelope);
      target.emit(event.type, envelope);
    }
    this.emitCount += 1;
    this.lastEventAt = envelope.createdAt;
    this.lastEventType = event.type;
    this.pushRecent('emit', `${event.type} → ${rooms.length} room${rooms.length === 1 ? '' : 's'}`);
  }

  getStats() {
    const sockets = this.listSockets();
    const roles: Record<string, number> = {};
    const transports: Record<string, number> = {};
    let websocket = 0;
    let polling = 0;
    const clients = sockets.map((socket) => {
      const data = socket.data as OpsSocketData | undefined;
      const role = data?.roleCode || 'UNKNOWN';
      roles[role] = (roles[role] ?? 0) + 1;
      const transport =
        socket.conn?.transport?.name ||
        socket.handshake?.headers?.upgrade ||
        'unknown';
      const transportName = String(transport);
      transports[transportName] = (transports[transportName] ?? 0) + 1;
      if (transportName === 'websocket') websocket += 1;
      if (transportName === 'polling') polling += 1;
      return {
        id: socket.id.slice(0, 8),
        displayName: data?.displayName ?? null,
        branchName: data?.branchName ?? null,
        roleCode: role,
        tenantId: data?.tenantId ?? null,
        branchId: data?.branchId ?? null,
        stationId: data?.stationId ?? null,
        transport: transportName,
        connectedAt: data?.connectedAt ?? null,
      };
    });

    return {
      namespace: '/ops',
      status: this.server ? ('UP' as const) : ('DOWN' as const),
      feed: this.server ? ('UP' as const) : ('DOWN' as const),
      connected: sockets.length,
      rooms: this.countRooms(),
      websocket,
      polling,
      roles,
      transports,
      clients,
      acceptedCount: this.acceptedCount,
      rejectedCount: this.rejectedCount,
      disconnectCount: this.disconnectCount,
      emitCount: this.emitCount,
      lastEventAt: this.lastEventAt,
      lastEventType: this.lastEventType,
      recentEvents: this.recentEvents,
    };
  }

  private listSockets(): Socket[] {
    const ns = this.server as unknown as {
      sockets?: Map<string, Socket>;
    };
    if (ns?.sockets instanceof Map) return [...ns.sockets.values()];
    return [];
  }

  private countRooms(): number {
    const ns = this.server as unknown as {
      adapter?: { rooms?: Map<string, Set<string>> };
    };
    return ns?.adapter?.rooms?.size ?? 0;
  }

  private recordConnect(client: Socket, roleCode: string) {
    this.acceptedCount += 1;
    const transport = client.conn?.transport?.name || 'unknown';
    this.pushRecent('connect', `${roleCode} · ${transport}`);
  }

  private recordReject(reason: string) {
    this.rejectedCount += 1;
    this.pushRecent('reject', reason);
  }

  private pushRecent(
    kind: 'connect' | 'disconnect' | 'reject' | 'emit',
    detail: string,
  ) {
    this.recentEvents.unshift({
      at: new Date().toISOString(),
      kind,
      detail,
    });
    if (this.recentEvents.length > 20) this.recentEvents.length = 20;
  }

  private extractToken(client: Socket): string | null {
    const authToken = (client.handshake.auth as { token?: string } | undefined)
      ?.token;
    if (authToken?.trim()) return authToken.trim();

    const header = client.handshake.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      return header.slice(7).trim();
    }

    const queryToken = client.handshake.query.token;
    if (typeof queryToken === 'string' && queryToken.trim()) {
      return queryToken.trim();
    }

    return null;
  }
}
