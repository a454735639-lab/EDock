import type { AppTemplate, VolumeMapping } from '../shared/types';
import { config } from './config';
import { AppError } from './errors';
import {
  hasTraversal,
  isAbsoluteHostPath,
  isDangerousHostPath,
  isPathInside,
  normalizeHostPath,
  normalizeRelativePath,
} from './hostpath';
import { getSettings } from './store';

export function containerName(app: Pick<AppTemplate, 'id'>): string {
  return `${config.containerPrefix}${app.id}`;
}

/** 部署时白名单 + 用户在设置页新增的白名单，始终合并生效。 */
export function allowedRoots(): string[] {
  return [...new Set([
    ...config.allowedHostPaths,
    ...getSettings().allowedHostPaths,
  ].map(normalizeHostPath).filter(Boolean))];
}

export function isInsideAllowedRoot(hostPath: string): boolean {
  const normalized = normalizeHostPath(hostPath);
  return allowedRoots().some((root) => isPathInside(normalized, root));
}

/** 默认数据目录：设置页可改，未配置或非法时回退到部署参数。 */
export function getDataRoot(): string {
  const stored = getSettings().dataRoot;
  if (stored && isAbsoluteHostPath(stored) && !isDangerousHostPath(stored) && isInsideAllowedRoot(stored)) {
    return normalizeHostPath(stored);
  }
  return config.hostDataRoot;
}

/** 设置页修改默认数据目录时的校验；合法后由调用方写回白名单。 */
export function validateDataRoot(input: string): string {
  const value = input.trim();
  if (!isAbsoluteHostPath(value)) {
    throw new AppError('默认数据目录必须是宿主机绝对路径，例如 /share/Container、/volume1/docker 或 C:/Docker', 400, 'INVALID_DATA_ROOT');
  }
  if (hasTraversal(value) || isDangerousHostPath(value)) {
    throw new AppError('默认数据目录不能是系统根目录或包含 ..', 400, 'DANGEROUS_DATA_ROOT');
  }
  return normalizeHostPath(value);
}

/**
 * 解析应用数据目录：
 * - 相对路径 → 默认数据目录/<容器名>/<相对路径>
 * - 绝对路径 → 必须在白名单内（部署参数或设置页新增）
 */
export function resolveVolumePath(app: AppTemplate, volume: VolumeMapping, override?: string): string {
  const requested = (override ?? volume.path).trim();
  if (!requested) throw new AppError('数据目录不能为空', 400, 'INVALID_VOLUME');
  if (isAbsoluteHostPath(requested)) {
    if (hasTraversal(requested) || isDangerousHostPath(requested)) {
      throw new AppError(`目录 ${requested} 不合法`, 400, 'INVALID_VOLUME');
    }
    const normalized = normalizeHostPath(requested);
    if (!isInsideAllowedRoot(normalized)) {
      throw new AppError(`目录 ${normalized} 不在允许范围内，请先在设置页放行该目录`, 403, 'PATH_NOT_ALLOWED');
    }
    return normalized;
  }
  const relative = normalizeRelativePath(requested);
  if (!relative) throw new AppError(`数据目录 ${requested} 不合法`, 400, 'INVALID_VOLUME');
  const shared = volume.shared?.trim().toLowerCase();
  if (shared) {
    if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(shared)) throw new AppError('共享卷的项目标识不合法', 400, 'INVALID_VOLUME');
    return normalizeHostPath(`${getDataRoot()}/${config.containerPrefix}${shared}/${relative}`);
  }
  return normalizeHostPath(`${getDataRoot()}/${containerName(app)}/${relative}`);
}

/** 安装前预览用的默认路径，不改变任何配置。 */
export function previewVolumePath(app: AppTemplate, volume: VolumeMapping, override?: string): string {
  return resolveVolumePath(app, volume, override);
}
