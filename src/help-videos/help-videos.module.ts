import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { SuperAdminModule } from '../super-admin/super-admin.module';
import {
  HelpVideosController,
  SuperAdminHelpVideosController,
} from './help-videos.controller';
import { HelpVideosService } from './help-videos.service';

@Module({
  imports: [PrismaModule, IdentityModule, SuperAdminModule],
  controllers: [HelpVideosController, SuperAdminHelpVideosController],
  providers: [HelpVideosService],
  exports: [HelpVideosService],
})
export class HelpVideosModule {}
