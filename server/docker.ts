import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import Docker from 'dockerode';
import { APP_CATALOG } from '../shared/catalog';
import { applyImageTag, resolveImage, withDefaultTag } from '../shared/image';
import type {
  AppStatus,
  AppProbe,
  AppResourceRecord,
  AppTemplate,
  CatalogApp,
  ComposeService,
  DuplicateContainerInfo,
  InstallResult,
  StackServiceStatus,
  UninstallPreview,
  VolumeMapping,
} from '../shared/types';
import { config } from './config';
import { containerName, getDataRoot, isInsideAllowedRoot, resolveVolumePath } from './paths';
import { appendLog, finishJob, getRunningJobForApp, setStep } from './jobs';
import { AppError, ConflictError, NotFoundError } from './errors';
import { log } from './logger';
import { hasTraversal, isAbsoluteHostPath, isDangerousHostPath, isPathInside, normalizeHostPath } from './hostpath';
import { assertPortsFree, collectUsedPorts, detectPortConflicts, parseProcNetListeners, resolvePorts, shiftConflictingPorts, type PortUse } from './ports';
import { selectDuplicateContainers } from './duplicates';
import { uninstallPreviewHash } from './uninstall';
import {
  clearAppResources,
  clearAppSecrets,
  getAppResources,
  getAppSecret,
  getAppSecretStore,
  getCustomApps,
  getSettings,
  listAppResourceIds,
  removeCustomApp,
  saveAppResources,
  saveAppSecret,
  saveAppSecretStore,
} from './store';
import { assertSingleContainerImage } from './template';
import { pullImageViaProxy } from './registry-pull';

const docker = new Docker({ socketPath: config.dockerSocket });

export interface InstallOptions {
  port?: number;
  ports?: Record<string, number>;
  volumes?: Record<string, string>;
  /** 受控 Compose 编辑后解析出的既有环境变量值，键为 service:ENV。 */
  env?: Record<string, string>;
  /** 用户在 Compose 中为托管密钥占位符填入的自定义值，键为占位符原文（如 {SECRET:name}），安装时落入密钥库。 */
  secretValues?: Record<string, string>;
  /** 仅服务端隔离试跑使用；API schema 不开放这些字段。 */
  validation?: boolean;
  hostIp?: '127.0.0.1' | '0.0.0.0';
  /** 用户指定的镜像版本；为空时使用模板默认或 latest */
  imageTag?: string;
  /** 共存模式：冲突端口自动顺延到空闲高位端口，用于与主机上已有的同款容器并存。 */
  conflictStrategy?: 'coexist';
}

interface ContainerItem {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
  Ports: Array<{ IP?: string; PrivatePort?: number; PublicPort?: number; Type?: string }>;
}

function normalizeStatus(state: string | undefined): AppStatus {
  if (state === 'running' || state === 'exited' || state === 'paused' || state === 'created') return state;
  return 'unknown';
}

export function exitedContainerCode(status: string | undefined): number | undefined {
  const match = status?.match(/^Exited \((\d+)\)(?:\s|$)/i);
  return match ? Number(match[1]) : undefined;
}

export { containerName } from './paths';

function hasContainerName(item: ContainerItem, expected: string): boolean {
  return item.Names.some((name) => name.replace(/^\//, '') === expected);
}

function findContainer(containers: ContainerItem[], app: AppTemplate): ContainerItem | undefined {
  const expected = containerName(app);
  return containers.find((item) =>
    hasContainerName(item, expected) ||
    (app.aliases ?? []).some((alias) => hasContainerName(item, alias)),
  );
}

function isManagedContainer(app: AppTemplate, item: ContainerItem): boolean {
  return item.Labels?.['edock.app'] === app.id
    || Boolean(app.stack && item.Labels?.['edock.stack'] === app.id);
}

function publicUrl(port: number | undefined, host: string | undefined, serviceType: AppTemplate['serviceType']): string | undefined {
  if (!port || serviceType === 'tcp') return undefined;
  return `http://${host ?? config.publicHost ?? '127.0.0.1'}:${port}`;
}

function webContainerPort(app: AppTemplate, mappings: AppTemplate['ports'] = app.ports): number | undefined {
  if (app.serviceType === 'tcp') return undefined;
  return app.webPort ?? mappings.find((port) => (port.protocol ?? 'tcp') === 'tcp')?.container;
}

export function publishedWebPort(item: ContainerItem | undefined, webPort?: number): number | undefined {
  if (!item) return undefined;
  if (webPort !== undefined) {
    return item.Ports.find((port) =>
      port.PublicPort && port.Type === 'tcp' && port.PrivatePort === webPort)?.PublicPort;
  }
  return item.Ports.find((port) => port.PublicPort && port.Type === 'tcp')?.PublicPort;
}

export function publishedTemplateWebPort(
  app: AppTemplate,
  item: ContainerItem | undefined,
  managed: boolean,
): number | undefined {
  const primary = publishedWebPort(item, app.webPort);
  if (primary) return primary;
  // host 网络容器 Docker 不报告端口映射：端口即容器自身监听端口，直接回退模板值。
  // 但存量 bridge 容器（如模板改 host 前安装的 qnap-*）仍有真实发布端口，必须继续用实际值，
  // 否则"打开应用"会指向模板固定端口而非容器实际映射端口。
  if (app.networkMode === 'host' && item && !item.Ports.some((port) => port.PublicPort)) {
    return app.webPort ?? app.ports.find((port) => (port.protocol ?? 'tcp') === 'tcp')?.container;
  }
  if (!item) return undefined;
  // EDock 自建（托管）容器：只认精确 webPort——初始化阶段仅发布向导端口时，不误导为长期入口。
  if (managed) return undefined;
  // 非 EDock 创建的纳管容器（别名匹配）实际端口可能与模板假设不同
  // （如 qBittorrent WebUI 改为 8080→8086）：优先排除模板已声明为辅助端口的
  // （BT、同步等），再回退到实际发布的第一个 TCP 端口，保证"打开"入口可用。
  // 探针声明的 Web 候选（含初始化端口）优先于 label 推断——label 可能不含 web/ui 字样
  // （如 AdGuard 的 3000 标为"首次初始化"），但探针明确知道它是可用的 Web 入口。
  const probePorts = new Set([app.probe?.port, ...(app.probe?.fallbackPorts ?? [])]
    .filter((port): port is number => typeof port === 'number'));
  const helperPorts = new Set(app.ports
    .filter((mapping) => mapping.label && !/web|ui|面板|界面/i.test(mapping.label) && (mapping.protocol ?? 'tcp') === 'tcp')
    .map((mapping) => mapping.container));
  for (const port of probePorts) {
    const hit = item.Ports.find((entry) => entry.PublicPort && (entry.Type ?? 'tcp') === 'tcp' && entry.PrivatePort === port);
    if (hit) return hit.PublicPort;
  }
  const candidates = item.Ports.filter((port) => port.PublicPort && (port.Type ?? 'tcp') === 'tcp' && !probePorts.has(port.PrivatePort ?? 0));
  const preferred = candidates.find((port) => !helperPorts.has(port.PrivatePort ?? 0)) ?? candidates[0];
  return preferred?.PublicPort;
}

export function publishedMappingPorts(mappings: AppTemplate['ports'], item: ContainerItem | undefined, hostNetwork = false): number[] {
  if (hostNetwork && item && !item.Ports.some((port) => port.PublicPort)) return mappings.map((mapping) => mapping.container);
  return mappings.map((mapping) => item?.Ports.find((port) =>
    port.PublicPort && port.PrivatePort === mapping.container && (port.Type ?? 'tcp') === (mapping.protocol ?? 'tcp'))?.PublicPort ?? 0);
}

/**
 * 安装后容器的实际端口映射：以 Docker 实时发布端口覆盖记录的 host 值。
 * 安装时若目标端口被占用会随机改配，记录的模板端口会过期；展示层必须以实际为准，
 * 否则会出现"端口映射写着 A、打开却是 B"的自相矛盾。
 */
export function livePublishedPorts(mappings: AppTemplate['ports'], item: ContainerItem | undefined, hostNetwork = false): AppTemplate['ports'] | undefined {
  // host 容器没有发布端口可查；但若匹配的存量容器仍是 bridge（模板后改为 host），
  // 必须以实际发布端口为准，不能拿模板固定端口冒充。
  if (hostNetwork && item && !item.Ports.some((port) => port.PublicPort)) return mappings;
  if (!item) return undefined;
  const result = mappings.flatMap((mapping) => {
    const published = item.Ports.find((port) =>
      port.PublicPort && port.PrivatePort === mapping.container && (port.Type ?? 'tcp') === (mapping.protocol ?? 'tcp'))?.PublicPort;
    return published ? [{ ...mapping, host: published }] : [];
  });
  return result.length ? result : undefined;
}

function installWebPort(app: AppTemplate, ports: number[]): number | undefined {
  const containerPort = webContainerPort(app);
  if (containerPort === undefined) return undefined;
  const index = app.ports.findIndex((port) =>
    port.container === containerPort && (port.protocol ?? 'tcp') === 'tcp');
  return index >= 0 ? ports[index] : undefined;
}

export async function listContainers(): Promise<ContainerItem[]> {
  return (await docker.listContainers({ all: true })) as unknown as ContainerItem[];
}

/** 当前运行中容器占用的宿主机端口；供详情页在安装前提示端口冲突。 */
/**
 * 读取宿主机自身的监听端口（非容器的系统服务，如 NAS 管理界面的 80/443、SSH 22、SMB 445 等）。
 * 方案：用 EDock 自身镜像起一个一次性 host-network 容器读取 /proc/net/tcp(6)，
 * 纯确定性查询，不依赖 AI；结果缓存 30 秒避免详情页频繁探测。
 * 失败（如运行环境无 Docker 自检能力）时静默降级为空列表，不影响容器端口检测。
 */
let hostListenCache: { at: number; ports: number[] } | null = null;
const HOST_PROBE_TTL_MS = 30_000;

async function readHostListeningPorts(): Promise<number[]> {
  if (hostListenCache && Date.now() - hostListenCache.at < HOST_PROBE_TTL_MS) return hostListenCache.ports;
  try {
    const selfId = process.env.HOSTNAME ?? '';
    if (!selfId) throw new Error('缺少容器自检标识');
    const selfInfo = await docker.getContainer(selfId).inspect();
    const image = selfInfo.Image;
    if (!image) throw new Error('无法确定本容器镜像');
    const probe = await docker.createContainer({
      Image: image,
      Cmd: ['sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6'],
      Tty: true, // 原始输出流，免去 demux
      Labels: { [`${config.containerPrefix}probe`]: 'host-ports' },
      HostConfig: { NetworkMode: 'host', CapDrop: ['ALL'], AutoRemove: true },
    });
    const stream = await probe.attach({ stream: true, stdout: true, stderr: false, hijack: true });
    const chunks: Buffer[] = [];
    const output = new Promise<Buffer>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
    await probe.start();
    const text = (await output).toString('utf8');
    await probe.remove({ force: true }).catch(() => { /* AutoRemove 兜底 */ });
    hostListenCache = { at: Date.now(), ports: parseProcNetListeners(text) };
  } catch (error) {
    log('warn', '宿主机监听端口探测失败，仅使用容器端口数据', { error: String(error) });
    hostListenCache = { at: Date.now(), ports: [] };
  }
  return hostListenCache.ports;
}

/** 容器占用 + 宿主机系统服务监听的合并视图；供详情页实时提示与安装前最终校验共用。 */
export async function getUsedHostPorts(): Promise<PortUse[]> {
  const containers = await listContainers();
  const uses = collectUsedPorts(containers);
  const tcpTaken = new Set(uses.filter((use) => use.protocol === 'tcp').map((use) => use.port));
  const merged: PortUse[] = uses.map((use) => ({ ...use, source: 'container' as const }));
  for (const port of await readHostListeningPorts()) {
    // 容器已发布该端口的不再重复标注；host-network 容器与系统服务共端口时由宿主侧优先。
    if (!tcpTaken.has(port)) merged.push({ port, protocol: 'tcp', container: '宿主机系统服务', source: 'host' });
  }
  return merged.sort((a, b) => a.port - b.port);
}

export async function pingDocker(): Promise<boolean> {

  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}

export function allTemplates(extra: AppTemplate[] = []): AppTemplate[] {
  const seen = new Set<string>();
  return [...APP_CATALOG, ...extra].filter((app) => {
    if (seen.has(app.id)) return false;
    seen.add(app.id);
    return true;
  });
}

function legacyOneShotRecycled(
  app: AppTemplate,
  service: ComposeService,
  record: AppResourceRecord | undefined,
  containers: ContainerItem[],
): boolean {
  if (!app.stack || !service.oneShot || !record || record.stackStatus === 'installing') return false;
  // 旧记录只能证明“这个一次性容器曾被纳入完整安装现场”，不能证明退出码为 0。
  // 仅当所有长期服务仍由 EDock 管理且清单覆盖整栈时，才把它作为可回收的旧实例兼容；
  // UI 会明确显示 unrecorded，绝不会写成“已完成”。
  const coversStack = app.stack.services.every((svc) =>
    record.containers.includes(containerRef(app.id, svc.id, true)));
  if (!coversStack) return false;
  return app.stack.services.filter((svc) => !svc.oneShot).every((svc) => {
    const found = containers.find((item) => hasContainerName(item, containerRef(app.id, svc.id, true)));
    return Boolean(found && isManagedContainer(app, found));
  });
}

function missingOneShotResolved(
  app: AppTemplate,
  service: ComposeService,
  record: AppResourceRecord | undefined,
  containers: ContainerItem[],
): boolean {
  return record?.oneShotCompletions?.[service.id]?.exitCode === 0
    || legacyOneShotRecycled(app, service, record, containers);
}

export async function getCatalog(host?: string, extra: AppTemplate[] = []): Promise<CatalogApp[]> {
  let containers: ContainerItem[] = [];
  try {
    containers = await listContainers();
  } catch (error) {
    log('warn', 'docker unavailable, showing catalog only', { error: String(error) });
  }
  return allTemplates(extra).map((app) => {
    if (app.stack) {
      const resources = getAppResources(app.id);
      const statuses: StackServiceStatus[] = app.stack.services.map((svc) => {
        const name = containerRef(app.id, svc.id, true);
        const found = containers.find((item) => hasContainerName(item, name));
        const isWebService = svc.id === app.stack!.webService;
        const published = isWebService ? publishedWebPort(found, webContainerPort(app, svc.ports)) : undefined;
        const exitCode = svc.oneShot ? exitedContainerCode(found?.Status) : undefined;
        const oneShotStatus = !svc.oneShot ? undefined : found
          ? found.State === 'running'
            ? 'running'
            : found.State === 'exited'
              ? exitCode === 0 ? 'succeeded' : 'failed'
              : 'pending'
          : resources?.oneShotCompletions?.[svc.id]?.exitCode === 0
            ? 'recycled'
            : legacyOneShotRecycled(app, svc, resources, containers) ? 'unrecorded' : 'missing';
        return {
          id: svc.id,
          name: svc.name,
          installed: Boolean(found),
          status: normalizeStatus(found?.State),
          ...(svc.oneShot ? { exitCode, oneShotStatus } : {}),
          containerName: name,
          openUrl: isWebService && found ? publicUrl(published, host, app.serviceType) : undefined,
        };
      });
      const persistent = statuses.filter((item) => !app.stack!.services.find((svc) => svc.id === item.id)?.oneShot);
      const oneShots = statuses.filter((item) => app.stack!.services.find((svc) => svc.id === item.id)?.oneShot);
      const allPersistentInstalled = persistent.every((item) => item.installed);
      // 已安装不等于一次性任务一定成功：recycled 有成功记录；unrecorded 只兼容旧实例并显示警告。
      const allInstalled = allPersistentInstalled && oneShots.every((item) =>
        item.installed || item.oneShotStatus === 'recycled' || item.oneShotStatus === 'unrecorded');
      const allManaged = allInstalled && statuses.every((item) => {
        if (!item.installed) return item.oneShotStatus === 'recycled' || item.oneShotStatus === 'unrecorded';
        return containers.some((container) => hasContainerName(container, item.containerName)
          && isManagedContainer(app, container));
      });
      const anyInstalled = statuses.some((item) => item.installed);
      const web = statuses.find((item) => item.id === app.stack!.webService && item.installed);
      const webSvcDef = app.stack.services.find((svc) => svc.id === app.stack!.webService)!;
      const webFound = containers.find((item) => hasContainerName(item, containerRef(app.id, webSvcDef.id, true)));
      const healthy = allInstalled
        && persistent.every((item) => item.status === 'running')
        && oneShots.every((item) => !['failed', 'pending', 'missing'].includes(item.oneShotStatus ?? 'missing'));
      const hasUnrecorded = oneShots.some((item) => item.oneShotStatus === 'unrecorded');
      return {
        ...app,
        installed: allInstalled,
        managed: allManaged,
        status: healthy ? 'running' as AppStatus : anyInstalled ? 'exited' as AppStatus : 'unknown' as AppStatus,
        containerName: anyInstalled ? `${config.containerPrefix}${app.id}-*` : undefined,
        openUrl: web?.openUrl,
        ...(webFound ? { livePorts: livePublishedPorts(app.ports, webFound, app.networkMode === 'host') } : {}),
        hasSecret: Boolean(app.hasSecret || app.stack.services.some((svc) => svc.hasSecret)),
        stackServices: statuses,
        ...(hasUnrecorded ? {
          stackWarning: '一次性初始化容器已回收，旧版本未保存退出结果；项目运行状态按长期服务的实时状态展示，未把缺失的初始化容器误判为成功。',
        } : {}),
      };
    }
    const found = findContainer(containers, app);
    const managed = found?.Labels?.['edock.app'] === app.id;
    const published = publishedTemplateWebPort(app, found, Boolean(managed));
    return {
      ...app,
      installed: Boolean(found),
      managed,
      status: normalizeStatus(found?.State),
      containerName: found?.Names[0]?.replace(/^\//, ''),
      openUrl: found ? publicUrl(published, host, app.serviceType) : undefined,
      ...(found ? { livePorts: livePublishedPorts(app.ports, found, app.networkMode === 'host') } : {}),
      hasSecret: Boolean(app.hasSecret),
    };
  });
}

function progress(jobId?: string, step?: string, status: 'running' | 'done' | 'error' = 'done', message?: string): void {
  if (!jobId || !step) return;
  setStep(jobId, step, status, message);
}

function trace(jobId: string | undefined, message: string): void {
  if (jobId) appendLog(jobId, message);
  log('info', 'install step', { message });
}

function resolveHostPaths(app: AppTemplate, overrides: Record<string, string> = {}): string[] {
  return app.volumes.map((volume) => resolveVolumePath(app, volume, overrides[volume.path] ?? overrides[volume.mount]));
}

function stackServiceOptions(app: AppTemplate, svc: ComposeService, options: InstallOptions): InstallOptions {
  const primary = app.stack?.webService === svc.id;
  const scoped = (values: Record<string, string> | Record<string, number> | undefined): Record<string, never> => {
    const result: Record<string, never> = {};
    for (const [key, value] of Object.entries(values ?? {})) {
      if (key.startsWith(`${svc.id}:`)) result[key.slice(svc.id.length + 1)] = value as never;
      else if (primary && !key.includes(':')) result[key] = value as never;
    }
    return result;
  };
  return {
    ports: scoped(options.ports),
    volumes: scoped(options.volumes),
    env: scoped(options.env),
    ...(primary ? { port: options.port, imageTag: options.imageTag } : {}),
  };
}

function stackWebPort(app: AppTemplate, svc: ComposeService, ports: number[]): number | undefined {
  const containerPort = webContainerPort(app, svc.ports);
  if (containerPort === undefined) return undefined;
  const index = svc.ports.findIndex((port) => port.container === containerPort && (port.protocol ?? 'tcp') === 'tcp');
  return index >= 0 ? ports[index] : undefined;
}

function validateDataDirectories(hostPaths: string[]): void {
  // bind mount 的源目录由 Docker daemon 在宿主机上按需创建；EDock 容器内通常看不到宿主机路径，
  // 因此这里只做白名单校验，不再尝试在容器内 mkdir（只读文件系统下也会失败）。
  for (const hostPath of hostPaths) {
    if (!isInsideAllowedRoot(hostPath)) {
      throw new AppError(`目录 ${hostPath} 不在允许范围内`, 403, 'PATH_NOT_ALLOWED');
    }
  }
}

function buildBinds(app: AppTemplate, hostPaths: string[]): string[] {
  return app.volumes.map((volume, index) => `${hostPaths[index]}:${volume.mount}:${volume.mode ?? 'rw'}`);
}

/**
 * 把用户在 Compose 中填入的自定义托管密钥注入密钥库。
 * 命名密钥 {SECRET:x} 写入共享 store（跨服务同一名称仍是同一个值），
 * {RANDOM_PASSWORD} 作为应用主密钥返回，由调用方覆盖 saveAppSecret。
 * 未自定义时不做任何改动，仍走原有自动生成/复用逻辑。
 */
function applyCustomSecretValues(
  options: InstallOptions,
  secretStore: Map<string, string>,
): string | undefined {
  const values = options.secretValues;
  if (!values) return undefined;
  let randomOverride: string | undefined;
  for (const [placeholder, value] of Object.entries(values)) {
    if (placeholder === '{RANDOM_PASSWORD}') {
      randomOverride = value;
      continue;
    }
    const named = placeholder.match(/^\{SECRET:([A-Za-z0-9_-]+)(?::hex16|:hex)?\}$/);
    if (named) secretStore.set(named[1], value);
  }
  return randomOverride;
}

function resolveEnvValue(value: string, secretStore?: Map<string, string>): string {
  const withContainers = value.replace(/\{CONTAINER:([a-z0-9-]+)\}/g, `${config.containerPrefix}$1`);
  if (withContainers !== value) return withContainers;
  if (value === '{TZ}') return config.timezone;
  if (value === '{RANDOM_PASSWORD}') return crypto.randomBytes(18).toString('base64url');
  const named = value.match(/^\{SECRET:([a-zA-Z0-9_-]+)\}$/);
  if (named) {
    const store = secretStore ?? new Map<string, string>();
    if (!store.has(named[1])) store.set(named[1], crypto.randomBytes(18).toString('base64url'));
    return store.get(named[1])!;
  }
  return value;
}

async function imageExists(ref: string): Promise<boolean> {
  try {
    await docker.getImage(ref).inspect();
    return true;
  } catch {
    return false;
  }
}

interface PullProgressEvent {
  status?: string;
  id?: string;
  progress?: string;
  error?: string;
}

type FollowPullProgress = (
  stream: NodeJS.ReadableStream,
  onFinished: (error: Error | null) => void,
  onProgress: (event: PullProgressEvent) => void,
) => void;

/** 拉取流看门狗：超过该时长没有任何下载事件视为卡死（加速器/网络挂起），主动中止。 */
const PULL_STALL_TIMEOUT_MS = 120_000;
const PULL_STALL_CHECK_MS = 15_000;

/** Docker 的错误事件不等于流必然抛出异常；必须显式拒绝，绝不能把失败镜像记录成“已就绪”。 */
export async function consumePullStream(
  stream: NodeJS.ReadableStream,
  jobId?: string,
  followProgress: FollowPullProgress = (input, done, onProgress) => docker.modem.followProgress(input, done, onProgress),
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let lastLog = 0;
    let eventFailure: AppError | undefined;
    let settled = false;
    let lastActivity = Date.now();
    const destroyStream = () => (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
    // 看门狗：进度事件停止（网络/加速器挂起且不抛错）时任务会永远卡住，必须主动失败释放验证锁。
    const watchdog = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastActivity > PULL_STALL_TIMEOUT_MS) {
        settled = true;
        clearInterval(watchdog);
        destroyStream();
        reject(new AppError(
          `镜像拉取超时：超过 ${PULL_STALL_TIMEOUT_MS / 1000} 秒无下载进展，已中止（多为镜像加速器或代理链路卡死，可稍后重试或切换镜像源）`,
          504,
          'PULL_STALLED',
        ));
      }
    }, PULL_STALL_CHECK_MS);
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      action();
    };
    followProgress(stream, (progressError: Error | null) => {
      if (eventFailure) settle(() => reject(eventFailure));
      else if (progressError) settle(() => reject(new AppError(`镜像拉取失败：${progressError.message}`, 502, 'PULL_FAILED')));
      else settle(resolve);
    }, (event: PullProgressEvent) => {
      if (event.error) {
        if (!eventFailure) {
          eventFailure = new AppError(`镜像拉取失败：${event.error}`, 502, 'PULL_FAILED');
          appendLogIfPresent(jobId, `拉取错误：${event.error}`);
          destroyStream();
        }
        return;
      }
      if (eventFailure) return;
      lastActivity = Date.now();
      const now = Date.now();
      if (jobId && now - lastLog > 800) {
        lastLog = now;
        appendLog(jobId, `${event.id ? `[${event.id}] ` : ''}${event.status ?? '正在拉取'}${event.progress ?? ''}`);
      }
    });
  });
}

