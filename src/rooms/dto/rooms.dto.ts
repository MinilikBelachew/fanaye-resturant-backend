import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const STAY_MODES = ['OVERNIGHT', 'DAY_USE'] as const;

export const ROOM_TYPES = [
  'STANDARD',
  'SINGLE',
  'DOUBLE',
  'TWIN',
  'DELUXE',
  'SUITE',
  'FAMILY',
] as const;

export const ROOM_STATUSES = [
  'AVAILABLE',
  'OCCUPIED',
  'CLEANING',
  'OOO',
] as const;

export const PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CARD'] as const;

/** Legacy uppercase keys still accepted; any catalog key (case-insensitive) is allowed. */
export const BANK_PROVIDERS = [
  'CBE',
  'TELEBIRR',
  'DASHEN',
  'AWASH',
  'BOA',
  'CBEBIRR',
  'OTHER',
] as const;

export const PAYMENT_STAGES = [
  'DEPOSIT',
  'CHECK_IN',
  'PARTIAL',
  'CHECK_OUT',
  'REFUND',
] as const;

export const FOLIO_CHARGE_TYPES = [
  'EXTRA',
  'LATE_CHECKOUT',
  'DISCOUNT',
] as const;

export class InlineStayPaymentDto {
  @ApiProperty({ example: 2500 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  @ApiProperty({ enum: PAYMENT_METHODS })
  @IsIn(PAYMENT_METHODS)
  method: (typeof PAYMENT_METHODS)[number];

  @ApiPropertyOptional({ enum: PAYMENT_STAGES })
  @IsOptional()
  @IsIn(PAYMENT_STAGES)
  paymentStage?: (typeof PAYMENT_STAGES)[number];

  @ApiPropertyOptional({
    example: 'CBE',
    description:
      'Payment bank catalog key (e.g. CBE, telebirr, dashen). Case-insensitive.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Matches(/^[A-Za-z][A-Za-z0-9_]*$/)
  bankProvider?: string;

  @ApiPropertyOptional({ example: 'FT24341XYZ' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  referenceNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptImageUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(240)
  note?: string;
}

export class CreateHotelRoomDto {
  @ApiProperty({ example: '305' })
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  roomNumber: string;

  @ApiPropertyOptional({ enum: ROOM_TYPES, default: 'STANDARD' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  roomType?: string;

  @ApiPropertyOptional({ example: '3' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  floor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  wing?: string;

  @ApiPropertyOptional({ example: 2500 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  pricePerNight?: number;

  @ApiPropertyOptional({ example: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  dayUseRate?: number;

  @ApiPropertyOptional({ example: 300 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  hourlyRate?: number;

  @ApiPropertyOptional({ example: 350 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  breakfastRatePerNight?: number;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxGuests?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  defaultWaiterMembershipId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class UpdateHotelRoomDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  roomNumber?: string;

  @ApiPropertyOptional({ enum: ROOM_TYPES })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  roomType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  floor?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  wing?: string | null;

  @ApiPropertyOptional({ example: 2500 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  pricePerNight?: number;

  @ApiPropertyOptional({ example: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  dayUseRate?: number;

  @ApiPropertyOptional({ example: 300 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  hourlyRate?: number;

  @ApiPropertyOptional({ example: 350 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  breakfastRatePerNight?: number;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxGuests?: number;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string | null;

  @ApiPropertyOptional({ enum: ROOM_STATUSES })
  @IsOptional()
  @IsIn(ROOM_STATUSES)
  status?: (typeof ROOM_STATUSES)[number];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  defaultWaiterMembershipId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class CheckInRoomStayDto {
  @ApiProperty()
  @IsUUID()
  hotelRoomId: string;

  @ApiProperty({ example: 'Abebe Kebede' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  guestName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  guestPhone?: string;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  adults?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  kids?: number;

  @ApiPropertyOptional({ enum: STAY_MODES, default: 'OVERNIGHT' })
  @IsOptional()
  @IsIn(STAY_MODES)
  stayMode?: (typeof STAY_MODES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hourlyBilling?: boolean;

  @ApiPropertyOptional({
    description: 'Optional check-in time for day-use stays',
  })
  @IsOptional()
  @IsString()
  plannedCheckInAt?: string;

  @ApiPropertyOptional({ enum: ['NONE', 'BREAKFAST'], default: 'NONE' })
  @IsOptional()
  @IsIn(['NONE', 'BREAKFAST'])
  mealPlan?: 'NONE' | 'BREAKFAST';

  @ApiProperty({
    description: 'ISO date or datetime for planned checkout',
    example: '2026-10-20',
  })
  @IsString()
  plannedCheckOutAt: string;

  @ApiPropertyOptional({ description: 'URL of uploaded guest ID image' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  guestIdImageUrl?: string;

  @ApiPropertyOptional({ description: 'Optional override for nightly rate' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ratePerNight?: number;

  @ApiPropertyOptional({
    description: 'Optional override for breakfast rate per night',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  breakfastRatePerNight?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(400)
  notes?: string;

  @ApiPropertyOptional({ type: InlineStayPaymentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => InlineStayPaymentDto)
  initialPayment?: InlineStayPaymentDto;
}

export class CreateReservationDto {
  @ApiProperty()
  @IsUUID()
  hotelRoomId: string;

  @ApiProperty({ example: 'Abebe Kebede' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  guestName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  guestPhone?: string;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  adults?: number;

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  kids?: number;

  @ApiPropertyOptional({ enum: STAY_MODES, default: 'OVERNIGHT' })
  @IsOptional()
  @IsIn(STAY_MODES)
  stayMode?: (typeof STAY_MODES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hourlyBilling?: boolean;

  @ApiPropertyOptional({ enum: ['NONE', 'BREAKFAST'], default: 'NONE' })
  @IsOptional()
  @IsIn(['NONE', 'BREAKFAST'])
  mealPlan?: 'NONE' | 'BREAKFAST';

  @ApiProperty({
    description: 'ISO date or datetime for planned arrival',
    example: '2026-12-15',
  })
  @IsString()
  plannedCheckInAt: string;

  @ApiProperty({
    description: 'ISO date or datetime for planned checkout',
    example: '2026-12-18',
  })
  @IsString()
  plannedCheckOutAt: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  guestIdImageUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ratePerNight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  breakfastRatePerNight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(400)
  notes?: string;

  @ApiPropertyOptional({ type: InlineStayPaymentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => InlineStayPaymentDto)
  depositPayment?: InlineStayPaymentDto;
}

export class UpdateRoomStayDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  hotelRoomId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  guestName?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  guestPhone?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  adults?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  kids?: number;

  @ApiPropertyOptional({ enum: STAY_MODES })
  @IsOptional()
  @IsIn(STAY_MODES)
  stayMode?: (typeof STAY_MODES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hourlyBilling?: boolean;

  @ApiPropertyOptional({ enum: ['NONE', 'BREAKFAST'] })
  @IsOptional()
  @IsIn(['NONE', 'BREAKFAST'])
  mealPlan?: 'NONE' | 'BREAKFAST';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  plannedCheckInAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  plannedCheckOutAt?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  guestIdImageUrl?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ratePerNight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  breakfastRatePerNight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  notes?: string | null;
}

export class CheckInReservationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  guestIdImageUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  plannedCheckOutAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(400)
  notes?: string;

  @ApiPropertyOptional({ type: InlineStayPaymentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => InlineStayPaymentDto)
  initialPayment?: InlineStayPaymentDto;
}

export class CancelStayDto {
  @ApiPropertyOptional({ enum: ['CANCELLED', 'NO_SHOW'], default: 'CANCELLED' })
  @IsOptional()
  @IsIn(['CANCELLED', 'NO_SHOW'])
  status?: 'CANCELLED' | 'NO_SHOW';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class CheckOutStayDto {
  @ApiPropertyOptional({ type: InlineStayPaymentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => InlineStayPaymentDto)
  finalPayment?: InlineStayPaymentDto;

  @ApiPropertyOptional({
    description: 'If true, marks room AVAILABLE directly instead of CLEANING',
  })
  @IsOptional()
  @IsBoolean()
  markCleanImmediately?: boolean;

  @ApiPropertyOptional({
    description: 'Owner/Manager only: allow checkout with remaining balance > 0',
  })
  @IsOptional()
  @IsBoolean()
  allowUnpaidOverride?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  overrideReason?: string;
}

export class AddFolioChargeDto {
  @ApiPropertyOptional({ enum: FOLIO_CHARGE_TYPES, default: 'EXTRA' })
  @IsOptional()
  @IsIn(FOLIO_CHARGE_TYPES)
  chargeType?: (typeof FOLIO_CHARGE_TYPES)[number];

  @ApiProperty({ example: 'Laundry service' })
  @IsString()
  @MinLength(1)
  @MaxLength(240)
  description: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  quantity?: number;

  @ApiProperty({ example: 250 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  unitAmount: number;
}

export class VoidFolioItemDto {
  @ApiProperty({ example: 'Duplicate entry' })
  @IsString()
  @MinLength(2)
  @MaxLength(240)
  reason: string;
}

export class RecordStayPaymentDto extends InlineStayPaymentDto {}

export class CreateRoomCashHandoverDto {
  @ApiProperty({ example: 15000 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class OpenRoomSessionDto {
  @ApiProperty()
  @IsUUID()
  roomStayId: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  guestCount?: number;
}

export class UpsertRoomFloorCoverageDto {
  @ApiProperty({ example: '3' })
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  floor: string;

  @ApiProperty()
  @IsUUID()
  waiterMembershipId: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  shiftDefinitionId?: string | null;
}

export class UpdateRoomServiceSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  roomServiceEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  breakfastEntitlementEnabled?: boolean;

  @ApiPropertyOptional({ example: '07:00' })
  @IsOptional()
  @IsString()
  @MaxLength(5)
  breakfastValidFromLocal?: string;

  @ApiPropertyOptional({ example: '10:30' })
  @IsOptional()
  @IsString()
  @MaxLength(5)
  breakfastValidToLocal?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  breakfastMenuItemId?: string | null;
}

export class RedeemBreakfastDto {
  @ApiProperty()
  @IsUUID()
  roomStayId: string;

  @ApiPropertyOptional({ description: 'Defaults to 1' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quantity?: number;
}

export class ForceCloseRoomSessionDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({ example: 'Abandoned at daily close' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;
}
