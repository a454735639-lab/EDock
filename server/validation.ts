import crypto from 'node:crypto';
import type { AppTemplate } from '../shared/types';
import { AppError } from './errors';

interface ValidationGrant {
  hash: string;
  appId: string;
  expiresAt: number;
}

const grants = new Map<string, ValidationGrant>();
const TTL_MS = 30 * 60 * 1000;

export function templateHash(template: AppTemplate): string {
  return crypto.createHash('sha256').update(JSON.stringify(template)).digest('hex');
}

export function issueValidationGrant(template: AppTemplate): { hash: string; token: string } {
  const hash = templateHash(template);
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  for (const [key, grant] of grants) if (grant.expiresAt <= now) grants.delete(key);
  grants.set(token, { hash, appId: template.id, expiresAt: now + TTL_MS });
  return { hash, token };
}

export function assertValidationGrant(template: AppTemplate, token: string): void {
  const grant = grants.get(token);
  if (!grant || grant.expiresAt <= Date.now()) {
    grants.delete(token);
    throw new AppError('验证报告不存在或已过期，请重新执行真实验证', 403, 'VALIDATION_REQUIRED');
  }
  if (grant.appId !== template.id || grant.hash !== templateHash(template)) {
    throw new AppError('模板在验证后发生变化，旧报告已失效，请重新验证', 409, 'TEMPLATE_HASH_CHANGED');
  }
}

export function consumeValidationGrant(token: string): void {
  grants.delete(token);
}
