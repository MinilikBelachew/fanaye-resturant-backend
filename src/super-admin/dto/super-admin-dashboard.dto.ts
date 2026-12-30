import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

function emptyToUndefined({ value }: { value: unknown }) {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}

export class SuperAdminKpisDto {
  @ApiProperty({ example: 3 })
  liveTenantsCount: number;

  @ApiProperty({ example: 4 })
  provisionedTenantsCount: number;

  @ApiProperty({ example: '+25%' })
  tenantGrowthRate: string;

  @ApiProperty({ example: 'ETB 102.4k' })
  networkGmvTodayFormatted: string;

  @ApiProperty({ example: 102400 })
  networkGmvTodayValue: number;

  @ApiProperty({ example: '+12%' })
  networkGmvTrend: string;

  @ApiProperty({ example: 'vs last week' })
  networkGmvTrendLabel: string;

  @ApiProperty({ example: 7 })
  activeBranchesCount: number;

  @ApiProperty({ example: 4 })
  citiesCount: number;

  @ApiProperty({ example: 'Across 4 cities' })
  branchesLocationSummary: string;

  @ApiProperty({ example: '84.6%' })
  digitalSettlementPercentage: string;

  @ApiProperty({ example: 84.6 })
  digitalSettlementValue: number;

  @ApiProperty({ example: '+14%' })
  digitalSettlementTrend: string;

  @ApiProperty({ example: 'ETB 45.0k' })
  platformMrrFormatted: string;

  @ApiProperty({ example: 45000 })
  platformMrrValue: number;

  @ApiProperty({ example: '99.98%' })
  systemUptimePercentage: string;

  @ApiProperty({ example: 128 })
  ordersTodayCount: number;

  @ApiProperty({ example: 46 })
  staffCount: number;
}

export class NetworkGmvTrendPointDto {
  @ApiProperty({ example: 'Jan' })
  period: string;

  @ApiProperty({ example: 102.4 })
  networkGmv: number;

  @ApiProperty({ example: 86.6 })
  digitalVolume: number;

  @ApiProperty({ example: 45.0 })
  subscriptionInflow: number;
}

export class PlatformHealthRadarPointDto {
  @ApiProperty({ example: 'System Uptime' })
  dimension: string;

  @ApiProperty({ example: 99.8 })
  score: number;

  @ApiProperty({ example: 100 })
  benchmark: number;
}

export class OpsHealthDto {
  @ApiProperty()
  dailyCloseCompliancePct: number;

  @ApiProperty()
  branchesClosedToday: number;

  @ApiProperty()
  activeBranches: number;

  @ApiProperty()
  offlineStations: number;

  @ApiProperty()
  totalStations: number;

  @ApiProperty()
  stationAvailabilityPct: number;

  @ApiProperty()
  pendingCashDrops: number;

  @ApiProperty()
  openProductionExceptions: number;

  @ApiProperty()
  unpaidBills: number;

  @ApiProperty()
  openSessions: number;

  @ApiProperty()
  cashVarianceAbsTotal: number;

  @ApiProperty()
  cashVarianceBranches: number;

  @ApiProperty()
  cashHealthPct: number;

  @ApiProperty()
  digitalSettlementPct: number;
}

export class PlanDistributionItemDto {
  @ApiProperty({ example: 'PRO' })
  planCode: string;

  @ApiProperty({ example: 'Pro Tier' })
  name: string;

  @ApiProperty({ example: 2 })
  tenantCount: number;

  @ApiProperty({ example: 50 })
  percentage: number;

  @ApiProperty({ example: '#e85d04' })
  color: string;
}

export class CityDistributionItemDto {
  @ApiProperty({ example: 'Addis Ababa' })
  city: string;

  @ApiProperty({ example: 4 })
  branchCount: number;

  @ApiProperty({ example: 57 })
  percentage: number;
}

export class TenantFleetItemDto {
  @ApiProperty({ example: 'uuid-tenant' })
  id: string;

  @ApiProperty({ example: 'Bole Habesha Lounge' })
  name: string;

  @ApiProperty({ example: 'bole-habesha' })
  slug: string;

  @ApiProperty({ example: 'Pro' })
  plan: string;

  @ApiProperty({ example: 'Addis Ababa' })
  city: string;

  @ApiProperty({ example: 3 })
  branchCount: number;

  @ApiProperty({ example: 48200 })
  gmvTodayValue: number;

  @ApiProperty({ example: 'ETB 48.2k' })
  gmvTodayFormatted: string;

  @ApiProperty({ example: 8 })
  activeTablesCount: number;

  @ApiProperty({ example: 'ACTIVE' })
  status: string;

  @ApiProperty({ example: true })
  active: boolean;
}

export class BranchSalesItemDto {
  @ApiProperty({ example: 'uuid-branch' })
  id: string;

  @ApiProperty({ example: 'Bole' })
  name: string;

  @ApiProperty({ example: 'uuid-tenant' })
  tenantId: string;

