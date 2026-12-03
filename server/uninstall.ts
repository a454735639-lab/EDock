import crypto from 'node:crypto';
import type { UninstallPreview } from '../shared/types';

export type UninstallPreviewBase = Omit<UninstallPreview, 'hash'>;

/**
 * 卸载预览哈希只覆盖真正会被执行的风险内容。
 * generatedAt 每次读取预览都会变化，不能参与签名，否则后端复查时必然出现“预览已变化”。
 */
export function uninstallPreviewHash(base: UninstallPreviewBase): string {
  const { generatedAt: _generatedAt, ...stable } = base;
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}
