import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { isAbsoluteHostPath, isDangerousHostPath, normalizeHostPath } from './hostpath';
import { sanitizeTemplate } from './template';
import type { AppResourceRecord, AppTemplate, PublicSettings, Settings } from '../shared/types';

const SETTINGS_FILE = path.join(config.dataDir, 'settings.json');
const SECRETS_FILE = path.join(config.dataDir, 'app-secrets.json');
const SECRET_STORE_FILE = path.join(config.dataDir, 'app-secret-store.json');
const CUSTOM_APPS_FILE = path.join(config.dataDir, 'custom-apps.json');
const RESOURCES_FILE = path.join(config.dataDir, 'app-resources.json');

const defaultSettings: Settings = {
  mirror: 'docker.m.daocloud.io',
  customMirror: '',
  dataRoot: normalizeHostPath(config.hostDataRoot),
  allowedHostPaths: [],
  proxyUrl: '',
  ai: { baseUrl: '', apiKey: '', model: '' },
  updatedAt: new Date(0).toISOString(),
};

function ensureDir(): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
}

function readJson<T>(file: string, fallback: T): T {
  ensureDir();
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeAtomic(file: string, value: unknown): void {
  ensureDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 校验并规范化代理地址；返回 null 表示无效，'' 表示清空。 */
export function normalizeProxyUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || !url.port || !/^\d+$/.test(url.port)) return null;
    const port = Number(url.port);
    if (port < 1 || port > 65535) return null;
    if (value.length > 500) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 展示用：隐藏代理凭据，避免回显到前端。 */
export function maskProxyUrl(raw: string): string {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.password) url.password = '******';
    else if (url.username) url.username = '******';
    return url.toString();
  } catch {
    return '';
  }
}

export function getSettings(): Settings {
  const stored = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  return {
    ...defaultSettings,
    ...stored,
    dataRoot: stored.dataRoot && isAbsoluteHostPath(stored.dataRoot) && !isDangerousHostPath(stored.dataRoot)
      ? normalizeHostPath(stored.dataRoot)
      : defaultSettings.dataRoot,
    allowedHostPaths: Array.isArray(stored.allowedHostPaths) ? stored.allowedHostPaths : [],
    proxyUrl: normalizeProxyUrl(stored.proxyUrl) ?? '',
    ai: { ...defaultSettings.ai, ...(stored.ai ?? {}) },
  };
}

export function publicSettings(settings: Settings = getSettings()): PublicSettings {
  return {
    mirror: settings.mirror,
    customMirror: settings.customMirror,
    dataRoot: settings.dataRoot,
    allowedHostPaths: settings.allowedHostPaths,
    proxyConfigured: Boolean(settings.proxyUrl),
    proxyDisplay: maskProxyUrl(settings.proxyUrl),
    ai: {
      baseUrl: settings.ai.baseUrl,
      model: settings.ai.model,
      configured: Boolean(settings.ai.baseUrl && settings.ai.model),
    },
    updatedAt: settings.updatedAt,
  };
}

export type SettingsPatch = Partial<Pick<Settings, 'mirror' | 'customMirror' | 'dataRoot' | 'allowedHostPaths' | 'proxyUrl'>> & {
  ai?: Partial<Settings['ai']>;
};

export function updateSettings(patch: SettingsPatch): Settings {
  const current = getSettings();
  const next: Settings = {
    ...current,
    ...patch,
    dataRoot: patch.dataRoot ? normalizeHostPath(patch.dataRoot) : current.dataRoot,
    allowedHostPaths: patch.allowedHostPaths
      ? [...new Set(patch.allowedHostPaths.map(normalizeHostPath))]
      : current.allowedHostPaths,
    proxyUrl: patch.proxyUrl === undefined ? current.proxyUrl : (normalizeProxyUrl(patch.proxyUrl) ?? ''),
    ai: { ...current.ai, ...(patch.ai ?? {}) },
    updatedAt: new Date().toISOString(),
  };
  writeAtomic(SETTINGS_FILE, next);
  return next;
}

export function saveAppSecret(appId: string, secret: string): void {
  const secrets = readJson<Record<string, string>>(SECRETS_FILE, {});
  secrets[appId] = secret;
  writeAtomic(SECRETS_FILE, secrets);
}

export function getAppSecret(appId: string): string | undefined {
  return readJson<Record<string, string>>(SECRETS_FILE, {})[appId];
}

export function getAppSecretStore(appId: string): Record<string, string> {
  const stores = readJson<Record<string, Record<string, string>>>(SECRET_STORE_FILE, {});
  return { ...(stores[appId] ?? {}) };
}

export function saveAppSecretStore(appId: string, secrets: Record<string, string>): void {
  const stores = readJson<Record<string, Record<string, string>>>(SECRET_STORE_FILE, {});
  stores[appId] = { ...secrets };
  writeAtomic(SECRET_STORE_FILE, stores);
}

