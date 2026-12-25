import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { ConfigService } from '@nestjs/config';

export function findPgDumpBinary(): string | null {
  const envBin = process.env.PG_DUMP_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  if (process.platform === 'win32') {
    const pgBase = 'C:\\Program Files\\PostgreSQL';
    if (fs.existsSync(pgBase)) {
      const versions = fs
        .readdirSync(pgBase)
        .sort((a, b) => Number(b) - Number(a));
      for (const v of versions) {
        const candidate = path.join(pgBase, v, 'bin', 'pg_dump.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }

  for (const candidate of ['/usr/bin/pg_dump', '/usr/local/bin/pg_dump']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'pg_dump';
}

export function getPgDumpDatabaseUrl(config: ConfigService): string {
  const raw = (
    process.env.DATABASE_URL ||
    config.get<string>('DATABASE_URL') ||
    ''
  ).trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    // Prisma appends ?schema=public which pg_dump rejects
    u.searchParams.delete('schema');
    return u.toString();
  } catch {
    return raw;
  }
}

export function execPgDump(
  pgDumpBin: string,
  dbUrl: string,
  outputPath: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      pgDumpBin,
      [
        '--format=custom',
        '--compress=9',
        '--no-owner',
        '--no-acl',
        `--file=${outputPath}`,
        dbUrl,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      reject(new Error(`Failed to run pg_dump: ${err.message}`));
    });
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `pg_dump exited with code ${code}: ${stderr.trim().slice(0, 400)}`,
          ),
        );
      }
    });
  });
}

/**
 * OpenSSL-compatible AES-256-CBC + PBKDF2-HMAC-SHA256 (100,000 iterations).
 * Decrypt on any Linux/Mac/Windows box with:
 * openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -md sha256 -in <file>.enc -out <file> -pass pass:<KEY>
 */
export function encryptFileOpenSslCompatible(
  inputPath: string,
  outputPath: string,
  passphrase: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(8);
    const keyIv = crypto.pbkdf2Sync(passphrase, salt, 100_000, 48, 'sha256');
    const key = keyIv.subarray(0, 32);
    const iv = keyIv.subarray(32, 48);

    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const input = fs.createReadStream(inputPath);
    const output = fs.createWriteStream(outputPath);

    output.write(Buffer.concat([Buffer.from('Salted__', 'ascii'), salt]));

    input.on('error', reject);
    cipher.on('error', reject);
    output.on('error', reject);
    output.on('finish', resolve);

    input.pipe(cipher).pipe(output);
  });
}
