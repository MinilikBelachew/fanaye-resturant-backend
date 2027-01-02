import { Injectable } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { createCorsOriginCallback } from '../config/cors';

@Injectable()
@WebSocketGateway({
  namespace: '/public',
  transports: ['websocket'],
  cors: {
    origin: createCorsOriginCallback(),
    credentials: true,
  },
})
export class PublicFeedGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private connectCount = 0;
  private disconnectCount = 0;
  private broadcastCount = 0;
  private lastEventAt: string | null = null;
  private lastEventType: string | null = null;
  private recentEvents: Array<{
    at: string;
    kind: 'connect' | 'disconnect' | 'emit';
    detail: string;
  }> = [];

  handleConnection(client: Socket) {
    this.connectCount += 1;
    this.pushRecent(
      'connect',
      client.conn?.transport?.name || 'public client',
    );
  }

  handleDisconnect() {
    this.disconnectCount += 1;
    this.pushRecent('disconnect', 'public client');
  }

  broadcast(event: string, payload?: Record<string, unknown>) {
    try {
      this.server?.emit(event, {
        ...(payload ?? {}),
        createdAt: new Date().toISOString(),
      });
      this.broadcastCount += 1;
      this.lastEventAt = new Date().toISOString();
      this.lastEventType = event;
      this.pushRecent('emit', event);
    } catch {
      // Best-effort public broadcast
    }
  }

  getStats() {
    const sockets = this.listSockets();
    let websocket = 0;
    let polling = 0;
    for (const socket of sockets) {
      const transport = socket.conn?.transport?.name;
      if (transport === 'websocket') websocket += 1;
      if (transport === 'polling') polling += 1;
    }
    return {
      namespace: '/public',
      status: this.server ? ('UP' as const) : ('DOWN' as const),
      feed: this.server ? ('UP' as const) : ('DOWN' as const),
      connected: sockets.length,
      websocket,
      polling,
      connectCount: this.connectCount,
      disconnectCount: this.disconnectCount,
      broadcastCount: this.broadcastCount,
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

  private pushRecent(kind: 'connect' | 'disconnect' | 'emit', detail: string) {
    this.recentEvents.unshift({
      at: new Date().toISOString(),
      kind,
      detail,
    });
    if (this.recentEvents.length > 20) this.recentEvents.length = 20;
  }
}

