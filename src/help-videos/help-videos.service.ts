import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { SuperAdminAccessService } from '../super-admin/access/super-admin-access.service';
import {
  CreateHelpVideoDto,
  UpdateHelpVideoDto,
} from './dto/help-videos.dto';
import { DEFAULT_HELP_VIDEO_SEEDS } from './help-videos.seed-data';
import {
  canRoleViewHelpVideo,
  canonicalYoutubeWatchUrl,
  extractYoutubeVideoId,
  normalizeTargetRoles,
} from './help-videos.util';

@Injectable()
export class HelpVideosService implements OnModuleInit {
  private readonly logger = new Logger(HelpVideosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly superAdminAccess: SuperAdminAccessService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.seedIfEmpty();
    } catch (err) {
      this.logger.warn(
        `Skipped HelpTutorialVideo bootstrap seed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async seedIfEmpty(): Promise<{ inserted: number }> {
    const existingCount = await this.prisma.helpTutorialVideo.count();
    if (existingCount > 0) {
      return { inserted: 0 };
    }
    const res = await this.prisma.helpTutorialVideo.createMany({
      data: DEFAULT_HELP_VIDEO_SEEDS.map((item) => ({
        youtubeUrl: item.youtubeUrl,
        youtubeVideoId: item.youtubeVideoId,
        title: item.title,
        titleAm: item.titleAm ?? null,
        description: null,
        descriptionAm: null,
        category: item.category,
        durationLabel: item.durationLabel,
        targetRoles: item.targetRoles,
        isActive: item.isActive,
        sortOrder: item.sortOrder,
      })),
    });
    return { inserted: res.count };
  }

  async seedMissingDefaults(userId: string): Promise<{ inserted: number }> {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.helpTutorialVideo.findMany({
      select: { youtubeVideoId: true },
    });
    const seen = new Set(existing.map((e) => e.youtubeVideoId));
    const missing = DEFAULT_HELP_VIDEO_SEEDS.filter(
      (item) => !seen.has(item.youtubeVideoId),
    );
    if (missing.length === 0) {
      return { inserted: 0 };
    }
    const res = await this.prisma.helpTutorialVideo.createMany({
      data: missing.map((item) => ({
        youtubeUrl: item.youtubeUrl,
        youtubeVideoId: item.youtubeVideoId,
        title: item.title,
        titleAm: item.titleAm ?? null,
        description: null,
        descriptionAm: null,
        category: item.category,
        durationLabel: item.durationLabel,
        targetRoles: item.targetRoles,
        isActive: item.isActive,
        sortOrder: item.sortOrder,
      })),
    });
    return { inserted: res.count };
  }

  async listForStaff(userId: string) {
    const ctx = await this.identityContext.getByUserId(userId);
    const roleCode = ctx.roleCode;
    const allActive = await this.prisma.helpTutorialVideo.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    const items = allActive.filter((video) =>
      canRoleViewHelpVideo(video, roleCode),
    );
    const isAdminView =
      roleCode === 'OWNER_ADMIN' ||
      roleCode === 'MANAGER' ||
      roleCode === 'PLATFORM_SUPER_ADMIN';

    return {
      roleCode,
      isAdminView,
      items,
    };
  }

  async listForSuperAdmin(userId: string) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const items = await this.prisma.helpTutorialVideo.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return { items };
  }

  async create(userId: string, dto: CreateHelpVideoDto) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const youtubeVideoId = extractYoutubeVideoId(dto.youtubeUrl);
    return this.prisma.helpTutorialVideo.create({
      data: {
        youtubeUrl: canonicalYoutubeWatchUrl(youtubeVideoId),
        youtubeVideoId,
        title: dto.title.trim(),
        titleAm: dto.titleAm?.trim() || null,
        description: dto.description?.trim() || null,
        descriptionAm: dto.descriptionAm?.trim() || null,
        category: (dto.category?.trim() || 'OVERVIEW_REPORTS').toUpperCase(),
        durationLabel: dto.durationLabel?.trim() || null,
        targetRoles: normalizeTargetRoles(dto.targetRoles),
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
        createdById: String(userId),
      },
    });
  }

  async update(userId: string, id: string, dto: UpdateHelpVideoDto) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.helpTutorialVideo.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Help video not found.');
    }

    const nextVideoId =
      dto.youtubeUrl !== undefined
        ? extractYoutubeVideoId(dto.youtubeUrl)
        : existing.youtubeVideoId;

    return this.prisma.helpTutorialVideo.update({
      where: { id },
      data: {
        ...(dto.youtubeUrl !== undefined
          ? {
              youtubeVideoId: nextVideoId,
              youtubeUrl: canonicalYoutubeWatchUrl(nextVideoId),
            }
          : {}),
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.titleAm !== undefined
          ? { titleAm: dto.titleAm?.trim() || null }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.descriptionAm !== undefined
          ? { descriptionAm: dto.descriptionAm?.trim() || null }
          : {}),
        ...(dto.category !== undefined
          ? { category: (dto.category.trim() || 'OVERVIEW_REPORTS').toUpperCase() }
          : {}),
        ...(dto.durationLabel !== undefined
          ? { durationLabel: dto.durationLabel?.trim() || null }
          : {}),
        ...(dto.targetRoles !== undefined
          ? { targetRoles: normalizeTargetRoles(dto.targetRoles) }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });
  }

  async remove(userId: string, id: string) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.helpTutorialVideo.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Help video not found.');
    }
    await this.prisma.helpTutorialVideo.delete({ where: { id } });
    return { deleted: true, id };
  }
}
