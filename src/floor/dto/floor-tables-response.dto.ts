import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class FloorLocationDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty()
  @Expose()
  code: string;

  @ApiProperty()
  @Expose()
  name: string;

  @ApiProperty()
  @Expose()
  sortOrder: number;

  @ApiProperty()
  @Expose()
  isVip: boolean;
}

export class FloorTableDto {
  @ApiProperty()
  @Expose()
  tableId: string;

  @ApiProperty()
  @Expose()
  displayName: string;

  @ApiPropertyOptional()
  @Expose()
  displayNumber: string | null;

  @ApiProperty()
  @Expose()
  locationId: string;

  @ApiProperty()
  @Expose()
  locationName: string;

  @ApiProperty()
  @Expose()
  locationCode: string;

  @ApiProperty()
  @Expose()
  tableStatus: string;

  @ApiPropertyOptional()
  @Expose()
  tableSessionId: string | null;

  @ApiPropertyOptional()
  @Expose()
  sessionStatus: string | null;

  @ApiPropertyOptional()
  @Expose()
  customerName?: string | null;

  @ApiPropertyOptional()
  @Expose()
  visitStartedAt: Date | null;

  @ApiPropertyOptional()
  @Expose()
  guestCount: number | null;

  @ApiPropertyOptional()
  @Expose()
  primaryWaiterMembershipId: string | null;

  @ApiPropertyOptional()
  @Expose()
  waiterName: string | null;

  @ApiPropertyOptional()
  @Expose()
  assignedWaiterMembershipId: string | null;

  @ApiPropertyOptional()
  @Expose()
  assignedWaiterName: string | null;

  @ApiProperty()
  @Expose()
  mine: boolean;

  @ApiProperty()
  @Expose()
  readyItemCount: number;

  @ApiProperty()
  @Expose()
  cookingItemCount: number;

  @ApiProperty()
  @Expose()
  delayedItemCount: number;

  @ApiProperty({ description: 'Table-level VIP flag' })
  @Expose()
  isVip: boolean;

  @ApiProperty({ description: 'True when table or place is VIP' })
  @Expose()
  effectiveVip: boolean;

  @ApiProperty()
  @Expose()
  version: number;

  @ApiPropertyOptional({ description: 'Total open customer tabs on this table' })
  @Expose()
  openSessionCount?: number;

  @ApiPropertyOptional({ type: () => [FloorTableSessionSummaryDto] })
  @Expose()
  sessions?: FloorTableSessionSummaryDto[];
}

export class FloorTableSessionSummaryDto {
  @ApiProperty()
  @Expose()
  tableSessionId: string;

  @ApiProperty()
  @Expose()
  sessionStatus: string;

  @ApiPropertyOptional()
  @Expose()
  customerName: string | null;

  @ApiPropertyOptional()
  @Expose()
  guestCount: number | null;

  @ApiProperty()
  @Expose()
  openedAt: Date;

  @ApiProperty()
  @Expose()
  primaryWaiterMembershipId: string;

  @ApiProperty()
  @Expose()
  waiterName: string;

  @ApiProperty()
  @Expose()
  mine: boolean;

  @ApiProperty()
  @Expose()
  readyItemCount: number;

  @ApiProperty()
  @Expose()
  cookingItemCount: number;

  @ApiProperty()
  @Expose()
  delayedItemCount: number;

  @ApiProperty()
  @Expose()
  itemCount: number;

  @ApiProperty()
  @Expose()
  version: number;
}

export class FloorTablesResponseDto {
  @ApiPropertyOptional()
  @Expose()
  allowMultipleSessionsPerTable?: boolean;

  @ApiProperty({ type: () => [FloorLocationDto] })
  @Expose()
  locations: FloorLocationDto[];

  @ApiProperty({ type: () => [FloorTableDto] })
  @Expose()
  data: FloorTableDto[];
}
