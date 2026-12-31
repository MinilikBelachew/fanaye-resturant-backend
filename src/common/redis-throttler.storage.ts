import { Logger, OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import Redis from 'ioredis';

const INCREMENT_SCRIPT = `
local totalHits = redis.call("INCR", KEYS[1])
if totalHits == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
local limit = tonumber(ARGV[2])
local blockDuration = tonumber(ARGV[3])
local isBlocked = 0
local timeToBlockExpire = 0
if totalHits > limit then
  if blockDuration > 0 then
    local blockKey = KEYS[1] .. ":blocked"
    if redis.call("EXISTS", blockKey) == 0 then
      redis.call("SET", blockKey, "1", "PX", blockDuration)
    end
    timeToBlockExpire = redis.call("PTTL", blockKey)
    isBlocked = 1
  end
end
return { totalHits, pttl, isBlocked, timeToBlockExpire }
`;

export class RedisThrottlerStorage
  implements ThrottlerStorage, OnModuleDestroy
{
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly redis: Redis | null;
  private readonly memory = new Map<
    string,
    { hits: number; expiresAt: number; blockedUntil: number }
  >();

  constructor(enabled: boolean) {
    if (!enabled) {
      this.redis = null;
      return;
    }
    const host = process.env.REDIS_HOST || 'localhost';
    const port = Number(process.env.REDIS_PORT) || 6379;
    const password = process.env.REDIS_PASSWORD || undefined;

    this.redis = new Redis({
      host,
      port,
      password,
      maxRetriesPerRequest: 1,
      enableReadyCheck: false,
      retryStrategy: (times: number) => Math.min(times * 2000, 30_000),
    });
    this.redis.on('error', (err) => {
      this.logger.warn(`Throttler Redis error: ${err.message}`);
    });
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const namespacedKey = `throttle:${throttlerName}:${key}`;

    if (this.redis && this.redis.status === 'ready') {
      try {
        const res = (await this.redis.eval(
          INCREMENT_SCRIPT,
          1,
          namespacedKey,
          ttl,
          limit,
          blockDuration,
        )) as [number, number, number, number];

        const [totalHits, pttl, isBlocked, timeToBlockExpire] = res;
        return {
          totalHits: Number(totalHits),
          timeToExpire: Math.max(0, Math.ceil(Number(pttl) / 1000)),
          isBlocked: Boolean(isBlocked),
          timeToBlockExpire: Math.max(
            0,
            Math.ceil(Number(timeToBlockExpire) / 1000),
          ),
        };
      } catch (err) {
        this.logger.warn(
          `Throttler Redis fallback to memory: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const now = Date.now();
    let entry = this.memory.get(namespacedKey);
    if (!entry || entry.expiresAt <= now) {
      entry = { hits: 0, expiresAt: now + ttl, blockedUntil: 0 };
      this.memory.set(namespacedKey, entry);
    }
    entry.hits += 1;
    if (entry.hits > limit && blockDuration > 0 && entry.blockedUntil <= now) {
      entry.blockedUntil = now + blockDuration;
    }

    const isBlocked = entry.blockedUntil > now;
    return {
      totalHits: entry.hits,
      timeToExpire: Math.max(0, Math.ceil((entry.expiresAt - now) / 1000)),
      isBlocked,
      timeToBlockExpire: isBlocked
        ? Math.max(0, Math.ceil((entry.blockedUntil - now) / 1000))
        : 0,
    };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => undefined);
    }
  }
}

