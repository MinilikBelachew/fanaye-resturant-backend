export type PlatformBackupInterval =
  | 'EVERY_6_HOURS'
  | 'TWICE_DAILY'
  | 'DAILY'
  | 'WEEKLY'
  | 'MANUAL';

export interface PlatformBackupHistoryItem {
  id: string;
  fileName: string;
  driveFileId?: string;
  webViewLink?: string;
  sizeBytes: number;
  encrypted: boolean;
  durationMs: number;
  status: 'SUCCESS' | 'FAILED';
  error?: string;
  triggeredBy: 'MANUAL' | 'CRON';
  createdAt: string;
}

export interface StoredDriveBackupConfig {
  connected: boolean;
  email?: string;
  displayName?: string;
  refreshTokenEnc?: string;
  folderId?: string;
  folderName: string;
  folderUrl?: string;
  enabled: boolean;
  interval: PlatformBackupInterval;
  sendHour: number;
  retentionCount: number;
  encryptBackups: boolean;
  telegramChatId?: string;
  connectedAt?: string;
  lastBackupAt?: string;
  lastBackupStatus?: 'SUCCESS' | 'FAILED' | 'NEVER';
  lastBackupError?: string | null;
  lastBackupFileName?: string | null;
  lastBackupSizeBytes?: number | null;
  lastBackupWebViewLink?: string | null;
  history: PlatformBackupHistoryItem[];
}
