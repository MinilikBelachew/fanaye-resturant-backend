import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

export class BillLineDto {
  @ApiProperty()
  @Expose()
  billLineId: string;

  @ApiPropertyOptional()
  @Expose()
  orderItemId: string | null;

  @ApiPropertyOptional()
  @Expose()
  orderItemVersion?: number | null;

  @ApiProperty()
  @Expose()
  itemName: string;

  @ApiProperty()
  @Expose()
  quantity: number;

  @ApiProperty()
  @Expose()
  unitPrice: string;

  @ApiProperty()
  @Expose()
  lineTotal: string;

  @ApiProperty()
  @Expose()
  chargeStatus: string;
}

export class BillDto {
  @ApiProperty()
  @Expose()
  billId: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  tableSessionId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  roomSessionId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  outsideOrderId?: string | null;

  @ApiProperty()
  @Expose()
  billNumber: string;

  @ApiPropertyOptional()
  @Expose()
  restaurantName?: string;

  @ApiPropertyOptional()
  @Expose()
  branchName?: string;

  @ApiPropertyOptional()
  @Expose()
  address?: string | null;

  @ApiPropertyOptional()
  @Expose()
  phone?: string | null;

  @ApiPropertyOptional()
  @Expose()
  cashierName?: string | null;

  @ApiPropertyOptional({
    description: 'True when seating was VIP (prices already include VIP %)',
  })
  @Expose()
  isVip?: boolean;

  @ApiProperty()
  @Expose()
  status: string;

  @ApiProperty()
  @Expose()
  currencyCode: string;

  @ApiProperty()
  @Expose()
  subtotal: string;

  @ApiProperty()
  @Expose()
  total: string;

  @ApiProperty()
  @Expose()
  amountPaid: string;

  @ApiPropertyOptional()
  @Expose()
  creditStatus?: string;

  @ApiPropertyOptional()
  @Expose()
  creditCustomerId?: string | null;

  @ApiPropertyOptional()
  @Expose()
  creditCustomerName?: string | null;

  @ApiPropertyOptional()
  @Expose()
  creditCustomerPhone?: string | null;

  @ApiPropertyOptional()
  @Expose()
  creditCustomerTin?: string | null;

  @ApiProperty()
  @Expose()
  generatedAt: Date;

  @ApiPropertyOptional()
  @Expose()
  paidAt: Date | null;

  @ApiProperty()
  @Expose()
  version: number;

  @ApiProperty({ type: () => [BillLineDto] })
  @Expose()
  @Type(() => BillLineDto)
  lines: BillLineDto[];
}

export class BillRequestCreatedDto {
  @ApiProperty()
  @Expose()
  billRequestId: string;

  @ApiProperty()
  @Expose()
  status: string;

  @ApiProperty()
  @Expose()
  requestedAt: Date;

  @ApiPropertyOptional()
  @Expose()
  tableSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  roomSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  outsideOrder?: { status: string; version: number };
}

export class CashierBillRequestDto {
  @ApiProperty()
  @Expose()
  billRequestId: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  tableSessionId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  roomSessionId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  outsideOrderId?: string | null;

  @ApiProperty()
  @Expose()
  tableDisplayName: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  customerName?: string | null;

  @ApiProperty()
  @Expose()
  waiter: { membershipId: string; displayName: string };

  @ApiProperty()
  @Expose()
  requestedAt: Date;

  @ApiProperty()
  @Expose()
  requestAgeSeconds: number;

  @ApiProperty()
  @Expose()
  estimatedAmount: string;

  @ApiProperty()
  @Expose()
  currencyCode: string;

  @ApiPropertyOptional()
  @Expose()
  expectedTableSessionVersion?: number;

  @ApiPropertyOptional()
  @Expose()
  expectedRoomSessionVersion?: number;

  @ApiPropertyOptional()
  @Expose()
  expectedOutsideOrderVersion?: number;

  @ApiProperty({ type: [String] })
  @Expose()
  warnings: string[];
}

export class CashierBillRequestsResponseDto {
  @ApiProperty({ type: () => [CashierBillRequestDto] })
  @Expose()
  @Type(() => CashierBillRequestDto)
  data: CashierBillRequestDto[];
}

export class CashierActiveBillDto extends BillDto {
  @ApiProperty()
  @Expose()
  tableDisplayName: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  customerName?: string | null;

  @ApiProperty()
  @Expose()
  waiterName: string;

  @ApiPropertyOptional()
  @Expose()
  tableSessionVersion?: number;
}

export class CashierActiveBillsResponseDto {
  @ApiProperty({ type: () => [CashierActiveBillDto] })
  @Expose()
  @Type(() => CashierActiveBillDto)
  data: CashierActiveBillDto[];

  @ApiPropertyOptional()
  @Expose()
  meta?: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export class PaymentDto {
  @ApiProperty()
  @Expose()
  paymentId: string;

  @ApiProperty()
  @Expose()
  method: string;

  @ApiProperty()
  @Expose()
  status: string;

  @ApiProperty()
  @Expose()
  amount: string;

  @ApiProperty()
  @Expose()
  currencyCode: string;

  @ApiPropertyOptional()
  @Expose()
  transferChannel: string | null;

  @ApiProperty()
  @Expose()
  collectorMembershipId: string;

  @ApiPropertyOptional()
  @Expose()
  collectedAt: Date | null;

  @ApiPropertyOptional()
  @Expose()
  verifiedAt: Date | null;

  @ApiPropertyOptional()
  @Expose()
  settledAt: Date | null;
}

export class CashPaymentResponseDto {
  @ApiProperty({ type: () => PaymentDto })
  @Expose()
  @Type(() => PaymentDto)
  payment: PaymentDto;

