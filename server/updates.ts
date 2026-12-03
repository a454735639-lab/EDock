import { AppError } from './errors';
import { outboundFetch } from './outbound';
import { applyImageTag, splitImageTag } from '../shared/image';
import type { AppTemplate, ImageTagListResult } from '../shared/types';

export interface UpdateCheck {
  image: string;
  repo: string;
  currentTag: string;
  latestTag?: string;
  upToDate?: boolean;
  /** 当前是 latest 等浮动标签，无法做版本比较 */
  floating: boolean;
  checkedAt: string;
  error?: string;
}

const ARCH_SUFFIX = /-(amd64|arm64|arm32v\d+|armv\d+|i386|ppc64le|s390x|riscv64|x86_64|aarch64|win.*)$/i;

/** 拆出 Docker Hub API 用的 repo 与当前 tag；忽略 registry 域名与 digest。 */
export function splitImageForHub(image: string): { repo: string; tag: string } {
  const [namePart] = image.split('@');
  let segments = namePart.split('/').filter(Boolean);
  // 去掉 registry 域名（含 . 或 : 或 localhost）
  if (segments.length > 1 && /[.:]|^localhost$/i.test(segments[0]!)) segments = segments.slice(1);
  const last = segments[segments.length - 1]!;
  const hasTag = last.includes(':');
  const tag = hasTag ? last.split(':').pop()! : 'latest';
  const base = hasTag ? segments.slice(0, -1).concat(last.split(':').slice(0, -1)).join('/') : segments.join('/');
  const repo = base.includes('/') ? base : `library/${base}`;
  return { repo, tag };
}

export interface ImageRegistryParts {
  registry: string;
  repo: string;
  tag: string;
}

/** 保留真实 registry，供 GHCR、Quay 等 v2 仓库查询；Docker Hub 官方镜像补 library/。 */
export function splitImageRegistry(image: string): ImageRegistryParts {
  const { base, tag } = splitImageTag(image);
  const segments = base.split('/').filter(Boolean);
  const hasRegistry = segments.length > 1 && /[.:]|^localhost$/i.test(segments[0]!);
  const registry = hasRegistry ? segments[0]!.toLowerCase() : 'docker.io';
  const repository = (hasRegistry ? segments.slice(1) : segments).join('/');
  return { registry, repo: registry === 'docker.io' && !repository.includes('/') ? `library/${repository}` : repository, tag };
}

/** 多容器只允许改变 Web 主服务，数据库等依赖镜像永远不参与版本选择。 */
export function versionSourceImage(app: AppTemplate): string {
  if (app.stack) {
    const service = app.stack.services.find((item) => item.id === app.stack!.webService);
    if (!service) throw new AppError('多容器模板缺少 Web 主服务', 422, 'INVALID_STACK_WEB_SERVICE');
    return service.tag ? applyImageTag(service.image, service.tag) : service.image;
  }
  return app.tag ? applyImageTag(app.image, app.tag) : app.image;
}

/** 默认版本与 latest 固定在前面；其余标签保持仓库返回顺序，过滤不能交给安装接口的非法值。 */
export function normalizeImageTags(tags: string[], defaultTag: string): string[] {
  const valid = tags
    .map((tag) => tag.trim())
    .filter((tag) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tag));
  return [...new Set([defaultTag, 'latest', ...valid])].slice(0, 80);
}

/** 数字感知的版本比较：返回 >0 表示 a 更新。 */
export function compareVersions(a: string, b: string): number {
  const tokenize = (value: string) => value.toLowerCase().replace(/^v/, '').split(/[.+_-]/).filter(Boolean);
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  const length = Math.max(tokensA.length, tokensB.length);
  for (let index = 0; index < length; index += 1) {
    const tokenA = tokensA[index];
    const tokenB = tokensB[index];
    if (tokenA === tokenB) continue;
    if (tokenA === undefined || tokenB === undefined) {
      // 一方耗尽：若长方多出的段落全是预发布标记（1.2 vs 1.2-beta），短方视为更新
      const longer = tokenA === undefined ? tokensB.slice(index) : tokensA.slice(index);
      const preRelease = longer.every((token) => ['beta', 'alpha', 'rc', 'dev', 'pre'].includes(token));
      const shorterIsA = tokenA === undefined;
      if (preRelease) return shorterIsA ? 1 : -1;
      return shorterIsA ? -1 : 1;
    }
    const numericA = /^\d+$/.test(tokenA);
    const numericB = /^\d+$/.test(tokenB);
    if (numericA && numericB) return Number(tokenA) - Number(tokenB);
    if (numericA !== numericB) return numericA ? -1 : 1; // 稳定段优先于字母后缀（1.2 > 1.2-beta → 视为更新）
    return tokenA < tokenB ? -1 : 1;
  }
  return 0;
}