  @ApiProperty({ example: "Mama's Kitchen" })
  tenantName: string;

  @ApiProperty({ example: 18200 })
  gmvValue: number;

  @ApiProperty({ example: 'ETB 18.2k' })
  gmvFormatted: string;
}

export class PlatformAuditEventDto {
  @ApiProperty({ example: 'uuid-event' })
  id: string;

  @ApiProperty({ example: 'TENANT_PROVISIONED' })
  action: string;

  @ApiPropertyOptional({ example: 'orders' })
  category?: string;

  @ApiProperty({ example: 'Bole Habesha Lounge' })
  entityName: string;

  @ApiPropertyOptional({ example: 'TENANT' })
  entityType?: string;

  @ApiPropertyOptional({ example: 'uuid-entity' })
  entityId?: string | null;

  @ApiPropertyOptional({ example: 'uuid-tenant' })
  tenantId?: string | null;

  @ApiPropertyOptional({ example: 'Fanaye Restaurant' })
  tenantName?: string;

  @ApiPropertyOptional({ example: 'Hana Tadesse' })
  actorName?: string;

  @ApiPropertyOptional({ example: 'MANAGER' })
  actorRole?: string;

  @ApiProperty({ example: 'New tenant onboarded on Pro Plan' })
  description: string;

  @ApiProperty({ example: '2026-09-08T14:30:00.000Z' })
  occurredAt: string;

  @ApiProperty({ example: 'info' })
  severity: string;

  @ApiPropertyOptional()
  metadataJson?: any;
}

export class DailyNetworkPointDto {
  @ApiProperty({ example: '12/19' })
  period: string;

  @ApiProperty({ example: 48200 })
  gmv: number;

  @ApiProperty({ example: 26100 })
  digital: number;

  @ApiProperty({ example: 18400 })
  cash: number;

  @ApiProperty({ example: 38 })
  orders: number;
}

export class PaymentMixItemDto {
  @ApiProperty({ example: 'TRANSFER' })
  id: string;

  @ApiProperty({ example: 'Digital' })
  name: string;

  @ApiProperty({ example: 26100 })
  amountValue: number;

  @ApiProperty({ example: 58 })
  sharePercentage: number;

  @ApiProperty({ example: '#e85d04' })
  color: string;
}

export class SuperAdminDashboardDataDto {
  @ApiProperty({ type: () => SuperAdminKpisDto })
  kpis: SuperAdminKpisDto;

  @ApiProperty({ type: () => [NetworkGmvTrendPointDto] })
  gmvTrend: NetworkGmvTrendPointDto[];

  @ApiProperty({ type: () => [DailyNetworkPointDto] })
  dailyTrend: DailyNetworkPointDto[];

  @ApiProperty({ type: () => [PaymentMixItemDto] })
  paymentMix: PaymentMixItemDto[];

  @ApiProperty({ example: 'today' })
  paymentMixPeriod: 'today' | 'week' | 'custom';

  @ApiProperty({ type: () => [PlatformHealthRadarPointDto] })
  healthRadar: PlatformHealthRadarPointDto[];

  @ApiProperty({ type: () => OpsHealthDto })
  opsHealth: OpsHealthDto;

  @ApiProperty({ type: () => [PlanDistributionItemDto] })
  planDistribution: PlanDistributionItemDto[];

  @ApiProperty({ type: () => [CityDistributionItemDto] })
  cityDistribution: CityDistributionItemDto[];

  @ApiProperty({ type: () => [TenantFleetItemDto] })
  tenants: TenantFleetItemDto[];

  @ApiProperty({ type: () => [BranchSalesItemDto] })
  branchSales: BranchSalesItemDto[];

  @ApiProperty({ type: () => [PlatformAuditEventDto] })
  recentAuditEvents: PlatformAuditEventDto[];

  @ApiProperty({ example: '2026-09-08' })
  businessDate: string;

  @ApiProperty({ example: 'today' })
  period: 'today' | 'week' | 'custom';

  @ApiProperty({ example: '2026-12-19' })
  fromDate: string;

  @ApiProperty({ example: '2026-12-19' })
  toDate: string;

  @ApiProperty({ example: 'Today' })
  periodLabel: string;

  @ApiProperty({ example: 'hour' })
  chartGranularity: 'hour' | 'day';
}

export class SuperAdminDashboardResponseDto {
  @ApiProperty({ type: () => SuperAdminDashboardDataDto })
  data: SuperAdminDashboardDataDto;
}

export class TenantBranchSummaryDto {
  @ApiProperty({ example: 'branch-uuid' })
  id: string;

  @ApiProperty({ example: 'Main Dining Room & Bar' })
  name: string;

  @ApiProperty({ example: 'MAIN' })
  displayCode: string;

  @ApiProperty({ example: 'ACTIVE' })
  status: string;

  @ApiProperty({ example: 'Africa/Addis_Ababa' })
  timezone: string;

