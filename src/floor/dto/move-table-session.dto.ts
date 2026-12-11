import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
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
      'Required when the target table already has an open session (merge).',
  })
  @IsOptional()
  @IsBoolean()
  confirmMerge?: boolean;
}
