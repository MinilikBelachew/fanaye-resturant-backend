import { OutboxChangeDto } from '../sync-outbox.service';

export interface PullCloudDto {
  cloudUrl: string;
  tenantId: string;
  token?: string;
  downloadImages?: boolean;
}

export interface FirstTimeSetupDto {
  cloudUrl: string;
  email: string;
  password: string;
  downloadImages?: boolean;
}

export interface SyncConfigDto {
  cloudSyncUrl?: string;
  tenantId?: string;
  cloudSyncToken?: string;
  offlineSyncEnabled?: boolean;
}

export interface SyncPushPayload {
  tenantId?: string;
  outboxItems?: OutboxChangeDto[];
  shiftSessions?: any[];
  tableSessions?: any[];
  roomSessions?: any[];
  outsideOrders?: any[];
  orders?: any[];
  bills?: any[];
}

export interface SyncUploadFileDto {
  tenantId?: string;
  fileId: string;
  filename?: string;
  base64Data: string;
}
