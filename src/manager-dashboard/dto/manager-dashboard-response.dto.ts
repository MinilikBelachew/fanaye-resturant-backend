import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ManagerKpiDto {
  @ApiProperty({ example: 'ETB 48.2k' })
  dailyRevenueFormatted: string;

  @ApiProperty({ example: 48200 })
  dailyRevenueValue: number;

  @ApiProperty({ example: '+23%' })
  dailyRevenueTrend: string;

  @ApiProperty({ example: 'vs yesterday' })
  dailyRevenueTrendLabel: string;

  @ApiProperty({ example: '7.4 min' })
  avgPrepTimeFormatted: string;

  @ApiProperty({ example: 7.4 })
  avgPrepTimeMinutes: number;

  @ApiProperty({ example: '-12%' })
  avgPrepTimeTrend: string;

  @ApiProperty({ example: 'faster vs yesterday' })
  avgPrepTimeTrendLabel: string;

  @ApiProperty({ example: '8 / 14' })
  activeTablesFormatted: string;

  @ApiProperty({ example: 8 })
  activeTablesCount: number;

  @ApiProperty({ example: 14 })
  totalTablesCount: number;

  @ApiProperty({ example: '57%' })
  floorCapacityPercentage: string;

  @ApiProperty({ example: '89.2%' })
  tinaVerifyMixPercentage: string;

  @ApiProperty({ example: 89.2 })
  tinaVerifyMixValue: number;

  @ApiProperty({ example: '+14%' })
  tinaVerifyTrend: string;

  @ApiProperty({ example: 'digital verified' })
  tinaVerifyTrendLabel: string;

  @ApiProperty({ example: 'ETB 36.8k' })
  collectionsFormatted: string;

  @ApiProperty({ example: 36800 })
  collectionsValue: number;

  @ApiProperty({ example: '+12%' })
  collectionsTrend: string;

  @ApiProperty({ example: 'vs collected yesterday' })
  collectionsTrendLabel: string;

  @ApiProperty({ example: '12' })
  stationBacklogFormatted: string;

  @ApiProperty({ example: 12 })
  stationBacklogCount: number;

  @ApiProperty({ example: '3 ready' })
  stationBacklogHint: string;

  @ApiProperty({ example: '2' })
  pendingActionsFormatted: string;

  @ApiProperty({ example: 2 })
  pendingBillRequests: number;

  @ApiProperty({ example: 1 })
  pendingCashDrops: number;

  @ApiProperty({ example: 0 })
  pendingCancellations: number;

  @ApiProperty({ example: 0 })
  pendingOrderChanges: number;

  @ApiProperty({ example: 0 })
  openProductionExceptions: number;

  @ApiProperty({ example: '1 bill · 1 cash drop' })
  pendingActionsHint: string;

  @ApiProperty({ example: 'ETB 48.2k' })
  billedFormatted: string;

  @ApiProperty({ example: 48200 })
  billedValue: number;

  @ApiProperty({ example: 'ETB 4.2k' })
  collectionGapFormatted: string;

  @ApiProperty({ example: 4200 })
  collectionGapValue: number;

  @ApiProperty({ example: 'ETB 1.2k' })
  avgCheckFormatted: string;

  @ApiProperty({ example: 1200 })
  avgCheckValue: number;

  @ApiProperty({ example: '42' })
  coversFormatted: string;

  @ApiProperty({ example: 42 })
  coversCount: number;

  @ApiProperty({ example: '28' })
  ordersFormatted: string;

  @ApiProperty({ example: 28 })
  ordersCount: number;

  @ApiProperty({ example: '3' })
  cancelledItemsFormatted: string;

  @ApiProperty({ example: 3 })
  cancelledItemsCount: number;
}

export class RevenueVsCollectionsPointDto {
  @ApiProperty({ example: 'Mon' })
  period: string;

  @ApiProperty({ example: 41200 })
  grossSales: number;

  @ApiProperty({ example: 39900 })
  netRevenue: number;

  @ApiProperty({ example: 36800 })
  collections: number;
}

