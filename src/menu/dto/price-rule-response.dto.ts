import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type {
  TimedAdjustmentKind,
  TimedRuleStatus,
  TimedScheduleKind,
  TimedScopeKind,
} from '../../orders/timed-pricing.util';

export class MenuPriceRuleTargetDto {
  @ApiPropertyOptional({ nullable: true, type: String })
  fixedPrice!: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' })
  menuItemId!: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' })
  menuCategoryId!: string | null;
}

export class MenuPriceRuleDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    enum: ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED'],
  })
  status!: TimedRuleStatus;

  @ApiProperty({ enum: ['RECURRING', 'ONE_OFF'] })
  scheduleKind!: TimedScheduleKind;

  @ApiProperty({ type: [Number], description: 'ISO weekdays 1=Mon..7=Sun' })
  daysOfWeek!: number[];

  @ApiPropertyOptional({ nullable: true, example: '16:00' })
  startLocalTime!: string | null;

  @ApiPropertyOptional({ nullable: true, example: '18:00' })
  endLocalTime!: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  startsAt!: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  endsAt!: string | null;

  @ApiProperty({
    enum: [
      'PERCENT_OFF',
      'PERCENT_ON',
      'AMOUNT_OFF',
      'AMOUNT_ON',
      'FIXED_PRICE',
    ],
  })
  adjustmentKind!: TimedAdjustmentKind;

  @ApiProperty({ example: '20.00' })
  adjustmentValue!: string;

  @ApiProperty({ enum: ['ALL_ITEMS', 'CATEGORIES', 'ITEMS'] })
  scopeKind!: TimedScopeKind;

  @ApiProperty()
  priority!: number;

  @ApiProperty({ type: [MenuPriceRuleTargetDto] })
  targets!: MenuPriceRuleTargetDto[];

  @ApiProperty()
  isActiveNow!: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

export class MenuPriceRuleListResponseDto {
  @ApiProperty({ type: [MenuPriceRuleDto] })
  data!: MenuPriceRuleDto[];
}

export class MenuPriceRuleResponseDto {
  @ApiProperty({ type: MenuPriceRuleDto })
  data!: MenuPriceRuleDto;
}

export class MenuPriceRulePreviewItemDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ example: '200.00' })
  basePrice!: string;

  @ApiProperty({ example: '160.00' })
  adjustedPrice!: string;

  @ApiPropertyOptional({ nullable: true, format: 'uuid' })
  ruleId!: string | null;

  @ApiPropertyOptional({ nullable: true })
  ruleName!: string | null;
}

export class MenuPriceRulePreviewResponseDto {
  @ApiProperty({ format: 'date-time' })
  at!: string;

  @ApiProperty({ example: 'Africa/Addis_Ababa' })
  timeZone!: string;

  @ApiProperty({ type: [MenuPriceRulePreviewItemDto] })
  items!: MenuPriceRulePreviewItemDto[];
}