  @ApiProperty({ example: 16 })
  tablesCount: number;

  @ApiProperty({ example: 12 })
  staffCount: number;
}

export class TenantDetailDto {
  @ApiProperty({ example: 'uuid-tenant' })
  id: string;

  @ApiProperty({ example: 'Fanaye Restaurant' })
  name: string;

  @ApiPropertyOptional({ example: 'Fanaye Food & Beverage PLC' })
  legalName?: string;

  @ApiProperty({ example: 'fanaye-restaurant' })
  slug: string;

  @ApiProperty({ example: 'Pro' })
  plan: string;

  @ApiProperty({ example: 'Addis Ababa' })
  city: string;

  @ApiProperty({ example: 'Bole' })
  area: string;

  @ApiProperty({ example: 'Bole Road, next to Edna Mall, Addis Ababa' })
  address: string;

  @ApiProperty({ example: '+251 11 667 2100' })
  phone: string;

  @ApiProperty({ example: 'hello@fanaye.et' })
  email: string;

  @ApiProperty({ example: 'Hiwot Bekele' })
  manager: string;

  @ApiPropertyOptional({ example: 'manager@fanaye.et' })
  managerEmail?: string;

  @ApiPropertyOptional({ example: '+251 91 123 4567' })
  managerPhone?: string;

  @ApiPropertyOptional({ example: 'Almaz Tefera' })
  owner?: string;

  @ApiPropertyOptional({ example: 'owner@fanaye.et' })
  ownerEmail?: string;

  @ApiPropertyOptional({ example: '+251 91 987 6543' })
  ownerPhone?: string;

  @ApiProperty({ example: '10:00 – 23:00' })
  hours: string;

  @ApiProperty({ example: 'Casual dining' })
  concept: string;

  @ApiProperty({ example: 1 })
  branches: number;

  @ApiProperty({ example: 16 })
  tableCount: number;

  @ApiProperty({ example: 24 })
  staffCount: number;

  @ApiProperty({ example: 38720 })
  gmvToday: number;

  @ApiProperty({ example: 'ETB 38.7k' })
  gmvTodayFormatted: string;

  @ApiProperty({ example: 'ACTIVE' })
  status: string;

  @ApiProperty({ example: true })
  active: boolean;

  @ApiProperty({ example: '12 Mar 2026' })
  provisionedAt: string;

  @ApiProperty({ type: () => [TenantBranchSummaryDto] })
  branchesList: TenantBranchSummaryDto[];

  @ApiPropertyOptional({
    type: [String],
    example: ['cbe', 'telebirr', 'dashen', 'awash', 'boa', 'cbebirr', 'other'],
  })
  enabledPaymentBankKeys?: string[];
}

export class ListSuperAdminTenantsQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Transform(emptyToUndefined)
  search?: string;
}

export class TenantListResponseDto {
  @ApiProperty({ type: () => [TenantDetailDto] })
  data: TenantDetailDto[];

  @ApiPropertyOptional()
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export class TenantOptionDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiPropertyOptional()
  city?: string;

  @ApiPropertyOptional()
  status?: string;

  @ApiProperty()
  branchesList: Array<{ id: string; name: string; displayCode?: string }>;
}

export class TenantOptionsResponseDto {
  @ApiProperty({ type: () => [TenantOptionDto] })
  data: TenantOptionDto[];
}

export class TenantDetailResponseDto {
  @ApiProperty({ type: () => TenantDetailDto })
  data: TenantDetailDto;
}

export class DeleteTenantResponseDto {
  @ApiProperty({ example: true })
  ok: boolean;

  @ApiProperty({ example: 'uuid-tenant' })
  deletedTenantId: string;
}

export class CustomStationDto {
  @ApiProperty({ example: 'GRILL' })
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  code: string;

