import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  assertUniqueActiveTenantNames,
  resolveSyncedLegalName,
} from '../identity/tenant-name.util';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AllConfigType } from '../config/config.type';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  PublicSiteResponseDto,
  PublicSiteSingleResponseDto,
  SiteResponseDto,
  SiteSingleResponseDto,
  SiteThemeDto,
  UpdateSiteDto,
} from './dto/site.dto';

const TENANT_PROFILE_KEY = 'TENANT_PROFILE';

const DEFAULT_THEME: SiteThemeDto = {
  primaryColor: '#e85d04',
  accentColor: '#0f172a',
  backgroundColor: '#fffaf5',
  textColor: '#0f172a',
  logoUrl: null,
  fontDisplay: 'Fraunces',
  fontBody: 'DM Sans',
};

type ProfileJson = {
  city?: string;
  area?: string;
  address?: string;
  hours?: string;
  concept?: string;
  contactPhone?: string;
  contactEmail?: string;
  tagline?: string;
  story?: string;
  instagram?: string;
  facebook?: string;
  tiktok?: string;
  telegram?: string;
  featureInventory?: boolean;
  featureCentralWarehouse?: boolean;
  featureTelegramBackup?: boolean;
  featureAiAdvisor?: boolean;
  featureOutsideOrders?: boolean;
};

