import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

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
}
