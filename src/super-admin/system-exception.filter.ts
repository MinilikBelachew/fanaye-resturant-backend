import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { SystemMonitoringService } from './system-monitoring.service';

@Catch()
export class SystemExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(SystemExceptionFilter.name);

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly monitoring: SystemMonitoringService,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<{
      method?: string;
      url?: string;
      originalUrl?: string;
      user?: { id?: string; tenantId?: string; branchId?: string };
      headers?: Record<string, string | string[] | undefined>;
    }>();
    const response = ctx.getResponse();

    const isHttp = exception instanceof HttpException;
    const statusCode = isHttp
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const responseBody = isHttp
      ? exception.getResponse()
      : {
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          message: 'Internal server error',
        };

    // Capture all 5xx / unhandled errors into SystemErrorEvent
    if (statusCode >= 500 || !isHttp) {
      const errObj = this.normalizeExceptionError(exception);

      const extractedCode =
        typeof responseBody === 'object' &&
        responseBody !== null &&
        'code' in responseBody
          ? String((responseBody as { code?: unknown }).code)
          : ((exception as { code?: string })?.code ?? errObj.name);

      const path = request?.originalUrl || request?.url || '';
      const isRedisDown =
        errObj.message.includes('ECONNREFUSED') &&
        errObj.message.includes('6382');

      if (!isRedisDown) {
        this.logger.error(
          `[${statusCode}] ${request?.method ?? 'REQ'} ${path}: ${errObj.message}`,
          errObj.stack,
        );
      }

      void this.monitoring.recordError({
        severity: statusCode >= 500 ? 'CRITICAL' : 'ERROR',
        source: 'BACKEND_API',
        statusCode,
        method: request?.method ?? null,
        path,
        errorCode: extractedCode,
        message: errObj.message,
        stackTrace: errObj.stack ?? null,
        userId: request?.user?.id ?? null,
        tenantId: request?.user?.tenantId ?? null,
        branchId: request?.user?.branchId ?? null,
        metadata: {
          userAgent: request?.headers?.['user-agent'] ?? null,
        },
      });
    }

    httpAdapter.reply(response, responseBody, statusCode);
  }

  private normalizeExceptionError(exception: unknown): Error {
    if (exception instanceof Error) return exception;
    if (typeof exception === 'string' && exception.trim()) {
      return new Error(exception);
    }
    if (typeof exception === 'object' && exception !== null) {
      const record = exception as {
        message?: unknown;
        stack?: unknown;
        name?: unknown;
      };
      let message = '';
      if (typeof record.message === 'string' && record.message.trim()) {
        message = record.message.trim();
      } else {
        try {
          message = JSON.stringify(exception);
        } catch {
          message = 'Non-serializable unhandled exception object';
        }
      }
      const err = new Error(message || 'Unknown unhandled exception');
      if (typeof record.name === 'string' && record.name.trim()) {
        err.name = record.name.trim();
      }
      if (typeof record.stack === 'string' && record.stack.trim()) {
        err.stack = record.stack;
      }
      return err;
    }
    return new Error(`Unhandled exception (${typeof exception})`);
  }
}