/** 从 Docker Hub 标签列表选出最新稳定版本 tag。 */
export function selectLatestTag(tags: string[], currentTag: string): string | undefined {
  const candidates = tags.filter((tag) => {
    if (!tag || tag === 'latest' || tag === currentTag) return false;
    if (ARCH_SUFFIX.test(tag) || /sha256|alpine$/.test(tag) && !/^\d/.test(tag)) return false;
    // 只接受版本形态的 tag：v1.2 / 1.2.3 / 20240101
    return /^v?\d+([._-]?\d+)*$/.test(tag) || /^v?\d+(\.\d+){1,3}[-_.].*$/.test(tag);
  });
  if (!candidates.length) return undefined;
  // 稳定版优先：存在任何稳定版本时，绝不把 beta/alpha/rc/nightly 当作最新
  const stable = candidates.filter((tag) => !/[-_.](beta|alpha|rc|dev|pre|nightly|unstable|canary)/i.test(tag));
  const pool = stable.length ? stable : candidates;
  return pool.sort((a, b) => compareVersions(b, a))[0];
}

/** 查询最新版本：优先 Docker Hub API；网络受限时降级到支持 tags/list 的国内镜像源。 */
export async function checkAppUpdate(app: AppTemplate): Promise<UpdateCheck> {
  const { repo, tag } = splitImageForHub(app.image);
  const base: UpdateCheck = {
    image: app.image,
    repo,
    currentTag: tag,
    floating: tag === 'latest' || !/^v?\d/.test(tag),
    checkedAt: new Date().toISOString(),
  };
  if (base.floating) return base;

  // 1) Docker Hub API
  const hub = await fetchJson(`https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated`, 12_000);
  if (hub.ok) {
    try {
      const payload = hub.data as { results?: Array<{ name?: string }> };
      const tags = (payload.results ?? []).map((item) => String(item.name ?? '')).filter(Boolean);
      if (tags.length) return finish(base, tags, tag);
    } catch { /* 落入镜像源降级 */ }
  }

  // 2) 支持匿名 tags/list 的镜像源（NAS 直连 Docker Hub 常被墙）
  for (const mirror of ['docker.1ms.run', 'docker.1panel.live']) {
    const result = await fetchJson(`https://${mirror}/v2/${repo}/tags/list?n=1000`, 12_000);
    if (result.ok) {
      try {
        const payload = result.data as { name?: string; tags?: string[] };
        if (Array.isArray(payload.tags) && payload.tags.length) {
          return finish(base, payload.tags, tag);
        }
      } catch { /* 尝试下一个镜像源 */ }
    }
  }

  return { ...base, error: `无法查询镜像版本：Docker Hub（${hub.error ?? '不可达'}）与备用镜像源均不可用` };
}

/**
 * 部署版本候选：优先 Docker Hub API，其余仓库走标准 Registry v2 tags/list。
 * 查询失败不阻断详情页，返回模板默认版本与 latest，前端继续提供手动输入。
 */
