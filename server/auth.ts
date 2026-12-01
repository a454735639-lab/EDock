import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config';
import { ForbiddenError, UnauthorizedError } from './errors';

const COOKIE_NAME = 'edock_session';
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

function sign(payload: string): string {
  return crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function timingSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

const attempts = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(key: string): void {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
    return;
  }
  entry.count += 1;
  if (entry.count > 10) throw new ForbiddenError('尝试次数过多，请 5 分钟后再试');
}

export function passwordMatches(input: string): boolean {
  return timingSafeEqual(input, config.password);
}

export function createSession(res: Response): void {
  const payload = Buffer.from(String(Date.now() + MAX_AGE_MS)).toString('base64url');
  const token = `${payload}.${sign(payload)}`;
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: MAX_AGE_MS,
    path: '/',
  });
}

export function clearSession(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

export function isAuthenticated(req: Request): boolean {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token || !token.includes('.')) return false;
  const [payload, signature] = token.split('.');
  if (!payload || !signature || !timingSafeEqual(signature, sign(payload))) return false;
  const expiresAt = Number(Buffer.from(payload, 'base64url').toString('utf8'));
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!isAuthenticated(req)) {
    next(new UnauthorizedError());
    return;
  }
  next();
}

/** 自定义头 + Origin 校验，阻止跨站触发管理操作。 */
export function requireCsrf(req: Request, _res: Response, next: NextFunction): void {
  if (req.get('x-requested-with') !== 'EDock') {
    next(new ForbiddenError('缺少 EDock 请求标识'));
    return;
  }
  const origin = req.get('origin');
  if (origin) {
    const expectedHost = req.get('host');
    try {
      if (new URL(origin).host !== expectedHost) {
        next(new ForbiddenError('请求来源不被允许'));
        return;
      }
    } catch {
      next(new ForbiddenError('请求来源无效'));
      return;
    }
  }
  next();
}