@Injectable()
export class SiteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly config: ConfigService<AllConfigType>,
  ) {}

  /** Guest URL: https://{slug}.restorch.com (or http://{slug}.localhost:port locally). */
  private buildPublicUrl(slug: string): string {
    const root = (
      this.config.get('app.siteRootDomain', { infer: true }) || ''
    )
      .trim()
      .toLowerCase();
    const frontend =
      (this.config.get('app.frontendDomain', { infer: true }) || '')
        .split(',')[0]
        ?.trim()
        .replace(/\/$/, '') || 'http://localhost:3000';

    if (root) {
      const isLocal =
        root === 'localhost' ||
        root.endsWith('.localhost') ||
        root === '127.0.0.1';
      if (isLocal) {
        try {
          const { port } = new URL(frontend);
          const portSuffix = port ? `:${port}` : '';
          return `http://${slug}.${root}${portSuffix}`;
        } catch {
          return `http://${slug}.${root}`;
        }
      }
      return `https://${slug}.${root}`;
    }
    return `${frontend}/r/${slug}`;
  }

  private assertEditorRole(context: AuthContextDto) {
    this.casl.assertCan(
      context,
      'manage',
      'Site',
      'Website editor requires owner or manager.',
    );
  }

  private assertBranchAccess(context: AuthContextDto) {
    if (!context.branchId) {
      throw new BadRequestException('No branch selected.');
    }
  }

  private slugify(input: string): string {
    const base = input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    return base || 'restaurant';
  }

  private defaultDraft(tenantName: string) {
    return {
      root: {
        props: {
          title: tenantName,
        },
      },
      content: [
        {
          type: 'Header',
          props: {
            id: 'header',
            showPhone: true,
            linksLabel: 'Menu,About,Contact',
            navAlign: 'split',
            size: 'md',
            sticky: true,
          },
        },
        {
          type: 'Hero',
          props: {
            id: 'hero',
            layout: 'overlay',
            headline: tenantName,
            subheadline:
              'Fresh plates, warm hospitality, and Ethiopian flavor.',
            ctaLabel: 'View menu',
            ctaHref: '#menu',
            secondaryCtaLabel: 'Visit us',
            secondaryCtaHref: '#contact',
            imageUrl: '',
            size: 'md',
            overlay: 'medium',
          },
        },
        {
          type: 'Menu',
          props: {
            id: 'menu',
            title: 'Our menu',
            subtitle: 'Seasonal favorites from the kitchen',
            categoryFilter: 'all',
            layout: 'cards',
            columns: '3',
            showImages: true,
            imageSize: 'md',
            size: 'md',
          },
        },
        {
          type: 'About',
          props: {
            id: 'about',
            layout: 'imageRight',
            title: 'Our story',
            body: `${tenantName} is built for gathering — from quick lunches to long evenings.`,
            imageUrl: '',
            stats: 'Years|12\nDishes|80+\nGuests daily|300',
            size: 'md',
          },
        },
        {
          type: 'Contact',
          props: {
            id: 'contact',
            title: 'Visit us',
            showHours: true,
            showMapLink: true,
            size: 'md',
          },
        },
        {
          type: 'Footer',
          props: {
            id: 'footer',
            layout: 'brandLinks',
            note: `© ${new Date().getFullYear()} ${tenantName}`,
            links: 'Menu|#menu\nAbout|#about\nHours|#hours\nContact|#contact',
            columns: '2',
            showSocial: true,
            instagram: '',
            facebook: '',
            tiktok: '',
            size: 'md',
          },
        },
      ],
      zones: {},
    };
  }

  private asTheme(value: unknown): SiteThemeDto {
    const raw =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    return {
      primaryColor: String(raw.primaryColor || DEFAULT_THEME.primaryColor),
      accentColor: String(raw.accentColor || DEFAULT_THEME.accentColor),
      backgroundColor: String(
        raw.backgroundColor || DEFAULT_THEME.backgroundColor,
      ),
      textColor: String(raw.textColor || DEFAULT_THEME.textColor),
      logoUrl:
        typeof raw.logoUrl === 'string' && raw.logoUrl ? raw.logoUrl : null,
      fontDisplay: String(raw.fontDisplay || DEFAULT_THEME.fontDisplay),
      fontBody: String(raw.fontBody || DEFAULT_THEME.fontBody),
      backgroundType:
        typeof raw.backgroundType === 'string' && raw.backgroundType
          ? raw.backgroundType
          : 'solid',
      backgroundGradient:
        typeof raw.backgroundGradient === 'string' && raw.backgroundGradient
          ? raw.backgroundGradient
          : null,
      backgroundImageUrl:
        typeof raw.backgroundImageUrl === 'string' && raw.backgroundImageUrl
          ? raw.backgroundImageUrl
          : null,
      backgroundOverlayOpacity:
        typeof raw.backgroundOverlayOpacity === 'number'
          ? raw.backgroundOverlayOpacity
          : 0.85,
      borderRadius:
        typeof raw.borderRadius === 'string' && raw.borderRadius
          ? raw.borderRadius
          : 'md',
    };
  }

  private asData(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return this.defaultDraft('Restaurant');
  }

  private toResponse(
    site: {
      id: string;
      tenantId: string;
      branchId: string | null;
      slug: string;
      templateId: string | null;
      status: string;
      themeJson: unknown;
      draftDataJson: unknown;
      publishedDataJson: unknown;
      publishedAt: Date | null;
      tenant: { displayName: string };
      branch?: { name: string; id: string } | null;
    },
    calendarPreference?: string,
    profile?: ProfileJson,
    settings?: {
      payrollMode?: string;
      autoApproveSupplyRequests?: boolean;
      requireDriverForDispatch?: boolean;
    } | null,
  ): SiteResponseDto {
    return {
      id: site.id,
      tenantId: site.tenantId,
      branchId: site.branchId,
      branchName: site.branch?.name || null,
      tenantName: site.tenant.displayName,
      slug: site.slug,
      templateId: site.templateId,
      status: site.status,
      theme: this.asTheme(site.themeJson),
      profile: profile
        ? {
            phone: profile.contactPhone || null,
            email: profile.contactEmail || null,
            city: profile.city || null,
            address: profile.address || null,
            hours: profile.hours || null,
            tagline: profile.tagline || profile.concept || null,
            story: profile.story || null,
            instagram: profile.instagram || null,
            facebook: profile.facebook || null,
            tiktok: profile.tiktok || null,
            telegram: profile.telegram || null,
          }
        : undefined,
      draftData: this.asData(site.draftDataJson),
      publishedData: site.publishedDataJson
        ? this.asData(site.publishedDataJson)
        : null,
      publishedAt: site.publishedAt?.toISOString() ?? null,
      publicPath: `/r/${site.slug}`,
      publicUrl: this.buildPublicUrl(site.slug),
      calendarPreference: calendarPreference ?? 'ETHIOPIAN',
      payrollMode: settings?.payrollMode ?? 'SIMPLE_NET',
      autoApproveSupplyRequests: settings?.autoApproveSupplyRequests ?? false,
      requireDriverForDispatch: settings?.requireDriverForDispatch ?? false,
      featureInventory: profile?.featureInventory !== false,
      featureCentralWarehouse: profile?.featureCentralWarehouse !== false,
      featureTelegramBackup: profile?.featureTelegramBackup !== false,
      featureAiAdvisor: profile?.featureAiAdvisor !== false,
      featureOutsideOrders: profile?.featureOutsideOrders !== false,
    };
  }

  private async uniqueSlug(base: string, excludeSiteId?: string) {
    let candidate = this.slugify(base);
    let attempt = 0;
    while (attempt < 20) {
      const existing = await this.prisma.tenantSite.findUnique({
        where: { slug: candidate },
      });
      if (!existing || existing.id === excludeSiteId) {
        return candidate;
      }
      attempt += 1;
      candidate = `${this.slugify(base)}-${attempt + 1}`;
    }
    return `${this.slugify(base)}-${Date.now().toString(36)}`;
  }

  /** Create a TenantSite for a branch with a unique slug from the branch/tenant name. */
  async ensureSiteForBranch(tenantId: string, branchId: string) {
    return this.ensureSite(tenantId, branchId);
  }

  /** @deprecated Use ensureSiteForBranch instead. For backward compatibility only. */
  async ensureSiteForTenant(tenantId: string, branchId?: string) {
    if (!branchId) {
      // Find first active branch for this tenant
      const branch = await this.prisma.branch.findFirst({
        where: { tenantId, status: 'ACTIVE' },
      });
      if (!branch) {
        throw new NotFoundException('No active branch found for tenant');
      }
      branchId = branch.id;
    }
    return this.ensureSite(tenantId, branchId);
  }

  private async ensureSite(tenantId: string, branchId: string) {
    const existing = await this.prisma.tenantSite.findFirst({
      where: { tenantId, branchId },
      include: { tenant: true, branch: true },
    });
    if (existing) return existing;

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found');
    }

    const slug = await this.uniqueSlug(branch.name || tenant.displayName);
    return this.prisma.tenantSite.create({
      data: {
        tenantId,
        branchId,
        slug,
        status: 'DRAFT',
        themeJson: DEFAULT_THEME as unknown as Prisma.InputJsonValue,
        draftDataJson: this.defaultDraft(
          tenant.displayName,
        ) as unknown as Prisma.InputJsonValue,
      },
      include: { tenant: true, branch: true },
    });
  }

  /** Update public QR/site slug. Changing it breaks previously printed stickers. */
  async updatePublicSlug(
    userId: string,
    rawSlug: string,
  ): Promise<{ slug: string; publicPath: string; publicUrl: string }> {
    const context = await this.identity.getByUserId(userId);
    this.assertEditorRole(context);
    this.assertBranchAccess(context);

    const cleaned = this.slugify(rawSlug.trim());
    if (!cleaned || cleaned.length < 2) {
      throw new BadRequestException(
        'Slug must be at least 2 characters (letters, numbers, hyphens).',
      );
    }

    const site = await this.ensureSite(context.tenantId!, context.branchId!);
    const nextSlug = await this.uniqueSlug(cleaned, site.id);
    const updated = await this.prisma.tenantSite.update({
      where: { id: site.id },
      data: { slug: nextSlug },
    });

    return {
      slug: updated.slug,
      publicPath: `/r/${updated.slug}`,
      publicUrl: this.buildPublicUrl(updated.slug),
    };
  }

  async getMine(userId: string): Promise<SiteSingleResponseDto> {
    const context = await this.identity.getByUserId(userId);
    this.assertEditorRole(context);
    this.assertBranchAccess(context);

    const site = await this.ensureSite(context.tenantId!, context.branchId!);
    const settings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: context.tenantId! },
    });
    const profile = await this.readProfile(context.tenantId!);
    return {
      data: this.toResponse(
        site,
        settings?.calendarPreference ?? 'ETHIOPIAN',
        profile,
        settings,
      ),
    };
  }

  async updateMine(
    userId: string,
    dto: UpdateSiteDto,
  ): Promise<SiteSingleResponseDto> {
    const context = await this.identity.getByUserId(userId);
    this.assertEditorRole(context);
    this.assertBranchAccess(context);

    const site = await this.ensureSite(context.tenantId!, context.branchId!);
    let nextSlug = site.slug;
    if (dto.slug?.trim()) {
      nextSlug = await this.uniqueSlug(dto.slug.trim(), site.id);
    }

    const nextTenantName = dto.tenantName?.trim();
    if (nextTenantName && nextTenantName !== site.tenant.displayName) {
      const nextLegalName = resolveSyncedLegalName({
        oldDisplayName: site.tenant.displayName,
        oldLegalName: site.tenant.legalName,
        newDisplayName: nextTenantName,
      });
      await assertUniqueActiveTenantNames(this.prisma, {
        displayName: nextTenantName,
        legalName: nextLegalName,
        excludeTenantId: context.tenantId!,
      });
      await this.prisma.tenant.update({
        where: { id: context.tenantId! },
        data: {
          displayName: nextTenantName,
          ...(nextLegalName !== undefined ? { legalName: nextLegalName } : {}),
        },
      });
    }

    const existingSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: context.tenantId! },
    });

    let activeCalendarPref =
      existingSettings?.calendarPreference ?? 'ETHIOPIAN';
    if (dto.calendarPreference) {
      activeCalendarPref =
        dto.calendarPreference === 'GREGORIAN' ? 'GREGORIAN' : 'ETHIOPIAN';
    }
    let activePayrollMode = existingSettings?.payrollMode ?? 'SIMPLE_NET';
    if (dto.payrollMode) {
      activePayrollMode =
        dto.payrollMode === 'ETHIOPIAN_TAX' ? 'ETHIOPIAN_TAX' : 'SIMPLE_NET';
    }

    const updatedSettings = await this.prisma.tenantSettings.upsert({
      where: { tenantId: context.tenantId! },
      create: {
        tenantId: context.tenantId!,
        calendarPreference: activeCalendarPref,
        payrollMode: activePayrollMode,
        autoApproveSupplyRequests: dto.autoApproveSupplyRequests ?? false,
        requireDriverForDispatch: dto.requireDriverForDispatch ?? false,
      },
      update: {
        calendarPreference: activeCalendarPref,
        ...(dto.payrollMode !== undefined
          ? { payrollMode: activePayrollMode }
          : {}),
        ...(dto.autoApproveSupplyRequests !== undefined
          ? { autoApproveSupplyRequests: dto.autoApproveSupplyRequests }
          : {}),
        ...(dto.requireDriverForDispatch !== undefined
          ? { requireDriverForDispatch: dto.requireDriverForDispatch }
          : {}),
      },
    });

    const hasFeatureUpdates =
      dto.featureInventory !== undefined ||
      dto.featureCentralWarehouse !== undefined ||
      dto.featureTelegramBackup !== undefined ||
      dto.featureAiAdvisor !== undefined ||
      dto.featureOutsideOrders !== undefined;

    if (hasFeatureUpdates) {
      const existing = await this.readProfile(context.tenantId!);
      const nextProfile: ProfileJson = {
        ...existing,
        ...(dto.featureInventory !== undefined ? { featureInventory: dto.featureInventory } : {}),
        ...(dto.featureCentralWarehouse !== undefined ? { featureCentralWarehouse: dto.featureCentralWarehouse } : {}),
        ...(dto.featureTelegramBackup !== undefined ? { featureTelegramBackup: dto.featureTelegramBackup } : {}),
        ...(dto.featureAiAdvisor !== undefined ? { featureAiAdvisor: dto.featureAiAdvisor } : {}),
        ...(dto.featureOutsideOrders !== undefined ? { featureOutsideOrders: dto.featureOutsideOrders } : {}),
      };

      const existingEntitlement = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: TENANT_PROFILE_KEY,
          effectiveTo: null,
        },
      });

      if (existingEntitlement) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingEntitlement.id },
          data: {
            valueJson: nextProfile,
            changedByUserId: userId,
          },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: TENANT_PROFILE_KEY,
            valueJson: nextProfile,
            effectiveFrom: new Date(),
            changedByUserId: userId,
          },
        });
      }
    }

    if (dto.profile) {
      const existing = await this.readProfile(context.tenantId!);
      const nextProfile: ProfileJson = {
        ...existing,
        contactPhone:
          dto.profile.phone !== undefined
            ? dto.profile.phone || ''
            : existing.contactPhone,
        contactEmail:
          dto.profile.email !== undefined
            ? dto.profile.email || ''
            : existing.contactEmail,
        address:
          dto.profile.address !== undefined
            ? dto.profile.address || ''
            : existing.address,
        city:
          dto.profile.city !== undefined
            ? dto.profile.city || ''
            : existing.city,
        hours:
          dto.profile.hours !== undefined
            ? dto.profile.hours || ''
            : existing.hours,
        tagline:
          dto.profile.tagline !== undefined
            ? dto.profile.tagline || ''
            : existing.tagline,
        story:
          dto.profile.story !== undefined
            ? dto.profile.story || ''
            : existing.story,
        instagram:
          dto.profile.instagram !== undefined
            ? dto.profile.instagram || ''
            : existing.instagram,
        facebook:
          dto.profile.facebook !== undefined
            ? dto.profile.facebook || ''
            : existing.facebook,
        tiktok:
          dto.profile.tiktok !== undefined
            ? dto.profile.tiktok || ''
            : existing.tiktok,
        telegram:
          dto.profile.telegram !== undefined
            ? dto.profile.telegram || ''
            : existing.telegram,
      };

      const existingEntitlement = await this.prisma.tenantEntitlement.findFirst(
        {
          where: {
            tenantId: context.tenantId!,
            entitlementKey: TENANT_PROFILE_KEY,
            effectiveTo: null,
          },
        },
      );

      if (existingEntitlement) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingEntitlement.id },
          data: { valueJson: nextProfile as unknown as Prisma.InputJsonValue },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: TENANT_PROFILE_KEY,
            effectiveFrom: new Date(),
            valueJson: nextProfile as unknown as Prisma.InputJsonValue,
          },
        });
      }
    }

    const updated = await this.prisma.tenantSite.update({
      where: { id: site.id },
      data: {
        slug: nextSlug,
        ...(dto.templateId ? { templateId: dto.templateId } : {}),
        ...(dto.theme
          ? {
              themeJson: {
                ...this.asTheme(site.themeJson),
                ...dto.theme,
              } as unknown as Prisma.InputJsonValue,
            }
          : {}),
        ...(dto.draftData
          ? {
              draftDataJson: dto.draftData as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
      include: { tenant: true, branch: true },
    });

    const currentProfile = await this.readProfile(context.tenantId!);
    return {
      data: this.toResponse(
        updated,
        activeCalendarPref,
        currentProfile,
        updatedSettings,
      ),
    };
  }

  async publishMine(userId: string): Promise<SiteSingleResponseDto> {
    const context = await this.identity.getByUserId(userId);
    this.assertEditorRole(context);
    this.assertBranchAccess(context);

    const site = await this.ensureSite(context.tenantId!, context.branchId!);
    const updated = await this.prisma.tenantSite.update({
      where: { id: site.id },
      data: {
        status: 'PUBLISHED',
        publishedDataJson: site.draftDataJson as Prisma.InputJsonValue,
        publishedAt: new Date(),
      },
      include: { tenant: true, branch: true },
    });

    const currentProfile = await this.readProfile(context.tenantId!);
    return { data: this.toResponse(updated, undefined, currentProfile) };
  }

  async unpublishMine(userId: string): Promise<SiteSingleResponseDto> {
    const context = await this.identity.getByUserId(userId);
    this.assertEditorRole(context);
    this.assertBranchAccess(context);

    const site = await this.ensureSite(context.tenantId!, context.branchId!);
    const updated = await this.prisma.tenantSite.update({
      where: { id: site.id },
      data: {
        status: 'DRAFT',
      },
      include: { tenant: true, branch: true },
    });

    const currentProfile = await this.readProfile(context.tenantId!);
    return { data: this.toResponse(updated, undefined, currentProfile) };
  }

  private async readProfile(tenantId: string): Promise<ProfileJson> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: TENANT_PROFILE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!row?.valueJson || typeof row.valueJson !== 'object') return {};
    return row.valueJson as ProfileJson;
  }

  private async publicMenu(tenantId: string, branchId: string) {
    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId,
        menu: {
          tenantId,
          status: 'ACTIVE',
          branchId,
        },
        status: 'ACTIVE',
        requiresPreparation: true,
        station: { status: 'ACTIVE', branchId },
      },
      include: { category: true, imageFile: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return items.map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description ?? '',
      price: Number(item.currentPrice),
      currencyCode: item.currencyCode || 'ETB',
      imageUrl: item.imageFile?.path || item.imageKey || null,
      categoryId: item.menuCategoryId || item.category?.id || '',
      categoryName: item.category?.name || 'Menu',
      soldOut: item.soldOut,
    }));
  }

  async getPublicBySlug(slug: string): Promise<PublicSiteSingleResponseDto> {
    const site = await this.prisma.tenantSite.findUnique({
      where: { slug: slug.toLowerCase() },
      include: {
        tenant: {
          include: {
            staffMemberships: {
              where: { status: 'ACTIVE' },
              include: { user: true },
              take: 1,
              orderBy: { createdAt: 'asc' },
            },
          },
        },
        branch: true,
      },
    });

    if (
      !site ||
      site.status !== 'PUBLISHED' ||
      !site.publishedDataJson ||
      !site.branchId
    ) {
      throw new NotFoundException('Published site not found.');
    }

    const profile = await this.readProfile(site.tenantId);
    const manager = site.tenant.staffMemberships[0]?.user;
    const menuItems = await this.publicMenu(site.tenantId, site.branchId);

    const data: PublicSiteResponseDto = {
      slug: site.slug,
      tenantName: site.tenant.displayName,
      branchName: site.branch?.name || null,
      theme: this.asTheme(site.themeJson),
      data: this.asData(site.publishedDataJson),
      phone: profile.contactPhone || manager?.phone || null,
      email: profile.contactEmail || manager?.email || null,
      city: profile.city || null,
      address: profile.address || null,
      hours: profile.hours || null,
      profile: {
        phone: profile.contactPhone || manager?.phone || null,
        email: profile.contactEmail || manager?.email || null,
        city: profile.city || null,
        address: profile.address || null,
        hours: profile.hours || null,
        tagline: profile.tagline || profile.concept || null,
        story: profile.story || null,
        instagram: profile.instagram || null,
        facebook: profile.facebook || null,
        tiktok: profile.tiktok || null,
        telegram: profile.telegram || null,
      },
      menuItems,
    };

    return { data };
  }
}
