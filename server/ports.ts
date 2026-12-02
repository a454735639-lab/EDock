import { AppError, ConflictError } from './errors';

export interface PortMappingLike {
  host: number;
  container: number;
  protocol?: 'tcp' | 'udp';
}

export interface ContainerPortItem {
  PublicPort?: number;
  Type?: string;
}

export interface ContainerLike {
  State?: string;
  Names?: string[];
  Ports?: ContainerPortItem[];
}

export interface PortUse {
  port: number;
  protocol: 'tcp' | 'udp';
  container: string;
  /** container=运行中容器占用；host=宿主机系统服务监听。 */
  source?: 'container' | 'host';
}

/** 只有运行中的容器才占用宿主机端口；TCP/UDP 视为不同端口。 */
export function collectUsedPorts(containers: ContainerLike[]): PortUse[] {
  const uses: PortUse[] = [];
  for (const item of containers) {
    if (item.State !== 'running') continue;
    const name = item.Names?.[0]?.replace(/^\//, '') ?? '未知容器';
    for (const port of item.Ports ?? []) {
      if (!port.PublicPort) continue;
      uses.push({
        port: port.PublicPort,
        protocol: port.Type === 'udp' ? 'udp' : 'tcp',
        container: name,
        source: 'container',
      });
    }
  }
  return uses;
}

/**
 * 解析 /proc/net/tcp(6) 文本，返回处于 LISTEN 状态（st=0A）的本地端口号。
 * local_address 形如 `00000000:1F90`（十六进制）；IPv4/IPv6 通用，重复端口自动去重。
 */
export function parseProcNetListeners(text: string): number[] {
  const ports = new Set<number>();
  for (const line of text.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 10 || columns[0] === 'sl' || !/^\d+:$/.test(columns[0] ?? '')) continue;
    if (columns[3] !== '0A') continue; // 0A = TCP_LISTEN
    const local = columns[1];
    const hexPort = local?.split(':')[1];
    if (!hexPort) continue;
    const port = Number.parseInt(hexPort, 16);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** 1-1023 为系统保留端口，多数设备的管理/Web/文件服务占用其中一部分。 */
export function isReservedPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port < 1024;
}

/** 把模板端口 + 用户覆盖解析为最终主机端口。 */
export function resolvePorts(
  mappings: PortMappingLike[],
  options: { port?: number; ports?: Record<string, number> },
): number[] {
  return mappings.map((mapping, index) => {
    const override = options.ports?.[String(index)] ?? options.ports?.[`${mapping.container}/${mapping.protocol ?? 'tcp'}`];
    const port = override ?? (index === 0 ? options.port : undefined) ?? mapping.host;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('端口必须在 1-65535 之间');
    return port;
  });
}

/**
 * 校验端口冲突。关键修复：
 * - 已停止容器不占端口（由 collectUsedPorts 保证）
 * - TCP/UDP 同数字不冲突
 * - 同一应用内 TCP/UDP 共用端口不误报
 */
export function assertPortsFree(mappings: PortMappingLike[], ports: number[], used: PortUse[]): void {
  const pending: PortUse[] = [];
  const conflicts: string[] = [];
  mappings.forEach((mapping, index) => {
    const protocol = mapping.protocol ?? 'tcp';
    const port = ports[index];
    const hit = used.find((entry) => entry.port === port && entry.protocol === protocol)
      ?? pending.find((entry) => entry.port === port && entry.protocol === protocol);
    if (hit) {
      conflicts.push(
        hit.source === 'host'
          ? `端口 ${port}/${protocol} 已被宿主机系统服务占用`
          : `端口 ${port}/${protocol} 已被 ${hit.container} 占用`,
      );
    } else pending.push({ port, protocol, container: '本次安装' });
  });
  if (conflicts.length) throw new ConflictError(`${conflicts.join('；')}，请在详情页修改后重试`);
}

/**
 * 与 assertPortsFree 同源的只读检测：返回冲突提醒而不抛出异常。
 * 供 Compose 校验阶段提前提示用户；真正的安装阶段仍由 assertPortsFree 硬校验。
 */
export function detectPortConflicts(mappings: PortMappingLike[], ports: number[], used: PortUse[]): string[] {
  const warnings: string[] = [];
  const pending: PortUse[] = [];
  mappings.forEach((mapping, index) => {
    const protocol = mapping.protocol ?? 'tcp';
    const port = ports[index];
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const hit = used.find((entry) => entry.port === port && entry.protocol === protocol)
      ?? pending.find((entry) => entry.port === port && entry.protocol === protocol);
    if (hit) {
      warnings.push(hit.source === 'host'
        ? `端口 ${port}/${protocol} 已被宿主机系统服务占用`
        : `端口 ${port}/${protocol} 已被 ${hit.container} 占用`);
    } else pending.push({ port, protocol, container: '本次安装' });
  });
  return warnings;
}

/**
 * 共存模式：冲突端口就近顺延到同协议的下一个空闲端口（原端口低于 1024 时抬到高位段）。
 * 仅在用户显式选择"自动换端口共存"时调用；同一模板内的映射互相冲突也会被顺延解开。
 */
export function shiftConflictingPorts(mappings: PortMappingLike[], ports: number[], used: PortUse[]): number[] {
  const taken = (port: number, protocol: 'tcp' | 'udp', pending: PortUse[]): boolean =>
    used.some((entry) => entry.port === port && entry.protocol === protocol)
    || pending.some((entry) => entry.port === port && entry.protocol === protocol);
  const result = [...ports];
  const pending: PortUse[] = [];
  mappings.forEach((mapping, index) => {
    const protocol = mapping.protocol ?? 'tcp';
    const original = result[index];
    if (!taken(original, protocol, pending)) {
      pending.push({ port: original, protocol, container: '本次安装' });
      return;
    }
    let next = original < 1024 ? 1024 : original + 1;
    while (next <= 65535 && taken(next, protocol, pending)) next += 1;
    if (next > 65535) throw new AppError(`端口 ${original}/${protocol} 冲突且没有可用的高位端口`);
    result[index] = next;
    pending.push({ port: next, protocol, container: '本次安装' });
  });
  return result;
}
