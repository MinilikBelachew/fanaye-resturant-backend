import { OpsNotifyService } from '../realtime/ops-notify.service';
import { OpsEventTypeName } from '../realtime/ops-events';
import { branchRoom, managerRoom, tenantRoom } from '../realtime/ops-rooms';

export function emitInventoryEvent(
  opsNotify: OpsNotifyService,
  tenantId: string,
  branchId: string | null | undefined,
  type: OpsEventTypeName,
  title: string,
  body?: string | null,
  payload?: Record<string, unknown>,
) {
  try {
    opsNotify.broadcast({
      type,
      tenantId,
      branchId: branchId || '',
      severity: 'INFO',
      title,
      body,
      rooms: [
        tenantRoom(tenantId),
        ...(branchId ? [branchRoom(branchId), managerRoom(branchId)] : []),
      ],
      payload,
    });
  } catch {
    // Real-time broadcast should not block database operations
  }
}
