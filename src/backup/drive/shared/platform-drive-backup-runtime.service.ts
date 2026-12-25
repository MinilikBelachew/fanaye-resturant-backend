import { Injectable } from '@nestjs/common';

@Injectable()
export class PlatformDriveBackupRuntimeService {
  tableReady = false;
  backupRunning = false;
}
