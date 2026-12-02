import { stringify } from 'yaml';
import { AppError } from './errors';

/**
 * docker run/create 命令 → Compose 服务清单。
 * 与 Compose 导入同一原则：命令行原文是确定性部署证据，逐项解析成清单后
 * 走同一套模板转换与验证流程；AI 只负责润色说明，不参与结构转换。
 */

const VALUE_FLAGS = new Set([
  '-p', '--publish', '-v', '--volume', '--mount', '-e', '--env',
  '--name', '--network', '--net', '--restart', '--user', '--hostname', '-h',
  '-w', '--workdir', '--entrypoint', '--env-file', '--device',
  '-l', '--label', '--label-file', '--cap-add', '--cap-drop',
  '--memory', '-m', '--memory-swap', '--memory-reservation', '--shm-size',
  '--cpus', '--cpuset-cpus', '--cpuset-mems', '--pid', '--ipc', '--uts',
  '--add-host', '--network-alias', '--ip', '--ip6', '--link', '--link-local-ip',
  '--dns', '--dns-search', '--dns-option', '--sysctl', '--ulimit',
  '--log-driver', '--log-opt', '--security-opt', '--storage-opt',
  '--tmpfs', '--volumes-from', '--volume-from', '--group-add',
  '--platform', '--pull', '--runtime', '--isolation',
  '--health-cmd', '--health-interval', '--health-timeout', '--health-retries',
  '--health-start-period', '--health-start-interval', '--health-on-failure',
  '--stop-signal', '--stop-timeout', '--oom-score-adj', '--pids-limit',
  '--mac-address', '--expose', '--publish-all', '--attach', '--gpus',
  '--kernel-memory', '--reserved-cpus', '--cidfile', '--domainname',
  '--workdir', '--userns', '--cgroup-parent', '--cgroupns', '--blkiodev',
  '--cap-drop-all', '--fpga', '--device-cgroup-rule', '--device-read-bps',
  '--device-write-bps', '--device-read-iops', '--device-write-iops',
]);

const BOOL_FLAGS = new Set([
  '-d', '--detach', '-i', '--interactive', '-t', '--tty', '--rm',
  '--privileged', '--init', '--read-only', '--sig-proxy', '--no-healthcheck',
  '--oom-kill-disable', '--publish-all', '--detach-keys', '--disable-content-trust',
]);

/** 识别 docker run/create 命令（可含 sudo 前缀与反斜杠换行）。 */
export function looksLikeDockerRunCommand(text: string): boolean {
  const joined = text.trimStart().replace(/\\\s*\n/g, ' ');
  return /^docker\s+(?:container\s+)?(?:run|create)\b/i.test(joined)
    || /^sudo\s+docker\s+(?:container\s+)?(?:run|create)\b/i.test(joined);
}

