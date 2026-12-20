import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

const SCHEDULE_KINDS = ['RECURRING', 'ONE_OFF'] as const;
const ADJUSTMENT_KINDS = [
  'PERCENT_OFF',
  'PERCENT_ON',
  'AMOUNT_OFF',
  'AMOUNT_ON',
  'FIXED_PRICE',
] as const;
const SCOPE_KINDS = ['ALL_ITEMS', 'CATEGORIES', 'ITEMS'] as const;
const STATUSES = ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED'] as const;

export class CreateMenuPriceRuleDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(140)
  name!: string;

  @ApiProperty({ enum: SCHEDULE_KINDS })
  @IsIn(SCHEDULE_KINDS)
  scheduleKind!: (typeof SCHEDULE_KINDS)[number];

  @ApiPropertyOptional({
    type: [Number],
    description: 'ISO weekdays 1=Mon..7=Sun',
  })
  @ValidateIf((o) => o.scheduleKind === 'RECURRING')
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional({ description: 'HH:mm local' })
  @ValidateIf((o) => o.scheduleKind === 'RECURRING')
  @IsString()
  startLocalTime?: string;

  @ApiPropertyOptional({ description: 'HH:mm local' })
  @ValidateIf((o) => o.scheduleKind === 'RECURRING')
  @IsString()
  endLocalTime?: string;

  @ApiPropertyOptional({ description: 'ISO timestamptz' })
  @ValidateIf((o) => o.scheduleKind === 'ONE_OFF')
  @IsString()
  startsAt?: string;

  @ApiPropertyOptional({ description: 'ISO timestamptz' })
  @ValidateIf((o) => o.scheduleKind === 'ONE_OFF')
  @IsString()
  endsAt?: string;

  @ApiProperty({ enum: ADJUSTMENT_KINDS })
  @IsIn(ADJUSTMENT_KINDS)
  adjustmentKind!: (typeof ADJUSTMENT_KINDS)[number];

  @ApiProperty()
  @IsNumber()
  @Min(0)
  adjustmentValue!: number;

  @ApiProperty({ enum: SCOPE_KINDS })
  @IsIn(SCOPE_KINDS)
  scopeKind!: (typeof SCOPE_KINDS)[number];

  @ApiPropertyOptional({ type: [String] })
  @ValidateIf((o) => o.scopeKind === 'ITEMS')
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('4', { each: true })
  menuItemIds?: string[];

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  @IsOptional()
  @IsObject()
  itemPrices?: Record<string, number>;

  @ApiPropertyOptional({ type: [String] })
  @ValidateIf((o) => o.scopeKind === 'CATEGORIES')
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('4', { each: true })
  menuCategoryIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  priority?: number;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];
}

export class UpdateMenuPriceRuleDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(140)
  name?: string;

  @ApiPropertyOptional({ enum: SCHEDULE_KINDS })
  @IsOptional()
  @IsIn(SCHEDULE_KINDS)
  scheduleKind?: (typeof SCHEDULE_KINDS)[number];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  startLocalTime?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  endLocalTime?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  endsAt?: string | null;

  @ApiPropertyOptional({ enum: ADJUSTMENT_KINDS })
  @IsOptional()
  @IsIn(ADJUSTMENT_KINDS)
  adjustmentKind?: (typeof ADJUSTMENT_KINDS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  adjustmentValue?: number;

  @ApiPropertyOptional({ enum: SCOPE_KINDS })
  @IsOptional()
  @IsIn(SCOPE_KINDS)
  scopeKind?: (typeof SCOPE_KINDS)[number];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  menuItemIds?: string[];

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  @IsOptional()
  @IsObject()
  itemPrices?: Record<string, number>;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  menuCategoryIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  priority?: number;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];
}
