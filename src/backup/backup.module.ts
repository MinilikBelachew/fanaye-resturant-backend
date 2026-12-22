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
