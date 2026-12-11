import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class DispatcherUnpaidBillDto {
  @ApiProperty()
  @Expose()
  billId: string;

  @ApiProperty()
  @Expose()
  billNumber: string;

  @ApiProperty()
  @Expose()
  status: string;

  @ApiProperty()
  @Expose()
  totalAmount: string;

  @ApiProperty()
  @Expose()
  amountPaid: string;

  @ApiPropertyOptional()
  @Expose()
  businessDate?: Date;

  @ApiProperty()
  @Expose()
  generatedAt: Date;

  @ApiProperty()
  @Expose()
  outsideOrderId: string;

  @ApiProperty()
  @Expose()
  customerName: string;

  @ApiPropertyOptional()
  @Expose()
  customerPhone: string | null;

  @ApiProperty()
  @Expose()
  callStatus: string;

  @ApiProperty()
  @Expose()
  callClosed: boolean;
}

export class DispatcherUnpaidBillsResponseDto {
  @ApiProperty({ type: [DispatcherUnpaidBillDto] })
  @Expose()
  data: DispatcherUnpaidBillDto[];
}