  @ApiProperty({ example: 'Grill Station' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;
}

export class CreateTenantDto {
  @ApiProperty({ example: 'Abyssinia Grill & Lounge' })
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  name: string;

  @ApiPropertyOptional({ example: 'Abyssinia Hospitality PLC' })
  @IsOptional()
  @IsString()
  @MaxLength(180)
  legalName?: string;

  @ApiPropertyOptional({ example: 'Casual Dining' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  concept?: string;

  @ApiPropertyOptional({ example: 'PRO' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  planCode?: string;

  @ApiProperty({ example: 'Addis Ababa' })
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  city: string;

  @ApiProperty({ example: 'Bole' })
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  area: string;

  @ApiProperty({ example: 'Bole Road, Next to Edna Mall' })
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  address: string;

  @ApiProperty({ example: '+251 91 123 4567' })
  @IsString()
  @MinLength(7)
  @MaxLength(32)
  phone: string;

  @ApiProperty({ example: 'hello@abyssinia.et' })
  @IsEmail()
  @MaxLength(255)
  email: string;

  @ApiProperty({ example: 'Sara Bekele' })
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  ownerName: string;

  @ApiPropertyOptional({ example: 'owner@abyssinia.et' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  ownerEmail?: string;

  @ApiPropertyOptional({ example: '+251 91 987 6543' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  ownerPhone?: string;

  @ApiPropertyOptional({ example: 'Password123!' })
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  ownerPassword?: string;

  @ApiProperty({ example: 'Dawit Haile' })
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  managerName: string;

  @ApiPropertyOptional({ example: '+251 91 123 4567' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  managerPhone?: string;

  @ApiPropertyOptional({ example: 'manager@abyssinia.et' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  managerEmail?: string;

  @ApiPropertyOptional({ example: 'Password123!' })
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  managerPassword?: string;

  @ApiProperty({ example: 'Bole Flagship' })
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  branchName: string;

  @ApiPropertyOptional({ example: 'BOLE-1' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  branchCode?: string;

  @ApiPropertyOptional({
    enum: ['RESTAURANT', 'BAKERY'],
    default: 'RESTAURANT',
  })
  @IsOptional()
  @IsIn(['RESTAURANT', 'BAKERY'])
  serviceMode?: string;

  @ApiPropertyOptional({ example: '08:00 – 23:00' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  hours?: string;

  @ApiPropertyOptional({ example: 16 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  tableCount?: number;

  @ApiPropertyOptional({
    example: ['KITCHEN', 'BARISTA', 'CAKES', 'SOFT_DRINKS'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  activeStations?: string[];

  @ApiPropertyOptional({
    example: [{ code: 'GRILL', name: 'Grill Station' }],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomStationDto)
  customStations?: CustomStationDto[];

  @ApiPropertyOptional({
    example: ['cbe', 'telebirr', 'dashen', 'awash', 'boa', 'cbebirr', 'other'],
    type: [String],
    description: 'Payment bank keys from the platform catalog enabled for this tenant.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  enabledPaymentBankKeys?: string[];
}

export class UpdateTenantDto {
  @ApiPropertyOptional({ example: 'Abyssinia Grill & Lounge' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  name?: string;

  @ApiPropertyOptional({ example: 'Abyssinia Hospitality PLC' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(180)
  legalName?: string;

  @ApiPropertyOptional({ example: 'Casual Dining' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  concept?: string;

  @ApiPropertyOptional({ example: 'PRO' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  planCode?: string;

  @ApiPropertyOptional({ example: 'Addis Ababa' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  city?: string;

  @ApiPropertyOptional({ example: 'Bole' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  area?: string;

  @ApiPropertyOptional({ example: 'Bole Road, Next to Edna Mall' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  address?: string;

  @ApiPropertyOptional({ example: '+251 91 123 4567' })
  @IsOptional()
  @IsString()
  @MinLength(7)
  @MaxLength(32)
  phone?: string;

  @ApiPropertyOptional({ example: 'hello@abyssinia.et' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;

  @ApiPropertyOptional({ example: 'Dawit Haile' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  managerName?: string;

  @ApiPropertyOptional({ example: '+251 91 123 4567' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  managerPhone?: string;

  @ApiPropertyOptional({ example: 'manager@abyssinia.et' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  managerEmail?: string;

  @ApiPropertyOptional({
    example: 'Password123!',
    description: 'Leave empty to keep the current manager password.',
  })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  managerPassword?: string;

  @ApiPropertyOptional({
    example: false,
    description: 'If true, deactivates and removes the manager assignment.',
  })
  @IsOptional()
  @IsBoolean()
  removeManager?: boolean;

  @ApiPropertyOptional({ example: 'Almaz Tefera' })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  ownerName?: string;

  @ApiPropertyOptional({ example: '+251 91 123 4567' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  ownerPhone?: string;

  @ApiPropertyOptional({ example: 'owner@abyssinia.et' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  ownerEmail?: string;

  @ApiPropertyOptional({
    example: 'Password123!',
    description: 'Leave empty to keep the current owner password.',
  })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  ownerPassword?: string;

  @ApiPropertyOptional({
    example: false,
    description: 'If true, deactivates and removes the owner assignment.',
  })
  @IsOptional()
  @IsBoolean()
  removeOwner?: boolean;

  @ApiPropertyOptional({ example: 'Bole Flagship' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  branchName?: string;

  @ApiPropertyOptional({ example: 'BOLE-1' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(40)
  branchCode?: string;

  @ApiPropertyOptional({ example: '08:00 – 23:00' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  hours?: string;

  @ApiPropertyOptional({
    example: ['cbe', 'telebirr', 'other'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  enabledPaymentBankKeys?: string[];
}

export class PaginationMetaDto {
  @ApiProperty({ example: 1 })
  page: number;

  @ApiProperty({ example: 25 })
  limit: number;

  @ApiProperty({ example: 120 })
  total: number;

  @ApiProperty({ example: 5 })
  totalPages: number;
}

export class PlatformAuditSummaryDto {
  @ApiProperty({ example: 120 })
  totalToday: number;

  @ApiProperty({ example: 24 })
  securityToday: number;

  @ApiProperty({ example: 78 })
  operationsToday: number;

  @ApiProperty({ example: 18 })
  systemToday: number;
}

export class PlatformAuditListResponseDto {
  @ApiProperty({ type: () => [PlatformAuditEventDto] })
  data: PlatformAuditEventDto[];

  @ApiPropertyOptional({ type: () => PaginationMetaDto })
  meta?: PaginationMetaDto;

  @ApiPropertyOptional({ type: () => PlatformAuditSummaryDto })
  summary?: PlatformAuditSummaryDto;
}

export class ListPlatformAuditQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ example: 'TENANT_PROVISIONED' })
  @IsOptional()
  @IsString()
  action?: string;

  @ApiPropertyOptional({ example: 'uuid-tenant' })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({ example: 'orders' })
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional({ example: 'Fanaye' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ example: '2026-09-17T00:00:00.000Z' })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-09-17T23:59:59.999Z' })
  @IsOptional()
  @IsString()
  endDate?: string;
}

export class LiveOpsOrderItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  itemName: string;

  @ApiProperty()
  quantity: number;

  @ApiProperty()
  unitPrice: number;

  @ApiProperty()
  stationName: string;

  @ApiProperty()
  state: string;

  @ApiProperty()
  elapsedMinutes: number;

  @ApiProperty()
  isDelayed: boolean;

  @ApiProperty({ type: [String] })
  modifiers: string[];

  @ApiPropertyOptional({ nullable: true })
  specialInstruction?: string | null;
}

export class LiveOpsOrderDto {
  @ApiProperty()
  orderId: string;

  @ApiProperty()
  confirmedAt: string;

  @ApiProperty()
  elapsedMinutes: number;

  @ApiProperty()
  delayed: boolean;

  @ApiProperty()
  sourceType: 'DINE_IN' | 'CALL_PICKUP' | 'ROOM' | 'OUTSIDE';

  @ApiProperty()
  sourceLabel: string;

  @ApiProperty()
  waiterName: string;

  @ApiPropertyOptional({ nullable: true })
  billNumber?: string | null;

  @ApiProperty()
  billStatus: string;

  @ApiProperty()
  billTotal: number;

  @ApiProperty()
  amountPaid: number;

  @ApiProperty({ type: () => [LiveOpsOrderItemDto] })
  items: LiveOpsOrderItemDto[];
}

export class LiveOpsBranchKdsDto {
  @ApiProperty({ example: 2 })
  queued: number;

  @ApiProperty({ example: 5 })
  preparing: number;

  @ApiProperty({ example: 3 })
  ready: number;

  @ApiProperty({ example: 1 })
  delayed: number;
}

export class LiveOpsBranchDto {
  @ApiProperty()
  branchId: string;

  @ApiProperty()
  branchName: string;

  @ApiProperty()
  branchCode: string;

  @ApiProperty()
  tenantId: string;

  @ApiProperty()
  tenantName: string;

  @ApiProperty()
  currencyCode: string;

  @ApiProperty()
  status: string;

  @ApiProperty({ example: 4 })
  openSessions: number;

  @ApiProperty({ example: 2 })
  openOrders: number;

  @ApiProperty({ example: 1 })
  unpaidBills: number;

  @ApiProperty({ example: 1850 })
  unpaidAmount: number;

  @ApiProperty({ example: 16 })
  tableCount: number;

  @ApiProperty({ example: 4 })
  clockedInStaff: number;

  @ApiProperty({ type: () => LiveOpsBranchKdsDto })
  kds: LiveOpsBranchKdsDto;

  @ApiProperty({ type: () => [LiveOpsOrderDto] })
  activeOrders: LiveOpsOrderDto[];
}

export class LiveOpsSummaryDto {
  @ApiProperty({ example: 12 })
  openSessions: number;

  @ApiProperty({ example: 8 })
  openOrders: number;

  @ApiProperty({ example: 3 })
  unpaidBills: number;

  @ApiProperty({ example: 6420 })
  unpaidBillsAmount: number;

  @ApiProperty({ example: 5 })
  activeBranches: number;

  @ApiProperty({ example: 4 })
  liveTenants: number;

  @ApiProperty({ example: 9 })
  activeStaffClockedIn: number;

  @ApiProperty({ example: 7 })
  preparingItems: number;

  @ApiProperty({ example: 4 })
  readyItems: number;

  @ApiProperty({ example: 1 })
  delayedItems: number;

  @ApiProperty({ example: 'ETB' })
  currencyCode: string;
}

export class LiveOpsResponseDto {
  @ApiProperty({ type: () => LiveOpsSummaryDto })
  summary: LiveOpsSummaryDto;

  @ApiProperty({ type: () => [LiveOpsBranchDto] })
  branches: LiveOpsBranchDto[];

  @ApiPropertyOptional()
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export class ListPlatformStaffQueryDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description: 'Search term for name, email, phone, tenant',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Filter by tenant UUID' })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({ description: 'Filter by branch UUID' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Filter by role code (e.g. WAITER, CASHIER, MANAGER)',
  })
  @IsOptional()
  @IsString()
  role?: string;

  @ApiPropertyOptional({
    description: 'Filter by account status (e.g. ACTIVE, SUSPENDED)',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({ example: 'displayName' })
  @IsOptional()
  @IsString()
  sortBy?: string;

  @ApiPropertyOptional({ example: 'asc', enum: ['asc', 'desc'] })
  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}

export class PlatformStaffMemberDto {
  @ApiProperty()
  membershipId: string;

  @ApiProperty()
  userId: string;

  @ApiProperty()
  displayName: string;

  @ApiPropertyOptional()
  email?: string;

  @ApiPropertyOptional()
  phone?: string;

  @ApiProperty()
  tenantId: string;

  @ApiProperty()
  tenantName: string;

  @ApiPropertyOptional()
  tenantSlug?: string;

  @ApiPropertyOptional({
    type: 'array',
    description: 'Active branch assignments for this staff member',
  })
  branches?: Array<{ id: string; name: string }>;

  @ApiProperty({ type: [String], example: ['WAITER'] })
  roles: string[];

  @ApiProperty({ example: 'ACTIVE' })
  accountStatus: string;

  @ApiProperty({ example: 'ACTIVE' })
  membershipStatus: string;

  @ApiPropertyOptional({ example: '2026-09-09T06:00:00.000Z' })
  lastLoginAt?: string | null;

  @ApiProperty({ example: true })
  hasPassword: boolean;

  @ApiProperty({ example: true })
  hasPin: boolean;

  @ApiPropertyOptional()
  photoUrl?: string | null;
}

export class PlatformStaffListResponseDto {
  @ApiProperty({ type: () => [PlatformStaffMemberDto] })
  data: PlatformStaffMemberDto[];

  @ApiPropertyOptional({ type: () => PaginationMetaDto })
  meta?: PaginationMetaDto;
}

export class CreatePlatformStaffDto {
  @ApiProperty({ description: 'Tenant UUID where the user will be registered' })
  @IsUUID()
  tenantId: string;

  @ApiProperty({ example: 'Karim Tesfaye' })
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name: string;

  @ApiProperty({
    example: 'waiter',
    description:
      'Role identifier (owner, manager, cashier, waiter, kitchen, barista, cakes, soft_drinks)',
  })
  @IsString()
  role: string;

  @ApiProperty({ example: '1234', description: 'Exactly 4 numeric digit PIN' })
  @IsString()
  @Matches(/^\d{4}$/, {
    message: 'PIN must be exactly 4 numeric digits',
  })
  pin: string;

  @ApiPropertyOptional({ example: 'karim@fanaye.et' })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ example: '+251911223344' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({ description: 'Optional kitchen/barista station code' })
  @IsOptional()
  @IsString()
  stationCode?: string;
}

export class ResetPlatformStaffPinDto {
  @ApiProperty({ example: '1234', description: 'Exactly 4 numeric digit PIN' })
  @IsString()
  @Matches(/^\d{4}$/, {
    message: 'PIN must be exactly 4 numeric digits',
  })
  pin: string;
}

export class SuspendPlatformStaffDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  suspended: boolean;
}

export class ResetPlatformStaffPasswordDto {
  @ApiProperty({ example: 'Password123!' })
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  password: string;
}

export class SubscriptionPlanDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: 'PRO' })
  code: string;

  @ApiProperty({ example: 'Pro' })
  name: string;

  @ApiProperty({ example: 'ACTIVE' })
  status: string;

  @ApiProperty({ example: 3 })
  maxBranches: number;

  @ApiProperty({ example: 2 })
  tenantCount: number;
}

export class SubscriptionPlanListResponseDto {
  @ApiProperty({ type: [SubscriptionPlanDto] })
  data: SubscriptionPlanDto[];
}

export class CreateSubscriptionPlanDto {
  @ApiProperty({ example: 'Growth' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @ApiProperty({ example: 'GROWTH' })
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value.trim().toUpperCase().replace(/\s+/g, '_')
      : value,
  )
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  @Matches(/^[A-Z][A-Z0-9_]*$/, {
    message: 'Plan code must be letters, numbers, or underscores.',
  })
  code: string;

  @ApiProperty({ example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  maxBranches: number;
}

export class UpdateSubscriptionPlanDto {
  @ApiPropertyOptional({ example: 'Pro' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ example: 'PRO' })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value.trim().toUpperCase().replace(/\s+/g, '_')
      : value,
  )
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  @Matches(/^[A-Z][A-Z0-9_]*$/, {
    message: 'Plan code must be letters, numbers, or underscores.',
  })
  code?: string;

  @ApiPropertyOptional({ example: 3 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  maxBranches?: number;
}

export class DeletePlanResponseDto {
  @ApiProperty()
  ok: boolean;

  @ApiProperty()
  deletedPlanId: string;
}

export class RestaurantRoleDto {
  @ApiProperty()
  id: number;

  @ApiProperty({ example: 'MANAGER' })
  code: string;

  @ApiProperty({ example: 'Manager' })
  name: string;

  @ApiProperty()
  isSystem: boolean;

  @ApiProperty({
    description: 'OWNER_ADMIN is full-access and not editable in the matrix.',
  })
  editable: boolean;
}

export class RestaurantRoleListResponseDto {
  @ApiProperty({ type: [RestaurantRoleDto] })
  data: RestaurantRoleDto[];
}

export class PermissionDto {
  @ApiProperty()
  id: number;

  @ApiProperty({ example: 'bill.generate' })
  code: string;

  @ApiProperty({ example: 'BILL' })
  domain: string;

  @ApiPropertyOptional()
  description: string | null;
}

export class PermissionListResponseDto {
  @ApiProperty({ type: [PermissionDto] })
  data: PermissionDto[];
}

export class RolePermissionsResponseDto {
  @ApiProperty()
  roleId: number;

  @ApiProperty({ example: 'MANAGER' })
  roleCode: string;

  @ApiProperty()
  editable: boolean;

  @ApiProperty({ type: [Number], description: 'Granted permission ids' })
  permissionIds: number[];

  @ApiProperty({ type: [String], description: 'Granted permission codes' })
  permissionCodes: string[];
}

export class SetRolePermissionsDto {
  @ApiProperty({ type: [Number], example: [1, 2, 3] })
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  permissionIds: number[];
}

export class ImpersonateSessionDto {
  @ApiPropertyOptional({
    description: 'Specific staff membership ID to impersonate',
  })
  @IsOptional()
  @IsString()
  membershipId?: string;

  @ApiPropertyOptional({
    description: 'Tenant ID when impersonating Owner or Branch Manager',
  })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({
    enum: ['OWNER_ADMIN', 'MANAGER'],
    default: 'MANAGER',
  })
  @IsOptional()
  @IsIn(['OWNER_ADMIN', 'MANAGER'])
  targetRole?: 'OWNER_ADMIN' | 'MANAGER';

  @ApiPropertyOptional({
    description: 'Optional branch ID to scope the impersonated session to',
  })
  @IsOptional()
  @IsString()
  branchId?: string;
}

export class ImpersonateResponseDto {
  @ApiProperty()
  token: string;

  @ApiProperty()
  tokenExpires: number;

  @ApiProperty()
  context: any;
}

export class GetTenantActivityQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  dailyPage?: number;

  @ApiPropertyOptional({ default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  dailyLimit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  dailySearch?: string;

  @ApiPropertyOptional({
    enum: [
      'date',
      'branch',
      'gmv',
      'cashDigital',
      'billsOrders',
      'dropsExpenses',
      'dailyClose',
    ],
  })
  @IsOptional()
  @IsString()
  dailySortBy?: string;

  @ApiPropertyOptional({ enum: ['asc', 'desc'] })
  @IsOptional()
  @IsString()
  dailySortDir?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  tablePage?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  tableLimit?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() tableFilter?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() tableSearch?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branchId?: string;

  @ApiPropertyOptional({ example: '2026-11-10' })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-11-17' })
  @IsOptional()
  @IsString()
  endDate?: string;

  @ApiPropertyOptional({
    enum: ['ALL', 'SALES', 'TABLES', 'CASH', 'INVENTORY', 'SHIFTS', 'AUDIT'],
  })
  @IsOptional()
  @IsString()
  movementType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  movementSearch?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  movementPage?: number;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  movementLimit?: number;
}

export class TenantActivityResponseDto {
  @ApiProperty()
  summary: any;

  @ApiProperty()
  branches: any[];

  @ApiProperty()
  dailyBreakdown: any[];

  @ApiPropertyOptional()
  dailyPagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };

  @ApiProperty()
  activeTables: any[];

  @ApiPropertyOptional()
  tablePagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };

  @ApiProperty()
  movements: any[];

  @ApiPropertyOptional()
  movementPagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export class GetPlatformTransactionsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branchId?: string;

  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-12-11' })
  @IsOptional()
  @IsString()
  endDate?: string;

  @ApiPropertyOptional({
    enum: ['ALL', 'CASH', 'TRANSFER'],
    default: 'ALL',
  })
  @IsOptional()
  @IsString()
  method?: string;

  @ApiPropertyOptional({
    description: 'Bank provider key (e.g. cbe, telebirr) or channel filter',
  })
  @IsOptional()
  @IsString()
  channel?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    description: 'Payment status, e.g. SETTLED, VERIFIED, COLLECTED',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  maxAmount?: number;

  @ApiPropertyOptional({ enum: ['paidAt', 'amount'], default: 'paidAt' })
  @IsOptional()
  @IsString()
  sortBy?: string;

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsString()
  sortDir?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class PlatformTransactionItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  paidAt: string;

  @ApiProperty()
  businessDate: string;

  @ApiProperty()
  tenantId: string;

  @ApiProperty()
  tenantName: string;

  @ApiProperty()
  branchId: string;

  @ApiProperty()
  branchName: string;

  @ApiProperty()
  method: string;

  @ApiPropertyOptional()
  transferChannel?: string | null;

  @ApiPropertyOptional()
  bankProvider?: string | null;

  @ApiProperty()
  amount: number;

  @ApiProperty()
  currencyCode: string;

  @ApiProperty()
  status: string;

  @ApiPropertyOptional()
  billNumber?: string | null;

  @ApiPropertyOptional()
  billId?: string | null;

  @ApiPropertyOptional()
  collectorName?: string | null;

  @ApiPropertyOptional()
  reference?: string | null;
}

export class PlatformTransactionsResponseDto {
  @ApiProperty({ type: () => [PlatformTransactionItemDto] })
  data: PlatformTransactionItemDto[];

  @ApiProperty()
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };

  @ApiProperty()
  summary: {
    totalAmount: number;
    cashAmount: number;
    transferAmount: number;
    count: number;
  };

  @ApiProperty({ type: () => [PaymentMixItemDto] })
  paymentMix: PaymentMixItemDto[];

  @ApiProperty()
  channels: Array<{ key: string; label: string }>;
}

export class DesktopLicenseStatusDto {
  @ApiProperty()
  bound: boolean;

  @ApiProperty()
  suspended: boolean;

  @ApiPropertyOptional()
  suspendedAt?: string;

  @ApiPropertyOptional()
  suspendedReason?: string;

  @ApiPropertyOptional()
  lastSeenAt?: string;

  @ApiPropertyOptional()
  hardwareHashPreview?: string;

  @ApiPropertyOptional()
  deviceLabel?: string;

  @ApiPropertyOptional()
  activatedAt?: string;

  @ApiProperty()
  historyCount: number;
}

export class DesktopLicenseStatusResponseDto {
  @ApiProperty({ type: () => DesktopLicenseStatusDto })
  data: DesktopLicenseStatusDto;
}

export class ResetDesktopLicenseResponseDto {
  @ApiProperty()
  ok: boolean;

  @ApiProperty()
  revokedCount: number;
}

export class SetTenantOfflineAccessDto {
  @ApiProperty()
  @IsBoolean()
  suspended: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ListOfflineAccessQueryDto {
  @ApiPropertyOptional({ enum: ['offline', 'all'] })
  @IsOptional()
  @IsIn(['offline', 'all'])
  scope?: 'offline' | 'all';

  @ApiPropertyOptional({ enum: ['ALL', 'ALLOWED', 'SUSPENDED', 'UNBOUND'] })
  @IsOptional()
  @IsIn(['ALL', 'ALLOWED', 'SUSPENDED', 'UNBOUND'])
  status?: 'ALL' | 'ALLOWED' | 'SUSPENDED' | 'UNBOUND';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Transform(emptyToUndefined)
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class OfflineAccessTenantItemDto {
  @ApiProperty()
  tenantId: string;

  @ApiProperty()
  tenantName: string;

  @ApiProperty()
  slug: string;

  @ApiPropertyOptional()
  city?: string;

  @ApiProperty()
  plan: string;

  @ApiProperty()
  branchCount: number;

  @ApiProperty()
  bound: boolean;

  @ApiProperty()
  suspended: boolean;

  @ApiProperty({ enum: ['ALLOWED', 'SUSPENDED', 'UNBOUND'] })
  accessStatus: 'ALLOWED' | 'SUSPENDED' | 'UNBOUND';

  @ApiPropertyOptional()
  deviceLabel?: string;

  @ApiPropertyOptional()
  hardwareHashPreview?: string;

  @ApiPropertyOptional()
  activatedAt?: string;

  @ApiPropertyOptional()
  lastSeenAt?: string;

  @ApiPropertyOptional()
  suspendedAt?: string;

  @ApiPropertyOptional()
  suspendedReason?: string;

  @ApiProperty()
  historyCount: number;
}

export class OfflineAccessSummaryDto {
  @ApiProperty()
  totalOfflineTenants: number;

  @ApiProperty()
  allowedCount: number;

  @ApiProperty()
  suspendedCount: number;

  @ApiProperty()
  boundDevicesCount: number;
}

export class OfflineAccessListResponseDto {
  @ApiProperty({ type: () => OfflineAccessSummaryDto })
  summary: OfflineAccessSummaryDto;

  @ApiProperty({ type: () => [OfflineAccessTenantItemDto] })
  data: OfflineAccessTenantItemDto[];

  @ApiPropertyOptional()
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export class GetLiveOpsQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  onlyLive?: string;
}


