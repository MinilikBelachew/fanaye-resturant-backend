import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Min,
} from 'class-validator';

export class MoveTableSessionDto {
  @ApiProperty({ example: 'uuid-of-target-dining-table' })
  @IsUUID()
  targetTableId: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiPropertyOptional({
    description:
      'Required when the target table already has an open session and multi-session new-tab move is not chosen (merge).',
  })
  @IsOptional()
  @IsBoolean()
  confirmMerge?: boolean;

  @ApiPropertyOptional({
    description:
      'When true and multi-session tables are enabled, move onto an occupied table as a separate customer tab.',
  })
  @IsOptional()
  @IsBoolean()
  asNewTab?: boolean;

  @ApiPropertyOptional({
    description:
      'Target open session ID when merging onto a table that has multiple open sessions.',
  })
  @IsOptional()
  @IsUUID()
  targetTableSessionId?: string;

  @ApiPropertyOptional({
    example: '3101',
    description:
      '4-digit PIN of the receiving waiter — required when merging into another waiter’s open table or moving into another waiter’s section.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}$/, {
    message: 'Receiving waiter PIN must be exactly 4 digits.',
  })
  targetWaiterPin?: string;
}
