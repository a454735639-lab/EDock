import { randomUUID } from 'node:crypto';

export function requestId(): string {
  return randomUUID().slice(0, 8);
}

export function log(level: 'info' | 'warn' | 'error', message: string, meta: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...meta });
  if (level === 'error') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}