export async function listImageTags(app: AppTemplate): Promise<ImageTagListResult> {
  const image = versionSourceImage(app);
  const { registry, repo, tag } = splitImageRegistry(image);
  const base: ImageTagListResult = {
    image,
    registry,
    repo,
    defaultTag: tag,
    tags: normalizeImageTags([], tag),
    source: registry === 'docker.io' ? 'docker-hub' : 'registry',
    checkedAt: new Date().toISOString(),
  };
  if (!repo || !publicRegistryHost(registry)) {
    return { ...base, source: 'fallback', error: '该镜像仓库不支持安全的在线标签查询，请手动输入版本' };
  }

  try {
    let tags: string[] = [];
    if (registry === 'docker.io') {
      const hub = await fetchJson(`https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated`, 8_000);
      if (hub.ok) {
        const payload = hub.data as { results?: Array<{ name?: string }> };
        tags = (payload.results ?? []).map((item) => String(item.name ?? '')).filter(Boolean);
      }
      if (!tags.length) {
        const errors = [hub.error ?? '未返回标签'];
        for (const mirror of ['docker.1ms.run', 'docker.1panel.live']) {
          try {
            tags = await fetchRegistryTags(mirror, repo);
            if (tags.length) break;
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
        if (!tags.length) throw new Error(errors.join('；'));
      }
    } else {
      tags = await fetchRegistryTags(registry, repo);
    }
    if (!tags.length) throw new Error('仓库未返回可用标签');
    return { ...base, tags: normalizeImageTags(tags, tag), checkedAt: new Date().toISOString() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      source: 'fallback',
      checkedAt: new Date().toISOString(),
      error: `在线版本查询失败：${message.slice(0, 180)}；可继续使用默认版本或手动输入`,
    };
  }
}

function publicRegistryHost(registry: string): boolean {
  const host = registry.toLowerCase().replace(/:\d+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(host);
}

async function fetchRegistryResponse(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    return await outboundFetch(url, { signal: controller.signal, headers: { Accept: 'application/json', ...headers } });
  } finally {
    clearTimeout(timer);
  }
}

/** 匿名 Registry v2 查询，支持 Docker/GHCR 常见的 Bearer token 挑战；不保存任何凭据。 */
async function fetchRegistryTags(registry: string, repo: string): Promise<string[]> {
  if (!publicRegistryHost(registry)) throw new Error('私有或本机仓库请手动输入版本');
  const endpoint = `https://${registry}/v2/${repo}/tags/list?n=100`;
  let response = await fetchRegistryResponse(endpoint);
  if (response.status === 401) {
    const challenge = response.headers.get('www-authenticate') ?? '';
    if (!/^Bearer\s/i.test(challenge)) throw new Error('仓库需要认证，无法匿名读取标签');
    const parameters = Object.fromEntries([...challenge.matchAll(/([a-z]+)="([^"]*)"/gi)].map((match) => [match[1]!.toLowerCase(), match[2]!]));
    if (!parameters.realm) throw new Error('仓库认证挑战缺少 token 地址');
    const tokenUrl = new URL(parameters.realm);
    if (tokenUrl.protocol !== 'https:' || !publicRegistryHost(tokenUrl.hostname)) throw new Error('仓库 token 地址不受信任');
    tokenUrl.searchParams.set('scope', `repository:${repo}:pull`);
    if (parameters.service) tokenUrl.searchParams.set('service', parameters.service);
    const tokenResponse = await fetchRegistryResponse(tokenUrl.toString());
    if (!tokenResponse.ok) throw new Error(`匿名 token 获取失败：HTTP ${tokenResponse.status}`);
    const tokenPayload = await tokenResponse.json() as { token?: string; access_token?: string };
    const token = tokenPayload.token ?? tokenPayload.access_token;
    if (!token) throw new Error('仓库未返回匿名 token');
    response = await fetchRegistryResponse(endpoint, { Authorization: `Bearer ${token}` });
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as { tags?: string[] };
  return Array.isArray(payload.tags) ? payload.tags.filter((tag): tag is string => typeof tag === 'string') : [];
}

function finish(base: UpdateCheck, tags: string[], tag: string): UpdateCheck {
  const latestTag = selectLatestTag(tags, tag);
  if (!latestTag) return { ...base, latestTag: undefined, upToDate: true };
  return { ...base, latestTag, upToDate: compareVersions(latestTag, tag) <= 0 };
}

async function fetchJson(url: string, timeoutMs: number): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await outboundFetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    return { ok: true, data: await response.json() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: /abort/i.test(message) ? '超时' : message.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

export function assertUpdateCheck(update: UpdateCheck): void {
  if (update.error) throw new AppError(update.error, 502, 'UPDATE_CHECK_FAILED');
}