/** 与 registry-pull 的 pickPlatform 保持一致：把 Node 架构映射成 Docker platform（os/arch）。 */
function currentDockerPlatform(): string {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const os = process.platform === 'win32' ? 'linux' : process.platform;
  return `${os}/${arch}`;
}

async function pullImage(ref: string, jobId?: string): Promise<void> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    // 显式传 platform：多架构镜像（如 ghcr.io 上的 amd64/arm64 list）在本机 dockerd 上
    // 无法自动匹配时会卡在 "looking for a unknown match"，既不成功也不报错。
    docker.pull(ref, { platform: currentDockerPlatform() }, (error: Error | null, pulled?: NodeJS.ReadableStream) => {
      if (error || !pulled) reject(new AppError(`镜像拉取失败：${error?.message ?? '未返回下载流'}`, 502, 'PULL_FAILED'));
      else resolve(pulled);
    });
  });
  await consumePullStream(stream, jobId);
}

function appendLogIfPresent(jobId: string | undefined, message: string): void {
  if (jobId) appendLog(jobId, message);
}

/** 计算最终镜像引用：模板镜像 + 用户指定版本，再套用加速器前缀。 */
function imageRef(base: string, tag: string | undefined): string {
  return withDefaultTag(tag ? applyImageTag(base, tag) : base);
}

/**
 * 代理拉镜像策略（用户设置，不动 dockerd / 系统）：
 * - 已配置代理 + 选择官方源 → 由 EDock 经代理访问 registry，OCI 归档 load 进本地；
 * - 其它任何情况（未配代理 / 选了加速器 / 自定义加速器）→ 保持原 docker.pull 行为。
 */
function shouldPullViaProxy(settings: ReturnType<typeof getSettings>): boolean {
  return Boolean(settings.proxyUrl.trim()) && settings.mirror === 'none';
}

function loadImageStream(stream: NodeJS.ReadableStream): Promise<unknown> {
  return new Promise((resolve, reject) => {
    docker.loadImage(stream, (error: Error | null, data?: unknown) => {
      if (error) reject(error);
      else resolve(data);
    });
  });
}

