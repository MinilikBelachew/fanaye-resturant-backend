import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { PrismaService } from '../database/prisma.service';
import { getAppRole } from '../config/runtime-role';

@ApiTags('Health')
@SkipThrottle()
@Controller({
  path: 'health',
  version: '1',
})
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'Service liveness check' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', example: true },
        status: { type: 'string', example: 'up' },
        role: { type: 'string', example: 'all' },
        timestamp: { type: 'string', example: '2026-11-27T12:00:00.000Z' },
      },
    },
  })
  check() {
    return {
      ok: true,
      status: 'up',
      role: getAppRole(),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Service readiness check (verifies PostgreSQL)' })
  async ready() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        ok: true,
        status: 'ready',
        role: getAppRole(),
        database: 'up',
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      throw new ServiceUnavailableException({
        ok: false,
        status: 'degraded',
        role: getAppRole(),
        database: 'down',
        error: error instanceof Error ? error.message : 'Database unreachable',
        timestamp: new Date().toISOString(),
      });
    }
  }
}