export class PaymentChannelBreakdownItemDto {
  @ApiProperty({ example: 'telebirr' })
  id: string;

  @ApiProperty({ example: 'Telebirr' })
  name: string;

  @ApiProperty({ example: 38 })
  sharePercentage: number;

  @ApiProperty({ example: 'ETB 18.8k' })
  amountFormatted: string;

  @ApiProperty({ example: 18800 })
  amountValue: number;

  @ApiProperty({ example: '#e85d04' })
  color: string;
}

export class PrepDurationBucketDto {
  @ApiProperty({ example: '< 5m' })
  bucket: string;

  @ApiProperty({ example: 68 })
  tickets: number;

  @ApiProperty({ example: 'Instant & Drinks' })
  label: string;
}

export class StationPrepPointDto {
  @ApiProperty({ example: 'Kitchen' })
  station: string;

  @ApiProperty({ example: 11.2 })
  avgMinutes: number;

  @ApiProperty({ example: 45 })
  tickets: number;
}

export class WeeklyCashMovementPointDto {
  @ApiProperty({ example: 'Mon' })
  day: string;

  @ApiProperty({ example: 6.2 })
  digitalInflow: number;

  @ApiProperty({ example: 4.8 })
  cashDrop: number;
}

export class PaymentMixPointDto {
  @ApiProperty({ example: 'Mon' })
  period: string;

  @ApiProperty({ example: 18200 })
  cash: number;

  @ApiProperty({ example: 24600 })
  digital: number;
}

export class TopSellingDishDto {
  @ApiProperty({ example: 'Special Kitfo' })
  name: string;

  @ApiProperty({ example: 'Kitchen' })
  category: string;

  @ApiProperty({ example: 18400 })
  revenue: number;

  @ApiProperty({ example: 68 })
  orders: number;

  @ApiProperty({ example: 92 })
  percent: number;

  @ApiProperty({ example: '/images/dishes/kitfo.jpg', required: false })
  image?: string;
}

export class HourlySalesPointDto {
  @ApiProperty({ example: '11:00' })
  hour: string;

  @ApiProperty({ example: 4200 })
  billed: number;

  @ApiProperty({ example: 3800 })
  collected: number;
}

export class StationThroughputPointDto {
  @ApiProperty({ example: 'Kitchen' })
  station: string;

  @ApiProperty({ example: 4 })
  queued: number;

  @ApiProperty({ example: 6 })
  inPrep: number;

  @ApiProperty({ example: 3 })
  ready: number;

  @ApiProperty({ example: 28 })
  served: number;

  @ApiProperty({ example: 1 })
  cancelled: number;
}

export class OrderVolumePointDto {
  @ApiProperty({ example: 'Mon' })
  period: string;

  @ApiProperty({ example: 34 })
  orders: number;

  @ApiProperty({ example: 52 })
  covers: number;

  @ApiProperty({ example: 1450 })
  avgCheck: number;
}

export class WaiterPerformancePointDto {
  @ApiProperty({ example: 'Karim Tesfaye' })
  name: string;

  @ApiProperty({ example: 18 })
  covers: number;

  @ApiProperty({ example: 12 })
  tables: number;

  @ApiProperty({ example: 14200 })
  revenue: number;

  @ApiProperty({ example: 'ETB 14.2k' })
  revenueFormatted: string;

  @ApiProperty({ example: 1183 })
  avgCheck: number;
}

export class LatePrepItemDetailDto {
  @ApiProperty({ example: 'b5f2c733-40a2-4a84-9122-c28b57bebbd1' })
  orderItemId: string;

  @ApiProperty({ example: 'shiro' })
  itemName: string;

  @ApiProperty({ example: 1 })
  quantity: number;

  @ApiProperty({ example: 'Table 1' })
  tableDisplayName: string;

  @ApiProperty({ example: 'Kitchen Station' })
  stationName: string;

  @ApiProperty({ example: 'Tiger Reeves' })
  waiterName: string;

  @ApiProperty({ example: 4 })
  elapsedMinutes: number;

  @ApiProperty({ example: 1 })
  targetMinutes: number;

  @ApiProperty({ example: 3 })
  overdueMinutes: number;

