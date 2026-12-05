import type { MirrorResult } from '../shared/types';
import { AppError } from './errors';
import { outboundFetch } from './outbound';

export const MIRROR_OPTIONS = [
  { id: 'none', label: '官方源', endpoint: 'https://registry-1.docker.io/v2/' },
  { id: 'docker.m.daocloud.io', label: 'DaoCloud', endpoint: 'https://docker.m.daocloud.io/v2/' },
  { id: 'docker.1ms.run', label: '1MS', endpoint: 'https://docker.1ms.run/v2/' },
  { id: 'hub.rat.dev', label: 'Rat.dev', endpoint: 'https://hub.rat.dev/v2/' },
  { id: 'docker.sparkcr.cn', label: 'Sparkcr（NAS 实测最快）', endpoint: 'https://docker.sparkcr.cn/v2/' },
] as const;

function endpointFor(id: string, customMirror?: string): string {
  if (id === 'custom') {
    const host = (customMirror ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(host)) {
      throw new AppError('请先填写有效的自定义加速器地址', 400, 'INVALID_MIRROR');
    }
    return `https://${host}/v2/`;
  }
  const option = MIRROR_OPTIONS.find((item) => item.id === id);
  if (!option) throw new AppError('未知的镜像加速器', 400, 'INVALID_MIRROR');
  return option.endpoint;
}

function labelFor(id: string): string {
  if (id === 'custom') return '自定义加速器';
  return MIRROR_OPTIONS.find((item) => item.id === id)?.label ?? id;
}

/** 对 registry 的 /v2/ 端点做连通性与延迟探测；401/403 说明服务可达。 */
export async function testMirror(id: string, customMirror?: string): Promise<MirrorResult> {
  const endpoint = endpointFor(id, customMirror);
  const started = Date.now();
  try {
    const response = await outboundFetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    const latencyMs = Date.now() - started;
    return {
      id,
      label: labelFor(id),
      endpoint,
      ok: response.status < 500,
      latencyMs,
      httpStatus: response.status,
    };
  } catch (error) {
    return {
      id,
      label: labelFor(id),
      endpoint,
      ok: false,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message.slice(0, 160) : '连接失败',
    };
  }
}

export function testAllMirrors(customMirror?: string): Promise<MirrorResult[]> {
  const ids: string[] = MIRROR_OPTIONS.map((item) => item.id);
  const custom = (customMirror ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (custom) ids.push('custom');
  return Promise.all(ids.map((id) => testMirror(id, custom)));
}