async function ensureImage(ref: string, jobId?: string): Promise<string> {
  const settings = getSettings();
  const mirror = settings.mirror === 'custom' ? settings.customMirror : settings.mirror;
  const resolved = resolveImage(ref, mirror);
  if (await imageExists(ref)) return ref;
  if (resolved !== ref && (await imageExists(resolved))) return resolved;
  trace(jobId, `开始拉取镜像 ${resolved}`);
  if (shouldPullViaProxy(settings)) {
    try {
      const result = await pullImageViaProxy(ref, loadImageStream, (message) => trace(jobId, message));
      if (await imageExists(ref)) {
        trace(jobId, `代理拉取完成：${result.layers} 层，镜像已就绪 ${ref}`);
        return ref;
      }
      throw new Error('代理拉取后本地镜像未就绪');
    } catch (error) {
      trace(jobId, `代理拉取失败，回退常规拉取：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    await pullImage(resolved, jobId);
  } catch (error) {
    if (resolved === ref) throw error;
    trace(jobId, `加速器拉取失败，自动回退官方源 ${ref}：${error instanceof Error ? error.message : String(error)}`);
    await pullImage(ref, jobId);
    trace(jobId, `镜像已就绪 ${ref}`);
    return ref;
  }
  trace(jobId, `镜像已就绪 ${resolved}`);
  return resolved;
}

async function ensureNetwork(name?: string, jobId?: string): Promise<boolean> {
  if (!name) return false;
  try {
    await docker.getNetwork(name).inspect();
    trace(jobId, `复用 Docker 网络 ${name}`);
    return false;
  } catch {
    // 不存在则创建
  }
  try {
    await docker.createNetwork({
      Name: name,
      Driver: 'bridge',
      CheckDuplicate: true,
      Labels: { 'edock.managed': 'true' },
    });
    trace(jobId, `已创建 Docker 网络 ${name}`);
    return true;
  } catch (error) {
    const code = (error as { statusCode?: number }).statusCode;
    if (code === 409) return false;
    throw error;
  }
}

export interface OwnedDirectorySpec {
  ownerId: string;
  path: string;
  owner: NonNullable<VolumeMapping['owner']>;
}

/** 外部绝对路径覆盖不进入自动属主准备；相对目录仍限定在对应应用的专属根内。 */
export function collectOwnedDirectorySpecs(
  ownerId: string,
  volumes: VolumeMapping[],
  hostPaths: string[],
  overrides: Record<string, string> = {},
): OwnedDirectorySpec[] {
  return volumes.flatMap((volume, index) => {
    const override = overrides[volume.path] ?? overrides[volume.mount];
    return volume.owner && !(override && isAbsoluteHostPath(override))
      ? [{ ownerId: volume.shared?.toLowerCase() ?? ownerId, path: hostPaths[index], owner: volume.owner }]
      : [];
  });
}

/** 纯校验：在任何镜像拉取、目录创建或 chown 之前计算并验证完整计划。 */
export function planOwnedDirectories(specs: OwnedDirectorySpec[], dataRoot = getDataRoot()) {
  if (hasTraversal(dataRoot)) throw new AppError('默认数据根目录不能包含路径回溯', 403, 'UNOWNED_DATA_PATH');
  const root = normalizeHostPath(dataRoot);
  if (isDangerousHostPath(root)) throw new AppError('拒绝在系统目录中准备应用数据', 403, 'UNOWNED_DATA_PATH');
  return specs.map((spec) => {
    if (!Number.isInteger(spec.owner.uid) || !Number.isInteger(spec.owner.gid)
      || spec.owner.uid < 0 || spec.owner.gid < 0 || spec.owner.uid > 65535 || spec.owner.gid > 65535) {
      throw new AppError('目录属主 UID/GID 不合法', 422, 'INVALID_DIRECTORY_OWNER');
    }
    if (!isAbsoluteHostPath(spec.path) || hasTraversal(spec.path)) {
      throw new AppError('目录属主准备需要无回溯的宿主机绝对路径', 403, 'UNOWNED_DATA_PATH');
    }
    const target = normalizeHostPath(spec.path);
    const appRoot = normalizeHostPath(`${root}/${containerName({ id: spec.ownerId })}`);
    if (!isPathInside(target, appRoot) || target === appRoot || isDangerousHostPath(target)) {
      throw new AppError('目录属主准备仅限 EDock 默认专属目录', 403, 'UNOWNED_DATA_PATH');
    }
    const relative = target.slice(root.length + 1);
    if (!relative || relative.split('/')[0] !== containerName({ id: spec.ownerId })) {
      throw new AppError('目录属主与应用所有权不匹配', 403, 'UNOWNED_DATA_PATH');
    }
    return { target, relative, uid: spec.owner.uid, gid: spec.owner.gid };
  });
}

/** 只准备默认数据根内、明确声明 owner 的目录；外部绝对路径由调用方排除，绝不自动 chown。 */
async function prepareOwnedDirectories(specs: OwnedDirectorySpec[], jobId?: string): Promise<void> {
  const plans = planOwnedDirectories(specs);
  if (!plans.length) return;
  const root = normalizeHostPath(getDataRoot());
  const image = await ensureImage('alpine:3.20', jobId);
  for (const plan of plans) {
    const helper = await docker.createContainer({
      Image: image,
      name: `${config.containerPrefix}prepare-${crypto.randomBytes(5).toString('hex')}`,
      Cmd: ['sh', '-c', 'mkdir -p "$1" && chown "$2:$3" "$1"', 'sh', `/edock-root/${plan.relative}`, String(plan.uid), String(plan.gid)],
      Labels: { 'edock.managed': 'true', 'edock.prepare': 'true' },
      HostConfig: {
        Binds: [`${root}:/edock-root:rw`],
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
        SecurityOpt: ['no-new-privileges:true'],
        Memory: 64 * 1024 * 1024,
        PidsLimit: 32,
      },
    });
    try {
      await helper.start();
      const result = await helper.wait();
      if (result.StatusCode !== 0) throw new AppError(`目录属主准备失败（${plan.target}），退出码 ${result.StatusCode}`, 500, 'DIRECTORY_PREPARE_FAILED');
      trace(jobId, `已准备目录 ${plan.target}（${plan.uid}:${plan.gid}）`);
    } finally {
      await helper.remove({ force: true }).catch(() => undefined);
    }
  }
}

/** 只删除资源清单明确登记、位于其安装时数据根目录下的 EDock 专属目录。 */
async function removeOwnedDataRoot(
  appId: string,
  jobId?: string,
  owned?: { dataRoot: string; target: string },
): Promise<void> {
  const root = normalizeHostPath(owned?.dataRoot ?? getDataRoot());
  const target = normalizeHostPath(owned?.target ?? `${root}/${containerName({ id: appId } as AppTemplate)}`);
  const expectedName = containerName({ id: appId } as AppTemplate);
  if (
    isDangerousHostPath(root)
    || !isPathInside(target, root)
    || target === root
    || hasTraversal(target)
  ) {
    throw new AppError('拒绝清理不受 EDock 拥有的路径', 403, 'UNOWNED_DATA_PATH');
  }
  const relative = target.slice(root.length + 1);
  if (relative.includes('/') || (relative !== expectedName && !relative.startsWith(`${expectedName}-`))) {
    throw new AppError('资源清单中的目录名与应用所有权不匹配', 403, 'UNOWNED_DATA_PATH');
  }
  const image = await ensureImage('alpine:3.20', jobId);
  const helper = await docker.createContainer({
    Image: image,
    name: `${config.containerPrefix}cleanup-${crypto.randomBytes(5).toString('hex')}`,
    Cmd: ['rm', '-rf', `/edock-root/${relative}`],
    Labels: { 'edock.managed': 'true', 'edock.cleanup': 'true' },
    HostConfig: {
      Binds: [`${root}:/edock-root:rw`],
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      CapAdd: ['DAC_OVERRIDE'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 64 * 1024 * 1024,
      PidsLimit: 32,
    },
  });
  try {
    await helper.start();
    const result = await helper.wait();
    if (result.StatusCode !== 0) throw new AppError(`数据清理助手退出码 ${result.StatusCode}`, 500, 'DATA_CLEANUP_FAILED');
  } finally {
    await helper.remove({ force: true }).catch(() => undefined);
  }
}

/** 验证资源按安装现场清单回收；没有清单时仅回退到单容器默认根，绝不扫描通配删除。 */
async function removeValidationOwnedData(validationId: string): Promise<void> {
  const record = getAppResources(validationId);
  if (record) {
    for (const target of record.ownedDataRoots) {
      await removeOwnedDataRoot(validationId, undefined, { dataRoot: record.dataRoot, target });
    }
  } else {
    await removeOwnedDataRoot(validationId);
  }
  // 任一目录清理失败时不会执行到这里，清单与密钥保留给下次回收。
  clearAppResources(validationId);
  clearAppSecrets(validationId);
}

async function assertPortAvailable(app: AppTemplate, options: InstallOptions, jobId?: string): Promise<number[]> {
  const used = await getUsedHostPorts();
  // host 网络下容器直接监听容器端口，端口映射不可改；忽略用户的端口覆盖。
  const ports = app.networkMode === 'host'
    ? app.ports.map((mapping) => mapping.container)
    : resolvePorts(app.ports, options);
  if (options.conflictStrategy === 'coexist') {
    const shifted = shiftConflictingPorts(app.ports, ports, used);
    shifted.forEach((port, index) => {
      if (port !== ports[index]) trace(jobId, `端口 ${ports[index]} 已被占用，共存模式自动改用 ${port}`);
    });
    return shifted;
  }
  assertPortsFree(app.ports, ports, used);
  return ports;
}

/** 端口冲突报错升级：占用者是同款容器时给出可执行的处置建议。 */
async function enrichPortConflict(app: AppTemplate, error: unknown): Promise<unknown> {
  if (!(error instanceof ConflictError)) return error;
  try {
    const duplicates = await findDuplicateContainers(app);
    if (!duplicates.length) return error;
    const names = duplicates.map((item) => `${item.name}（${item.state === 'running' ? '运行中' : '已停止'}）`).join('、');
    return new AppError(
      `${error.message}；检测到主机上已有同款容器 ${names}，可在安装窗口选择「自动换端口共存」，或先在原部署工具中移除多余副本`,
      409,
      'DUPLICATE_APP_DETECTED',
    );
  } catch {
    return error;
  }
}

/**
 * 删除自定义模板前的最后一道服务端边界。
 * 任何真实容器、保留的数据/网络清单或密钥都必须先通过正常卸载流程处理；
 * Docker 查询失败会直接向上抛错，绝不能把“状态未知”当成“未安装”。
 */
export async function deleteCustomAppSafely(id: string): Promise<void> {
  if (APP_CATALOG.some((app) => app.id === id)) {
    throw new AppError('内置应用不允许通过自定义模板接口删除', 403, 'BUILTIN_APP_DELETE_FORBIDDEN');
  }
  const app = getCustomApps().find((item) => item.id === id);
  if (!app) throw new NotFoundError('自定义应用不存在或已被删除');
  if (!app.custom || app.source === 'builtin') {
    throw new AppError('只能删除自定义应用模板', 403, 'CUSTOM_APP_REQUIRED');
  }
  if (getRunningJobForApp(id)) {
    throw new AppError('该应用有正在执行的安装或重新部署任务，请等待任务结束后再删除', 409, 'CUSTOM_APP_BUSY');
  }

  const containers = await listContainers();
  const matched = app.stack
    ? selectExpectedStackContainers(app, containers)
    : (() => {
      const found = findContainer(containers, app);
      return found ? [found] : [];
    })();
  if (matched.length) {
    throw new AppError('该自定义应用仍有容器，请先在详情页完成卸载，再删除模板', 409, 'CUSTOM_APP_INSTALLED');
  }
  // Docker 查询期间可能恰好启动安装；删除前再次检查任务，堵住检查与写入之间的竞态。
  if (getRunningJobForApp(id)) {
    throw new AppError('该应用有正在执行的安装或重新部署任务，请等待任务结束后再删除', 409, 'CUSTOM_APP_BUSY');
  }
  const hasSecrets = Boolean(getAppSecret(id)) || Object.keys(getAppSecretStore(id)).length > 0;
  if (getAppResources(id) || hasSecrets) {
    throw new AppError(
      '该自定义应用仍保留数据目录、网络或密钥。请先使用「彻底清除」完成卸载，再删除模板',
      409,
      'CUSTOM_APP_RESOURCES_REMAIN',
    );
  }
  removeCustomApp(id);
}

export async function findDuplicateContainers(app: AppTemplate): Promise<DuplicateContainerInfo[]> {
  const containers = await listContainers();
  const catalog = await getCatalog(undefined);
  const claimed = new Set<string>();
  for (const known of catalog) {
    if (known.containerName && !known.containerName.includes('*')) claimed.add(known.containerName);
    for (const svc of known.stackServices ?? []) {
      if (svc.containerName) claimed.add(svc.containerName);
    }
    for (const alias of known.aliases ?? []) claimed.add(alias);
  }
  return selectDuplicateContainers(app, containers, { containerPrefix: config.containerPrefix, claimed });
}

async function startContainer(container: Docker.Container): Promise<void> {
  try {
    await container.start();
  } catch (error) {
    await container.remove({ force: true }).catch(() => undefined);
    throw error;
  }
}

async function probeHost(host?: string): Promise<string> {
  if (host && !['0.0.0.0', '127.0.0.1', 'localhost'].includes(host)) return host;
  try {
    const info = await docker.getNetwork('bridge').inspect();
    const gateway = info.IPAM?.Config?.find((item) => item.Gateway)?.Gateway;
    if (gateway) return gateway;
  } catch {
    // Docker Desktop 等环境使用内置主机名。
  }
  return 'host.docker.internal';
}

function probeUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function probeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  return cause instanceof Error && cause.message && cause.message !== error.message
    ? `${error.message}：${cause.message}`
    : error.message;
}

async function execProbe(container: Docker.Container, command: string[]): Promise<void> {
  const exec = await container.exec({ Cmd: command, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  let output = '';
  stream.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  await new Promise<void>((resolve, reject) => {
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  const inspected = await exec.inspect();
  if (inspected.ExitCode !== 0) {
    throw new AppError(`执行探针退出码 ${inspected.ExitCode ?? '未知'}：${output.replace(/[\u0000-\u0008]/g, '').slice(-500)}`, 500, 'APP_PROBE_FAILED');
  }
}

export function probeContainerPorts(
  app: AppTemplate,
  probe: AppProbe,
  mappings: AppTemplate['ports'] = app.ports,
): number[] {
  const primary = probe.port ?? app.webPort ?? mappings.find((item) => (item.protocol ?? 'tcp') === 'tcp')?.container;
  return [...new Set([primary, ...(probe.fallbackPorts ?? [])])].filter((port): port is number =>
    typeof port === 'number' && mappings.some((item) => item.container === port && (item.protocol ?? 'tcp') === 'tcp'));
}

async function verifyContainer(
  container: Docker.Container,
  app: AppTemplate,
  probe: AppProbe | undefined,
  mappings: AppTemplate['ports'],
  ports: number[],
  host?: string,
  jobId?: string,
): Promise<void> {
  if (!probe) return;
  const timeout = Math.min(600, Math.max(5, probe.timeoutSeconds ?? 90));
  const deadline = Date.now() + timeout * 1000;
  let lastError = '服务尚未就绪';
  while (Date.now() < deadline) {
    const state = await container.inspect();
    if (state.State.Restarting) {
      throw new AppError(`容器在验证期间反复重启（最近退出码 ${state.State.ExitCode ?? '未知'}），请查看容器日志检查启动错误`, 500, 'APP_PROBE_FAILED');
    }
    if (!state.State.Running) {
      throw new AppError(`容器在验证期间退出（退出码 ${state.State.ExitCode ?? '未知'}）`, 500, 'APP_PROBE_FAILED');
    }
    try {
      if (probe.type === 'exec') {
        if (app.custom || app.source === 'ai') throw new AppError('自定义模板不允许执行容器内命令探针', 403, 'UNTRUSTED_PROBE');
        await execProbe(container, probe.command ?? []);
      } else {
        const candidates = probeContainerPorts(app, probe, mappings).map((containerPort) => {
          const index = mappings.findIndex((item) => item.container === containerPort && (item.protocol ?? 'tcp') === 'tcp');
          return { containerPort, published: index >= 0 ? ports[index] : undefined };
        }).filter((candidate): candidate is { containerPort: number; published: number } => Boolean(candidate.published));
        if (!candidates.length) throw new AppError('探针没有可用的已发布 TCP 端口', 422, 'APP_PROBE_INVALID');
        const address = await probeHost(host);
        for (const { containerPort, published } of candidates) {
          try {
            if (probe.type === 'tcp') {
              await new Promise<void>((resolve, reject) => {
                const socket = net.createConnection({ host: address, port: published, timeout: 4000 });
                socket.once('connect', () => { socket.destroy(); resolve(); });
                socket.once('timeout', () => { socket.destroy(); reject(new Error('连接超时')); });
                socket.once('error', reject);
              });
            } else {
              const path = probe.path?.startsWith('/') ? probe.path : '/';
              const response = await fetch(`http://${probeUrlHost(address)}:${published}${path}`, {
                redirect: 'manual',
                signal: AbortSignal.timeout(4000),
              });
              const expected = probe.expectedStatus ?? [200, 201, 202, 204, 301, 302, 307, 308, 401, 403];
              if (!expected.includes(response.status)) throw new Error(`HTTP ${response.status}，期望 ${expected.join('/')}`);
            }
            trace(jobId, `真实服务探针通过（${probe.type} ${containerPort}${probe.path ? ` ${probe.path}` : ''}）`);
            return;
          } catch (error) {
            lastError = probeErrorMessage(error);
          }
        }
        throw new Error(lastError);
      }
      trace(jobId, `真实服务探针通过（${probe.type}${probe.path ? ` ${probe.path}` : ''}）`);
      return;
    } catch (error) {
      if (error instanceof AppError && ['APP_PROBE_INVALID', 'UNTRUSTED_PROBE'].includes(error.code)) throw error;
      lastError = probeErrorMessage(error);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw new AppError(`容器已启动，但 ${timeout} 秒内真实服务验证未通过：${lastError}`, 500, 'APP_PROBE_FAILED');
}