  @ApiProperty()
  @Expose()
  change: string;

  @ApiProperty({
    description: 'Amount still owed on the bill after this payment.',
    example: '200.00',
  })
  @Expose()
  remainingAmount: string;

  @ApiProperty()
  @Expose()
  bill: {
    billId: string;
    status: string;
    amountPaid: string;
    version: number;
  };

  @ApiPropertyOptional()
  @Expose()
  tableSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  roomSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  outsideOrder?: { status: string; version: number };
}

export class TransferPaymentResponseDto {
  @ApiProperty({ type: () => PaymentDto })
  @Expose()
  @Type(() => PaymentDto)
  payment: PaymentDto;

  @ApiPropertyOptional({
    description: 'Verified bank amount above the claimed portion (tip).',
    example: '20.00',
  })
  @Expose()
  tipAmount?: string;

  @ApiPropertyOptional({
    description: 'Amount confirmed by the bank.',
    example: '180.00',
  })
  @Expose()
  verifiedAmount?: string;

  @ApiProperty({
    description: 'Amount still owed on the bill after this payment.',
    example: '200.00',
  })
  @Expose()
  remainingAmount: string;

  @ApiProperty()
  @Expose()
  bill: {
    billId: string;
    status: string;
    amountPaid: string;
    version: number;
  };

  @ApiPropertyOptional()
  @Expose()
  tableSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  roomSession?: { status: string; version: number };

  @ApiPropertyOptional()
  @Expose()
  outsideOrder?: { status: string; version: number };
}

export class VerifyTransferResponseDto {
  @ApiProperty()
  @Expose()
  paymentId: string;

  @ApiProperty()
  @Expose()
  paymentStatus: string;

  @ApiProperty()
  @Expose()
  fanayeDecision: string;

  @ApiProperty()
  @Expose()
  expectedAmount: string;

  @ApiProperty()
  @Expose()
  billStatus: string;

  @ApiProperty()
  @Expose()
  tableSessionStatus: string;
}

export class SessionBillResponseDto {
  @ApiPropertyOptional({ type: () => BillDto })
  @Expose()
  @Type(() => BillDto)
  bill: BillDto | null;

  @ApiPropertyOptional()
  @Expose()
  billRequest: {
    billRequestId: string;
    status: string;
    requestedAt: Date;
  } | null;

  @ApiPropertyOptional()
  @Expose()
  tableSession?: {
    tableSessionId: string;
    status: string;
    version: number;
  };

  @ApiPropertyOptional()
  @Expose()
  roomSession?: {
    roomSessionId: string;
    status: string;
    version: number;
  };

  @ApiPropertyOptional()
  @Expose()
  outsideOrder?: {
    outsideOrderId: string;
    status: string;
    version: number;
  };

  @ApiProperty({ type: () => [PaymentDto] })
  @Expose()
  @Type(() => PaymentDto)
  payments: PaymentDto[];
}

export class PublicReceiptLineDto {
  @ApiProperty()
  @Expose()
  itemName: string;

  @ApiProperty()
  @Expose()
  quantity: number;

  @ApiProperty()
  @Expose()
  unitPrice: string;

  @ApiProperty()
  @Expose()
  lineTotal: string;
}

export class PublicReceiptPaymentDto {
  @ApiProperty()
  @Expose()
  method: string;

  @ApiProperty()
  @Expose()
  amount: string;

  @ApiPropertyOptional()
  @Expose()
  channel: string | null;

  @ApiProperty()
  @Expose()
  status: string;
}

export class PublicReceiptDto {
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
  currencyCode: string;

  @ApiProperty()
  @Expose()
  restaurantName: string;

  @ApiProperty()
  @Expose()
  branchName: string;

  @ApiPropertyOptional()
  @Expose()
  address?: string | null;

  @ApiPropertyOptional()
  @Expose()
  phone?: string | null;

  @ApiPropertyOptional()
  @Expose()
  tableName: string | null;

  @ApiPropertyOptional({
    description: 'True when the seating was VIP (table or place)',
  })
  @Expose()
  isVip?: boolean;

  @ApiProperty()
  @Expose()
  subtotal: string;

  @ApiProperty()
  @Expose()
  total: string;

  @ApiProperty()
  @Expose()
  amountPaid: string;

  @ApiProperty()
  @Expose()
  generatedAt: Date;

  @ApiPropertyOptional()
  @Expose()
  paidAt: Date | null;

  @ApiProperty({ type: () => [PublicReceiptLineDto] })
  @Expose()
  @Type(() => PublicReceiptLineDto)
  lines: PublicReceiptLineDto[];

  @ApiProperty({ type: () => [PublicReceiptPaymentDto] })
  @Expose()
  @Type(() => PublicReceiptPaymentDto)
  payments: PublicReceiptPaymentDto[];
}
