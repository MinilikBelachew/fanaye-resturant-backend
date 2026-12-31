import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { ServerOptions } from 'socket.io';
import { isRedisQueueEnabled } from '../orders/queues/order-sla.constants';

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;

  constructor(appOrHttpServer: INestApplicationContext) {
    super(appOrHttpServer);
  }

  async connectToRedis(): Promise<void> {
    if (!isRedisQueueEnabled()) {
      this.logger.log(
        'Redis disabled; Socket.IO will use the default in-memory adapter.',
      );
      return;
    }

    const host = process.env.REDIS_HOST || 'localhost';
    const port = Number(process.env.REDIS_PORT) || 6379;
    const password = process.env.REDIS_PASSWORD || undefined;

    const options = {
      host,
      port,
      password,
      maxRetriesPerRequest: null as null,
      enableReadyCheck: false,
      retryStrategy: (times: number) => Math.min(times * 2000, 30_000),
    };

    try {
      this.pubClient = new Redis(options);
      this.subClient = this.pubClient.duplicate();

      this.pubClient.on('error', (err) => {
        this.logger.warn(`Socket.IO Redis pub error: ${err.message}`);
      });
      this.subClient.on('error', (err) => {
        this.logger.warn(`Socket.IO Redis sub error: ${err.message}`);
      });

      await Promise.all([this.pubClient.ping(), this.subClient.ping()]);
      this.adapterConstructor = createAdapter(this.pubClient, this.subClient);
      this.logger.log(
        `Socket.IO Redis adapter connected (${host}:${port}).`,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to connect Socket.IO Redis adapter; falling back to in-memory adapter: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await this.close();
    }
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, {
      ...options,
      transports: ['websocket'],
    });
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }

  async close(): Promise<void> {
    const clients = [this.pubClient, this.subClient].filter(
      (c): c is Redis => c !== null,
    );
    this.pubClient = null;
    this.subClient = null;
    this.adapterConstructor = null;
    await Promise.allSettled(clients.map((c) => c.quit()));
  }
}

