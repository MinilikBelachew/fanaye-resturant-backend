import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { HeaderResolver, I18nModule } from 'nestjs-i18n';
import fs from 'fs';
import path from 'path';

import { PrismaModule } from './database/prisma.module';
import { AllConfigType } from './config/config.type';
import databaseConfig from './database/config/database.config';
import authConfig from './auth/config/auth.config';
import appConfig from './config/app.config';
import mailConfig from './mail/config/mail.config';
import fileConfig from './files/config/file.config';
import facebookConfig from './auth-facebook/config/facebook.config';
import googleConfig from './auth-google/config/google.config';
import appleConfig from './auth-apple/config/apple.config';
import verifyEtConfig from './verify-et/config/verify-et.config';

import { UsersModule } from './users/users.module';
import { FilesModule } from './files/files.module';
import { AuthModule } from './auth/auth.module';
import { AuthAppleModule } from './auth-apple/auth-apple.module';
import { AuthFacebookModule } from './auth-facebook/auth-facebook.module';
import { AuthGoogleModule } from './auth-google/auth-google.module';
import { SessionModule } from './session/session.module';
import { MailModule } from './mail/mail.module';
import { MailerModule } from './mailer/mailer.module';
import { HomeModule } from './home/home.module';
import { IdentityModule } from './identity/identity.module';
import { ShiftsModule } from './shifts/shifts.module';
import { FloorModule } from './floor/floor.module';
import { OrdersModule } from './orders/orders.module';
import { StationsModule } from './stations/stations.module';
import { BillingModule } from './billing/billing.module';
import { CashCustodyModule } from './cash-custody/cash-custody.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { DailyCloseModule } from './daily-close/daily-close.module';
import { MenuModule } from './menu/menu.module';
import { ManagerDashboardModule } from './manager-dashboard/manager-dashboard.module';
import { CatalogModule } from './catalog/catalog.module';
import { SuperAdminModule } from './super-admin/super-admin.module';
import { AuditModule } from './audit/audit.module';
import { AuditLogsInterceptor } from './audit/audit-logs.interceptor';
import { SystemExceptionFilter } from './super-admin/system-exception.filter';
import { SiteModule } from './site/site.module';
import { QrMenuModule } from './qr-menu/qr-menu.module';
import { FeedbackModule } from './feedback/feedback.module';
import { MenuEngineeringModule } from './menu-engineering/menu-engineering.module';
import { RealtimeModule } from './realtime/realtime.module';
import { BranchesModule } from './branches/branches.module';
import { InventoryModule } from './inventory/inventory.module';
import { HrModule } from './hr/hr.module';
import { RoomsModule } from './rooms/rooms.module';
import { CaslModule } from './casl/casl.module';
import { OutsideOrdersModule } from './outside-orders/outside-orders.module';
import { FinanceModule } from './finance/finance.module';
import { BiometricsModule } from './biometrics/biometrics.module';
import { AiModule } from './ai/ai.module';
import { BackupModule } from './backup/backup.module';
import { SyncModule } from './sync/sync.module';
import { MarketingModule } from './marketing/marketing.module';
import { TalentModule } from './talent/talent.module';
import { MarketPricesModule } from './market-prices/market-prices.module';
import { ButcheryModule } from './butchery/butchery.module';
import { HelpVideosModule } from './help-videos/help-videos.module';
import { PaymentBanksModule } from './payment-banks/payment-banks.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { isRedisQueueEnabled } from './orders/queues/order-sla.constants';
import { RedisThrottlerStorage } from './common/redis-throttler.storage';

const redisQueueImports = isRedisQueueEnabled()
  ? [
      BullModule.forRootAsync({
        imports: [ConfigModule],
        inject: [ConfigService],
        useFactory: (configService: ConfigService) => ({
          connection: {
            host: configService.get('REDIS_HOST', { infer: true }) || 'localhost',
            port:
              Number(configService.get('REDIS_PORT', { infer: true })) || 6379,
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
            retryStrategy(times) {
              // Backoff reconnection attempts to avoid terminal flooding if Redis is offline
              return Math.min(times * 2000, 30000);
            },
          },
        }),
      }),
    ]
  : [];

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        databaseConfig,
        authConfig,
        appConfig,
        mailConfig,
        fileConfig,
        facebookConfig,
        googleConfig,
        appleConfig,
        verifyEtConfig,
      ],
      envFilePath: ['.env'],
    }),
    PrismaModule,
    CaslModule,
    ThrottlerModule.forRootAsync({
      useFactory: () => ({
        throttlers: [
          {
            name: 'default',
            ttl: 60_000,
            limit: 120,
          },
        ],
        storage: new RedisThrottlerStorage(isRedisQueueEnabled()),
      }),
    }),
    ...redisQueueImports,
    I18nModule.forRootAsync({
      useFactory: (configService: ConfigService<AllConfigType>) => ({
        fallbackLanguage: configService.getOrThrow('app.fallbackLanguage', {
          infer: true,
        }),
        loaderOptions: {
          path: fs.existsSync(path.join(__dirname, '/i18n/'))
            ? path.join(__dirname, '/i18n/')
            : path.join(process.cwd(), 'src/i18n/'),
          watch: true,
        },
      }),
      resolvers: [
        {
          use: HeaderResolver,
          useFactory: (configService: ConfigService<AllConfigType>) => {
            return [
              configService.get('app.headerLanguage', {
                infer: true,
              }),
            ];
          },
          inject: [ConfigService],
        },
      ],
      imports: [ConfigModule],
      inject: [ConfigService],
    }),
    UsersModule,
    FilesModule,
    AuthModule,
    AuthFacebookModule,
    AuthGoogleModule,
    AuthAppleModule,
    SessionModule,
    MailModule,
    MailerModule,
    HomeModule,
    IdentityModule,
    ShiftsModule,
    FloorModule,
    OrdersModule,
    StationsModule,
    BillingModule,
    CashCustodyModule,
    ReconciliationModule,
    DailyCloseModule,
    MenuModule,
    ManagerDashboardModule,
    CatalogModule,
    SuperAdminModule,
    AuditModule,
    SiteModule,
    QrMenuModule,
    FeedbackModule,
    MenuEngineeringModule,
    RealtimeModule,
    BranchesModule,
    InventoryModule,
    HrModule,
    RoomsModule,
    OutsideOrdersModule,
    FinanceModule,
    BiometricsModule,
    AiModule,
    BackupModule,
    SyncModule,
    MarketingModule,
    TalentModule,
    MarketPricesModule,
    ButcheryModule,
    PaymentBanksModule,
    HelpVideosModule,
    SuppliersModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditLogsInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: SystemExceptionFilter,
    },
  ],
})
export class AppModule {}
