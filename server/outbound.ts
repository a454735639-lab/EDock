import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { Dispatcher } from 'undici';
import { getSettings, normalizeProxyUrl } from './store';

/**
 * EDock 自身出站请求的统一入口。
 *
 * 覆盖范围：镜像源探测、Docker Hub / GitHub 公开资料检索、registry API、AI 接口、
 * 版本检查等所有应用内 fetch。不覆盖 dockerd 拉镜像（由镜像加速器设置控制），
 * 也不改容器网络/系统代理——用户只填一个地址即可，无需重建容器。
 *
 * 安全约束：
 * - 只接受 http/https 代理，禁止 file/gopher 等危险协议；
 * - 本机/内网地址（AI 本地接口、探针、Docker socket 等）默认绕过代理；
 * - 凭据只留在服务端 settings.json（0600），前端只拿到脱敏展示。
 */

const agents = new Map<string, ProxyAgent>();

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** 本机与常见内网地址直连，避免把本地 AI / 探针 / 管理口流量送进代理。 */
export function shouldBypassProxy(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  if (LOCAL_HOSTS.has(host) || host.endsWith('.localhost')) return true;
  if (/^127\./.test(host) || host === '0.0.0.0') return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  return false;
}

function agentFor(proxyUrl: string): Dispatcher {
  const cached = agents.get(proxyUrl);
  if (cached) return cached;
  const agent = new ProxyAgent(proxyUrl);
  agents.set(proxyUrl, agent);
  // 代理地址很少变化；限制缓存避免配置反复修改时泄漏连接。
  if (agents.size > 8) {
    const oldest = agents.keys().next().value;
    if (oldest && oldest !== proxyUrl) {
      void agents.get(oldest)?.close();
      agents.delete(oldest);
    }
  }
  return agent;
}

export interface OutboundOptions extends RequestInit {
  /** 临时覆盖代理（用于设置页“测试此代理”），传空字符串表示强制直连。 */
  proxyOverride?: string;
  /**
   * 代理网络层故障（拒绝/超时/认证失败）时自动直连重试一次；默认开启。
   * 仅在网络层抛错时触发，HTTP 4xx/5xx 是正常响应，不重试。
   * 代理探测（testProxy）必须显式关闭，否则直连成功会掩盖代理故障。
   */
  fallbackDirect?: boolean;
}

/** 应用内统一 fetch：按当前设置决定是否走代理，失败原因原样抛出供上层处理。 */
export async function outboundFetch(url: string, init: OutboundOptions = {}): Promise<Response> {
  const { proxyOverride, fallbackDirect = true, ...requestInit } = init;
  const configured = proxyOverride === undefined ? getSettings().proxyUrl : proxyOverride;
  const proxy = typeof configured === 'string' ? configured.trim() : '';
  if (!proxy || shouldBypassProxy(url)) {
    return fetch(url, requestInit);
  }
  try {
    // undici 的 Response 与 DOM Response 结构兼容；这里统一为 DOM 类型供既有调用方使用。
    return await undiciFetch(url, { ...requestInit, dispatcher: agentFor(proxy) } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
  } catch (error) {
    if (!fallbackDirect) throw error;
    // 代理挂了不能拖垮 AI / 检索等功能：网络层失败时直连重试一次。
    // HTTP 错误不会走到这里（undici 对 4xx/5xx 正常 resolve），不会重复提交。
    return fetch(url, requestInit);
  }
}

/**
 * undici 的 fetch 只抛 "fetch failed"，真实原因（ECONNREFUSED / 超时 / 407 等）
 * 藏在 cause 链里。展开最后一层具体错误，并给出可操作的中文提示。
 */
export function describeProxyError(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && !seen.has(current); depth += 1) {
    seen.add(current);
    const message = current instanceof Error
      ? current.message
      : typeof current === 'string' ? current : '';
    if (message && !messages.includes(message)) messages.push(message);
    current = (current as { cause?: unknown } | null)?.cause;
  }
  const detail = messages.filter((message) => message !== 'fetch failed').at(-1)
    ?? messages.at(-1)
    ?? '连接失败';
  let hint = '';
  if (/ECONNREFUSED/i.test(detail)) hint = '连接被拒绝（该地址没有代理程序监听）';
  else if (/ETIMEDOUT|timeout|timed out/i.test(detail)) hint = '连接超时（地址不可达或被防火墙拦截）';
  else if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(detail)) hint = '域名解析失败';
  else if (/ECONNRESET|socket hang up/i.test(detail)) hint = '连接被重置';
  else if (/407|proxy authentication/i.test(detail)) hint = '代理认证失败（检查账号密码）';
  return hint ? `${hint} · ${detail}`.slice(0, 240) : detail.slice(0, 240);
}

/** 用指定代理探测官方 registry；返回可达性与延迟，供设置页即时反馈。 */
export async function testProxy(proxyUrl: string): Promise<{ ok: boolean; latencyMs: number; status?: number; error?: string }> {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) return { ok: false, latencyMs: 0, error: '代理地址无效：需为 http(s)://host:port（可含账号密码）' };
  const started = Date.now();
  try {
    const response = await outboundFetch('https://registry-1.docker.io/v2/', {
      proxyOverride: normalized,
      fallbackDirect: false, // 探测必须如实反映代理状态，不能被直连兜底掩盖。
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'manual',
    });
    return { ok: response.status < 500, latencyMs: Date.now() - started, status: response.status };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: describeProxyError(error) };
  }
}
