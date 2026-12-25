import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { DEFAULT_FOLDER_NAME, SETTING_KEY } from './platform-drive-backup.constants';
import { PlatformDriveBackupRuntimeService } from './platform-drive-backup-runtime.service';
import { StoredDriveBackupConfig } from './platform-drive-backup.types';

@Injectable()
export class PlatformDriveBackupConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: PlatformDriveBackupRuntimeService,
  ) {}

  defaultConfig(): StoredDriveBackupConfig {
    return {
      connected: false,
      folderName: DEFAULT_FOLDER_NAME,
      enabled: false,
      interval: 'DAILY',
      sendHour: 3, // 3:00 AM EAT
      retentionCount: 14,
      encryptBackups: true,
      lastBackupStatus: 'NEVER',
      history: [],
    };
  }

  async ensureSettingsTable(): Promise<void> {
    if (this.runtime.tableReady) return;
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "platform_system_settings" (
        "key" VARCHAR(100) NOT NULL,
        "value_json" JSONB NOT NULL,
        "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "platform_system_settings_pkey" PRIMARY KEY ("key")
      );
    `);
    this.runtime.tableReady = true;
  }

  async loadConfig(): Promise<StoredDriveBackupConfig> {
    await this.ensureSettingsTable();
    const rows = await this.prisma.$queryRawUnsafe<Array<{ value_json: unknown }>>(
      `SELECT "value_json" FROM "platform_system_settings" WHERE "key" = $1 LIMIT 1`,
      SETTING_KEY,
    );
    const stored =
      rows[0]?.value_json && typeof rows[0].value_json === 'object'
        ? (rows[0].value_json as Partial<StoredDriveBackupConfig>)
        : {};
    return {
      ...this.defaultConfig(),
      ...stored,
      history: Array.isArray(stored.history) ? stored.history : [],
    };
  }

  async saveConfig(cfg: StoredDriveBackupConfig): Promise<void> {
    await this.ensureSettingsTable();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO "platform_system_settings" ("key", "value_json", "updated_at")
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT ("key") DO UPDATE SET "value_json" = EXCLUDED."value_json", "updated_at" = NOW()`,
      SETTING_KEY,
      JSON.stringify(cfg),
    );
  }
}
