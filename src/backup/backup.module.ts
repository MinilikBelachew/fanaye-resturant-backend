import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { BackupController, BackupGdriveCallbackController } from './backup.controller';
import { BackupService } from './backup.service';
import { TenantExporterService } from './tenant-exporter.service';
import { TenantRestorerService } from './tenant-restorer.service';
import { TelegramBackupService } from './telegram-backup.service';
import { PlatformDriveBackupService } from './platform-drive-backup.service';
import { PlatformDriveBackupDriveService } from './drive/drive/platform-drive-backup-drive.service';
import { PlatformDriveBackupOauthService } from './drive/oauth/platform-drive-backup-oauth.service';
import { PlatformDriveBackupRunService } from './drive/run/platform-drive-backup-run.service';
import { PlatformDriveBackupStatusService } from './drive/status/platform-drive-backup-status.service';
import { PlatformDriveBackupConfigService } from './drive/shared/platform-drive-backup-config.service';
import { PlatformDriveBackupCryptoService } from './drive/shared/platform-drive-backup-crypto.service';
import { PlatformDriveBackupRuntimeService } from './drive/shared/platform-drive-backup-runtime.service';
import { BackupCronService } from './backup.cron';

@Module({
  imports: [ConfigModule, PrismaModule, IdentityModule],
  controllers: [BackupController, BackupGdriveCallbackController],
  providers: [
    BackupService,
    TenantExporterService,
    TenantRestorerService,
    TelegramBackupService,
    PlatformDriveBackupService,
    PlatformDriveBackupRuntimeService,
    PlatformDriveBackupConfigService,
    PlatformDriveBackupCryptoService,
    PlatformDriveBackupDriveService,
    PlatformDriveBackupOauthService,
    PlatformDriveBackupStatusService,
    PlatformDriveBackupRunService,
    BackupCronService,
  ],
  exports: [
    BackupService,
    TenantExporterService,
    TenantRestorerService,
    TelegramBackupService,
    PlatformDriveBackupService,
  ],
})
export class BackupModule {}
