import {
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../database/prisma.service';
import { AllConfigType } from '../../config/config.type';
import { FileDriver } from '../../files/config/file-config.type';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import { SyncOutboxService } from '../sync-outbox.service';
import { UUID_PATTERN } from '../shared/sync.constants';
import { SyncPushPayload, SyncUploadFileDto } from '../shared/sync.dto';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class SyncCloudService {
  private readonly logger = new Logger('SyncService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly syncOutboxService: SyncOutboxService,
  ) {}

  async handleIncomingFileUpload(
    tenantId: string,
    dto: SyncUploadFileDto,
  ): Promise<{ success: boolean; file: { id: string; path: string } }> {
    if (!dto?.fileId || !UUID_PATTERN.test(dto.fileId)) {
      throw new BadRequestException('Valid fileId UUID is required.');
    }
    if (!dto?.base64Data || typeof dto.base64Data !== 'string') {
      throw new BadRequestException('base64Data is required.');
    }

    const buffer = Buffer.from(dto.base64Data, 'base64');
    // Align with /files max (~5MB): sync must not accept multi‑tens‑of‑MB base64 blobs.
    const maxSyncUploadBytes = 5 * 1024 * 1024;
    if (buffer.length === 0 || buffer.length > maxSyncUploadBytes) {
      throw new BadRequestException(
        'Uploaded file must be between 1 byte and 5 MB.',
      );
    }

    const rawName = path.basename(dto.filename || `${dto.fileId}.jpg`);
    const extMatch = rawName.match(/\.(jpg|jpeg|png|gif|webp|svg|bmp|tiff|pdf)$/i);
    const cleanExt = extMatch ? extMatch[1].toLowerCase() : 'jpg';

    const driver = this.configService.get('file.driver', { infer: true });
    const cloudName = this.configService.get('file.cloudinaryCloudName', {
      infer: true,
    });
    const apiKey = this.configService.get('file.cloudinaryApiKey', {
      infer: true,
    });
    const apiSecret = this.configService.get('file.cloudinaryApiSecret', {
      infer: true,
    });

    let uploadedPath: string;
    if (
      driver === FileDriver.CLOUDINARY &&
      cloudName &&
      apiKey &&
      apiSecret
    ) {
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
      });

      const uploadResult = await new Promise<UploadApiResponse>(
        (resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder: 'restaurant',
              resource_type: 'auto',
            },
            (error, result) => {
              if (error) return reject(error);
              if (!result) {
                return reject(
                  new Error('Cloudinary upload returned empty response'),
                );
              }
              resolve(result);
            },
          );
          uploadStream.end(buffer);
        },
      );
      uploadedPath = uploadResult.secure_url;
    } else {
      const filesDir = path.resolve(process.cwd(), 'files');
      if (!fs.existsSync(filesDir)) {
        fs.mkdirSync(filesDir, { recursive: true });
      }
      const localName = `sync_${dto.fileId.replace(/-/g, '')}.${cleanExt}`;
      fs.writeFileSync(path.join(filesDir, localName), buffer);
      uploadedPath = `/backend/v1/files/${localName}`;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL app.sync_applying = 'true';`);
      await tx.file.upsert({
        where: { id: dto.fileId },
        create: { id: dto.fileId, path: uploadedPath },
        update: { path: uploadedPath },
      });
    });

    this.logger.log(
      `Relayed offline file ${dto.fileId} for tenant ${tenantId} -> ${uploadedPath}`,
    );

    return {
      success: true,
      file: { id: dto.fileId, path: uploadedPath },
    };
  }

  /**
   * RECEIVER (Runs on Contabo Cloud):
   * Applies outbox mutations (menus, catalog, media, inventory, sessions, orders, bills, finance, etc.)
   * and/or legacy payloads inside `app.sync_applying = 'true'`.
   */
  async handleIncomingPush(tenantId: string, payload: SyncPushPayload) {
    this.logger.log(`Received incoming sync push for tenant ${tenantId}`);
    let outboxApplied = 0;
    let outboxSkipped = 0;
    let ordersCount = 0;
    let billsCount = 0;

    if (Array.isArray(payload.outboxItems) && payload.outboxItems.length > 0) {
      const res = await this.syncOutboxService.applyOutboxBatch(
        tenantId,
        payload.outboxItems,
        'PUSH_TO_CLOUD',
      );
      outboxApplied = res.appliedCount;
      outboxSkipped = res.skippedCount;
    }

    const hasLegacyPayload = Boolean(
      payload.shiftSessions?.length ||
      payload.tableSessions?.length ||
      payload.roomSessions?.length ||
      payload.outsideOrders?.length ||
      payload.orders?.length ||
      payload.bills?.length,
    );

    if (hasLegacyPayload) {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL app.sync_applying = 'true';`);
          for (const shift of payload.shiftSessions ?? []) {
            const data = { ...shift, tenantId };
            await tx.shiftSession.upsert({
              where: { id: shift.id },
              create: data,
              update: {
                state: data.state,
                clockOutAt: data.clockOutAt,
                lateByMinutes: data.lateByMinutes,
                version: data.version,
              },
            });
          }

          for (const session of payload.tableSessions ?? []) {
            const data = { ...session, tenantId };
            await tx.tableSession.upsert({
              where: { id: session.id },
              create: data,
              update: {
                status: data.status,
                guestCount: data.guestCount,
                billRequestedAt: data.billRequestedAt,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                closeReason: data.closeReason,
                version: data.version,
              },
            });
          }

          for (const roomSession of payload.roomSessions ?? []) {
            const data = { ...roomSession, tenantId };
            await tx.roomSession.upsert({
              where: { id: roomSession.id },
              create: data,
              update: {
                status: data.status,
                billRequestedAt: data.billRequestedAt,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                version: data.version,
              },
            });
          }

          for (const outsideOrder of payload.outsideOrders ?? []) {
            const data = { ...outsideOrder, tenantId };
            await tx.outsideOrder.upsert({
              where: { id: outsideOrder.id },
              create: data,
              update: {
                status: data.status,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                version: data.version,
              },
            });
          }

          for (const order of payload.orders ?? []) {
            const { items = [], ...orderFields } = order;
            const orderData = { ...orderFields, tenantId };
            await tx.order.upsert({
              where: { id: order.id },
              create: orderData,
              update: {
                status: orderData.status,
                version: orderData.version,
              },
            });

            for (const item of items) {
              const { modifiers = [], ...itemFields } = item;
              const itemData = { ...itemFields, tenantId };
              await tx.orderItem.upsert({
                where: { id: item.id },
                create: itemData,
                update: {
                  state: itemData.state,
                  quantity: itemData.quantity,
                  acknowledgedAt: itemData.acknowledgedAt,
                  preparationStartedAt: itemData.preparationStartedAt,
                  readyAt: itemData.readyAt,
                  servedAt: itemData.servedAt,
                  cancelledAt: itemData.cancelledAt,
                  cancelledByMembershipId: itemData.cancelledByMembershipId,
                  cancellationReason: itemData.cancellationReason,
                  version: itemData.version,
                },
              });

              for (const mod of modifiers) {
                await tx.orderItemModifier.upsert({
                  where: { id: mod.id },
                  create: { ...mod, tenantId },
                  update: {},
                });
              }
            }
            ordersCount++;
          }

          for (const bill of payload.bills ?? []) {
            const { lines = [], payments = [], ...billFields } = bill;
            const billData = { ...billFields, tenantId };
            await tx.bill.upsert({
              where: { id: bill.id },
              create: billData,
              update: {
                status: billData.status,
                subtotalAmount: billData.subtotalAmount,
                cancelledAmount: billData.cancelledAmount,
                totalAmount: billData.totalAmount,
                amountPaid: billData.amountPaid,
                paidAt: billData.paidAt,
                closedAt: billData.closedAt,
                closedByMembershipId: billData.closedByMembershipId,
                reopenedAt: billData.reopenedAt,
                version: billData.version,
              },
            });

            for (const line of lines) {
              await tx.billLine.upsert({
                where: { id: line.id },
                create: { ...line, tenantId },
                update: {
                  quantity: line.quantity,
                  lineTotal: line.lineTotal,
                  chargeStatus: line.chargeStatus,
                },
              });
            }

            for (const payment of payments) {
              await tx.payment.upsert({
                where: { id: payment.id },
                create: { ...payment, tenantId },
                update: {
                  status: payment.status,
                  collectedAt: payment.collectedAt,
                  verifiedAt: payment.verifiedAt,
                  settledAt: payment.settledAt,
                  cancelledAt: payment.cancelledAt,
                  version: payment.version,
                },
              });
            }

            billsCount++;
          }
        },
        { timeout: 60_000, maxWait: 15_000 },
      );
    }

    return {
      success: true,
      outboxApplied,
      outboxSkipped,
      ordersSynced: ordersCount,
      billsSynced: billsCount,
      syncedAt: new Date().toISOString(),
    };
  }
}
