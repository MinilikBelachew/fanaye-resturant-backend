import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PayrollService } from './payroll.service';

const CHECK_INTERVAL_MS = 15 * 60_000;
const INITIAL_DELAY_MS = 45_000;

@Injectable()
export class PayrollSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PayrollSchedulerService.name);
  private initialTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly payroll: PayrollService) {}

  onModuleInit() {
    if (process.env.JEST_WORKER_ID) return;
    this.initialTimer = setTimeout(() => {
      void this.tickSafely();
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref();

    this.pollTimer = setInterval(() => {
      void this.tickSafely();
    }, CHECK_INTERVAL_MS);
    this.pollTimer.unref();
    this.logger.log('Payroll auto-draft scheduler initialized (15m interval).');
  }

  onModuleDestroy() {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async tickSafely() {
    if (this.running) return;
    this.running = true;
    try {
      const summary = await this.payroll.runAutoDraftTick();
      if (summary.createdCount > 0) {
        this.logger.log(
          `Payroll auto-draft created ${summary.createdCount} draft run(s) across ${summary.checkedTenants} tenant(s).`,
        );
      }
    } catch (err) {
      this.logger.error(
        `Payroll auto-draft check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.running = false;
    }
  }
}