function parseTrustedCommand(command: string): string[] {
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return tokens.map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
}

export function buildEnv(env: Record<string, string>, sharedSecrets?: Map<string, string>, previousSecret?: string): { env: string[]; secret?: string } {
  const result: string[] = [];
  let generated: string | undefined;
  const store = sharedSecrets ?? new Map<string, string>();
  const namedSecret = (name: string, format?: 'hex' | 'hex16'): string => {
    if (!store.has(name)) {
      const compatiblePrevious = previousSecret && (
        (!format && previousSecret.length >= 16)
        || (format === 'hex' && /^[0-9a-f]{64}$/i.test(previousSecret))
        || (format === 'hex16' && /^[0-9a-f]{32}$/i.test(previousSecret))
      ) ? previousSecret : undefined;
      const generated = format === 'hex'
        ? crypto.randomBytes(32).toString('hex')
        : format === 'hex16'
          ? crypto.randomBytes(16).toString('hex')
          : crypto.randomBytes(18).toString('base64url');
      store.set(name, compatiblePrevious ?? generated);
    }
    return store.get(name)!;
  };
  for (const [key, rawValue] of Object.entries(env)) {
    let resolved: string;
    if (rawValue === '{RANDOM_PASSWORD}') {
      generated ??= previousSecret ?? crypto.randomBytes(18).toString('base64url');
      resolved = generated;
    } else {
      // :hex / :hex16 用于有严格编码与字节长度要求的官方应用（如 LibreChat）。
      // 名称仍是密钥存储主键，重新部署必须复用原值，不能重新生成导致持久化凭据无法解密。
      const named = rawValue.match(/^\{SECRET:([a-zA-Z0-9_-]+)(?::(hex16|hex))?\}$/);
      if (named) {
        resolved = namedSecret(named[1], named[2] as 'hex' | 'hex16' | undefined);
        generated ??= resolved;
      } else if (/\{SECRET:[a-zA-Z0-9_-]+(?::hex16|:hex)?\}/.test(rawValue)) {
        // 子串形式的共享密钥（如 HMS_DB_URL=postgresql+asyncpg://user:{SECRET:pg}@host/db）：
        // 同名密钥在整个项目内解析为同一个值；未知名称此处生成，保证同项目一致。
        resolved = rawValue.replace(/\{SECRET:([a-zA-Z0-9_-]+)(?::(hex16|hex))?\}/g,
          (_m, name: string, format?: 'hex' | 'hex16') => namedSecret(name, format));
      } else {
        resolved = resolveEnvValue(rawValue);
      }
    }
    result.push(`${key}=${resolved}`);
  }
  return { env: result, secret: generated };
}

interface CreateContainerInput {
  name: string;
  image: string;
  env: Record<string, string>;
  ports: Array<{ host: number; mapping: { container: number; protocol?: 'tcp' | 'udp' } }>;
  volumes: VolumeMapping[];
  hostPaths: string[];
  caps?: string[];
  network?: string;
  /** 官方要求 host 网络的模板：容器直接共享宿主网络栈，端口映射与网络别名均不适用 */
  networkMode?: 'host';
  /** 保留 Docker 默认 capability（不 CapDrop ALL），仅内置可信模板可声明 */
  noCapDrop?: boolean;
  /** 宿主设备透传（host[:container[:perms]]）；仅部署原文证据路径可保留 */
  devices?: string[];
  /** privileged 模式：与 CapDrop/no-new-privileges 互斥（Docker 规则），仅部署原文证据路径可保留 */
  privileged?: true;
  /** stack 网络内的 DNS 别名：保证跨服务引用（如 http://surrealdb:8000）在容器改名后仍然可达 */
  aliases?: string[];
  command?: string;
  entrypoint?: string;
  script?: string;
  oneShot?: boolean;
  dockerSocket?: boolean;
  hostIp?: '127.0.0.1' | '0.0.0.0';
  labels: Record<string, string>;
  /** 重建单容器应用时复用已保存密钥，避免持久化数据无法解密。 */
  previousSecret?: string;
  /** 多容器共享密钥：同名 {SECRET:x} 在整个项目内解析为同一个值 */
  secretStore?: Map<string, string>;
}

export function restartPolicyName(oneShot?: boolean): 'no' | 'unless-stopped' {
  return oneShot ? 'no' : 'unless-stopped';
}

