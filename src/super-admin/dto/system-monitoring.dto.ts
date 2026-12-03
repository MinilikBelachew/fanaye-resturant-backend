import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const SYSTEM_ERROR_STATUSES = [
  'OPEN',
  'ACKNOWLEDGED',
  'RESOLVED',
] as const;

export const SYSTEM_ERROR_SEVERITIES = ['CRITICAL', 'ERROR', 'WARN'] as const;

export const SYSTEM_ERROR_SOURCES = [
  'BACKEND_API',
  'BULLMQ_WORKER',
  'CRON_SYNC',
  'FRONTEND_UI',
  'INTEGRATION',
] as const;

export class ListSystemErrorsQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ enum: SYSTEM_ERROR_STATUSES })
  @IsOptional()
  @IsIn(SYSTEM_ERROR_STATUSES)
  status?: string;

  @ApiPropertyOptional({ enum: SYSTEM_ERROR_SEVERITIES })
  @IsOptional()
  @IsIn(SYSTEM_ERROR_SEVERITIES)
  severity?: string;

  @ApiPropertyOptional({ enum: SYSTEM_ERROR_SOURCES })
  @IsOptional()
  @IsIn(SYSTEM_ERROR_SOURCES)
  source?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ enum: ['lastSeenAt', 'occurrenceCount'] })
  @IsOptional()
  @IsIn(['lastSeenAt', 'occurrenceCount'])
  sortBy?: 'lastSeenAt' | 'occurrenceCount' = 'lastSeenAt';
}

export class UpdateSystemErrorStatusDto {
  @ApiProperty({ enum: SYSTEM_ERROR_STATUSES })
  @IsIn(SYSTEM_ERROR_STATUSES)
  status!: string;
}

export class BulkResolveSystemErrorsDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ids?: string[];

  @ApiPropertyOptional({ enum: SYSTEM_ERROR_SEVERITIES })
  @IsOptional()
  @IsIn(SYSTEM_ERROR_SEVERITIES)
  severity?: string;

  @ApiPropertyOptional({ enum: SYSTEM_ERROR_SOURCES })
  @IsOptional()
  @IsIn(SYSTEM_ERROR_SOURCES)
  source?: string;
}

export class ReportClientErrorDto {
  @ApiProperty()
  @IsString()
  @MaxLength(2000)
  message!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  stackTrace?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  path?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  errorCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  metadata?: Record<string, unknown>;
}
