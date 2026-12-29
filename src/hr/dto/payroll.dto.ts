import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class CreatePayrollRunDto {
  @ApiProperty({ example: '2026-10-01' })
  @IsDateString()
  periodStart: string;

  @ApiProperty({ example: '2026-10-31' })
  @IsDateString()
  periodEnd: string;

  @ApiPropertyOptional({ example: 'October 2026' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @ApiPropertyOptional({
    description: 'Owner may scope to a branch; managers use their branch',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

export class UpdatePayrollLineDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  workedDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  regularHours?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  otHours?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  otRate?: number;

  @ApiPropertyOptional({
    description: 'Manual OT ETB override; if omitted, otHours × otRate',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  otAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  tipAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  transportAllowance?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  mealAllowance?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  housingAllowance?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  bonusAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  deductions?: number;

  @ApiPropertyOptional({ enum: ['CASH', 'BANK'] })
  @IsOptional()
  @IsIn(['CASH', 'BANK'])
  payMethod?: 'CASH' | 'BANK';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class MarkPayrollPaidDto {
  @ApiPropertyOptional({
    type: [String],
    description: 'Line ids to mark paid; omit to mark all unpaid lines',
  })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  lineIds?: string[];

  @ApiPropertyOptional({ enum: ['CASH', 'BANK'], default: 'CASH' })
  @IsOptional()
  @IsIn(['CASH', 'BANK'])
  payMethod?: 'CASH' | 'BANK';
}

export class UpdatePayrollSettingsDto {
  @ApiPropertyOptional({
    description: 'Target branch for overrides (owners); omit for session/tenant',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ enum: ['ETHIOPIAN', 'GREGORIAN'] })
  @IsOptional()
  @IsIn(['ETHIOPIAN', 'GREGORIAN'])
  calendarPreference?: 'ETHIOPIAN' | 'GREGORIAN';

  @ApiPropertyOptional({ enum: ['SIMPLE_NET', 'ETHIOPIAN_TAX'] })
  @IsOptional()
  @IsIn(['SIMPLE_NET', 'ETHIOPIAN_TAX'])
  payrollMode?: 'SIMPLE_NET' | 'ETHIOPIAN_TAX';

  @ApiPropertyOptional({
    example: 600,
    description: 'Monthly tax-exempt transport allowance cap in ETB (default 600)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  transportTaxExemptCap?: number;

  @ApiPropertyOptional({
    enum: ['ETHIOPIAN', 'GREGORIAN'],
    nullable: true,
    description: 'Branch calendar override; null inherits tenant preference',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsIn(['ETHIOPIAN', 'GREGORIAN'])
  calendarPreferenceOverride?: 'ETHIOPIAN' | 'GREGORIAN' | null;

  @ApiPropertyOptional({
    enum: ['SIMPLE_NET', 'ETHIOPIAN_TAX'],
    nullable: true,
    description: 'Branch payroll mode override; null inherits tenant mode',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsIn(['SIMPLE_NET', 'ETHIOPIAN_TAX'])
  payrollModeOverride?: 'SIMPLE_NET' | 'ETHIOPIAN_TAX' | null;

  @ApiPropertyOptional({
    description:
      'Auto-create monthly DRAFT payroll runs near period end (tenant setting, owner only)',
  })
  @IsOptional()
  @IsBoolean()
  payrollAutoDraftEnabled?: boolean;

  @ApiPropertyOptional({
    example: 2,
    description:
      'Create draft N days before period end (0 = last day of month, 2 = two days before)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  payrollAutoDraftLeadDays?: number;

  @ApiPropertyOptional({
    enum: ['PER_BRANCH', 'COMPANY_WIDE'],
    description: 'Create separate drafts per active branch or one company-wide run',
  })
  @IsOptional()
  @IsIn(['PER_BRANCH', 'COMPANY_WIDE'])
  payrollAutoDraftScope?: 'PER_BRANCH' | 'COMPANY_WIDE';
}

export class PrepareDuePayrollDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ example: '2026-12-10' })
  @IsOptional()
  @IsDateString()
  periodStart?: string;

  @ApiPropertyOptional({ example: '2027-01-08' })
  @IsOptional()
  @IsDateString()
  periodEnd?: string;

  @ApiPropertyOptional({ example: 'Tahsas 2019' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;
}

export class CreateStaffAdvanceDto {
  @ApiProperty()
  @IsUUID()
  staffMembershipId: string;

  @ApiProperty({ example: 1000 })
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  amount: number;

  @ApiPropertyOptional({ enum: ['CASH', 'BANK'], default: 'CASH' })
  @IsOptional()
  @IsIn(['CASH', 'BANK'])
  payMethod?: 'CASH' | 'BANK';

  @ApiPropertyOptional({ example: '2026-12-15' })
  @IsOptional()
  @IsDateString()
  givenDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class HandlePayrollAbsenceDto {
  @ApiProperty({ enum: ['APPLY', 'EXCUSE'] })
  @IsIn(['APPLY', 'EXCUSE'])
  action: 'APPLY' | 'EXCUSE';

  @ApiPropertyOptional({
    description: 'Override number of absent/unpaid days to deduct',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  days?: number;

  @ApiPropertyOptional({
    description: 'Optional fixed ETB absence deduction override',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  amount?: number;
}

export class TogglePayrollShortageDto {
  @ApiProperty({ enum: ['CASHIER_RECON', 'DAILY_CLOSE_WAITER'] })
  @IsIn(['CASHIER_RECON', 'DAILY_CLOSE_WAITER'])
  sourceType: 'CASHIER_RECON' | 'DAILY_CLOSE_WAITER';

  @ApiProperty()
  @IsUUID()
  sourceId: string;

  @ApiProperty()
  @IsBoolean()
  attach: boolean;
}

export class TogglePayrollAdvanceDto {
  @ApiProperty()
  @IsUUID()
  advanceId: string;

  @ApiProperty()
  @IsBoolean()
  attach: boolean;
}

export class DistributeTipPoolDto {
  @ApiProperty({ example: 5000 })
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  totalPoolAmount: number;

  @ApiProperty({ enum: ['EQUAL', 'DAYS_WORKED', 'HOURS_WORKED'] })
  @IsIn(['EQUAL', 'DAYS_WORKED', 'HOURS_WORKED'])
  splitBy: 'EQUAL' | 'DAYS_WORKED' | 'HOURS_WORKED';

  @ApiPropertyOptional({
    type: [String],
    description: 'Unpaid line IDs to include; omit for all unpaid lines',
  })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  lineIds?: string[];

  @ApiPropertyOptional({ enum: ['REPLACE', 'ADD'], default: 'ADD' })
  @IsOptional()
  @IsIn(['REPLACE', 'ADD'])
  mode?: 'REPLACE' | 'ADD';
}