  @ApiPropertyOptional({ example: 'Spicy' })
  specialInstruction?: string | null;

  @ApiPropertyOptional({ example: 'Extra bread' })
  modifiersSummary?: string | null;

  @ApiProperty({ example: 'QUEUED' })
  state: string;

  @ApiProperty({ example: '2026-10-13T20:05:00.000Z' })
  queuedAt: string;
}

export class ReadyTooLongItemDetailDto {
  @ApiProperty({ example: 'b5f2c733-40a2-4a84-9122-c28b57bebbd1' })
  orderItemId: string;

  @ApiProperty({ example: 'Doro Wat' })
  itemName: string;

  @ApiProperty({ example: 1 })
  quantity: number;

  @ApiProperty({ example: 'Table 3' })
  tableDisplayName: string;

  @ApiProperty({ example: 'Kitchen' })
  stationName: string;

  @ApiProperty({ example: 'Tiger Reeves' })
  waiterName: string;

  @ApiProperty({ example: 7 })
  readyMinutes: number;

  @ApiProperty({ example: '2026-10-13T20:00:00.000Z' })
  readyAt: string;
}

export class PendingActionItemDetailDto {
  @ApiProperty({ example: 'req-123' })
  id: string;

  @ApiProperty({ example: 'CANCELLATION' })
  kind: string;

  @ApiProperty({ example: 'Void Item Request' })
  title: string;

  @ApiProperty({ example: 'Wrong dish ordered' })
  description: string;

  @ApiPropertyOptional({ example: 'Table 2' })
  tableDisplayName?: string | null;

  @ApiPropertyOptional({ example: 'Tiger Reeves' })
  staffName?: string | null;

  @ApiPropertyOptional({ example: 'ETB 450' })
  amountFormatted?: string | null;

  @ApiProperty({ example: '2026-10-13T20:10:00.000Z' })
  createdAt: string;
}

export class StaffOfflineItemDetailDto {
  @ApiProperty({ example: 'staff-456' })
  staffMembershipId: string;

  @ApiProperty({ example: 'Abebe Bikila' })
  staffName: string;

  @ApiProperty({ example: 'WAITER' })
  role: string;

  @ApiProperty({ example: '08:00 AM' })
  shiftStartFormatted: string;

  @ApiProperty({ example: 45 })
  minutesLate: number;
}

export class LowStockItemDetailDto {
  @ApiProperty({ example: 'ing-789' })
  ingredientId: string;

  @ApiProperty({ example: 'Berbere Spice' })
  ingredientName: string;

  @ApiProperty({ example: 1.5 })
  onHandQty: number;

  @ApiProperty({ example: 5.0 })
  parLevel: number;

  @ApiProperty({ example: 'kg' })
  unit: string;

  @ApiPropertyOptional({ example: false })
  isNegative?: boolean;

  @ApiPropertyOptional({ example: 'Kitchen store' })
  locationName?: string | null;
}

export class PendingStationTransferDetailDto {
  @ApiProperty({ example: 'tr-123' })
  transferId: string;

  @ApiProperty({ example: 'Kitchen store' })
  toLocationName: string;

  @ApiProperty({ example: 'SENT' })
  status: string;

  @ApiProperty({ example: 3 })
  itemCount: number;

  @ApiProperty({ example: '2026-10-13T20:10:00.000Z' })
  sentAt: string;
}

export class UnpaidBillItemDetailDto {
  @ApiProperty({ example: 'bill-321' })
  billId: string;

  @ApiProperty({ example: 'Table 4' })
  tableDisplayName: string;

  @ApiProperty({ example: 'ETB 1,850' })
  totalAmountFormatted: string;

  @ApiProperty({ example: 'ETB 850' })
  unpaidAmountFormatted: string;

  @ApiProperty({ example: '2026-10-13T19:40:00.000Z' })
  billedAt: string;
}

export class StationBacklogTicketDetailDto {
  @ApiProperty({ example: 'item-123' })
  orderItemId: string;

  @ApiProperty({ example: 'Shiro' })
  itemName: string;

