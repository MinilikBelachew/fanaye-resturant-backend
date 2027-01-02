import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

export class AuthAbilityRuleDto {
  @ApiProperty()
  @Expose()
  action: string | string[];

  @ApiPropertyOptional()
  @Expose()
  subject?: string | string[];

  @ApiPropertyOptional()
  @Expose()
  inverted?: boolean;
}

export class AuthWorkspaceDto {
  @ApiProperty()
  @Expose()
  workspace: string;

  @ApiProperty()
  @Expose()
  roleCode: string;

  @ApiPropertyOptional()
  @Expose()
  tenantId: string | null;

  @ApiPropertyOptional()
  @Expose()
  tenantName?: string | null;

  @ApiPropertyOptional()
  @Expose()
  impersonatedBy?: string | null;

  @ApiPropertyOptional()
  @Expose()
  branchId: string | null;

  @ApiPropertyOptional()
  @Expose()
  staffMembershipId: string | null;
}

export class AuthContextDto {
  @ApiProperty()
  @Expose()
  userId: string;

  @ApiProperty()
  @Expose()
  displayName: string;

  @ApiPropertyOptional()
  @Expose()
  email: string | null;

  @ApiPropertyOptional()
  @Expose()
  phone: string | null;

  @ApiPropertyOptional()
  @Expose()
  tenantId: string | null;

  @ApiPropertyOptional()
  @Expose()
  tenantName?: string | null;

  @ApiPropertyOptional()
  @Expose()
  impersonatedBy?: string | null;

  @ApiPropertyOptional()
  @Expose()
  branchId: string | null;

  @ApiPropertyOptional()
  @Expose()
  branchName: string | null;

  @ApiPropertyOptional()
  @Expose()
  serviceMode: string | null;

  /** Branch has hotel rooms configured — drives Rooms nav for floor staff. */
  @ApiProperty()
  @Expose()
  roomsEnabled: boolean;

  /** Branch allows waiters to generate table bills directly (no cashier queue). */
  @ApiPropertyOptional()
  @Expose()
  waiterCanGenerateBill?: boolean;

  /** When false, hide waiter History in the waiter side nav. Default on. */
  @ApiPropertyOptional()
  @Expose()
  waiterDetailHistoryEnabled?: boolean;

  /** Branch allows eat-now-pay-later credit bills. */
  @ApiPropertyOptional()
  @Expose()
  customerCreditEnabled?: boolean;

  /** Branch allows dispatchers to generate call-pickup bills directly (no cashier queue). */
  @ApiPropertyOptional()
  @Expose()
  dispatcherCanGenerateBill?: boolean;

  /** Tenant has an active main warehouse configured — drives multi-branch inventory nav. */
  @ApiPropertyOptional()
  @Expose()
  hasMainWarehouse?: boolean;

  @ApiPropertyOptional()
  @Expose()
  featureInventory?: boolean;

  @ApiPropertyOptional()
  @Expose()
  featureCentralWarehouse?: boolean;

  @ApiPropertyOptional()
  @Expose()
  featureTelegramBackup?: boolean;

  @ApiPropertyOptional()
  @Expose()
  featureAiAdvisor?: boolean;

  @ApiPropertyOptional()
  @Expose()
  featureOutsideOrders?: boolean;

  @ApiPropertyOptional()
  @Expose()
  stationInventoryEnabled?: boolean;

  @ApiPropertyOptional()
  @Expose()
  staffMembershipId: string | null;

  @ApiProperty()
  @Expose()
  roleCode: string;

  @ApiPropertyOptional()
  @Expose()
  stationId: string | null;

  @ApiPropertyOptional()
  @Expose()
  stationCode: string | null;

  @ApiPropertyOptional()
  @Expose()
  stationName: string | null;

  @ApiPropertyOptional()
  @Expose()
  shiftSessionId: string | null;

  /** SHIFT = clock-in required. ROSTER = no clock-in; quiet session + daily tables. */
  @ApiProperty({ enum: ['SHIFT', 'ROSTER'], default: 'SHIFT' })
  @Expose()
  waiterFloorMode: 'SHIFT' | 'ROSTER';

  /** Local hour (0–23) when business day rolls. 0 = midnight. */
  @ApiProperty({ example: 0 })
  @Expose()
  businessDayCutoffHour: number;

  @ApiProperty({ type: [String] })
  @Expose()
  permissions: string[];

  @ApiProperty({ type: () => [AuthWorkspaceDto] })
  @Expose()
  workspaces: AuthWorkspaceDto[];

  @ApiPropertyOptional({ type: () => [AuthAbilityRuleDto] })
  @Expose()
  @Type(() => AuthAbilityRuleDto)
  abilityRules?: AuthAbilityRuleDto[];
}
