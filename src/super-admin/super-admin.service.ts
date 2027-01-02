import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AllConfigType } from '../config/config.type';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  CreatePlatformStaffDto,
  CreateSubscriptionPlanDto,
  CreateTenantDto,
  DeletePlanResponseDto,
  DeleteTenantResponseDto,
  DesktopLicenseStatusResponseDto,
  GetLiveOpsQueryDto,
  GetPlatformTransactionsQueryDto,
  GetTenantActivityQueryDto,
  ImpersonateResponseDto,
  ImpersonateSessionDto,
  ListOfflineAccessQueryDto,
  ListPlatformAuditQueryDto,
  ListPlatformStaffQueryDto,
  ListSuperAdminTenantsQueryDto,
  LiveOpsResponseDto,
  OfflineAccessListResponseDto,
  PermissionListResponseDto,
  PlatformAuditListResponseDto,
  PlatformStaffListResponseDto,
  PlatformStaffMemberDto,
  PlatformTransactionsResponseDto,
  ResetDesktopLicenseResponseDto,
  ResetPlatformStaffPasswordDto,
  ResetPlatformStaffPinDto,
  RestaurantRoleListResponseDto,
  RolePermissionsResponseDto,
  SetRolePermissionsDto,
  SetTenantOfflineAccessDto,
  SubscriptionPlanDto,
  SubscriptionPlanListResponseDto,
  SuperAdminDashboardResponseDto,
  SuspendPlatformStaffDto,
  TenantActivityResponseDto,
  TenantDetailResponseDto,
  TenantListResponseDto,
  TenantOptionsResponseDto,
  UpdateSubscriptionPlanDto,
  UpdateTenantDto,
} from './dto/super-admin-dashboard.dto';
import { SuperAdminAccessService } from './access/super-admin-access.service';
import { SuperAdminAuditService } from './audit/super-admin-audit.service';
import { SuperAdminDashboardService } from './dashboard/super-admin-dashboard.service';
import { SuperAdminActivityService } from './finance/super-admin-activity.service';
import { SuperAdminFinancialAuditService } from './finance/super-admin-financial-audit.service';
import { SuperAdminTransactionsService } from './finance/super-admin-transactions.service';
import { SuperAdminImpersonationService } from './impersonation/super-admin-impersonation.service';
import { SuperAdminLicensesService } from './licenses/super-admin-licenses.service';
import { SuperAdminLiveOpsService } from './live-ops/super-admin-live-ops.service';
import { SuperAdminPlansService } from './plans/super-admin-plans.service';
import { SuperAdminTenantResetService } from './reset/super-admin-tenant-reset.service';
import { SuperAdminRolesService } from './roles/super-admin-roles.service';
import { SuperAdminStaffService } from './staff/super-admin-staff.service';
import { SuperAdminTenantsService } from './tenants/super-admin-tenants.service';

