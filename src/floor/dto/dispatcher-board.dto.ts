import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class DispatcherCallDto {
  @ApiProperty()
  @Expose()
  outsideOrderId: string;

  @ApiProperty()
  @Expose()
  destinationName: string;

  @ApiProperty()
  @Expose()
  customerName: string;

  @ApiPropertyOptional()
  @Expose()
  customerPhone: string | null;

  @ApiProperty()
  @Expose()
  status: string;

  @ApiProperty({
    description: 'OPEN | QUEUED | IN_KITCHEN | READY_TO_PAY | PAID',
  })
  @Expose()
  boardColumn: string;

  @ApiProperty()
  @Expose()
  openedAt: Date;

  @ApiProperty()
  @Expose()
  version: number;

  @ApiProperty({ description: 'Items waiting at station (QUEUED / CONFIRMED)' })
  @Expose()
  queuedItemCount: number;

  @ApiProperty({ description: 'Items being prepared (ACKNOWLEDGED / IN_PREPARATION)' })
  @Expose()
  cookingItemCount: number;

  @ApiProperty()
  @Expose()
  readyItemCount: number;

  @ApiProperty()
  @Expose()
  hasBill: boolean;

  @ApiProperty()
  @Expose()
  billStatus: string | null;

  @ApiProperty()
  @Expose()
  mine: boolean;
}

export class DispatcherBoardResponseDto {
  @ApiProperty({ type: [DispatcherCallDto] })
  @Expose()
  data: DispatcherCallDto[];
}
