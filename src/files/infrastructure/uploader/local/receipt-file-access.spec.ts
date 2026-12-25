import {
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ReceiptFileAccessService } from './receipt-file-access.service';
import { IdentityContextService } from '../../../../identity/identity-context.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('receipt file JWT access', () => {
  function makeService(overrides?: {
    verify?: JwtService['verifyAsync'];
    getByUserId?: IdentityContextService['getByUserId'];
  }) {
    const jwtService = {
      verifyAsync:
        overrides?.verify ??
        jest.fn().mockResolvedValue({ id: USER_A }),
    } as unknown as JwtService;
    const configService = {
      getOrThrow: jest.fn().mockReturnValue('test-secret'),
    } as unknown as ConfigService;
    const identity = {
      getByUserId:
        overrides?.getByUserId ??
        jest.fn().mockResolvedValue({
          roleCode: 'CASHIER',
          tenantId: TENANT_A,
        }),
    } as unknown as IdentityContextService;

    return {
      service: new ReceiptFileAccessService(
        jwtService,
        configService,
        identity,
      ),
      jwtService,
      identity,
    };
  }

  it('should reject a missing Authorization header', async () => {
    const { service } = makeService();
    await expect(
      service.assertCanDownloadReceipt(undefined, TENANT_A),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('should reject a fake Bearer header that is not a real JWT', async () => {
    const { service } = makeService({
      verify: jest.fn().mockRejectedValue(new Error('invalid token')),
    });
    await expect(
      service.assertCanDownloadReceipt('Bearer hello', TENANT_A),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('should reject a valid staff token from another restaurant', async () => {
    const { service } = makeService({
      getByUserId: jest.fn().mockResolvedValue({
        roleCode: 'CASHIER',
        tenantId: TENANT_B,
      }),
    });
    await expect(
      service.assertCanDownloadReceipt('Bearer real-token', TENANT_A),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('should allow a valid staff token from the same restaurant', async () => {
    const { service } = makeService();
    await expect(
      service.assertCanDownloadReceipt('Bearer real-token', TENANT_A),
    ).resolves.toBeUndefined();
  });
});
