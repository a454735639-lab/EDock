import type { AppTemplate, VolumeMapping } from './types';

export interface VolumeEditorTarget {
  serviceId: string;
  serviceName: string;
  /** 与服务端 stackServiceOptions / Compose 解析器共用的覆盖键。 */
  optionKey: string;
  volume: VolumeMapping;
}

export interface VolumeEditorGroup {
  /** 仅供 React 状态和列表 key 使用，不直接作为安装参数。 */
  key: string;
  path: string;
  label: string;
  shared?: string;
  targets: VolumeEditorTarget[];
}

/**
 * 从真实挂载定义生成编辑模型：stack 只读服务级 volumes，单容器读顶层 volumes。
 * 同一个 shared + path 只显示一行；修改时扇出到全部引用服务，避免共享目录互相覆盖。
 */
export function volumeEditorGroups(app: AppTemplate): VolumeEditorGroup[] {
  const sources = app.stack?.services.map((service) => ({
    serviceId: service.id,
    serviceName: service.name,
    volumes: service.volumes,
  })) ?? [{ serviceId: app.id, serviceName: app.name, volumes: app.volumes }];
  const groups = new Map<string, VolumeEditorGroup>();
  for (const source of sources) {
    for (const volume of source.volumes) {
      const shared = app.stack ? volume.shared?.trim().toLowerCase() : undefined;
      const key = shared
        ? `shared:${shared}:${volume.path}`
        : `service:${source.serviceId}:${volume.path}`;
      const target: VolumeEditorTarget = {
        serviceId: source.serviceId,
        serviceName: source.serviceName,
        optionKey: app.stack ? `${source.serviceId}:${volume.path}` : volume.path,
        volume,
      };
      const existing = groups.get(key);
      if (existing) existing.targets.push(target);
      else groups.set(key, {
        key,
        path: volume.path,
        label: volume.label ?? (shared ? '共享数据' : source.serviceName),
        ...(shared ? { shared } : {}),
        targets: [target],
      });
    }
  }
  return [...groups.values()];
}

export function defaultVolumeValues(groups: VolumeEditorGroup[]): Record<string, string> {
  return Object.fromEntries(groups.map((group) => [group.key, group.path]));
}

/** 空白保持现有行为（不发送覆盖）；每个服务级键都由受控模型生成，不接受任意键。 */
export function volumeOptionOverrides(
  groups: VolumeEditorGroup[],
  values: Record<string, string>,
): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const group of groups) {
    const value = (values[group.key] ?? group.path).trim();
    if (!value || value === group.path) continue;
    for (const target of group.targets) entries.push([target.optionKey, value]);
  }
  return Object.fromEntries(entries);
}
