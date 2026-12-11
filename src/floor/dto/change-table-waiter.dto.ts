import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class ChangeTableWaiterDto {
  @ApiProperty({ example: 'uuid-of-target-waiter-membership' })
  @IsUUID()
  waiterMembershipId: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiPropertyOptional({ example: 'Guest asked for another server' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
