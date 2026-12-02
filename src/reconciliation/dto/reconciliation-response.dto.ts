import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ReconciliationPreviewDto {
  @ApiProperty()
  cashierFinancialSessionId: string;

  @ApiProperty()
  openingFloat: string;

  @ApiProperty()
  cashDropsReceived: string;

  @ApiProperty()
  otherInflows: string;

  @ApiProperty()
  otherOutflows: string;

  @ApiProperty()
  expectedCash: string;

  @ApiProperty()
  currencyCode: string;

  @ApiPropertyOptional()
  existingReconciliationId?: string | null;

  @ApiPropertyOptional()
  existingStatus?: string | null;

  @ApiPropertyOptional()
  existingCountedCash?: string | null;

  @ApiPropertyOptional()
  existingVariance?: string | null;

  @ApiPropertyOptional()
  existingExpectedCash?: string | null;

  @ApiPropertyOptional()
  sessionStatus?: string | null;

  /** True when more cash arrived after the last submit — cashier must count again. */
  @ApiPropertyOptional()
  needsResubmit?: boolean;

  /** Bills breakdown for this cashier's session */
  @ApiPropertyOptional()
  billsCount?: number;

  @ApiPropertyOptional()
  billsTotalCash?: string;

  @ApiPropertyOptional()
  billsTotalDigital?: string;

  @ApiPropertyOptional()
  billsGrandTotal?: string;

  @ApiPropertyOptional()
  digitalVerified?: string;

  @ApiPropertyOptional()
  digitalPending?: string;

  @ApiPropertyOptional()
  extraGapTotal?: string;

  @ApiPropertyOptional({ type: [Object] })
  extraGapByWaiter?: Array<{
    waiterMembershipId: string;
    waiterName: string;
    extraGap: string;
    count: number;
  }>;
}

export class ReconciliationPreviewResponseDto {
  @ApiProperty({ type: ReconciliationPreviewDto })
  data: ReconciliationPreviewDto;
}

export class ReconciliationReviewDto {
  @ApiPropertyOptional()
  reviewedAt: Date | null;

  @ApiPropertyOptional()
  reviewComment: string | null;

  @ApiPropertyOptional()
  reviewedByMembershipId: string | null;
}

export class ReconciliationDto {
  @ApiProperty()
  reconciliationId: string;

  @ApiProperty()
  cashierFinancialSessionId: string;

  @ApiProperty()
  expectedCash: string;

  @ApiProperty()
  countedCash: string;

  @ApiProperty()
  variance: string;

  @ApiProperty()
  currencyCode: string;

  @ApiProperty()
  status: string;

  @ApiPropertyOptional()
  cashierComment: string | null;

  @ApiProperty()
  submittedAt: Date;

  @ApiPropertyOptional({ type: ReconciliationReviewDto })
  review: ReconciliationReviewDto | null;

  @ApiProperty()
  version: number;

  @ApiPropertyOptional()
  cashierName?: string;

  @ApiPropertyOptional()
  businessDate?: string;
}

export class ReconciliationSubmitResponseDto {
  @ApiProperty({ type: ReconciliationDto })
  data: ReconciliationDto;
}

export class ReconciliationListResponseDto {
  @ApiProperty({ type: [ReconciliationDto] })
  data: ReconciliationDto[];
}
