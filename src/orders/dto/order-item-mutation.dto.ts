import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export type OrderAdjustmentDisposition = 'NOT_COOKED' | 'COOKED_WASTE';

export class CancelOrderItemDto {
  @ApiProperty({ example: 'Customer changed mind' })
  @IsString()
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiPropertyOptional({ enum: ['NOT_COOKED', 'COOKED_WASTE'] })
  @IsOptional()
  @IsIn(['NOT_COOKED', 'COOKED_WASTE'])
  disposition?: OrderAdjustmentDisposition;
}

export class RequestedChangeDto {
  @ApiPropertyOptional({
    description: 'Swap to a different menu item (e.g. pizza → burger)',
  })
  @IsOptional()
  @IsUUID()
  menuItemId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  specialInstruction?: string | null;

  @ApiPropertyOptional({
    description: 'Reduce order quantity (e.g. 2 → 1) while keeping item active',
    example: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  newQuantity?: number;
}

export class CreateChangeRequestDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @ApiProperty({ type: RequestedChangeDto })
  @IsObject()
  @ValidateNested()
  @Type(() => RequestedChangeDto)
  requestedChange: RequestedChangeDto;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiPropertyOptional({
    enum: ['NONE', 'REFUND_EXCESS', 'VOID_AND_REOPEN'],
    description:
      'Optional Manager/Owner settlement mode when adjusting a paid/closed bill or reducing below amountPaid.',
  })
  @IsOptional()
  @IsIn(['NONE', 'REFUND_EXCESS', 'VOID_AND_REOPEN'])
  settlementAction?: 'NONE' | 'REFUND_EXCESS' | 'VOID_AND_REOPEN';

  @ApiPropertyOptional({
    enum: ['CASH', 'TRANSFER'],
    description: 'Preferred payment channel to refund first if multiple payments exist.',
  })
  @IsOptional()
  @IsIn(['CASH', 'TRANSFER'])
  refundMethod?: 'CASH' | 'TRANSFER';
}

export class AdjustOrderItemQuantityDto {
  @ApiProperty({
    description: 'Target quantity after adjustment (0 cancels remaining item)',
    example: 1,
  })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  newQuantity: number;

  @ApiProperty({ enum: ['NOT_COOKED', 'COOKED_WASTE'] })
  @IsIn(['NOT_COOKED', 'COOKED_WASTE'])
  disposition: OrderAdjustmentDisposition;

  @ApiProperty({ example: 'Waiter keyed 2 instead of 1' })
  @IsString()
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiPropertyOptional({
    enum: ['NONE', 'REFUND_EXCESS', 'VOID_AND_REOPEN'],
    description:
      'Optional Manager/Owner settlement mode when adjusting a paid/closed bill or reducing below amountPaid.',
  })
  @IsOptional()
  @IsIn(['NONE', 'REFUND_EXCESS', 'VOID_AND_REOPEN'])
  settlementAction?: 'NONE' | 'REFUND_EXCESS' | 'VOID_AND_REOPEN';

  @ApiPropertyOptional({
    enum: ['CASH', 'TRANSFER'],
    description: 'Preferred payment channel to refund first if multiple payments exist.',
  })
  @IsOptional()
  @IsIn(['CASH', 'TRANSFER'])
  refundMethod?: 'CASH' | 'TRANSFER';
}

export class DecideCancellationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  decisionReason?: string;

  @ApiPropertyOptional({
    enum: ['NOT_COOKED', 'COOKED_WASTE'],
    description:
      'NOT_COOKED reverses inventory & shrinks bill subtotal; COOKED_WASTE logs waste and keeps inventory depleted.',
  })
  @IsOptional()
  @IsIn(['NOT_COOKED', 'COOKED_WASTE'])
  disposition?: OrderAdjustmentDisposition;

  @ApiProperty({ example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedOrderItemVersion: number;
}

export class DecideChangeDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  decisionReason?: string;

  @ApiPropertyOptional({
    enum: ['NOT_COOKED', 'COOKED_WASTE'],
    description:
      'For quantity reductions: NOT_COOKED returns unused stock; COOKED_WASTE logs kitchen waste while billing less.',
  })
  @IsOptional()
  @IsIn(['NOT_COOKED', 'COOKED_WASTE'])
  disposition?: OrderAdjustmentDisposition;

  @ApiProperty({ example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedOrderItemVersion: number;
}
