import { parseDocument } from 'yaml';
import { AppError } from './errors';

export interface ComposeServiceInventory {
  name: string;
  image: string;
  ports: string[];
  /** Compose expose 只声明容器监听端口；host 网络没有 ports 时可用它确定真实入口。 */
  expose: string[];
  volumes: string[];
  envKeys: string[];
  /** 完整环境变量（含值）；值中的 ${VAR} 引用与密钥类键在转模板时改为占位符。 */
  envPairs: Record<string, string>;
  command?: string;
  dependsOn: string[];
  networks: string[];
  /** 仅接受 Compose 原文字面量 network_mode: host；不接受 AI 自报。 */
  networkMode?: 'host';
  /** Compose 原文 devices 列表（宿主设备透传）；AI 自报无效。 */
  devices: string[];
  /** 仅接受 Compose 原文字面量 privileged: true；不接受 AI 自报。 */
  privileged?: true;
  /** Compose 原文 cap_add（大写合法 capability 名）；白名单由 sanitizeTemplate 统一把关。 */
  caps: string[];
}

export interface ComposeInventory {
  services: ComposeServiceInventory[];
  warnings: string[];
}

const MAX_BYTES = 64 * 1024;

function invalid(message: string): never {
  throw new AppError(`Compose 解析失败：${message}`, 422, 'COMPOSE_IMPORT_INVALID');
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(`${label} 必须是映射`);
  return value as Record<string, unknown>;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (value && typeof value === 'object') return Object.keys(value as Record<string, unknown>);
  return [];
}

function parsePorts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === 'string' || typeof item === 'number') {
      const value = String(item);
      return [value.includes('/') ? value : `${value}/tcp`];
    }
    const port = record(item, 'ports');
    const published = port.published ?? port.host;
    const target = port.target ?? port.container;
    return published && target ? [`${published}:${target}/${port.protocol ?? 'tcp'}`] : [];
  });
}

function parseExpose(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== 'string' && typeof item !== 'number') return [];
    const exposed = String(item).trim();
    return exposed ? [exposed.includes('/') ? exposed : `${exposed}/tcp`] : [];
  });
}

/** 解析 devices 列表；规范化为 host[:container[:perms]]，缺省容器路径与权限按 Docker 默认。 */
/** 解析 Compose cap_add：只保留大写字母/数字/下划线的合法 capability 名，白名单在 sanitizeTemplate 统一过滤。 */
function parseCaps(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toUpperCase())
    .filter((item) => /^[A-Z][A-Z0-9_]*$/.test(item)))];
}

function parseDevices(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== 'string') return [];
    const raw = item.trim();
    if (!/^\/dev\/[A-Za-z0-9._/-]+(?::\/dev\/[A-Za-z0-9._/-]+)?(?::[rwm]{1,3})?$/.test(raw)) return [];
    const [host, container, perms] = raw.split(':');
    return [`${host}:${container ?? host}:${perms ?? 'rwm'}`];
  });
}

function parseVolumes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === 'string') return [item];
    const volume = record(item, 'volumes');
    if (volume.type && volume.type !== 'bind') return [];
    const source = volume.source ? String(volume.source) : '';
    const target = volume.target ? String(volume.target) : '';
    if (!source || !target) return [];
    return [`${source}:${target}:${volume.read_only === true ? 'ro' : 'rw'}`];
  });
}

function parseEnv(value: unknown): Record<string, string> {
  if (Array.isArray(value)) {
    return Object.fromEntries(value
      .filter((item): item is string => typeof item === 'string' && item.includes('='))
      .map((item) => {
        const index = item.indexOf('=');
        return [item.slice(0, index).trim(), item.slice(index + 1).trim()];
      }));
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([key, item]) => [key, typeof item === 'string' ? item : String(item ?? '')]));
}

function parseEnvKeys(value: unknown): string[] {
  return Object.keys(parseEnv(value));
}

/** 只提取供 AI 判断的信息；不执行 Compose，不把 YAML 原样交给 Docker。 */
export function buildComposeInventory(text: string): ComposeInventory {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) invalid('文件不能超过 64 KiB');
  const document = parseDocument(text, { uniqueKeys: true, strict: true });
  if (document.errors.length) invalid(document.errors[0].message);
  const root = document.toJS({ maxAliasCount: 20 });
  const services = record(record(root, 'Compose').services, 'services');
  const entries = Object.entries(services);
  if (!entries.length) invalid('services 不能为空');
  if (entries.length > 12) invalid('一次最多分析 12 个服务');
  const warnings: string[] = [];
  const parsed = entries.map(([name, raw]) => {
    const service = record(raw, `services.${name}`);
    if (typeof service.image !== 'string' || !service.image.trim()) invalid(`${name}.image 缺失`);
    const command = Array.isArray(service.command)
      ? service.command.map(String).join(' ')
      : typeof service.command === 'string' ? service.command : undefined;
    if (service.privileged === true) warnings.push(`${name} 使用了 privileged；将按你的部署原文保留（Docker 互斥规则：不再叠加 CapDrop 与 no-new-privileges），真实验证失败会如实报告。`);
    if (service.network_mode === 'host') {
      warnings.push(`${name} 使用 host 网络；将保留宿主网络模式，端口仅用于监听探针与冲突检测，不生成 ports 映射。`);
      if (service.ports) warnings.push(`${name} 同时声明了 host 网络与 ports；Docker 不会执行这些端口映射，EDock 只提取容器监听端口。`);
    }
    return {
      name,
      image: service.image.trim(),
      ports: parsePorts(service.ports),
      expose: parseExpose(service.expose),
      volumes: parseVolumes(service.volumes),
      envKeys: parseEnvKeys(service.environment ?? {}),
      envPairs: parseEnv(service.environment ?? {}),
      ...(command ? { command: command.slice(0, 500) } : {}),
      dependsOn: stringList(service.depends_on ?? []),
      networks: stringList(service.networks ?? []),
      ...(service.network_mode === 'host' ? { networkMode: 'host' as const } : {}),
      devices: parseDevices(service.devices),
      ...(service.privileged === true ? { privileged: true as const } : {}),
      caps: parseCaps(service.cap_add),
    };
  });
  if (parsed.length > 1) {
    warnings.push(`检测到 ${parsed.length} 个服务；将作为一个多容器项目整体导入并共享内部网络。`);
    const privilegedNames = parsed.filter((item) => item.privileged).map((item) => item.name);
    if (privilegedNames.length) {
      warnings.push(`${privilegedNames.join('、')} 声明了 privileged；整栈导入暂不携带该字段，请拆分后逐个导入以按原文保留。`);
    }
    const deviceNames = parsed.filter((item) => item.devices.length).map((item) => item.name);
    if (deviceNames.length) {
      warnings.push(`${deviceNames.join('、')} 声明了 devices 设备透传；整栈导入暂不携带该字段，请拆分后逐个导入以按原文保留。`);
    }
  }
  return { services: parsed, warnings };
}
