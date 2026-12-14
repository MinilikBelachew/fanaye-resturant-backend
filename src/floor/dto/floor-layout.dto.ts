import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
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
  ValidateIf,
} from 'class-validator';

export class CreateTableLocationDto {
  @ApiProperty({ example: 'Ground Floor' })
  @IsString()
  @MaxLength(80)
  name: string;

  @ApiPropertyOptional({ example: 'GROUND' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  code?: string;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional({
    description: 'When true, every table in this place is VIP',
  })
  @IsOptional()
  @IsBoolean()
  isVip?: boolean;
}

export class UpdateTableLocationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  code?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isVip?: boolean;
}

export class CreateDiningTableDto {
  @ApiProperty()
  @IsUUID()
  locationId: string;

  @ApiProperty({
    example: '17',
    description: 'Short floor code staff use to identify the table',
  })
  @IsString()
  @MaxLength(40)
  displayNumber: string;

  @ApiPropertyOptional({
    example: 'Table 17',
    description: 'Friendly label; defaults to Table {number} when omitted',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  displayName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  assignedWaiterMembershipId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional({
    description: 'Table-level VIP (also VIP if its place is VIP)',
  })
  @IsOptional()
  @IsBoolean()
  isVip?: boolean;
}

export class UpdateDiningTableDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  displayName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  displayNumber?: string;

  @ApiPropertyOptional({
    description: 'Pass null to clear waiter assignment',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  assignedWaiterMembershipId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isVip?: boolean;
}

export class BulkCreateDiningTablesDto {
  @ApiProperty()
  @IsUUID()
  locationId: string;

  @ApiProperty({
    example: 1,
    description: 'First number in the range (inclusive)',
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999)
  startNumber: number;

  @ApiProperty({
    example: 50,
    description: 'How many tables to create',
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  count: number;

  @ApiPropertyOptional({
    example: 'B',
    description: 'Optional prefix before the number (e.g. B → B1, B2)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  prefix?: string;

  @ApiPropertyOptional({
    description: 'Apply VIP to every table in this batch',
  })
  @IsOptional()
  @IsBoolean()
  isVip?: boolean;
}

export class BulkDeleteDiningTablesDto {
  @ApiProperty({
    type: [String],
    description: 'Dining table IDs to delete',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('4', { each: true })
  tableIds: string[];
}
