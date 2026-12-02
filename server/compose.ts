import { parseDocument } from 'yaml';
import { splitImageTag, withDefaultTag } from '../shared/image';
import type { AppTemplate, ComposeService } from '../shared/types';
import { AppError } from './errors';
import { hasTraversal, isAbsoluteHostPath, isDangerousHostPath } from './hostpath';
import type { InstallOptions } from './docker';
import { config } from './config';

const MAX_COMPOSE_BYTES = 64 * 1024;
const allowedServiceFields = new Set([
  'image', 'container_name', 'restart', 'ports', 'volumes', 'environment',
  'networks', 'depends_on', 'command', 'entrypoint', 'security_opt', 'cap_drop', 'cap_add',
]);

function reject(message: string): never {
  throw new AppError(`Compose 编辑未通过安全校验：${message}`, 422, 'UNSAFE_COMPOSE');
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(`${label} 必须是映射`);
  return value as Record<string, unknown>;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return reject(`${label} 必须是字符串数组`);
  return value as string[];
}

function assertDepth(value: unknown, depth = 0): void {
  if (depth > 16) reject('嵌套层级过深');
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value as Record<string, unknown>)) assertDepth(child, depth + 1);
}

function sameMembers(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && new Set(actual).size === actual.length && expected.every((item) => actual.includes(item));
}

function parseImage(edited: unknown, original: string, primary: boolean, label: string): string | undefined {
  if (typeof edited !== 'string') return reject(`${label}.image 必须是字符串`);
  try {
    const current = withDefaultTag(original);
    const next = withDefaultTag(edited);
    if (splitImageTag(next).base !== splitImageTag(current).base) return reject(`${label} 不能更换镜像仓库`);
    if (!primary && next !== current) return reject(`${label} 的版本由项目锁定，不能单独修改`);
    if (next === current) return undefined;
    return splitImageTag(next).tag;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return reject(`${label}.image 版本格式不正确`);
  }
}

function parsePort(value: unknown, label: string): { host: number; container: number; protocol: 'tcp' | 'udp' } {
  if (typeof value !== 'string' && typeof value !== 'number') return reject(`${label} 只支持 "主机端口:容器端口/协议" 短语法`);
  const match = String(value).match(/^(\d+):(\d+)(?:\/(tcp|udp))?$/);
  if (!match) return reject(`${label} 不允许宿主 IP、区间或长语法`);
  const host = Number(match[1]);
  const container = Number(match[2]);
  if (host < 1 || host > 65535 || container < 1 || container > 65535) return reject(`${label} 端口超出范围`);
  return { host, container, protocol: (match[3] as 'tcp' | 'udp' | undefined) ?? 'tcp' };
}

function parseVolume(value: unknown, label: string): { host: string; mount: string; mode: 'rw' | 'ro' } {
  if (typeof value !== 'string') return reject(`${label} 只支持字符串 bind mount 短语法`);
  const match = value.match(/^(.+):(\/[A-Za-z0-9._/-]+):(ro|rw)$/);
  if (!match) return reject(`${label} 必须明确写成 "宿主路径:/容器路径:ro|rw"`);
  const host = match[1];
  if (!isAbsoluteHostPath(host) || hasTraversal(host) || isDangerousHostPath(host)) return reject(`${label} 宿主路径不安全`);
  return { host, mount: match[2], mode: match[3] as 'rw' | 'ro' };
}

function parseEnvironment(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  const result: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== 'string' || !item.includes('=')) return reject(`${label} 数组项必须是 KEY=value`);
      const index = item.indexOf('=');
      result[item.slice(0, index)] = item.slice(index + 1);
    }
  } else {
    for (const [key, raw] of Object.entries(object(value, label))) {
      if (raw === null || ['object', 'function', 'undefined'].includes(typeof raw)) return reject(`${label}.${key} 必须是标量`);
      result[key] = String(raw);
    }
  }
  return result;
}

interface EditedService {
  key: string;
  source: ComposeService;
  primary: boolean;
  service: Record<string, unknown>;
}

