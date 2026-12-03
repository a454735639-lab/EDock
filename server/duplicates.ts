/**
 * 同款容器检测：主机上已有一个与待装应用同镜像族的存量容器（如用户此前在
 * Container Station 手动装过）。纯确定性逻辑，供安装预检与详情页提示使用；
 * 处置（自动换端口共存 / 手动移除副本）由用户在安装窗口显式选择。
 */
import { imageBaseName } from '../shared/image';
import type { AppTemplate, DuplicateContainerInfo } from '../shared/types';

export interface DuplicateScanItem {
  Names?: string[];
  State?: string;
  Image?: string;
  Ports?: { PublicPort?: number; PrivatePort?: number; Type?: string }[];
  Labels?: Record<string, string>;
}

export interface DuplicateScanOptions {
  containerPrefix: string;
  /** 已被任何应用登记绑定的容器名（不含前缀），视为有主，不再算“无主同款”。 */
  claimed: Set<string>;
}

function normalizeState(state?: string): DuplicateContainerInfo['state'] {
  if (state === 'running' || state === 'exited' || state === 'paused' || state === 'created') return state;
  return 'unknown';
}

/** 应用（含多容器项目的各服务）涉及的镜像族列表，去重。 */
export function appImageFamilies(app: Pick<AppTemplate, 'image' | 'stack'>): string[] {
  const images = app.stack ? app.stack.services.map((svc) => svc.image) : [app.image];
  return [...new Set(images.map((img) => imageBaseName(img)).filter(Boolean))];
}

/**
 * 从容器列表中筛出"无主的同款容器"：
 * - 排除 EDock 管理容器（edock.app 标签、前缀名、本应用期望的容器名与别名）
 * - 排除已被登记绑定的容器（claimed）
 * - 镜像族与应用任一镜像相同即视为同款
 */
export function selectDuplicateContainers(
  app: Pick<AppTemplate, 'id' | 'image' | 'stack' | 'aliases'>,
  containers: DuplicateScanItem[],
  options: DuplicateScanOptions,
): DuplicateContainerInfo[] {
  const families = new Set(appImageFamilies(app));
  if (!families.size) return [];
  const prefix = options.containerPrefix;
  const prefixBase = prefix.replace(/-+$/, '');
  // 本应用自己的期望容器名（单容器 / 套装各服务）与别名，绝不能算作"外部同款"。
  const selfNames = new Set<string>([
    `${prefix}${app.id}`,
    ...(app.stack ? app.stack.services.map((svc) => `${prefix}${app.id}-${svc.id}`) : []),
    ...(app.aliases ?? []),
  ]);

  const results: DuplicateContainerInfo[] = [];
  for (const item of containers) {
    const names = (item.Names ?? []).map((name) => name.replace(/^\//, '')).filter(Boolean);
    const name = names[0];
    if (!name) continue;
    if (item.Labels?.['edock.app']) continue;
    if (names.some((entry) => entry.startsWith(prefix) || entry === prefixBase || selfNames.has(entry))) continue;
    if (names.some((entry) => options.claimed.has(entry))) continue;
    if (!families.has(imageBaseName(item.Image ?? ''))) continue;
    results.push({
      name,
      state: normalizeState(item.State),
      image: item.Image ?? '',
      ports: (item.Ports ?? [])
        .filter((port) => Boolean(port.PublicPort))
        .map((port) => `${port.PublicPort}:${port.PrivatePort ?? '?'}/${port.Type ?? 'tcp'}`),
    });
  }
  return results;
}
