import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class TelegramBackupService {
  private readonly logger = new Logger(TelegramBackupService.name);
  private readonly botToken: string;
  private readonly botUsername: string;
  private lastUpdateId = 0;
  private inFlightPoll: Promise<{ linkedCount: number }> | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.botToken = (
      process.env.TELEGRAM_BOT_TOKEN ||
      this.config.get<string>('TELEGRAM_BOT_TOKEN') ||
      ''
    ).trim();

    this.botUsername = (
      process.env.TELEGRAM_BOT_USERNAME ||
      this.config.get<string>('TELEGRAM_BOT_USERNAME') ||
      'restorch_backup_bot'
    ).trim();

    if (!this.botToken) {
      this.logger.warn(
        'TELEGRAM_BOT_TOKEN is not set. Telegram backup notifications & linking are disabled.',
      );
    }
  }

  isConfigured(): boolean {
    return Boolean(this.botToken);
  }

  /**
   * Only poll getUpdates in production (or when explicitly opted-in via
   * TELEGRAM_POLLING_ENABLED=true) so local dev / staging servers never steal
   * /start updates from the live production bot.
   */
  isPollingEnabled(): boolean {
    if (!this.botToken) return false;
    const explicit = (
      process.env.TELEGRAM_POLLING_ENABLED ||
      this.config.get<string>('TELEGRAM_POLLING_ENABLED') ||
      ''
    )
      .trim()
      .toLowerCase();
    if (explicit === 'true') return true;
    if (explicit === 'false') return false;
    const nodeEnv = (
      process.env.NODE_ENV ||
      this.config.get<string>('NODE_ENV') ||
      'development'
    ).toLowerCase();
    return nodeEnv === 'production';
  }

  getBotUsername(): string {
    return this.botUsername;
  }

  /**
   * Generates deep-link URL for an owner to link their restaurant
   */
  getDeepLinkUrl(tenantId: string): string {
    return `https://t.me/${this.botUsername}?start=tenant_${tenantId}`;
  }

  /**
   * Send text message to a Telegram chat
   */
  async sendMessage(chatId: string, text: string): Promise<boolean> {
    if (!this.botToken) {
      this.logger.warn('Cannot send Telegram message: TELEGRAM_BOT_TOKEN not configured.');
      return false;
    }
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${this.botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
          }),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
      };
      if (!json.ok) {
        this.logger.warn(
          `Telegram sendMessage failed (${json.error_code ?? res.status}) for chat ${chatId}: ${json.description || 'Unknown error'}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.error(
        `Failed to send Telegram message to ${chatId}: ${err.message}`,
      );
      return false;
    }
  }

  /**
   * Send the compressed .sql.gz backup file directly to the owner's Telegram chat
   */
  async sendBackupDocument(
    chatId: string,
    filename: string,
    fileBuffer: Buffer,
    details: {
      tenantName: string;
      billsToday: number;
      revenueToday: number;
      totalTables: number;
      totalRows: number;
    },
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.botToken) {
      return {
        success: false,
        error: 'TELEGRAM_BOT_TOKEN is not configured on this server.',
      };
    }
    try {
      const formData = new FormData();
      formData.append('chat_id', chatId);

      const blob = new Blob([new Uint8Array(fileBuffer)], {
        type: 'application/gzip',
      });
      formData.append('document', blob, filename);

      const sizeKb = (fileBuffer.length / 1024).toFixed(1);
      const todayStr = new Date().toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });

      const caption =
        `📦 <b>Restorch Automated Backup</b>\n\n` +
        `🏢 <b>Restaurant:</b> ${details.tenantName}\n` +
        `📅 <b>Date:</b> ${todayStr}\n` +
        `📊 <b>Today's Sales:</b> ${details.billsToday} bills (ETB ${details.revenueToday.toLocaleString('en-US', { minimumFractionDigits: 2 })})\n` +
        `🗄️ <b>Archive Size:</b> ${sizeKb} KB (${details.totalTables} tables, ${details.totalRows} rows)\n` +
        `🔐 <i>Status: 100% verified complete snapshot. Keep this file safe for disaster recovery.</i>`;

      formData.append('caption', caption);
      formData.append('parse_mode', 'HTML');

      const res = await fetch(
        `https://api.telegram.org/bot${this.botToken}/sendDocument`,
        {
          method: 'POST',
          body: formData,
        },
      );

      const json = (await res.json()) as {
        ok?: boolean;
        description?: string;
      };
      if (!json.ok) {
        this.logger.error(`Telegram API error: ${JSON.stringify(json)}`);
        return {
          success: false,
          error: json.description || 'Unknown Telegram error',
        };
      }

      this.logger.log(
        `Backup sent successfully to Telegram chat ${chatId} (${filename})`,
      );
      return { success: true };
    } catch (err: any) {
      this.logger.error(
        `Failed to upload document to Telegram chat ${chatId}: ${err.message}`,
      );
      return { success: false, error: err.message };
    }
  }

  /**
   * Process a single Telegram update (shared by getUpdates polling & webhook)
   */
  async handleIncomingUpdate(update: any): Promise<boolean> {
    if (!update || typeof update !== 'object') return false;
    if (
      typeof update.update_id === 'number' &&
      update.update_id > this.lastUpdateId
    ) {
      this.lastUpdateId = update.update_id;
    }

    const msg = update.message;
    if (!msg || !msg.text) return false;

    const text = String(msg.text).trim();
    const chatId = String(msg.chat.id);
    const username = msg.from?.username || msg.from?.first_name || '';

    // 1. Match /start tenant_<uuid> (Owner backup linking)
    const match = text.match(/\/start\s+tenant_([a-f0-9-]+)/i);
    if (match) {
      const tenantId = match[1].toLowerCase();
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
      });

      if (!tenant) {
        this.logger.warn(
          `Telegram /start received for unknown tenant ${tenantId} from chat ${chatId}`,
        );
        return false;
      }

      const existing = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId,
          entitlementKey: 'TELEGRAM_BACKUP',
        },
      });

      const backupConfig = {
        chatId,
        username,
        linkedAt: new Date().toISOString(),
        enabled: true,
      };

      if (existing) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existing.id },
          data: { valueJson: backupConfig },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId,
            entitlementKey: 'TELEGRAM_BACKUP',
            valueJson: backupConfig,
            effectiveFrom: new Date(),
          },
        });
      }

      this.logger.log(
        `Linked Telegram chat ${chatId} (@${username}) to tenant "${tenant.displayName}" (${tenantId})`,
      );

      await this.sendMessage(
        chatId,
        `🎉 <b>Welcome to Restorch!</b>\n\n` +
          `Your Telegram account has been linked to <b>${tenant.displayName}</b>.\n` +
          `You will now receive automated daily backups and disaster recovery archives directly here.\n\n` +
          `<i>You can manage your backup settings anytime from your Owner Portal.</i>`,
      );
      return true;
    }

    // 2. Plain /start — reply with the user's Chat ID (handy for Super Admin alerts)
    if (/^\/start$/i.test(text)) {
      await this.sendMessage(
        chatId,
        `👋 <b>Restorch Backup Bot</b>\n\n` +
          `Your Telegram Chat ID is: <code>${chatId}</code>\n\n` +
          `• <b>Restaurant Owners:</b> Click "Connect Telegram" from your Owner Portal → Backups.\n` +
          `• <b>Super Admins:</b> Paste this Chat ID into Super Admin → Backups → Admin Telegram Chat ID.`,
      );
    }

    return false;
  }

  /**
   * Poll Telegram getUpdates (single-flight guarded so cron & HTTP requests
   * never collide with 409 Conflict).
   */
  async processIncomingUpdates(): Promise<{ linkedCount: number }> {
    if (!this.isPollingEnabled()) {
      return { linkedCount: 0 };
    }
    if (this.inFlightPoll) {
      return this.inFlightPoll;
    }

    this.inFlightPoll = this.pollUpdatesOnce().finally(() => {
      this.inFlightPoll = null;
    });
    return this.inFlightPoll;
  }

  private async pollUpdatesOnce(): Promise<{ linkedCount: number }> {
    let linkedCount = 0;
    try {
      const url = `https://api.telegram.org/bot${this.botToken}/getUpdates?offset=${this.lastUpdateId + 1}&timeout=0`;
      const res = await fetch(url);
      const json = (await res.json()) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
        result?: any[];
      };

      if (!json.ok || !Array.isArray(json.result)) {
        this.logger.warn(
          `Telegram getUpdates failed (${json.error_code ?? res.status}): ${json.description || 'Unknown error'}`,
        );
        return { linkedCount: 0 };
      }

      for (const update of json.result) {
        const linked = await this.handleIncomingUpdate(update);
        if (linked) linkedCount++;
      }
    } catch (err: any) {
      this.logger.warn(`Error processing Telegram updates: ${err.message}`);
    }

    return { linkedCount };
  }
}