export function clearAppSecrets(appId: string): void {
  const legacy = readJson<Record<string, string>>(SECRETS_FILE, {});
  const stores = readJson<Record<string, Record<string, string>>>(SECRET_STORE_FILE, {});
  delete legacy[appId];
  delete stores[appId];
  writeAtomic(SECRETS_FILE, legacy);
  writeAtomic(SECRET_STORE_FILE, stores);
}

export function getAppResources(appId: string): AppResourceRecord | undefined {
  const records = readJson<Record<string, AppResourceRecord>>(RESOURCES_FILE, {});
  const record = records[appId];
  return record?.version === 1 && record.appId === appId ? {
    ...record,
    ownedDataRoots: [...record.ownedDataRoots],
    preservedPaths: [...record.preservedPaths],
    containers: [...record.containers],
    networks: [...record.networks],
    ...(record.oneShotCompletions ? {
      oneShotCompletions: Object.fromEntries(Object.entries(record.oneShotCompletions)
        .filter(([, completion]) => completion?.exitCode === 0 && typeof completion.finishedAt === 'string')
        .map(([serviceId, completion]) => [serviceId, { ...completion }])),
    } : {}),
  } : undefined;
}

export function listAppResourceIds(): string[] {
  return Object.keys(readJson<Record<string, AppResourceRecord>>(RESOURCES_FILE, {}));
}

export function saveAppResources(record: AppResourceRecord): void {
  const records = readJson<Record<string, AppResourceRecord>>(RESOURCES_FILE, {});
  records[record.appId] = record;
  writeAtomic(RESOURCES_FILE, records);
}

export function clearAppResources(appId: string): void {
  const records = readJson<Record<string, AppResourceRecord>>(RESOURCES_FILE, {});
  delete records[appId];
  writeAtomic(RESOURCES_FILE, records);
}

export function getCustomApps(): AppTemplate[] {
  const raw = readJson<unknown>(CUSTOM_APPS_FILE, []);
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    try {
      // 兼容已保存的旧模板，保留其日志、启停和卸载入口；安装路径仍会单独阻止不支持的镜像。
      // allowDockerSocket：入库链路（validate/custom）已只允许经官方证据校准的候选携带该字段，
      // 读取时必须保留，否则任何一次重新保存都会把已入库模板的 socket 能力静默剥掉。
      return [sanitizeTemplate(item, 'custom', {
        allowExistingStackOnly: true,
        allowDockerSocket: true,
        // 只有通过真实验证并携带一次性入库凭证的 host 模板能写入；重读不能再次剥离。
        allowHostNetwork: true,
        // devices/privileged 同理：入库前已由部署原文证据链与真实验证把关，重读不能静默剥离。
        allowDevices: true,
        allowPrivileged: true,
      })];
    } catch {
      return [];
    }
  });
}

export function saveCustomApp(template: AppTemplate): AppTemplate[] {
  const apps = getCustomApps().filter((item) => item.id !== template.id);
  apps.push(template);
  writeAtomic(CUSTOM_APPS_FILE, apps);
  return apps;
}

export function removeCustomApp(id: string): AppTemplate[] {
  const apps = getCustomApps().filter((item) => item.id !== id);
  writeAtomic(CUSTOM_APPS_FILE, apps);
  return apps;
}

export function exportData(): { version: string; settings: PublicSettings; customApps: AppTemplate[] } {
  return {
    version: config.version,
    settings: publicSettings(),
    customApps: getCustomApps(),
  };
}

export function importData(payload: unknown): { apps: number; skipped: number } {
  if (!payload || typeof payload !== 'object') throw new Error('导入内容格式不正确');
  const input = payload as { settings?: Partial<PublicSettings>; customApps?: unknown };
  const patch: SettingsPatch = {};
  if (input.settings?.mirror) patch.mirror = input.settings.mirror;
  if (typeof input.settings?.customMirror === 'string') patch.customMirror = input.settings.customMirror;
  // 代理凭据不会出现在导出文件里（PublicSettings 只有展示值），因此导入时只接受显式 url。
  if (input.settings && 'proxyUrl' in input.settings) {
    const normalized = normalizeProxyUrl((input.settings as Record<string, unknown>).proxyUrl);
    if (normalized !== null) patch.proxyUrl = normalized;
  }
  if (input.settings?.dataRoot && isAbsoluteHostPath(input.settings.dataRoot) && !isDangerousHostPath(input.settings.dataRoot)) {
    patch.dataRoot = normalizeHostPath(input.settings.dataRoot);
    patch.allowedHostPaths = [...new Set([...(input.settings.allowedHostPaths ?? []), patch.dataRoot].map(normalizeHostPath))];
  }
  if (input.settings?.ai?.baseUrl && input.settings?.ai?.model) {
    patch.ai = { baseUrl: input.settings.ai.baseUrl, model: input.settings.ai.model };
  }
  updateSettings(patch);
  let count = 0;
  const skipped = Array.isArray(input.customApps) ? input.customApps.length : 0;
  // 自定义模板必须在目标主机重新完成真实运行验证；配置导入不能绕过入库门槛。
  return { apps: count, skipped };
}
