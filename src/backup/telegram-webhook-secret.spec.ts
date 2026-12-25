import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TelegramBackupService } from './telegram-backup.service';

describe('Telegram webhook secret', () => {
  const originalSecret = process.env.TELEGRAM_WEBHOOK_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.TELEGRAM_WEBHOOK_SECRET;
    } else {
      process.env.TELEGRAM_WEBHOOK_SECRET = originalSecret;
    }
  });

  function serviceWithSecret(secret: string) {
    process.env.TELEGRAM_WEBHOOK_SECRET = secret;
    return new TelegramBackupService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
    );
  }

  it('should reject webhook calls when no secret is configured', () => {
    const service = serviceWithSecret('');
    expect(() => service.assertWebhookAuthorized('anything')).toThrow(
      UnauthorizedException,
    );
  });

  it('should reject a missing or wrong Telegram secret header', () => {
    const service = serviceWithSecret('webhook-secret-ok');
    expect(() => service.assertWebhookAuthorized(undefined)).toThrow(
      UnauthorizedException,
    );
    expect(() => service.assertWebhookAuthorized('wrong-secret')).toThrow(
      UnauthorizedException,
    );
  });

  it('should accept the matching Telegram secret header', () => {
    const service = serviceWithSecret('webhook-secret-ok');
    expect(() =>
      service.assertWebhookAuthorized('webhook-secret-ok'),
    ).not.toThrow();
  });
});