  @ApiProperty({ example: 2 })
  quantity: number;

  @ApiProperty({ example: 'Table 4' })
  tableDisplayName: string;

  @ApiProperty({ example: 'Abebe' })
  waiterName: string;

  @ApiProperty({ example: 'QUEUED' })
  state: string;

  @ApiProperty({ example: 18 })
  waitMinutes: number;
}

export class StationBacklogItemDetailDto {
  @ApiProperty({ example: 'Kitchen' })
  stationName: string;

  @ApiProperty({ example: 3 })
  queuedCount: number;

  @ApiProperty({ example: 2 })
  inPrepCount: number;

  @ApiProperty({ example: 14 })
  oldestWaitMinutes: number;

  @ApiPropertyOptional({ type: () => [StationBacklogTicketDetailDto] })
  tickets?: StationBacklogTicketDetailDto[];
}

export class ActNowInsightDto {
  @ApiProperty({ example: 2 })
  readyTooLongCount: number;

  @ApiProperty({ example: '2 tickets ready > 5 min' })
  readyTooLongHint: string;

  @ApiPropertyOptional({ type: () => [ReadyTooLongItemDetailDto] })
  readyTooLongItems?: ReadyTooLongItemDetailDto[];

  @ApiProperty({ example: 3 })
  latePrepCount: number;

  @ApiProperty({ example: '3 tickets past avg prep' })
  latePrepHint: string;

  @ApiPropertyOptional({ type: () => [LatePrepItemDetailDto] })
  latePrepItems?: LatePrepItemDetailDto[];

  @ApiPropertyOptional({ type: () => [PendingActionItemDetailDto] })
  pendingActionItems?: PendingActionItemDetailDto[];

  @ApiProperty({ example: 1 })
  staffOfflineCount: number;

  @ApiProperty({ example: '1 scheduled waiter not clocked in' })
  staffOfflineHint: string;

  @ApiPropertyOptional({ type: () => [StaffOfflineItemDetailDto] })
  staffOfflineItems?: StaffOfflineItemDetailDto[];

  @ApiProperty({ example: 4 })
  lowStockCount: number;

  @ApiProperty({ example: '4 ingredients at/below par' })
  lowStockHint: string;

  @ApiPropertyOptional({ type: () => [LowStockItemDetailDto] })
  lowStockItems?: LowStockItemDetailDto[];

  @ApiPropertyOptional({ example: 1 })
  negativeStockCount?: number;

  @ApiPropertyOptional({ example: 1 })
  pendingStationTransfersCount?: number;

  @ApiPropertyOptional({ example: '1 station transfer awaiting receipt' })
  pendingStationTransfersHint?: string;

  @ApiPropertyOptional({ type: () => [PendingStationTransferDetailDto] })
  pendingStationTransferItems?: PendingStationTransferDetailDto[];

  @ApiProperty({ example: 2 })
  unpaidBillsCount: number;

  @ApiProperty({ example: 1850 })
  unpaidGapValue: number;

  @ApiProperty({ example: 'ETB 1.9k' })
  unpaidGapFormatted: string;

  @ApiProperty({ example: '2 unpaid bills today' })
  unpaidGapHint: string;

  @ApiPropertyOptional({ type: () => [UnpaidBillItemDetailDto] })
  unpaidBillItems?: UnpaidBillItemDetailDto[];

  @ApiPropertyOptional({ type: () => [StationBacklogItemDetailDto] })
  stationBacklogItems?: StationBacklogItemDetailDto[];
}

export class ManagerDashboardDataDto {
  @ApiProperty({ type: () => ManagerKpiDto })
  kpis: ManagerKpiDto;

  @ApiProperty({ type: () => ActNowInsightDto })
  actNow: ActNowInsightDto;

  @ApiProperty({ type: () => [RevenueVsCollectionsPointDto] })
  salesTrend: RevenueVsCollectionsPointDto[];

  @ApiProperty({ type: () => [PaymentChannelBreakdownItemDto] })
  paymentChannels: PaymentChannelBreakdownItemDto[];

  @ApiProperty({ type: () => [PrepDurationBucketDto] })
  prepBuckets: PrepDurationBucketDto[];

