import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';

@Injectable()
export class PlatformDriveBackupCryptoService {
  constructor(private readonly config: ConfigService) {}

  getClientId(): string {
    return (
      process.env.GDRIVE_BACKUP_CLIENT_ID ||
      this.config.get<string>('GDRIVE_BACKUP_CLIENT_ID') ||
      ''
    ).trim();
  }

  getClientSecret(): string {
    return (
      process.env.GDRIVE_BACKUP_CLIENT_SECRET ||
      this.config.get<string>('GDRIVE_BACKUP_CLIENT_SECRET') ||
      ''
    ).trim();
  }

  getEncryptionPassphrase(): string {
    return (
      process.env.PLATFORM_BACKUP_ENCRYPTION_KEY ||
      this.config.get<string>('PLATFORM_BACKUP_ENCRYPTION_KEY') ||
      ''
    ).trim();
  }

  getTokenSecret(): Buffer {
    const raw =
      this.getEncryptionPassphrase() ||
      process.env.AUTH_JWT_SECRET ||
      process.env.GDRIVE_BACKUP_CLIENT_SECRET ||
      'restorch-drive-token-key';
    return crypto.createHash('sha256').update(raw).digest();
  }

  getRedirectUri(): string {
    const explicit = (
      process.env.GDRIVE_BACKUP_REDIRECT_URI ||
      this.config.get<string>('GDRIVE_BACKUP_REDIRECT_URI') ||
      ''
    ).trim();
    if (explicit) return explicit;
    const backendDomain = (
      process.env.BACKEND_DOMAIN ||
      this.config.get<string>('BACKEND_DOMAIN') ||
      'http://localhost:3001'
    ).replace(/\/+$/, '');
    const apiPrefix = (
      process.env.API_PREFIX ||
      this.config.get<string>('API_PREFIX') ||
      'backend'
    ).replace(/^\/+|\/+$/g, '');
    return `${backendDomain}/${apiPrefix}/v1/backup/super-admin/gdrive/callback`;
  }

  getFrontendRedirectBase(locale = 'en'): string {
    const frontendDomain = (
      process.env.FRONTEND_DOMAIN ||
      this.config.get<string>('FRONTEND_DOMAIN') ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    const safeLocale = ['en', 'am', 'ru', 'uz'].includes(locale)
      ? locale
      : 'en';
    return `${frontendDomain}/${safeLocale}/super-admin/backups`;
  }

  encryptToken(plain: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getTokenSecret(), iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
  }

  decryptToken(encoded: string): string {
    const buf = Buffer.from(encoded, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.getTokenSecret(),
      iv,
    );
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      'utf8',
    );
  }

  signState(payload: { userId: string; locale: string; exp: number }): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getTokenSecret())
      .update(body)
      .digest('base64url');
    return `${body}.${sig}`;
  }

  verifyState(state: string): { userId: string; locale: string } {
    const [body, sig] = (state || '').split('.');
    if (!body || !sig) {
      throw new BadRequestException('Invalid OAuth state.');
    }
    const expected = crypto
      .createHmac('sha256', this.getTokenSecret())
      .update(body)
      .digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (
      sigBuf.length !== expBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expBuf)
    ) {
      throw new BadRequestException('Invalid OAuth state signature.');
    }
    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as { userId: string; locale: string; exp: number };
    if (!parsed.exp || Date.now() > parsed.exp) {
      throw new BadRequestException('OAuth state expired. Please try again.');
    }
    return { userId: parsed.userId, locale: parsed.locale || 'en' };
  }
}