/** 安装和已有项目启停共用同一套一次性任务验收：必须真实退出且退出码为 0。 */
async function waitForOneShot(container: Docker.Container, name: string, jobId?: string): Promise<void> {
  const deadline = Date.now() + 300_000;
  let exitCode: number | null = null;
  while (Date.now() < deadline) {
    const state = (await container.inspect()) as { State?: { Running?: boolean; ExitCode?: number } };
    if (state.State?.Running === false) {
      exitCode = state.State.ExitCode ?? null;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (exitCode !== 0) {
    throw new AppError(`初始化任务 ${name} 未成功完成（退出码 ${exitCode ?? '超时'}）。请查看应用日志检查配置与依赖`, 500, 'ONE_SHOT_FAILED');
  }
  trace(jobId, `初始化任务 ${name} 已完成`);
}

async function createAndStartContainer(input: CreateContainerInput, jobId?: string): Promise<{ status: AppStatus; secret?: string; container: Docker.Container }> {
  const hostNetwork = input.networkMode === 'host';
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
  for (const { host, mapping } of input.ports) {
    const key = `${mapping.container}/${mapping.protocol ?? 'tcp'}`;
    exposedPorts[key] = {};
    // host 网络下容器直接监听宿主端口，Docker 会忽略 PortBindings，必须留空避免冲突。
    if (!hostNetwork) portBindings[key] = [{ HostIp: input.hostIp ?? '0.0.0.0', HostPort: String(host) }];
  }
  const { env, secret } = buildEnv(input.env, input.secretStore, input.previousSecret);

  const created = await docker.createContainer({
    Image: input.image,
    name: input.name,
    Env: env,
    Entrypoint: input.entrypoint ? parseTrustedCommand(input.entrypoint) : undefined,
    Cmd: input.script ? [input.script] : input.command ? parseTrustedCommand(input.command) : undefined,
    ExposedPorts: exposedPorts,
    ...(!hostNetwork && input.network && input.aliases?.length
      ? {
        NetworkingConfig: {
          EndpointsConfig: {
            [input.network]: { Aliases: [...new Set(input.aliases)] },
          },
        },
      }
      : {}),
    Labels: {
      'edock.managed': 'true',
      'edock.version': config.version,
      ...input.labels,
    },
    HostConfig: {
      ...(input.hostIp === '127.0.0.1' ? { ExtraHosts: ['edock-host:host-gateway'] } : {}),
      Binds: [
        ...buildBinds({ volumes: input.volumes } as AppTemplate, input.hostPaths),
        ...(input.dockerSocket ? ['/var/run/docker.sock:/var/run/docker.sock:rw'] : []),
      ],
      PortBindings: portBindings,
      // host 网络直接共享宿主网络栈；EndpointsConfig 与 NetworkMode 指向同一网络时 Docker 会拒绝，二者互斥
      NetworkMode: hostNetwork ? 'host' : (input.network && input.aliases?.length ? undefined : (input.network ?? 'bridge')),
      RestartPolicy: { Name: restartPolicyName(input.oneShot) },
      // 极少数内置镜像（如 DeepSeek Harness 的 gosu→node→caddy 启动链）在 CapDrop ALL 下
      // 即使补回全部常用 cap 仍无法完成启动；noCapDrop 仅内置可信模板可声明，自定义模板被 sanitize 剥离。
      ...(input.privileged
        // privileged 与 CapDrop/CapAdd/no-new-privileges 是 Docker 层面的互斥选项，不能组合声明。
        ? { Privileged: true as const }
        : {
          ...(input.noCapDrop ? {} : { CapDrop: ['ALL'] }),
          CapAdd: input.noCapDrop ? [] : (input.caps ?? []),
          SecurityOpt: ['no-new-privileges:true'],
          Privileged: false,
        }),
      ...(input.devices?.length
        ? {
          Devices: input.devices.slice(0, 8).map((raw) => {
            const [host, container, perms] = raw.split(':');
            return {
              PathOnHost: host,
              PathInContainer: container ?? host,
              CgroupPermissions: perms ?? 'rwm',
            };
          }),
        }
        : {}),
      Memory: 2 * 1024 * 1024 * 1024,
      PidsLimit: 512,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
    },
  });
  await startContainer(created);
  if (input.oneShot) {
    await waitForOneShot(created, input.name, jobId);
    return { status: 'exited', secret, container: created };
  }
  // start() 成功只代表 Docker 接受了启动请求；短暂等待后复检，避免已退出的容器被报告为安装成功。
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const inspect = (await created.inspect()) as {
    State?: { Status?: string; Running?: boolean; ExitCode?: number; Error?: string };
  };
  if (inspect.State?.Running === false) {
    const detail = inspect.State.Error || `退出码 ${inspect.State.ExitCode ?? '未知'}`;
    throw new AppError(`容器启动后未保持运行（${detail}）。请查看应用日志检查配置与依赖`, 500, 'CONTAINER_NOT_RUNNING');
  }
  trace(jobId, `容器 ${input.name} 已启动`);
  return { status: normalizeStatus(inspect.State?.Status), secret, container: created };
}

function containerRef(appId: string, serviceId: string, stack: boolean): string {
  return stack ? `${config.containerPrefix}${appId}-${serviceId}` : `${config.containerPrefix}${appId}`;
}

interface ResourceEntry {
  id: string;
  volumes: VolumeMapping[];
  hostPaths: string[];
  overrides?: Record<string, string>;
}

/** 在安装现场固化资源所有权；后续修改模板或设置不会扩大删除范围。 */
export function buildResourceRecord(
  app: AppTemplate,
  entries: ResourceEntry[],
  networks: string[],
): AppResourceRecord {
  const dataRoot = normalizeHostPath(getDataRoot());
  const roots = new Map<string, { owned: boolean; blocked: boolean; preserved: Set<string> }>();
  const preservedPaths: string[] = [];
  for (const entry of entries) {
    const serviceRoot = normalizeHostPath(`${dataRoot}/${containerRef(app.id, entry.id === app.id ? '' : entry.id, entry.id !== app.id)}`);
    for (const [index, volume] of entry.volumes.entries()) {
      const shared = volume.shared?.toLowerCase();
      const root = shared === app.id
        ? normalizeHostPath(`${dataRoot}/${containerName({ id: app.id } as AppTemplate)}`)
        : serviceRoot;
      const state = roots.get(root) ?? { owned: false, blocked: false, preserved: new Set<string>() };
      const override = entry.overrides?.[volume.path] ?? entry.overrides?.[volume.mount];
      const hostPath = entry.hostPaths[index];
      const absoluteOverride = Boolean(override && isAbsoluteHostPath(override));
      // 绝对路径指向专属根内部时整根保留；全部挂载都在根外时，也不能凭空登记一个未使用的默认根。
      if (absoluteOverride && isPathInside(normalizeHostPath(override!), root)) {
        state.owned = false;
        state.blocked = true;
        state.preserved.add(root);
      } else if (!absoluteOverride && hostPath && !state.blocked && isPathInside(normalizeHostPath(hostPath), root)) {
        state.owned = true;
      }
      roots.set(root, state);
      if (hostPath && !isPathInside(normalizeHostPath(hostPath), root)) preservedPaths.push(hostPath);
    }
  }
  const ownedDataRoots = [...roots.entries()].filter(([, state]) => state.owned).map(([root]) => root);
  for (const [, state] of roots) preservedPaths.push(...state.preserved);
  return {
    version: 1,
    appId: app.id,
    dataRoot,
    ownedDataRoots: [...new Set(ownedDataRoots)],
    preservedPaths: [...new Set(preservedPaths)],
    containers: entries.map((entry) => entry.id === app.id
      ? containerName(app)
      : containerRef(app.id, entry.id, true)),
    networks: [...new Set(networks)],
    createdAt: new Date().toISOString(),
  };
}

type OneShotCompletions = NonNullable<AppResourceRecord['oneShotCompletions']>;

function saveStackResources(
  app: AppTemplate,
  entries: ResourceEntry[],
  networks: string[],
  stackStatus: NonNullable<AppResourceRecord['stackStatus']>,
  oneShotCompletions: OneShotCompletions = {},
): void {
  saveAppResources({
    ...buildResourceRecord(app, entries, networks),
    stackStatus,
    ...(Object.keys(oneShotCompletions).length ? { oneShotCompletions: { ...oneShotCompletions } } : {}),
  });
}

/** 重跑一次性任务时先撤销旧完成证据；若随后失败或容器被删除，不能沿用历史成功。 */
function markOneShotStarted(appId: string, serviceId: string): void {
  const record = getAppResources(appId);
  if (!record?.containers.includes(containerRef(appId, serviceId, true))) return;
  const completions = { ...(record.oneShotCompletions ?? {}) };
  delete completions[serviceId];
  saveAppResources({ ...record, stackStatus: 'installing', oneShotCompletions: completions });
}

function markOneShotSucceeded(appId: string, serviceId: string): void {
  const record = getAppResources(appId);
  if (!record?.containers.includes(containerRef(appId, serviceId, true))) return;
  saveAppResources({
    ...record,
    oneShotCompletions: {
      ...(record.oneShotCompletions ?? {}),
      [serviceId]: { exitCode: 0, finishedAt: new Date().toISOString() },
    },
  });
}

function markStackOperationComplete(appId: string): void {
  const record = getAppResources(appId);
  if (record?.stackStatus === 'installing') saveAppResources({ ...record, stackStatus: 'complete' });
}

/** 安装单个容器应用。 */
export async function installApp(
  app: AppTemplate,
  host?: string,
  options: InstallOptions = {},
  jobId?: string,
): Promise<InstallResult> {
  progress(jobId, 'validate', 'running', '检查容器与端口');
  if (app.externalComposeProject) {
    throw new AppError('该应用属于官方多容器项目，请在原部署工具中安装；EDock 仅提供入口展示与只读说明', 409, 'EXTERNAL_COMPOSE_READ_ONLY');
  }
  if (!app.stack) assertSingleContainerImage(app.image);
  const containers = await listContainers();
  const existing = findContainer(containers, app);
  if (existing) {
    const managed = existing.Labels?.['edock.app'] === app.id;
    const published = publishedTemplateWebPort(app, existing, managed);
    progress(jobId, 'validate', 'done');
    trace(jobId, '检测到已有容器，跳过创建');
    return {
      id: app.id,
      name: app.name,
      status: normalizeStatus(existing.State),
      openUrl: publicUrl(published, host, app.serviceType),
      message: managed ? '应用已由 EDock 安装' : '检测到同名应用已安装，EDock 不会重复创建',
    };
  }

  if (app.stack) return installStack(app, host, options, jobId, containers);

  let ports: number[];
  try {
    ports = await assertPortAvailable(app, options, jobId);
  } catch (error) {
    throw await enrichPortConflict(app, error);
  }
  progress(jobId, 'validate', 'done', `端口 ${ports.join(', ')} 可用`);

  progress(jobId, 'directory', 'running', '准备数据目录');
  const hostPaths = resolveHostPaths(app, options.volumes);
  validateDataDirectories(hostPaths);
  await prepareOwnedDirectories(collectOwnedDirectorySpecs(app.id, app.volumes, hostPaths, options.volumes), jobId);
  hostPaths.forEach((item) => trace(jobId, `数据目录 ${item}`));
  progress(jobId, 'directory', 'done');

  progress(jobId, 'pull', 'running', '准备镜像');
  const ref = imageRef(app.image, options.imageTag ?? app.tag);
  const image = await ensureImage(ref, jobId);
  progress(jobId, 'pull', 'done', image);

  progress(jobId, 'create', 'running', '创建容器');
  const createdNetwork = await ensureNetwork(app.network, jobId);
  const secretStore = new Map<string, string>(Object.entries(getAppSecretStore(app.id)));
  // 用户在 Compose 中自定义的主密钥：作为 previousSecret 交给 buildEnv，落库后可详情页查看/复制。
  const customRandom = applyCustomSecretValues(options, secretStore);
  const { status, secret, container: created } = await createAndStartContainer({
    name: containerName(app),
    image,
    // 单容器应用同样支持受控主机端口占位符（HOST_URL/HOST_PORT/HOST_IP 等）：
    // 必须在注入容器前解析，否则会把字面量 {HOST_URL:...} 直接写进 env 导致应用启动失败。
    env: resolveHostPortEnv(
      Object.fromEntries(Object.entries(app.env).map(([key, value]) => [key, options.env?.[`${app.id}:${key}`] ?? value])),
      app.ports,
      ports,
      host,
    ),
    ports: app.ports.map((mapping, index) => ({ host: ports[index], mapping })),
    volumes: app.volumes,
    hostPaths,
    caps: app.caps,
    network: app.network,
    networkMode: app.networkMode,
    noCapDrop: app.noCapDrop,
    devices: app.devices,
    privileged: app.privileged,
    // 自定义模板的 dockerSocket 只能由官方 Compose 证据路径置位（sanitizeTemplate 在候选阶段默认清除），
    // 与内置 Portainer 使用同一能力，不再静默把 socket 伪造成本地目录。
    dockerSocket: app.dockerSocket === true,
    hostIp: options.hostIp,
    // 受信任内置模板可指定入口参数（如思源笔记的 serve 子命令）；自定义模板该字段被 sanitize 剥离
    command: app.command,
    entrypoint: app.entrypoint,
    labels: { 'edock.app': app.id, 'edock.source': app.source ?? 'builtin' },
    previousSecret: customRandom ?? getAppSecret(app.id),
    secretStore,
  }, jobId);
  progress(jobId, 'create', 'done', `容器 ${containerName(app)} 已创建`);
  progress(jobId, 'start', 'running', '检查真实服务可用性');
  // HTTP/TCP 探针临时直连目标容器网络，避免 NAS 不支持宿主端口回环时误报安装失败。
  await verifyContainerDirect(created, app, app.probe, app.ports, jobId);
  // 自定义主密钥以明文进入容器，buildEnv 不会再生成，需显式落库；未自定义时保持原生成行为。
  if (!options.validation) {
    if (customRandom) saveAppSecret(app.id, customRandom);
    else if (secret) saveAppSecret(app.id, secret);
  }
  if (!options.validation && secretStore.size) saveAppSecretStore(app.id, Object.fromEntries(secretStore));
  if (!options.validation) {
    saveAppResources(buildResourceRecord(
      app,
      [{ id: app.id, volumes: app.volumes, hostPaths, overrides: options.volumes }],
      createdNetwork && app.network ? [app.network] : [],
    ));
  }
  progress(jobId, 'start', 'done', app.probe ? '真实服务验证通过' : '容器运行复检通过');

  const result: InstallResult = {
    id: app.id,
    name: app.name,
    status,
    openUrl: publicUrl(installWebPort(app, ports), host, app.serviceType),
    message: app.probe ? '容器已启动，真实服务探针验证通过' : '容器已启动并通过运行状态复检',
  };
  if (secret) result.secret = secret;
  log('info', 'app installed', { app: app.id, ports, image });
  return result;
}

/** Docker 默认把容器短 ID 设为 hostname；自定义 hostname 时 Docker API 同样接受容器名。 */
async function edockContainerId(): Promise<string> {
  const self = await docker.getContainer(os.hostname()).inspect();
  if (!self.Id) throw new AppError('无法识别 EDock 自身容器，隔离验证未启动', 500, 'VALIDATION_SELF_UNAVAILABLE');
  return self.Id;
}

async function disconnectEdockNetwork(networkName: string, selfId: string): Promise<void> {
  try {
    await docker.getNetwork(networkName).disconnect({ Container: selfId, Force: true });
  } catch (error) {
    // 容器重建或网络已删除时端点可能已不存在；其它错误必须交给调用方记录。
    const statusCode = (error as { statusCode?: number }).statusCode;
    const message = error instanceof Error ? error.message : String(error);
    // QNAP 的 Docker 对“容器本未连接此网络”返回 500，而标准 Docker 通常返回 404。
    // 只豁免这条明确的幂等结果，其它 500 仍视为真实清理故障。
    const alreadyDisconnected = statusCode === 500
      && /container\s+\S+\s+is not connected to network\s+\S+/i.test(message);
    if (statusCode !== 404 && !alreadyDisconnected) throw error;
  }
}

/**
 * 从 EDock 容器直接检查目标服务，避免依赖 NAS 的宿主端口回环 / NAT hairpin。
 * 只断开本次临时新增的 EDock 端点；隔离验证预先建立的端点由验证清理流程负责。
 */
async function verifyContainerDirect(
  container: Docker.Container,
  app: AppTemplate,
  probe: AppProbe | undefined,
  mappings: AppTemplate['ports'],
  jobId?: string,
): Promise<void> {
  if (!probe || probe.type === 'exec') {
    await verifyContainer(container, app, probe, mappings, mappings.map((item) => item.container), undefined, jobId);
    return;
  }
  // host 网络容器没有独立容器 IP：直接监听宿主端口，从 EDock 容器经宿主网关地址探测。
  if (app.networkMode === 'host') {
    const address = await probeHost();
    trace(jobId, `host 网络服务探针经宿主地址 ${address}`);
    await verifyContainer(container, app, probe, mappings, mappings.map((item) => item.container), address, jobId);
    return;
  }
  const target = await container.inspect();
  const networks = Object.entries(target.NetworkSettings?.Networks ?? {});
  const selfId = await edockContainerId();
  const self = await docker.getContainer(selfId).inspect();
  const connected = networks.find(([name, endpoint]) => self.NetworkSettings?.Networks?.[name] && endpoint?.IPAddress);
  const selected = connected ?? networks.find(([, endpoint]) => endpoint?.IPAddress);
  if (!selected) throw new AppError('目标容器没有可用于真实探针的网络地址', 500, 'APP_PROBE_NETWORK_UNAVAILABLE');
  const [networkName, endpoint] = selected;
  const address = endpoint!.IPAddress!;
  const attach = !connected;
  if (attach) await docker.getNetwork(networkName).connect({ Container: selfId });
  let primaryError: unknown;
  try {
    // 多容器项目的内部依赖（如 SurrealDB）不发布宿主端口；显式 probe.port 仍可通过容器 IP 直连验证。
    // 仅为零端口映射的 stack 服务补临时探针映射，不会写入 Docker PortBindings 或生成的 Compose。
    const internalPorts = app.stack && mappings.length === 0
      ? [...new Set([probe.port, ...(probe.fallbackPorts ?? [])])].filter((port): port is number => typeof port === 'number')
      : [];
    const directMappings: AppTemplate['ports'] = [
      ...mappings,
      ...internalPorts.map((port) => ({ host: port, container: port, protocol: 'tcp' as const })),
    ];
    await verifyContainer(container, app, probe, directMappings, directMappings.map((item) => item.container), address, jobId);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (attach) {
      try { await disconnectEdockNetwork(networkName, selfId); }
      catch (error) {
        if (primaryError) log('warn', 'probe network detach incomplete', { networkName, error: String(error) });
        else throw new AppError(`真实服务探针已结束，但 EDock 临时网络端点清理失败：${error instanceof Error ? error.message : String(error)}`, 500, 'APP_PROBE_CLEANUP_FAILED');
      }
    }
  }
}

export function isValidationResourceId(value: string): boolean {
  return /^validate-[a-f0-9]{12}$/.test(value);
}

/** 进程重启后回收上次中断留下的验证资源；只匹配 EDock 生成的随机验证 ID。 */
export async function cleanupOrphanedValidations(): Promise<void> {
  try {
    const containers = await listContainers();
    const ids = new Set<string>();
    for (const item of containers) {
      for (const id of [item.Labels?.['edock.app'] ?? '', item.Labels?.['edock.stack'] ?? '']) {
        if (isValidationResourceId(id)) ids.add(id);
      }
    }
    const networks = await docker.listNetworks();
    const networkNames = new Set<string>();
    for (const network of networks) {
      const name = network.Name ?? '';
      if (!name.startsWith(config.containerPrefix)) continue;
      const id = name.slice(config.containerPrefix.length);
      if (isValidationResourceId(id)) {
        ids.add(id);
        networkNames.add(name);
      }
    }
    // 容器与网络已删但进程在目录清理前退出时，资源清单是剩余所有权的唯一可靠证据。
    for (const id of listAppResourceIds()) {
      if (isValidationResourceId(id)) ids.add(id);
    }
    // docker restart 会保留手工连接的端口，删网络前必须先断开当前 EDock 容器。
    const selfId = ids.size ? await edockContainerId().catch(() => undefined) : undefined;
    for (const id of ids) {
      try {
        for (const item of containers.filter((entry) =>
          entry.Labels?.['edock.app'] === id || entry.Labels?.['edock.stack'] === id)) {
          await docker.getContainer(item.Id).remove({ force: true });
        }
        const networkName = `${config.containerPrefix}${id}`;
        if (networkNames.has(networkName)) {
          if (selfId) await disconnectEdockNetwork(networkName, selfId);
          try { await docker.getNetwork(networkName).remove(); }
          catch (error) {
            if ((error as { statusCode?: number }).statusCode !== 404) throw error;
          }
        }
        await removeValidationOwnedData(id);
        log('info', 'orphaned runtime validation removed', { validationId: id });
      } catch (error) {
        log('warn', 'orphaned runtime validation cleanup incomplete', { validationId: id, error: String(error) });
      }
    }
  } catch (error) {
    log('warn', 'runtime validation reconciliation unavailable', { error: String(error) });
  }
}

/** 只有目录中的原始内置对象才具有可信命令探针身份，结构化克隆不能继承该信任。 */
export function isTrustedBuiltinRuntimeTemplate(app: AppTemplate): boolean {
  return APP_CATALOG.includes(app);
}

/** 自定义或内置应用的隔离试跑；只操作临时容器、随机独立网络、临时端口与专属测试目录。 */
export async function validateAppRuntime(app: AppTemplate, host?: string): Promise<{ ok: true; durationMs: number; probe: string }> {
  const trustedBuiltin = isTrustedBuiltinRuntimeTemplate(app);
  if (!app.custom && !trustedBuiltin) throw new AppError('只有自定义或内置目录模板可执行此验证', 422, 'RUNTIME_VALIDATION_INVALID');
  const validationId = `validate-${crypto.randomBytes(6).toString('hex')}`;
  const validationNetwork = `${config.containerPrefix}${validationId}`;
  // 多容器项目：整栈进入隔离环境——网络名、容器名（containerRef 基于验证 ID）与数据目录
  // 全部落在 validate- 命名空间，安装走与正式安装完全相同的 installStack 链路。
  const validationStack = app.stack
    ? {
      ...app.stack,
      network: validationNetwork,
      services: app.stack.services.map((svc) => ({ ...svc, network: validationNetwork })),
    }
    : undefined;
  const validationApp: AppTemplate = {
    ...app,
    id: validationId,
    name: `${app.name}（隔离验证）`,
    source: trustedBuiltin ? 'builtin' : app.source,
    aliases: [],
    ...(validationStack ? { stack: validationStack } : { network: validationNetwork }),
    // 官方证据要求 docker.sock 的应用（如 dockhand）保留该能力，否则验证与实际安装行为不一致。
    // 容器仍是 CapDrop ALL + 独立网络 + 随机端口 + 临时目录，隔离边界不受影响。
    dockerSocket: app.dockerSocket === true,
    probe: app.probe ?? { type: 'http', path: '/', timeoutSeconds: 120 },
  };
  const validationProbe = validationApp.probe;
  if (!validationProbe) throw new AppError('隔离验证缺少服务探针', 422, 'RUNTIME_VALIDATION_INVALID');
  const used = await getUsedHostPorts();
  const reserved = new Set<string>();
  const ports: Record<string, number> = {};
  const allocPort = (protocol: 'tcp' | 'udp'): number => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const value = crypto.randomInt(24000, 56000);
      const key = `${value}/${protocol}`;
      if (!reserved.has(key) && !used.some((item) => item.port === value && item.protocol === protocol)) {
        reserved.add(key);
        return value;
      }
    }
    throw new AppError('无法分配隔离验证端口', 503, 'VALIDATION_PORT_UNAVAILABLE');
  };
  // 顶层端口（Web 入口）+ 多容器项目所有服务的端口都随机分配，验证不依赖模板里的固定端口。
  app.ports.forEach((mapping, index) => {
    ports[String(index)] = allocPort(mapping.protocol ?? 'tcp');
  });
  for (const svc of app.stack?.services ?? []) {
    if (svc.id === app.stack?.webService) continue;
    svc.ports.forEach((mapping, index) => {
      ports[`${svc.id}:${index}`] = allocPort(mapping.protocol ?? 'tcp');
    });
  }
  // 正常验证前先回收异常中断的旧资源；路由层保证同时只有一个真实试跑。
  await cleanupOrphanedValidations();
  const started = Date.now();
  let primaryError: unknown;
  let selfId: string | undefined;
  try {
    await ensureNetwork(validationNetwork);
    selfId = await edockContainerId();
    await docker.getNetwork(validationNetwork).connect({ Container: selfId });
    await installApp(validationApp, host, { ports, validation: true, hostIp: '127.0.0.1' });
    return {
      ok: true,
      durationMs: Date.now() - started,
      probe: validationProbe.type === 'http' ? `HTTP ${validationProbe.path ?? '/'}` : validationProbe.type.toUpperCase(),
    };
  } catch (error) {
    primaryError = error;
    // 清理前抓取失败容器日志，附到错误对象上供上层 AI 自动修复循环使用。
    // 日志抓取失败绝不能掩盖原始错误。
    try {
      const failed = (await listContainers()).filter((entry) =>
        entry.Labels?.['edock.app'] === validationId || entry.Labels?.['edock.stack'] === validationId);
      const snippets: string[] = [];
      for (const item of failed.slice(0, 4)) {
        const name = item.Names[0]?.replace(/^\//, '') ?? item.Id.slice(0, 12);
        const buffer = (await docker.getContainer(item.Id).logs({ stdout: true, stderr: true, tail: 60 })) as Buffer;
        const text = buffer.toString('utf8').replace(/ /g, '').slice(-3500);
        snippets.push(`[${name} | ${item.State}]\n${text}`);
      }
      if (snippets.length && primaryError && typeof primaryError === 'object') {
        (primaryError as Error & { diagnostics?: string }).diagnostics = snippets.join('\n\n').slice(0, 12000);
      }
    } catch { /* 忽略日志抓取失败 */ }
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    try {
      const remaining = await listContainers();
      // 单容器：edock.app === 验证 ID；多容器：edock.stack === 验证 ID（服务容器为 ID-svc）。
      for (const item of remaining.filter((entry) =>
        entry.Labels?.['edock.app'] === validationId || entry.Labels?.['edock.stack'] === validationId)) {
        await docker.getContainer(item.Id).remove({ force: true });
      }
    } catch (error) { cleanupErrors.push(`临时容器：${error instanceof Error ? error.message : String(error)}`); }
    if (selfId) {
      try { await disconnectEdockNetwork(validationNetwork, selfId); }
      catch (error) { cleanupErrors.push(`EDock 验证网络端点：${error instanceof Error ? error.message : String(error)}`); }
    }
    try {
      await docker.getNetwork(validationNetwork).remove();
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) {
        cleanupErrors.push(`临时网络：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try { await removeValidationOwnedData(validationId); }
    catch (error) { cleanupErrors.push(`临时目录：${error instanceof Error ? error.message : String(error)}`); }
    if (cleanupErrors.length) log('error', 'runtime validation cleanup incomplete', { app: app.id, errors: cleanupErrors });
    if (primaryError && cleanupErrors.length) {
      log('warn', 'runtime validation failed with cleanup errors', { app: app.id, error: String(primaryError) });
    }
    if (!primaryError && cleanupErrors.length) {
      throw new AppError(`应用探针通过，但隔离资源清理未完成：${cleanupErrors.join('；')}`, 500, 'VALIDATION_CLEANUP_FAILED');
    }
  }
}

/** 安装多容器 Compose 项目：先拉全部镜像、建网络，再按依赖顺序创建容器。 */
async function installStack(
  app: AppTemplate,
  host: string | undefined,
  options: InstallOptions,
  jobId: string | undefined,
  containers: ContainerItem[],
): Promise<InstallResult> {
  const stack = app.stack!;
  const ordered = orderServices(stack.services);
  if (!stack.services.some((svc) => svc.id === stack.webService)) {
    throw new AppError(`Compose 项目的 Web 入口服务 ${stack.webService} 不存在`, 422, 'INVALID_STACK_WEB_SERVICE');
  }
  const conflicting = stack.services.filter((svc) => containers.some((item) =>
    item.Names.some((name) => name.replace(/^\//, '') === containerRef(app.id, svc.id, true))));
  if (conflicting.length) {
    throw new AppError(`项目服务已存在或上次安装不完整：${conflicting.map((svc) => svc.name).join('、')}，请先处理残留容器`, 409, 'STACK_ALREADY_EXISTS');
  }
  const used = await getUsedHostPorts();
  const servicePorts = new Map<string, number[]>();
  const allMappings: Array<{ host: number; container: number; protocol?: 'tcp' | 'udp' }> = [];
  const flat: number[] = [];
  servicePorts.clear();
  for (const svc of stack.services) {
    const svcOptions = stackServiceOptions(app, svc, options);
    const resolved = resolvePorts(svc.ports, svcOptions);
    servicePorts.set(svc.id, resolved);
    allMappings.push(...svc.ports);
    flat.push(...resolved);
  }
  if (options.conflictStrategy === 'coexist') {
    const shifted = shiftConflictingPorts(allMappings, flat, used);
    shifted.forEach((port, index) => {
      if (port !== flat[index]) trace(jobId, `端口 ${flat[index]} 已被占用，共存模式自动改用 ${port}`);
    });
    flat.length = 0;
    flat.push(...shifted);
    let cursor = 0;
    for (const svc of stack.services) {
      servicePorts.set(svc.id, shifted.slice(cursor, cursor + svc.ports.length));
      cursor += svc.ports.length;
    }
  } else {
    try {
      assertPortsFree(allMappings, flat, used);
    } catch (error) {
      throw await enrichPortConflict(app, error);
    }
  }
  progress(jobId, 'validate', 'done', `端口 ${flat.filter(Boolean).join(', ') || '仅内部通信'} 可用`);

  progress(jobId, 'directory', 'running', '准备数据目录');
  const directorySpecs: OwnedDirectorySpec[] = [];
  const resourceEntries: ResourceEntry[] = [];
  for (const svc of stack.services) {
    const fakeApp = { ...app, id: `${app.id}-${svc.id}`, volumes: svc.volumes } as AppTemplate;
    const svcOptions = stackServiceOptions(app, svc, options);
    const paths = resolveHostPaths(fakeApp, svcOptions.volumes);
    validateDataDirectories(paths);
    directorySpecs.push(...collectOwnedDirectorySpecs(fakeApp.id, svc.volumes, paths, svcOptions.volumes));
    resourceEntries.push({ id: svc.id, volumes: svc.volumes, hostPaths: paths, overrides: svcOptions.volumes });
    paths.forEach((item) => trace(jobId, `${svc.name} 数据目录 ${item}`));
  }
  const previousResources = getAppResources(app.id);
  // 目录一旦创建就必须有可回收的归属清单。镜像拉取可能失败或进程可能中断，
  // 不能等到全部镜像就绪后才登记，否则多服务的 <验证ID>-web/-db 目录会失去清理依据。
  saveStackResources(
    app,
    resourceEntries,
    previousResources?.networks.includes(stack.network) ? [stack.network] : [],
    'installing',
  );
  await prepareOwnedDirectories(directorySpecs, jobId);
  progress(jobId, 'directory', 'done');

  progress(jobId, 'pull', 'running', '准备镜像');
  const serviceImages = new Map<string, string>();
  for (const svc of stack.services) {
    const ref = imageRef(svc.image, stackServiceOptions(app, svc, options).imageTag ?? svc.tag);
    const image = await ensureImage(ref, jobId);
    serviceImages.set(svc.id, image);
    trace(jobId, `${svc.name} 镜像 ${image}`);
  }
  progress(jobId, 'pull', 'done', `${stack.services.length} 个服务镜像就绪`);

  progress(jobId, 'create', 'running', '创建服务容器');
  const createdNetwork = await ensureNetwork(stack.network, jobId);
  const ownedNetworks = createdNetwork || previousResources?.networks.includes(stack.network) ? [stack.network] : [];
  // 网络创建后补全清单；中途失败时，卸载仍能识别网络、外部路径和专属目录。
  saveStackResources(app, resourceEntries, ownedNetworks, 'installing');

  const secretStore = new Map<string, string>(Object.entries(getAppSecretStore(app.id)));
  const customRandom = applyCustomSecretValues(options, secretStore);
  const oneShotCompletions: OneShotCompletions = {};
  let anySecret: string | undefined;
  for (const svc of ordered) {
    const name = containerRef(app.id, svc.id, true);
    const svcOptions = stackServiceOptions(app, svc, options);
    const hostPaths = resolveHostPaths({ ...app, id: `${app.id}-${svc.id}`, volumes: svc.volumes } as AppTemplate, svcOptions.volumes);
    const ports = servicePorts.get(svc.id) ?? [];
    const env = resolveHostPortEnv(Object.fromEntries(
      Object.entries(resolveStackEnv(svc.env, app.id)).map(([key, value]) => [key, svcOptions.env?.[key] ?? value]),
    ), svc.ports, ports, host);
    const { secret, container } = await createAndStartContainer({
      name,
      image: serviceImages.get(svc.id)!,
      env,
      ports: svc.ports.map((mapping, index) => ({ host: ports[index], mapping })),
      volumes: svc.volumes,
      hostPaths,
      caps: svc.caps,
      network: stack.network,
      aliases: [svc.id, svc.name].filter((alias, index, list) => Boolean(alias) && list.indexOf(alias) === index),
      command: svc.command,
      entrypoint: svc.entrypoint,
      script: svc.script,
      oneShot: svc.oneShot,
      labels: { 'edock.app': `${app.id}-${svc.id}`, 'edock.stack': app.id, 'edock.source': app.source ?? 'builtin' },
      secretStore,
    }, jobId);
    if (secret) anySecret ??= secret;
    if (svc.oneShot) {
      progress(jobId, 'start', 'running', `检查 ${svc.name} 初始化结果`);
      if (!options.validation) {
        oneShotCompletions[svc.id] = { exitCode: 0, finishedAt: new Date().toISOString() };
        // 每个任务成功后立即落盘；后续服务失败也不会丢失已经真实验证过的完成证据。
        saveStackResources(app, resourceEntries, ownedNetworks, 'installing', oneShotCompletions);
      }
      progress(jobId, 'create', 'done', `${svc.name} 初始化完成`);
    } else {
      progress(jobId, 'start', 'running', `验证 ${svc.name} 真实服务`);
      await verifyContainerDirect(container, app, svc.probe, svc.ports, jobId);
      progress(jobId, 'create', 'done', `${svc.name} 已创建并通过验证`);
    }
  }
  progress(jobId, 'start', 'done');
  if (!options.validation) {
    if (customRandom) saveAppSecret(app.id, customRandom);
    else if (anySecret) saveAppSecret(app.id, anySecret);
    if (secretStore.size) saveAppSecretStore(app.id, Object.fromEntries(secretStore));
    saveStackResources(app, resourceEntries, ownedNetworks, 'complete', oneShotCompletions);
  }

  const webService = stack.services.find((svc) => svc.id === stack.webService)!;
  const webPorts = servicePorts.get(webService.id) ?? [];
  const result: InstallResult = {
    id: app.id,
    name: app.name,
    status: 'running',
    openUrl: publicUrl(stackWebPort(app, webService, webPorts), host, app.serviceType),
    message: `已安装 ${stack.services.length} 个容器，并完成各服务真实探针验证`,
  };
  if (anySecret) result.secret = anySecret;
  log('info', 'stack installed', { app: app.id, services: stack.services.length });
  return result;
}

/** 按 dependsOn 做稳定拓扑排序，确保数据库先于应用启动。 */
function orderServices(services: ComposeService[]): ComposeService[] {
  const byId = new Map(services.map((svc) => [svc.id, svc]));
  if (byId.size !== services.length) throw new AppError('Compose 服务 ID 不能重复', 422, 'INVALID_STACK_DEPENDENCY');
  const done = new Set<string>();
  const visiting = new Set<string>();
  const ordered: ComposeService[] = [];
  const visit = (svc: ComposeService) => {
    if (done.has(svc.id)) return;
    if (visiting.has(svc.id)) throw new AppError(`Compose 依赖存在循环：${svc.id}`, 422, 'INVALID_STACK_DEPENDENCY');
    visiting.add(svc.id);
    for (const dep of svc.dependsOn ?? []) {
      const target = byId.get(dep);
      if (!target) throw new AppError(`服务 ${svc.id} 依赖了不存在的 ${dep}`, 422, 'INVALID_STACK_DEPENDENCY');
      visit(target);
    }
    visiting.delete(svc.id);
    done.add(svc.id);
    ordered.push(svc);
  };
  services.forEach(visit);
  return ordered;
}

/** 把 {CONTAINER:xxx} 占位符换成项目内真实容器名。 */
function resolveStackEnv(env: Record<string, string>, stackId: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(env)) {
    // 支持 redis://{CONTAINER:redis}:6379 等带协议前缀的官方写法。
    const resolved = raw.replace(/\{CONTAINER:([a-z0-9-]+)\}/g, (_match, serviceId: string) =>
      containerRef(stackId, serviceId, true));
    if (resolved !== raw) result[key] = resolved;
    else if (/^\{SECRET:/.test(raw)) result[key] = raw; // 保留占位符，交给共享 secretStore 统一解析
    else result[key] = resolveEnvValue(raw);
  }
  return result;
}

/**
 * 把受控主机端口占位符转换为实际端口，供 SSH 克隆 URL 等对外配置使用。
 * 占位符允许出现在任意位置（如 searxng 的 "{HOST_URL:8080}/"），
 * 必须子串替换而非全串匹配，否则带后缀的值会把字面量传进容器。
 */
export function resolveHostPortEnv(
  env: Record<string, string>,
  mappings: AppTemplate['ports'],
  ports: number[],
  host?: string,
): Record<string, string> {
  const resolvedHost = host || config.publicHost || '127.0.0.1';
  return Object.fromEntries(Object.entries(env).map(([key, value]) => {
    let out = value;
    out = out.replace(/\{HOST_PORT:(\d+)\}/g, (_m, port: string) =>
      String(resolveMappedHostPort(Number(port), mappings, ports, key)));
    out = out.replace(/\{HOST_URL:(\d+)\}/g, (_m, port: string) =>
      `http://${resolvedHost}:${resolveMappedHostPort(Number(port), mappings, ports, key)}`);
    out = out.replace(/\{HOST_IP_PORT:(\d+)\}/g, (_m, port: string) =>
      `${resolvedHost}:${resolveMappedHostPort(Number(port), mappings, ports, key)}`);
    out = out.replace(/\{HOST_IP\}/g, resolvedHost);
    return [key, out];
  }));
}

function resolveMappedHostPort(containerPort: number, mappings: AppTemplate['ports'], ports: number[], key: string): number {
  const index = mappings.findIndex((mapping) => mapping.container === containerPort && (mapping.protocol ?? 'tcp') === 'tcp');
  if (index < 0 || !ports[index]) throw new AppError(`环境变量 ${key} 引用了未发布的容器端口 ${containerPort}`, 422, 'INVALID_HOST_PORT_REFERENCE');
  return ports[index];
}

function selectExpectedStackContainers(app: AppTemplate, containers: ContainerItem[]): ContainerItem[] {
  if (!app.stack) return [];
  return app.stack.services.flatMap((svc) => {
    const name = containerRef(app.id, svc.id, true);
    const found = containers.find((item) => hasContainerName(item, name));
    return found ? [found] : [];
  });
}

function assertCompleteStackSelection(app: AppTemplate, selected: ContainerItem[]): void {
  if (!app.stack) return;
  const missing = app.stack.services.filter((svc) =>
    !selected.some((item) => hasContainerName(item, containerRef(app.id, svc.id, true))));
  if (!missing.length) return;
  const record = getAppResources(app.id);
  const unresolved = missing.filter((svc) => !svc.oneShot || !missingOneShotResolved(app, svc, record, selected));
  if (unresolved.length) {
    throw new AppError(
      `Compose 项目容器不完整（${unresolved.map((svc) => svc.name).join('、')}），已阻止部分启停；请通过卸载预览核对并清理残留容器`,
      409,
      'INCOMPLETE_STACK',
    );
  }
}

export function selectManagedContainers(
  app: AppTemplate,
  containers: ContainerItem[],
  allowIncomplete = false,
): ContainerItem[] {
  // EDock 管理标签与模板预期名称必须同时匹配，不能按名称前缀回收 docker compose 的旧 -1 容器。
  const expected = app.stack
    ? selectExpectedStackContainers(app, containers)
    : containers.filter((item) => hasContainerName(item, containerName(app))
      || (app.aliases ?? []).some((alias) => hasContainerName(item, alias)));
  const managed = expected.filter((item) => isManagedContainer(app, item));
  if (!managed.length) throw new NotFoundError('未找到由 EDock 管理的应用容器');
  if (!allowIncomplete) assertCompleteStackSelection(app, managed);
  return managed;
}

/**
 * 生命周期操作同时支持 EDock 容器和模板精确识别的旧容器。
 * 多容器项目若已有 EDock 管理容器，只操作其中的 EDock 容器，避免把外部替换实例混入同一项目。
 */
export function selectAppContainers(
  app: AppTemplate,
  containers: ContainerItem[],
  allowIncomplete = false,
): ContainerItem[] {
  if (!app.stack) {
    const found = findContainer(containers, app);
    if (!found) throw new NotFoundError('未找到与模板名称或别名精确匹配的应用容器');
    return [found];
  }
  const expected = selectExpectedStackContainers(app, containers);
  const managed = expected.filter((item) => isManagedContainer(app, item));
  const selected = managed.length ? managed : expected;
  if (!selected.length) throw new NotFoundError('未找到与 Compose 模板预期名称精确匹配的应用容器');
  if (!allowIncomplete) assertCompleteStackSelection(app, selected);
  return selected;
}

async function getAppContainers(app: AppTemplate, allowIncomplete = false): Promise<ContainerItem[]> {
  if (app.externalComposeProject) {
    throw new AppError('外部 Compose 项目仅支持只读展示，请在原部署工具中管理', 409, 'EXTERNAL_COMPOSE_READ_ONLY');
  }
  return selectAppContainers(app, await listContainers(), allowIncomplete);
}

function orderAppContainers(app: AppTemplate, items: ContainerItem[], reverse = false): ContainerItem[] {
  if (!app.stack) return items;
  const ordered = orderServices(app.stack.services).flatMap((svc) => {
    const name = containerRef(app.id, svc.id, true);
    const found = items.find((item) => hasContainerName(item, name));
    return found ? [found] : [];
  });
  return reverse ? ordered.reverse() : ordered;
}

interface UninstallResolution {
  preview: UninstallPreview;
  targets: ContainerItem[];
  record?: ReturnType<typeof getAppResources>;
}

interface MountInfo {
  Type?: string;
  Source?: string;
  Destination?: string;
}

/**
 * 从真实容器挂载为老版本安装重建资源清单。
 * 仅在容器带 EDock 管理标签、且每个 bind mount 都落在应用专属根内部时成立；
 * 任何根外挂载直接判为不可证明所有权，整份清单作废（退回 containers-only）。
 */
export function reconstructResourceRecord(
  app: AppTemplate,
  mounts: MountInfo[],
  managedTargets: number,
): AppResourceRecord | undefined {
  if (managedTargets < 1) return undefined;
  const root = normalizeHostPath(`${getDataRoot()}/${containerName(app)}`);
  if (!root || root === normalizeHostPath(getDataRoot())) return undefined;
  const owned = new Set<string>();
  for (const mount of mounts) {
    if (mount.Type !== 'bind' || !mount.Source || mount.Source === '/var/run/docker.sock') continue;
    const source = normalizeHostPath(mount.Source);
    if (!isPathInside(source, root)) return undefined; // 根外挂载：所有权无法证明，拒绝重建
    owned.add(root);
  }
  if (!owned.size) return undefined; // 没有任何专属根挂载，无从证明数据归属
  return {
    version: 1,
    appId: app.id,
    dataRoot: normalizeHostPath(getDataRoot()),
    ownedDataRoots: [...owned],
    preservedPaths: [],
    containers: [containerName(app)],
    networks: [], // 重建无法证明网络归属，一律不删网络
    createdAt: new Date().toISOString(),
  };
}

async function resolveUninstallPreview(app: AppTemplate): Promise<UninstallResolution> {
  const targets = await getAppContainers(app, true);
  const allManaged = targets.every((item) => isManagedContainer(app, item));
  // 旧容器即使碰巧有同名残留清单，也绝不能据此推定其数据和网络归 EDock 所有。
  let record = allManaged ? getAppResources(app.id) : undefined;
  const inspectedPaths: string[] = [];
  const managedMounts: MountInfo[] = [];
  for (const item of targets) {
    const info = await docker.getContainer(item.Id).inspect();
    for (const mount of info.Mounts ?? []) {
      if (mount.Type === 'bind' && mount.Source && mount.Source !== '/var/run/docker.sock') {
        inspectedPaths.push(normalizeHostPath(mount.Source));
        if (allManaged && isManagedContainer(app, item)) {
          managedMounts.push({ Type: mount.Type, Source: mount.Source, Destination: mount.Destination });
        }
      }
    }
  }
  let reconstructed = false;
  if (!record && allManaged && !app.stack) {
    const rebuilt = reconstructResourceRecord(app, managedMounts, targets.length);
    if (rebuilt) { record = rebuilt; reconstructed = true; }
  }
  const warnings: string[] = [];
  if (reconstructed) warnings.push('该应用由旧版本安装，未保存资源清单；已从容器真实挂载重建删除范围，仅包含 EDock 专属目录，外部目录仍会保留。');
  if (!allManaged) warnings.push('检测到由其它工具或人工在主机上安装的旧容器；只允许删除精确匹配的容器，数据、网络和密钥均保留。');
  if (app.stack) {
    const missing = app.stack.services.filter((svc) =>
      !targets.some((item) => hasContainerName(item, containerRef(app.id, svc.id, true))));
    const unresolved = missing.filter((svc) => !svc.oneShot || !missingOneShotResolved(app, svc, record, targets));
    if (unresolved.length) {
      warnings.push(`Compose 项目不完整：缺少 ${unresolved.map((svc) => svc.name).join('、')}；允许清理残留，但仍禁止部分启停。`);
    }
    const recycled = missing.filter((svc) => svc.oneShot && !unresolved.includes(svc));
    if (recycled.length) {
      warnings.push(`一次性任务 ${recycled.map((svc) => svc.name).join('、')} 的容器已回收，不属于异常缺失；卸载只会移除上方列出的实际容器。`);
    }
  }
  if (!record) warnings.push('未找到可用于本次容器的 EDock 安装资源清单；所有数据和网络只能保留，不能选择彻底清除。');
  const ownedDataRoots = record?.ownedDataRoots ?? [];
  if (record && !ownedDataRoots.length) warnings.push('本次安装没有登记任何 EDock 专属数据目录；选择彻底清除也不会删除数据，只会移除容器、已登记网络和 EDock 管理的密钥。');
  const preservedInspectedPaths = inspectedPaths.filter((item) =>
    !ownedDataRoots.some((root) => isPathInside(item, root)));
  const preservedPaths = [...new Set([...(record?.preservedPaths ?? []), ...preservedInspectedPaths])].sort();
  if (preservedPaths.length) warnings.push('下列外部或无法证明由 EDock 独占的挂载目录始终保留，不会因彻底清除而删除。');
  const base: Omit<UninstallPreview, 'hash'> = {
    appId: app.id,
    appName: app.name,
    generatedAt: new Date().toISOString(),
    canPurge: Boolean(record),
    hasOwnedData: ownedDataRoots.length > 0,
    containers: targets.map((item) => item.Names[0]?.replace(/^\//, '') ?? item.Id).sort(),
    networks: [...(record?.networks ?? [])].sort(),
    ownedDataRoots: [...ownedDataRoots].sort(),
    preservedPaths,
    warnings,
  };
  return { preview: { ...base, hash: uninstallPreviewHash(base) }, targets, record };
}

export async function getUninstallPreview(app: AppTemplate): Promise<UninstallPreview> {
  return (await resolveUninstallPreview(app)).preview;
}

export async function uninstallApp(
  app: AppTemplate,
  mode: 'containers' | 'purge',
  expectedHash: string,
): Promise<InstallResult> {
  // 执行时重新生成最新预览，并直接使用本次哈希覆盖的容器 ID 与资源清单快照。
  const { preview, targets, record } = await resolveUninstallPreview(app);
  if (preview.hash !== expectedHash) {
    throw new AppError('卸载预览已变化，请重新核对后再操作', 409, 'UNINSTALL_PREVIEW_STALE');
  }
  if (mode === 'purge' && (!preview.canPurge || !record)) {
    throw new AppError('该应用由外部部署或缺少安装清单，无法确认删除范围，只能移除容器', 409, 'RESOURCE_OWNERSHIP_UNKNOWN');
  }

  const errors: string[] = [];
  for (const item of orderAppContainers(app, targets, true)) {
    try { await docker.getContainer(item.Id).remove({ force: true }); }
    catch (error) { errors.push(`容器 ${item.Names[0] ?? item.Id}：${error instanceof Error ? error.message : String(error)}`); }
  }
  if (errors.length) throw new AppError(`容器移除未完成，未继续删除任何数据：${errors.join('；')}`, 500, 'UNINSTALL_PARTIAL_FAILURE');

  if (mode === 'purge' && record) {
    for (const name of preview.networks) {
      try { await docker.getNetwork(name).remove(); }
      catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404) {
          errors.push(`网络 ${name}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    for (const target of preview.ownedDataRoots) {
      try { await removeOwnedDataRoot(app.id, undefined, { dataRoot: record.dataRoot, target }); }
      catch (error) { errors.push(`目录 ${target}：${error instanceof Error ? error.message : String(error)}`); }
    }
    if (errors.length) {
      throw new AppError(`容器已移除，但彻底清除未完整完成；资源清单已保留以便排查：${errors.join('；')}`, 500, 'DATA_CLEANUP_FAILED');
    }
    clearAppSecrets(app.id);
    clearAppResources(app.id);
  }

  log('warn', 'app removed', { app: app.id, containers: targets.length, mode });
  return {
    id: app.id,
    name: app.name,
    status: 'unknown',
    message: mode === 'purge'
      ? preview.hasOwnedData
        ? `已移除 ${targets.length} 个容器，并清除 ${preview.ownedDataRoots.length} 个 EDock 专属数据目录；外部目录已保留`
        : `已移除 ${targets.length} 个容器、已登记网络和密钥；本次没有 EDock 专属数据目录可删除，外部数据全部保留`
      : `已移除 ${targets.length} 个容器，全部数据目录、网络和密钥已保留`,
  };
}

/**
 * 重新部署：先移除现有容器（数据目录、网络和密钥全部保留），再用提交的安装参数重建。
 * 用于 Compose 编辑后应用新配置；相当于安全的“卸载容器 + 一键安装”原子编排。
 */
export async function redeployApp(
  app: AppTemplate,
  host?: string,
  options: InstallOptions = {},
  jobId?: string,
): Promise<InstallResult> {
  const containers = await listContainers();
  // 多容器项目没有 edock-<app> 主容器，必须用精确服务清单判断，不能退化成“未安装”后重复创建。
  const existing = app.stack ? selectExpectedStackContainers(app, containers)[0] : findContainer(containers, app);
  if (existing) {
    progress(jobId, 'validate', 'running', '移除现有容器（数据目录全部保留）');
    try {
      await uninstallApp(app, 'containers', (await getUninstallPreview(app)).hash);
    } catch (error) {
      // 模板结构升级（如单容器 HyperMS 改为官方三容器 stack）时，旧容器名不在新模板
      // 预期清单中，卸载预览会报 NotFound。existing 已按旧命名精确匹配到该容器，
      // 直接按 ID 安全移除（数据目录不动），让新结构得以安装。
      if (!(error instanceof NotFoundError)) throw error;
      trace(jobId, '模板结构升级，按旧容器名移除遗留容器（数据保留）');
      await docker.getContainer(existing.Id).remove({ force: true });
    }
    trace(jobId, '旧容器已移除，数据目录与密钥已保留');
  }
  return installApp(app, host, options, jobId);
}

export async function operateApp(
  app: AppTemplate,
  action: 'start' | 'stop' | 'restart',
  host?: string,
): Promise<InstallResult> {
  const selected = await getAppContainers(app);
  const targets = orderAppContainers(app, selected, action === 'stop');
  let readinessChecked = action !== 'stop';
  let oneShotChecked = false;
  for (const item of targets) {
    const svc = app.stack?.services.find((candidate) => hasContainerName(item, containerRef(app.id, candidate.id, true)));
    const container = docker.getContainer(item.Id);
    if (action === 'stop') {
      if (!svc?.oneShot) await container.stop();
      continue;
    }
    // 一次性初始化容器用 start 重跑；restart 对已退出的容器没有意义。
    if (svc?.oneShot) markOneShotStarted(app.id, svc.id);
    if (action === 'start' || svc?.oneShot) await container.start();
    else await container.restart();
    if (svc?.oneShot) {
      await waitForOneShot(container, item.Names[0]?.replace(/^\//, '') ?? item.Id);
      markOneShotSucceeded(app.id, svc.id);
      oneShotChecked = true;
      continue;
    }
    // 外部旧容器的实际配置未必符合当前模板，不能用 EDock 探针推翻已经成功的 Docker 启停结果。
    if (!isManagedContainer(app, item)) {
      readinessChecked = false;
      continue;
    }
    const mappings = svc?.ports ?? app.ports;
    const probe = app.stack ? svc?.probe : app.probe;
    if (probe) {
      await verifyContainerDirect(container, app, probe, mappings);
    } else {
      readinessChecked = false;
    }
  }
  const entry = app.stack
    ? selected.find((item) => hasContainerName(item, containerRef(app.id, app.stack!.webService, true)))
    : selected[0];
  const currentContainers = await listContainers();
  const first = currentContainers.find((item) => item.Id === entry?.Id);
  const webService = app.stack?.services.find((svc) => svc.id === app.stack!.webService);
  const published = app.stack
    ? publishedWebPort(first, webContainerPort(app, webService?.ports ?? app.ports))
    : publishedTemplateWebPort(app, first, Boolean(first && isManagedContainer(app, first)));
  if (oneShotChecked) markStackOperationComplete(app.id);
  return {
    id: app.id,
    name: app.name,
    status: action === 'stop' ? 'exited' : 'running',
    openUrl: publicUrl(published, host, app.serviceType),
    message: `已${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}${selected.length > 1 ? ` ${selected.length} 个容器` : ''}${readinessChecked ? '，真实服务探针全部通过' : ''}${oneShotChecked ? '，一次性初始化任务退出码均为 0' : ''}`,
  };
}

export async function getLogs(app: AppTemplate, serviceId?: string): Promise<string> {
  const containers = await listContainers();
  const wantedName = app.stack && serviceId
    ? containerRef(app.id, serviceId, true)
    : app.stack ? containerRef(app.id, app.stack.services[0].id, true) : undefined;
  const found = app.stack
    ? containers.find((item) => hasContainerName(item, wantedName!))
    : findContainer(containers, app);
  if (!found) throw new NotFoundError('未找到对应的应用容器');
  const buffer = (await docker.getContainer(found.Id).logs({ stdout: true, stderr: true, tail: 200 })) as Buffer;
  return buffer.toString('utf8').replace(/\u0000/g, '').slice(-16000);
}

export interface DiagnosisContainer {
  name: string;
  image: string;
  state: AppStatus;
  status: string;
  restartCount: number;
  exitCode?: number;
  startedAt?: string;
  ports: string[];
  logs: string;
}

/** AI 诊断的数据采集：容器状态、重启次数、退出码与最近日志。只读，不改任何容器。 */
export async function collectDiagnostics(app: AppTemplate): Promise<{ containers: DiagnosisContainer[] }> {
  const targets = await getAppContainers(app, true);
  const containers: DiagnosisContainer[] = [];
  for (const item of targets) {
    let restartCount = 0;
    let exitCode: number | undefined;
    let startedAt: string | undefined;
    try {
      const info = await docker.getContainer(item.Id).inspect() as { RestartCount?: number; State?: { ExitCode?: number; StartedAt?: string } };
      restartCount = info.RestartCount ?? 0;
      exitCode = info.State?.ExitCode;
      startedAt = info.State?.StartedAt;
    } catch { /* inspect 失败不阻断日志收集 */ }
    let logs = '';
    try {
      const buffer = (await docker.getContainer(item.Id).logs({ stdout: true, stderr: true, tail: 120 })) as Buffer;
      logs = buffer.toString('utf8').replace(/\u0000/g, '').slice(-8000);
    } catch (error) {
      logs = `（无法读取日志：${error instanceof Error ? error.message : String(error)}）`;
    }
    containers.push({
      name: item.Names[0]?.replace(/^\//, '') ?? item.Id,
      image: item.Image,
      state: normalizeStatus(item.State),
      status: item.Status,
      restartCount,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(startedAt ? { startedAt } : {}),
      ports: item.Ports.filter((port) => port.PublicPort).map((port) => `${port.PublicPort}:${port.PrivatePort}/${port.Type ?? 'tcp'}`),
      logs,
    });
  }
  return { containers };
}


function composeServiceLines(
  serviceId: string,
  ref: string,
  name: string,
  ports: number[],
  mappings: Array<{ container: number; protocol?: 'tcp' | 'udp' }>,
  volumes: VolumeMapping[],
  hostPaths: string[],
  env: Record<string, string>,
  caps: string[] | undefined,
  network: string | undefined,
  command: string | undefined,
  dependsOn: string[] | undefined,
  dockerSocket: boolean | undefined,
  hostNetwork?: boolean,
  secretStore?: Map<string, string>,
  entrypoint?: string,
  script?: string,
  oneShot?: boolean,
  devices?: string[],
  privileged?: boolean,
): string[] {
  const lines = [
    `  ${serviceId}:`,
    `    image: ${ref}`,
    `    container_name: ${name}`,
    oneShot ? '    restart: "no"' : '    restart: unless-stopped',
  ];
  if (hostNetwork) {
    lines.push('    network_mode: host');
  } else if (ports.length) {
    lines.push('    ports:');
    mappings.forEach((mapping, index) => lines.push(`      - "${ports[index]}:${mapping.container}${mapping.protocol === 'udp' ? '/udp' : ''}"`));
  }
  if (hostPaths.length || dockerSocket) {
    lines.push('    volumes:');
    hostPaths.forEach((hostPath, index) => lines.push(`      - ${hostPath}:${volumes[index].mount}:${volumes[index].mode ?? 'rw'}`));
    if (dockerSocket) lines.push('      - /var/run/docker.sock:/var/run/docker.sock:rw');
  }
  const envEntries = Object.entries(env);
  if (envEntries.length) {
    lines.push('    environment:');
    envEntries.forEach(([key, value]) => {
      const resolved = /^\{(?:RANDOM_PASSWORD|SECRET:[A-Za-z0-9_-]+)\}$/.test(value) ? value : resolveEnvValue(value, secretStore);
      lines.push(`      ${key}: "${resolved.replace(/"/g, '\\"')}"`);
    });
  }
  if (entrypoint) lines.push(`    entrypoint: ${JSON.stringify(parseTrustedCommand(entrypoint))}`);
  if (script) {
    lines.push('    command:', `      - ${JSON.stringify(script)}`);
  } else if (command) lines.push(`    command: "${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  if (network) lines.push('    networks:', `      - ${network}`);
  if (dependsOn?.length) {
    lines.push('    depends_on:');
    dependsOn.forEach((dep) => lines.push(`      - ${dep}`));
  }
  if (devices?.length) {
    lines.push('    devices:');
    devices.forEach((device) => lines.push(`      - ${device}`));
  }
  if (privileged) {
    // privileged 与 security_opt/cap_drop 在 Docker 层互斥，Compose 中不能同时声明。
    lines.push('    privileged: true');
  } else {
    lines.push('    security_opt:', '      - no-new-privileges:true', '    cap_drop:', '      - ALL');
    if (caps?.length) {
      lines.push('    cap_add:');
      caps.forEach((cap) => lines.push(`      - ${cap}`));
    }
  }
  return lines;
}

/**
 * Compose 校验阶段的端口占用提醒（只读、不抛错）。
 * 用与安装阶段相同的 resolvePorts / detectPortConflicts 计算最终宿主端口与冲突，
 * 让用户在「校验并应用编辑」时即可看到冲突提示，不必等到点安装才报错。
 */
export async function detectComposePortWarnings(app: AppTemplate, options: InstallOptions): Promise<string[]> {
  if (app.networkMode === 'host') return [];
  const used = await getUsedHostPorts();
  const ownPrefix = `${config.containerPrefix}${app.id}`;
  const external = used.filter((use) =>
    use.container !== containerName(app) && use.container !== app.name && !use.container.startsWith(ownPrefix));
  const mappings: Array<{ host: number; container: number; protocol?: 'tcp' | 'udp' }> = [];
  const ports: number[] = [];
  if (app.stack) {
    for (const svc of app.stack.services) {
      const resolved = resolvePorts(svc.ports, stackServiceOptions(app, svc, options));
      mappings.push(...svc.ports);
      ports.push(...resolved);
    }
  } else {
    mappings.push(...app.ports);
    ports.push(...resolvePorts(app.ports, options));
  }
  return detectPortConflicts(mappings, ports, external);
}

/** 生成可复制的标准 Compose，避免被 EDock 私有格式锁定；支持多容器项目。 */
export function generateCompose(app: AppTemplate, options: InstallOptions = {}): string {
  const tag = options.imageTag ?? app.tag;
  if (app.stack) {
    const stack = app.stack;
    const lines: string[] = ['services:'];
    const secretStore = new Map<string, string>();
    for (const svc of stack.services) {
      const fakeApp = { ...app, id: `${app.id}-${svc.id}`, volumes: svc.volumes } as AppTemplate;
      const svcOptions = stackServiceOptions(app, svc, options);
      lines.push(...composeServiceLines(
        svc.id,
        imageRef(svc.image, svcOptions.imageTag ?? svc.tag),
        containerRef(app.id, svc.id, true),
        resolvePorts(svc.ports, svcOptions),
        svc.ports,
        svc.volumes,
        resolveHostPaths(fakeApp, svcOptions.volumes),
        Object.fromEntries(Object.entries(resolveStackEnv(svc.env, app.id)).map(([key, value]) => [key, svcOptions.env?.[key] ?? value])),
        svc.caps,
        stack.network,
        svc.command,
        svc.dependsOn,
        false,
        false,
        secretStore,
        svc.entrypoint,
        svc.script,
        svc.oneShot,
        undefined,
        false,
      ));
    }
    lines.push('', 'networks:', `  ${stack.network}:`, '    driver: bridge');
    return lines.join('\n');
  }

  const ports = resolvePorts(app.ports, options);
  const lines = [
    'services:',
    ...composeServiceLines(
      app.id,
      imageRef(app.image, tag),
      containerName(app),
      ports,
      app.ports,
      app.volumes,
      resolveHostPaths(app, options.volumes),
      Object.fromEntries(Object.entries(app.env).map(([key, value]) => [key, options.env?.[`${app.id}:${key}`] ?? value])),
      app.caps,
      app.network,
      app.command,
      undefined,
      app.dockerSocket === true,
      app.networkMode === 'host',
      undefined,
      undefined,
      undefined,
      undefined,
      app.devices,
      app.privileged === true,
    ),
  ];
  if (app.network) lines.push('', 'networks:', `  ${app.network}:`, '    driver: bridge');
  return lines.join('\n');
}

export function createInstallJobSteps(app: AppTemplate): Array<{ key: string; label: string }> {
  return [
    { key: 'validate', label: `检查端口与依赖${app.network ? '网络' : ''}` },
    { key: 'directory', label: '准备数据目录' },
    { key: 'pull', label: '拉取镜像' },
    { key: 'create', label: '创建容器' },
    { key: 'start', label: '启动容器' },
  ];
}

export { finishJob };