function validateService(
  app: AppTemplate,
  edited: EditedService,
  options: InstallOptions,
): void {
  const { key, source, primary, service } = edited;
  // host 网络内置模板生成的 Compose 必然带 network_mode: host；只允许原样保留，
  // 用户不能借编辑把普通应用切到 host，也不能把 host 应用改回 bridge。
  const hostNetwork = app.networkMode === 'host' && !app.stack;
  for (const field of Object.keys(service)) {
    if (!allowedServiceFields.has(field) && !(hostNetwork && field === 'network_mode')) {
      reject(`${key} 包含不允许的字段 ${field}`);
    }
  }
  if (hostNetwork && service.network_mode !== 'host') {
    reject(`${key}.network_mode 必须为 host，不可修改`);
  }
  const expectedName = app.stack ? `${config.containerPrefix}${app.id}-${source.id}` : `${config.containerPrefix}${app.id}`;
  if (service.container_name !== expectedName) reject(`${key}.container_name 不能修改`);
  const expectedRestart = source.oneShot ? 'no' : 'unless-stopped';
  if (service.restart !== expectedRestart) reject(`${key}.restart 必须为 ${expectedRestart}`);

  const originalRef = withDefaultTag(source.tag ? `${splitImageTag(source.image).base}:${source.tag}` : source.image);
  const tag = parseImage(service.image, originalRef, primary, key);
  if (tag && primary) options.imageTag = tag;

  const originalPorts = source.ports;
  if (hostNetwork) {
    // host 网络下端口由容器直接监听宿主端口，Compose 不生成 ports，用户也不能新增。
    if (service.ports !== undefined) reject(`${key} host 网络下不能声明端口映射`);
  } else {
    const editedPorts = (service.ports ?? []) as unknown[];
    if (!Array.isArray(editedPorts) || editedPorts.length !== originalPorts.length) reject(`${key} 不能增删端口映射`);
    const seenPorts = new Set<string>();
    for (const [index, raw] of editedPorts.entries()) {
      const parsed = parsePort(raw, `${key}.ports[${index}]`);
      const mappingIndex = originalPorts.findIndex((mapping, candidate) => {
        const portKey = `${mapping.container}/${mapping.protocol ?? 'tcp'}`;
        return !seenPorts.has(portKey) && mapping.container === parsed.container && (mapping.protocol ?? 'tcp') === parsed.protocol && candidate >= 0;
      });
      if (mappingIndex < 0) reject(`${key} 不能修改容器端口或协议`);
      seenPorts.add(`${parsed.container}/${parsed.protocol}`);
      if (parsed.host !== originalPorts[mappingIndex].host) {
        const optionKey = app.stack ? `${source.id}:${mappingIndex}` : String(mappingIndex);
        options.ports![optionKey] = parsed.host;
      }
    }
  }

  const originalVolumes = source.volumes;
  const rawVolumes = (service.volumes ?? []) as unknown[];
  if (!Array.isArray(rawVolumes)) reject(`${key}.volumes 必须是数组`);
  const socket = '/var/run/docker.sock:/var/run/docker.sock:rw';
  const expectsSocket = !app.custom && app.dockerSocket === true && !app.stack;
  const dataVolumes = rawVolumes.filter((item) => item !== socket);
  if (rawVolumes.includes(socket) !== expectsSocket) reject(`${key} 的 Docker socket 挂载不能新增或移除`);
  if (dataVolumes.length !== originalVolumes.length) reject(`${key} 不能增删数据挂载`);
  const seenMounts = new Set<string>();
  for (const [index, raw] of dataVolumes.entries()) {
    const parsed = parseVolume(raw, `${key}.volumes[${index}]`);
    const volumeIndex = originalVolumes.findIndex((volume) => !seenMounts.has(volume.mount) && volume.mount === parsed.mount);
    if (volumeIndex < 0) reject(`${key} 不能新增或修改容器内挂载点`);
    seenMounts.add(parsed.mount);
    const original = originalVolumes[volumeIndex];
    if (parsed.mode !== (original.mode ?? 'rw')) reject(`${key} 不能修改 ${parsed.mount} 的读写模式`);
    if (parsed.host !== original.path) {
      const optionKey = app.stack ? `${source.id}:${original.path}` : original.path;
      options.volumes![optionKey] = parsed.host;
    }
  }

  const env = parseEnvironment(service.environment, `${key}.environment`);
  const expectedEnv = Object.keys(source.env);
  if (!sameMembers(Object.keys(env), expectedEnv)) reject(`${key} 不能增删环境变量`);
  options.env ??= {};
  for (const [name, value] of Object.entries(env)) {
    if (value.length > 2000 || /[\u0000\r\n]/.test(value)) reject(`${key}.environment.${name} 内容不合法`);
    const originalValue = source.env[name];
    if (/^\{HOST_PORT:\d+\}$/.test(originalValue) && value !== originalValue) {
      reject(`${key}.environment.${name} 由实际主机端口自动生成，请修改对应 ports 映射，不能单独篡改`);
    }
    // 托管密钥：保留占位符时走 EDock 自动生成；用户显式填入自定义值时允许覆盖。
    // 自定义值记录到 secretValues，安装时注入密钥库；env 里仍保留占位符，交给 buildEnv 解析，
    // 这样容器实际值与详情页查看/复制完全一致，且重新部署仍复用同一份密钥。
    if (/^\{(?:RANDOM_PASSWORD|SECRET:[A-Za-z0-9_-]+(?::hex16|:hex)?)\}$/.test(originalValue) && value !== originalValue) {
      if (!value.trim()) reject(`${key}.environment.${name} 自定义密钥不能为空`);
      const format = originalValue.match(/:(hex16|hex)\}$/)?.[1];
      if (format === 'hex' && !/^[0-9a-fA-F]{64}$/.test(value)) {
        reject(`${key}.environment.${name} 自定义密钥必须是 64 位十六进制字符串`);
      }
      if (format === 'hex16' && !/^[0-9a-fA-F]{32}$/.test(value)) {
        reject(`${key}.environment.${name} 自定义密钥必须是 32 位十六进制字符串`);
      }
      options.secretValues ??= {};
      options.secretValues[originalValue] = value;
    }
    // 自定义值保留在 options.env（即生成的 Compose 文本）中，前端校验后会带着这份文本安装，
    // 服务端再解析时才能还原出自定义值；buildEnv 收到非占位符原值即直接使用，容器值与密钥库一致。
    options.env[`${source.id}:${name}`] = value;
  }

  if (hostNetwork && service.networks !== undefined) {
    reject(`${key} host 网络下不能声明 Docker 网络`);
  } else if (!hostNetwork && service.networks !== undefined) {
    const networks = stringArray(service.networks, `${key}.networks`);
    const expected = source.network ?? app.stack?.network ?? app.network;
    if (!expected || !sameMembers(networks, [expected])) reject(`${key} 不能修改 Docker 网络`);
  } else if (!hostNetwork && (source.network ?? app.stack?.network ?? app.network)) {
    reject(`${key} 不能移除 Docker 网络配置`);
  }
  if (service.depends_on !== undefined) {
    const dependencies = stringArray(service.depends_on, `${key}.depends_on`);
    if (!sameMembers(dependencies, source.dependsOn ?? [])) reject(`${key} 不能修改依赖关系`);
  } else if (source.dependsOn?.length) reject(`${key} 不能移除依赖关系`);

  if (source.script) {
    const entries = service.command;
    if (!Array.isArray(entries) || entries.length !== 1 || entries[0] !== source.script) {
      reject(`${key}.command 必须保留内置初始化脚本原值`);
    }
    const entrypoint = service.entrypoint;
    if (!Array.isArray(entrypoint) || entrypoint.join(' ') !== (source.entrypoint ?? 'bash -c')) {
      reject(`${key}.entrypoint 不能修改`);
    }
  } else if (source.command) {
    if (!app.custom && service.command !== source.command) reject(`${key}.command 只能保留内置模板原值`);
    if (app.custom) reject('自定义应用不允许 command');
  } else if (service.command !== undefined) reject(`${key} 不允许任意命令`);

  if (!source.script && service.entrypoint !== undefined) reject(`${key} 不允许自定义 entrypoint`);

  if (!sameMembers(stringArray(service.security_opt, `${key}.security_opt`), ['no-new-privileges:true'])) reject(`${key} 必须启用 no-new-privileges`);
  if (!sameMembers(stringArray(service.cap_drop, `${key}.cap_drop`), ['ALL'])) reject(`${key} 必须丢弃全部 capabilities`);
  const requestedCaps = service.cap_add === undefined ? [] : stringArray(service.cap_add, `${key}.cap_add`);
  if (!sameMembers(requestedCaps, source.caps ?? [])) reject(`${key} 不能增删 capabilities`);
}