  @ApiProperty({ type: () => [StationPrepPointDto] })
  stationPrepAvg: StationPrepPointDto[];

  @ApiProperty({ type: () => [WeeklyCashMovementPointDto] })
  weeklyCashMovement: WeeklyCashMovementPointDto[];

  @ApiProperty({ type: () => [TopSellingDishDto] })
  topDishes: TopSellingDishDto[];

  @ApiProperty({ type: () => [HourlySalesPointDto] })
  hourlySales: HourlySalesPointDto[];

  @ApiProperty({ type: () => [StationThroughputPointDto] })
  stationThroughput: StationThroughputPointDto[];

  @ApiProperty({ type: () => [OrderVolumePointDto] })
  orderVolumeTrend: OrderVolumePointDto[];

  @ApiProperty({ type: () => [PaymentMixPointDto] })
  paymentMixTrend: PaymentMixPointDto[];

  @ApiProperty({ type: () => [WaiterPerformancePointDto] })
  waiterPerformance: WaiterPerformancePointDto[];
  @ApiProperty({ example: '2026-09-08' })
  businessDate: string;

  @ApiProperty({ example: '2026-09-01' })
  fromDate: string;

  @ApiProperty({ example: '2026-09-08' })
  toDate: string;

  @ApiProperty({
    example: 'today',
    enum: ['today', 'week', 'month', 'quarter', 'year', 'custom'],
  })
  period: 'today' | 'week' | 'month' | 'quarter' | 'year' | 'custom';

  @ApiProperty({ example: '2026-09-08' })
  periodLabel: string;

  @ApiProperty({ example: 'Africa/Addis_Ababa' })
  timezone: string;

  @ApiProperty({ example: 'Bole Main Branch' })
  branchName: string;
}

export class ManagerDashboardResponseDto {
  @ApiProperty({ type: () => ManagerDashboardDataDto })
  data: ManagerDashboardDataDto;
}

export class BranchRevenuePointDto {
  @ApiProperty({ example: 'Mar 1' })
  period: string;

  @ApiProperty({ example: 12000 })
  grossSales: number;

  @ApiProperty({ example: 11000 })
  netRevenue: number;

  @ApiProperty({ example: 9800 })
  collections: number;
}

export class BranchRevenueDataDto {
  @ApiProperty({ example: 'Bole Main Branch' })
  branchName: string;

  @ApiProperty({ example: 'month', enum: ['month', 'quarter', 'year'] })
  period: 'month' | 'quarter' | 'year';

  @ApiProperty({ example: 'Last month' })
  periodLabel: string;

  @ApiProperty({ example: '2026-08-01' })
  fromDate: string;

  @ApiProperty({ example: '2026-08-31' })
  toDate: string;

  @ApiProperty({ example: 'ETB 482.1k' })
  revenueFormatted: string;

  @ApiProperty({ example: 482100 })
  revenueValue: number;

  @ApiProperty({ example: 'ETB 410.2k' })
  collectionsFormatted: string;

  @ApiProperty({ example: 410200 })
  collectionsValue: number;

  @ApiProperty({ example: 'ETB 71.9k' })
  billedFormatted: string;

  @ApiProperty({ example: 71900 })
  billedValue: number;

  @ApiProperty({ example: '+12%' })
  revenueTrend: string;

  @ApiProperty({ example: 'vs prior period' })
  revenueTrendLabel: string;

  @ApiProperty({ example: 184 })
  coversCount: number;

  @ApiProperty({ example: '184' })
  coversFormatted: string;

  @ApiProperty({ example: 96 })
  ordersCount: number;

  @ApiProperty({ example: '96' })
  ordersFormatted: string;

  @ApiProperty({ example: 'ETB 5.0k' })
  avgCheckFormatted: string;

  @ApiProperty({ type: () => [BranchRevenuePointDto] })
  series: BranchRevenuePointDto[];
}

export class BranchRevenueResponseDto {
  @ApiProperty({ type: () => BranchRevenueDataDto })
  data: BranchRevenueDataDto;
}
