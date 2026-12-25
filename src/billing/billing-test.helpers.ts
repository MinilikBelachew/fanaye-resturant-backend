import { BillingAccessService } from './access/billing-access.service';
import { BillingGenerateService } from './generate/billing-generate.service';
import { BillingLinesService } from './lines/billing-lines.service';
import { BillingPaymentsService } from './payments/billing-payments.service';
import { BillingReadsService } from './reads/billing-reads.service';
import { BillingRequestsService } from './requests/billing-requests.service';
import { BillingRoomsService } from './rooms/billing-rooms.service';
import { BillingIdempotencyService } from './shared/billing-idempotency.service';
import { BillingService } from './billing.service';

export function createBillingServiceForTests(
  prisma: unknown,
  identity: unknown,
  opsNotify: unknown,
  dailyClose: unknown,
  verifyEt: unknown,
  casl: unknown,
  inventory: unknown,
  paymentBanks: unknown,
) {
  const access = new BillingAccessService(
    prisma as never,
    identity as never,
    casl as never,
  );
  const idempotency = new BillingIdempotencyService(prisma as never);
  const lines = new BillingLinesService(prisma as never);
  const requests = new BillingRequestsService(
    prisma as never,
    access,
    idempotency,
    opsNotify as never,
  );
  const reads = new BillingReadsService(
    prisma as never,
    access,
    casl as never,
    opsNotify as never,
  );
  const generate = new BillingGenerateService(
    prisma as never,
    access,
    idempotency,
    lines,
    casl as never,
    dailyClose as never,
    inventory as never,
  );
  const rooms = new BillingRoomsService(
    prisma as never,
    access,
    lines,
  );
  const payments = new BillingPaymentsService(
    prisma as never,
    access,
    idempotency,
    casl as never,
    dailyClose as never,
    verifyEt as never,
    paymentBanks as never,
    opsNotify as never,
  );
  return new BillingService(
    prisma as never,
    identity as never,
    opsNotify as never,
    dailyClose as never,
    verifyEt as never,
    casl as never,
    inventory as never,
    paymentBanks as never,
    access,
    idempotency,
    lines,
    requests,
    reads,
    generate,
    rooms,
    payments,
  );
}