/** 解析 --mount type=bind,src=...,dst=...,readonly 为 Compose 卷字符串；匿名卷只保留目标路径。 */
function parseMount(value: string): string | undefined {
  const parts: Record<string, string> = {};
  for (const item of value.split(',')) {
    const eq = item.indexOf('=');
    if (eq > 0) parts[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
    else if (item.trim()) parts[item.trim()] = '';
  }
  const target = parts.dst ?? parts.destination ?? parts.target;
  if (!target) return undefined;
  const source = parts.src ?? parts.source;
  const ro = parts.readonly !== undefined || parts.ro !== undefined;
  if (!source) return target;
  return `${source}:${target}${ro ? ':ro' : ''}`;
}

export function dockerRunToCompose(raw: string): { compose: string; warnings: string[] } {
  const warnings: string[] = [];
  const joined = raw.trim().replace(/\\\s*\n/g, ' ');
  const clean = (token: string) => token.replace(/^["']|["']$/g, '');
  const tokens = joined.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  let index = 0;
  if (clean(tokens[index] ?? '') === 'sudo') index += 1;
  if (clean(tokens[index] ?? '') !== 'docker') {
    throw new AppError('无法识别的 docker run 命令', 422, 'DOCKER_RUN_INVALID');
  }
  index += 1;
  if (clean(tokens[index] ?? '') === 'container') index += 1;
  const subcommand = clean(tokens[index] ?? '');
  if (!/^(run|create)$/i.test(subcommand)) {
    throw new AppError('无法识别的 docker run 命令', 422, 'DOCKER_RUN_INVALID');
  }
  index += 1;

  let name = '';
  let image = '';
  let networkMode: 'host' | undefined;
  let restart = '';
  let user = '';
  let hostname = '';
  let workdir = '';
  let privileged = false;
  let pidHost = false;
  let envFile = false;
  let capAdds = false;
  const devices: string[] = [];
  let entrypoint: string[] | undefined;
  const networks: string[] = [];
  const ports: string[] = [];
  const volumes: string[] = [];
  const env: Record<string, string> = {};
  const labels: Record<string, string> = {};
  const command: string[] = [];

  const applyFlag = (flag: string, value: string): void => {
    switch (flag) {
      case '-p': case '--publish': if (value) ports.push(value); break;
      case '-v': case '--volume': if (value) volumes.push(value); break;
      case '--mount': {
        const parsed = parseMount(value);
        if (parsed) volumes.push(parsed);
        else warnings.push(`--mount ${value} 无法解析，请手工补充挂载。`);
        break;
      }
      case '-e': case '--env': {
        const eq = value.indexOf('=');
        if (eq > 0) env[value.slice(0, eq)] = value.slice(eq + 1);
        else if (value) {
          env[value] = '';
          warnings.push(`环境变量 ${value} 原为宿主同名变量透传，EDock 以空值占位，请手工补充实际值。`);
        }
        break;
      }
      case '--name': name = value; break;
      case '--network': case '--net':
        if (value === 'host') networkMode = 'host';
        else if (value && value !== 'bridge' && value !== 'default') networks.push(value);
        break;
      case '--restart': restart = value; break;
      case '--user': user = value; break;
      case '--hostname': case '-h': hostname = value; break;
      case '-w': case '--workdir': workdir = value; break;
      case '--entrypoint': entrypoint = [value]; break;
      case '--env-file': if (value) envFile = true; break;
      case '--device': {
        const raw = value.trim();
        if (/^\/dev\/[A-Za-z0-9._/-]+(?::\/dev\/[A-Za-z0-9._/-]+)?(?::[rwm]{1,3})?$/.test(raw)) {
          const [host, container, perms] = raw.split(':');
          devices.push(`${host}:${container ?? host}:${perms ?? 'rwm'}`);
        } else if (raw) {
          warnings.push(`--device ${raw} 不是合法的宿主设备路径，已忽略。`);
        }
        break;
      }
      case '--cap-add': if (value && value !== 'ALL') capAdds = true; break;
      case '--pid': if (value === 'host') pidHost = true; break;
      case '-l': case '--label': {
        const eq = value.indexOf('=');
        if (eq > 0) labels[value.slice(0, eq)] = value.slice(eq + 1);
        break;
      }
      case '--privileged': privileged = true; break;
      // EDock 统一管理或无副作用的常规选项：确认语义后静默忽略。
      case '-d': case '--detach':
      case '-i': case '--interactive':
      case '-t': case '--tty':
      case '--rm': case '--init': case '--read-only':
      case '--sig-proxy': case '--no-healthcheck': case '--oom-kill-disable':
      case '--detach-keys': case '--disable-content-trust':
        break;
      default:
        warnings.push(`原命令选项 ${flag}${value ? ` ${value}` : ''} 不受支持，已忽略；如影响启动请手工补充。`);
    }
  };

  while (index < tokens.length) {
    const token = clean(tokens[index]);
    if (token.startsWith('-')) {
      const eq = token.indexOf('=');
      if (eq > 0 && token.startsWith('--')) {
        applyFlag(token.slice(0, eq), token.slice(eq + 1));
        index += 1;
        continue;
      }
      if (VALUE_FLAGS.has(token)) {
        applyFlag(token, clean(tokens[index + 1] ?? ''));
        index += 2;
        continue;
      }
      if (BOOL_FLAGS.has(token)) {
        applyFlag(token, '');
        index += 1;
        continue;
      }
      if (/^-[a-z]+$/i.test(token) && [...token.slice(1)].every((ch) => 'dit'.includes(ch))) {
        index += 1;
        continue;
      }
      warnings.push(`原命令包含未识别选项 ${token}，已忽略；如影响启动请手工补充。`);
      index += 1;
      continue;
    }
    if (!image) {
      image = token;
      index += 1;
      continue;
    }
    command.push(token);
    index += 1;
  }

  if (!image) throw new AppError('docker run 命令中未找到镜像名', 422, 'DOCKER_RUN_INVALID');
  if (privileged) warnings.push('原命令使用 --privileged；将按原文保留（privileged 与 CapDrop/no-new-privileges 互斥，Docker 不允许组合），真实验证失败会如实报告。');
  if (pidHost) warnings.push('原命令使用 --pid host；EDock 暂不启用宿主 PID 命名空间，容器内看到的宿主进程视图受限。');
  if (envFile) warnings.push('原命令使用 --env-file；其中变量无法从命令行还原，请在模板 env 中手工补充。');
  if (capAdds) warnings.push('原命令申请额外 Linux capabilities；EDock 默认移除全部 capabilities，功能可能受限。');
  if (devices.length) warnings.push(`原命令透传宿主设备：${devices.join('、')}；将按原文保留。`);

  const serviceName = (name || image.split('/').pop() || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '') || 'app';

  const service: Record<string, unknown> = { image };
  if (ports.length) service.ports = ports;
  if (volumes.length) service.volumes = volumes;
  if (Object.keys(env).length) service.environment = env;
  if (networkMode === 'host') service.network_mode = 'host';
  else if (networks.length) service.networks = networks;
  if (restart && restart.toLowerCase() !== 'no') service.restart = restart;
  if (user) service.user = user;
  if (hostname) service.hostname = hostname;
  if (workdir) service.working_dir = workdir;
  if (entrypoint) service.entrypoint = entrypoint;
  if (command.length) service.command = command;
  if (Object.keys(labels).length) service.labels = labels;
  if (devices.length) service.devices = devices;
  if (privileged) service.privileged = true;

  return { compose: stringify({ services: { [serviceName]: service } }, { lineWidth: 0 }), warnings };
}