@Injectable()
export class SuperAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly access: SuperAdminAccessService,
    private readonly plans: SuperAdminPlansService,
    private readonly roles: SuperAdminRolesService,
    private readonly audit: SuperAdminAuditService,
    private readonly liveOps: SuperAdminLiveOpsService,
    private readonly staff: SuperAdminStaffService,
    private readonly licenses: SuperAdminLicensesService,
    private readonly dashboard: SuperAdminDashboardService,
    private readonly transactions: SuperAdminTransactionsService,
    private readonly activity: SuperAdminActivityService,
    private readonly financialAuditSvc: SuperAdminFinancialAuditService,
    private readonly tenants: SuperAdminTenantsService,
    private readonly tenantReset: SuperAdminTenantResetService,
    private readonly impersonation: SuperAdminImpersonationService,
  ) {}

  async verifySuperAdminAccess(userId: string): Promise<void> {
    return this.access.verifySuperAdminAccess(userId);
  }

  async financialAudit(
    userId: string,
    tenantId: string,
    from: string,
    to: string,
    page?: string,
  ) {
    return this.financialAuditSvc.financialAudit(
      userId,
      tenantId,
      from,
      to,
      page,
    );
  }

  async getDashboard(
    userId: string,
    query: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
    } = {},
  ): Promise<SuperAdminDashboardResponseDto> {
    return this.dashboard.getDashboard(userId, query);
  }

  async listPlans(userId: string): Promise<SubscriptionPlanListResponseDto> {
    return this.plans.listPlans(userId);
  }

  async createPlan(
    userId: string,
    dto: CreateSubscriptionPlanDto,
  ): Promise<SubscriptionPlanDto> {
    return this.plans.createPlan(userId, dto);
  }

  async updatePlan(
    userId: string,
    planId: string,
    dto: UpdateSubscriptionPlanDto,
  ): Promise<SubscriptionPlanDto> {
    return this.plans.updatePlan(userId, planId, dto);
  }

  async deletePlan(
    userId: string,
    planId: string,
  ): Promise<DeletePlanResponseDto> {
    return this.plans.deletePlan(userId, planId);
  }

  async listRestaurantRoles(
    userId: string,
  ): Promise<RestaurantRoleListResponseDto> {
    return this.roles.listRestaurantRoles(userId);
  }

  async listPermissions(userId: string): Promise<PermissionListResponseDto> {
    return this.roles.listPermissions(userId);
  }

  async getRolePermissions(
    userId: string,
    roleIdRaw: string,
  ): Promise<RolePermissionsResponseDto> {
    return this.roles.getRolePermissions(userId, roleIdRaw);
  }

  async setRolePermissions(
    userId: string,
    roleIdRaw: string,
    dto: SetRolePermissionsDto,
  ): Promise<RolePermissionsResponseDto> {
    return this.roles.setRolePermissions(userId, roleIdRaw, dto);
  }

  async getTenants(
    userId: string,
    query: ListSuperAdminTenantsQueryDto = {},
  ): Promise<TenantListResponseDto> {
    return this.tenants.getTenants(userId, query);
  }

  async getTenantOptions(userId: string): Promise<TenantOptionsResponseDto> {
    return this.tenants.getTenantOptions(userId);
  }

  async getTenantById(
    userId: string,
    tenantId: string,
  ): Promise<TenantDetailResponseDto> {
    return this.tenants.getTenantById(userId, tenantId);
  }

  async createTenant(
    userId: string,
    dto: CreateTenantDto,
  ): Promise<TenantDetailResponseDto> {
    return this.tenants.createTenant(userId, dto);
  }

  async updateTenant(
    userId: string,
    tenantId: string,
    dto: UpdateTenantDto,
  ): Promise<TenantDetailResponseDto> {
    return this.tenants.updateTenant(userId, tenantId, dto);
  }

  async deleteTenant(
    userId: string,
    tenantId: string,
  ): Promise<DeleteTenantResponseDto> {
    return this.tenantReset.deleteTenant(userId, tenantId);
  }

  async resetTenantTransactions(
    userId: string,
    tenantId: string,
    dto: {
      branchId?: string;
      confirmTenantName: string;
      includeManualFinance?: boolean;
    },
  ) {
    return this.tenantReset.resetTenantTransactions(userId, tenantId, dto);
  }

  async resetBranchInventory(
    userId: string,
    tenantId: string,
    dto: {
      branchId: string;
      confirmTenantName: string;
      resetStock?: boolean;
      resetHistory?: boolean;
    },
  ) {
    return this.tenantReset.resetBranchInventory(userId, tenantId, dto);
  }

  async listAuditEvents(
    userId: string,
    query: ListPlatformAuditQueryDto = {},
  ): Promise<PlatformAuditListResponseDto> {
    return this.audit.listAuditEvents(userId, query);
  }

  async exportAuditCsv(
    userId: string,
    query: ListPlatformAuditQueryDto = {},
  ): Promise<string> {
    return this.audit.exportAuditCsv(userId, query);
  }

  async getLiveOps(
    userId: string,
    query: GetLiveOpsQueryDto = {},
  ): Promise<LiveOpsResponseDto> {
    return this.liveOps.getLiveOps(userId, query);
  }

  async listPlatformStaff(
    userId: string,
    query?: ListPlatformStaffQueryDto,
  ): Promise<PlatformStaffListResponseDto> {
    return this.staff.listPlatformStaff(userId, query);
  }

  async createPlatformStaff(
    userId: string,
    dto: CreatePlatformStaffDto,
  ): Promise<PlatformStaffMemberDto> {
    return this.staff.createPlatformStaff(userId, dto);
  }

  async resetPlatformStaffPin(
    userId: string,
    membershipId: string,
    dto: ResetPlatformStaffPinDto,
  ): Promise<PlatformStaffMemberDto> {
    return this.staff.resetPlatformStaffPin(userId, membershipId, dto);
  }

  async suspendPlatformStaff(
    userId: string,
    membershipId: string,
    dto: SuspendPlatformStaffDto,
  ): Promise<PlatformStaffMemberDto> {
    return this.staff.suspendPlatformStaff(userId, membershipId, dto);
  }

  async resetPlatformStaffPassword(
    userId: string,
    membershipId: string,
    dto: ResetPlatformStaffPasswordDto,
  ): Promise<PlatformStaffMemberDto> {
    return this.staff.resetPlatformStaffPassword(userId, membershipId, dto);
  }

  async impersonateSession(
    actorUserId: string,
    sessionId: string | number | undefined,
    dto: ImpersonateSessionDto,
  ): Promise<ImpersonateResponseDto> {
    return this.impersonation.impersonateSession(actorUserId, sessionId, dto);
  }

  async getPlatformTransactions(
    userId: string,
    query: GetPlatformTransactionsQueryDto,
  ): Promise<PlatformTransactionsResponseDto> {
    return this.transactions.getPlatformTransactions(userId, query);
  }

  async getTenantActivity(
    userId: string,
    query: GetTenantActivityQueryDto,
  ): Promise<TenantActivityResponseDto> {
    return this.activity.getTenantActivity(userId, query);
  }

  async listOfflineAccessTenants(
    userId: string,
    query: ListOfflineAccessQueryDto,
  ): Promise<OfflineAccessListResponseDto> {
    return this.licenses.listOfflineAccessTenants(userId, query);
  }

  async setTenantOfflineAccess(
    userId: string,
    tenantId: string,
    dto: SetTenantOfflineAccessDto,
  ): Promise<DesktopLicenseStatusResponseDto> {
    return this.licenses.setTenantOfflineAccess(userId, tenantId, dto);
  }

  async getTenantDesktopLicense(
    userId: string,
    tenantId: string,
  ): Promise<DesktopLicenseStatusResponseDto> {
    return this.licenses.getTenantDesktopLicense(userId, tenantId);
  }

  async resetTenantDesktopLicense(
    userId: string,
    tenantId: string,
  ): Promise<ResetDesktopLicenseResponseDto> {
    return this.licenses.resetTenantDesktopLicense(userId, tenantId);
  }
}
