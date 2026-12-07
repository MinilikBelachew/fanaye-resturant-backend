import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class StationDirectOrderLineDto {
  @ApiProperty()
  @IsUUID()
  menuItemId: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  modifierOptionIds?: string[];

  @ApiPropertyOptional({ maxLength: 300 })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  specialInstruction?: string;
}

export class CreateStationDirectOrderDto {
  @ApiPropertyOptional({
    description: 'Attach to an existing open bar counter tab at this station',
  })
  @IsOptional()
  @IsUUID()
  outsideOrderId?: string;

  @ApiPropertyOptional({ example: 'Bar Stool 2' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerLabel?: string;

  @ApiPropertyOptional({ example: 'Dawit' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerName?: string;

  @ApiPropertyOptional({
    description:
      'Optional on-shift waiter membership ID to hand off billing & collection to that waiter',
  })
  @IsOptional()
  @IsUUID()
  assignedWaiterMembershipId?: string;

  @ApiPropertyOptional({
    example: false,
    description:
      'When true, tickets enter station prep queue (QUEUED); otherwise marked SERVED for immediate counter pickup.',
  })
  @IsOptional()
  @IsBoolean()
  sendToPrepQueue?: boolean;

  @ApiProperty({ type: [StationDirectOrderLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => StationDirectOrderLineDto)
  items: StationDirectOrderLineDto[];
}

export class AssignStationDirectWaiterDto {
  @ApiProperty({
    description: 'On-shift waiter membership ID to hand off billing & payment to',
  })
  @IsUUID()
  waiterMembershipId: string;
}