/** 把不可信 YAML 转换为受限安装参数；原始 YAML 永远不会传给 Docker 或 Compose CLI。 */
export function parseComposeInstall(app: AppTemplate, text: string): InstallOptions {
  if (Buffer.byteLength(text, 'utf8') > MAX_COMPOSE_BYTES) reject('文件不能超过 64 KiB');
  if (app.externalComposeProject) reject('外部 Compose 项目不能在 EDock 内安装');
  const document = parseDocument(text, { uniqueKeys: true, strict: true });
  if (document.errors.length) reject(document.errors[0].message);
  const root = object(document.toJS({ maxAliasCount: 20 }), 'Compose');
  assertDepth(root);
  for (const key of Object.keys(root)) if (!['services', 'networks'].includes(key)) reject(`不支持顶层字段 ${key}`);
  const services = object(root.services, 'services');
  const sources: ComposeService[] = app.stack?.services ?? [{
    id: app.id,
    name: app.name,
    image: app.image,
    tag: app.tag,
    ports: app.ports,
    volumes: app.volumes,
    env: app.env,
    caps: app.caps,
    network: app.network,
  }];
  if (!sameMembers(Object.keys(services), sources.map((svc) => svc.id))) reject('不能新增、删除或重命名服务');
  const options: InstallOptions = { ports: {}, volumes: {}, env: {} };
  for (const source of sources) {
    const key = app.stack ? source.id : app.id;
    const primary = !app.stack || app.stack.webService === source.id;
    validateService(app, {
      key,
      source,
      primary,
      service: object(services[key], `services.${key}`),
    }, options);
  }
  if (root.networks !== undefined) {
    const networks = object(root.networks, 'networks');
    const expected = app.stack?.network ?? app.network;
    if (!expected || !sameMembers(Object.keys(networks), [expected])) reject('不能新增或修改顶层网络');
    const definition = object(networks[expected], `networks.${expected}`);
    if (!sameMembers(Object.keys(definition), ['driver']) || definition.driver !== 'bridge') reject('顶层网络只允许固定 bridge 定义');
  } else if (app.stack?.network ?? app.network) reject('不能删除顶层网络');
  return options;
}
