import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

export class ChangeTableWaiterDto {
  @ApiProperty({ example: 'uuid-of-target-waiter-membership' })
  @IsUUID()
  waiterMembershipId: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({
    example: '3101',
    description: '4-digit PIN of the waiter receiving the table',
  })
  @IsString()
  @Matches(/^\d{4}$/, {
    message: 'Receiving waiter PIN must be exactly 4 digits.',
  })
  targetWaiterPin: string;

  @ApiPropertyOptional({ example: 'Guest asked for another server' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
