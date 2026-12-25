import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, join } from 'path';
import { TransferPaymentDto } from '../dto/payment.dto';
import { VerifyEtBank } from '../../verify-et/verify-et.types';

export function resolveVerifyBank(dto: TransferPaymentDto): VerifyEtBank {
  if (dto.bankProvider && dto.bankProvider !== 'other') {
    return dto.bankProvider as VerifyEtBank;
  }
  if (dto.transferChannel === 'TELEBIRR') return 'telebirr';
  return 'cbe';
}

export async function loadReceiptImage(
  storedPath: string,
): Promise<{ buffer: Buffer; mimeType: string; filename: string } | undefined> {
  if (/^https?:\/\//i.test(storedPath)) {
    const response = await fetch(storedPath);
    if (!response.ok) return undefined;
    const bytes = Buffer.from(await response.arrayBuffer());
    const mimeType =
      response.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
    return {
      buffer: bytes,
      mimeType,
      filename: basename(new URL(storedPath).pathname) || 'receipt.jpg',
    };
  }

  const filename = basename(storedPath);
  const candidates = [
    join(process.cwd(), 'files', filename),
    join(process.cwd(), storedPath.replace(/^[/\\]+/, '')),
  ];
  const diskPath = candidates.find((candidate) => existsSync(candidate));
  if (!diskPath) return undefined;

  const buffer = await readFile(diskPath);
  const ext = filename.split('.').pop()?.toLowerCase();
  const mimeType =
    ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  return { buffer, mimeType, filename };
}
