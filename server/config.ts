import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { normalizeHostPath } from './hostpath';

/**
 * 镜像版本号兜底：显式 EDOCK_VERSION 优先（兼容内部 -rN 热修），未设置时读取镜像内 package.json，
 * 避免 compose 里写死 EDOCK_VERSION 导致升级 latest 后界面版本号停留在旧值。
 */
function readPackageVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), 'package.json'),
    path.resolve(__dirname, '../package.json'),
    path.resolve(__dirname, '../../../package.json'),
  ];
  for (const file of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg && pkg.name === 'edock' && typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // 尝试下一个候选路径
    }
  }
  return '1.6.1';
}

const schema = z.object({
  port: z.coerce.number().int().min(1).max(65535).default(8000),
  dataDir: z.string().min(1).default('/data'),
  hostDataRoot: z.string().min(1).default('/data/apps'),
  containerDataRoot: z.string().min(1).default('/data/apps'),
  dockerSocket: z.string().min(1).default('/var/run/docker.sock'),
  password: z.string().min(8),
  // 会话签名密钥：未提供时自动生成并持久化到数据目录，重启不失效（简化独立部署）。
  sessionSecret: z.string().optional(),
  publicHost: z.string().optional(),
  version: z.string().default('1.6.1'),
  containerPrefix: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).default('edock-'),
  timezone: z.string().min(1).default('Asia/Shanghai'),
  allowedHostPaths: z.string().optional(),
});

const parsed = schema.safeParse({
  port: process.env.EDOCK_PORT,
  dataDir: process.env.EDOCK_DATA_DIR,
  hostDataRoot: process.env.EDOCK_HOST_DATA_ROOT,
  containerDataRoot: process.env.EDOCK_CONTAINER_DATA_ROOT,
  dockerSocket: process.env.EDOCK_DOCKER_SOCKET,
  password: process.env.EDOCK_PASSWORD,
  sessionSecret: process.env.EDOCK_SESSION_SECRET,
  publicHost: process.env.EDOCK_PUBLIC_HOST,
  version: process.env.EDOCK_VERSION?.trim() || readPackageVersion(),
  containerPrefix: process.env.EDOCK_CONTAINER_PREFIX,
  timezone: process.env.TZ,
  allowedHostPaths: process.env.EDOCK_ALLOWED_HOST_PATHS,
});

if (!parsed.success) {
  const issues = parsed.error.issues.map((item) => `${item.path.join('.')}: ${item.message}`).join('; ');
  throw new Error(`EDock 配置无效：${issues}`);
}

/**
 * 应用可写入的主机目录白名单。默认是 EDOCK_HOST_DATA_ROOT。
 * 需要把媒体库/下载目录挂载进容器时，通过 EDOCK_ALLOWED_HOST_PATHS 显式放行。
 */
const allowedHostPaths = (parsed.data.allowedHostPaths ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
  .map((item) => normalizeHostPath(item));

const defaultRoot = normalizeHostPath(parsed.data.hostDataRoot);
if (!allowedHostPaths.includes(defaultRoot)) allowedHostPaths.unshift(defaultRoot);

// 会话签名密钥：环境变量未提供时，从数据目录读取或生成并持久化（重启不掉登录态）。
let sessionSecret = parsed.data.sessionSecret ?? '';
if (sessionSecret.length < 16) {
  const secretFile = path.join(path.resolve(parsed.data.dataDir), '.session-secret');
  try {
    sessionSecret = fs.readFileSync(secretFile, 'utf8').trim();
  } catch {
    sessionSecret = '';
  }
  if (sessionSecret.length < 16) {
    sessionSecret = crypto.randomBytes(32).toString('base64url');
    try {
      fs.mkdirSync(path.resolve(parsed.data.dataDir), { recursive: true });
      fs.writeFileSync(secretFile, sessionSecret, { mode: 0o600 });
    } catch {
      // 数据目录不可写时退化为运行内随机密钥：会话可用，重启后需重新登录。
    }
  }
}

export const config = {
  port: parsed.data.port,
  dataDir: path.resolve(parsed.data.dataDir),
  hostDataRoot: parsed.data.hostDataRoot,
  containerDataRoot: parsed.data.containerDataRoot,
  dockerSocket: parsed.data.dockerSocket,
  password: parsed.data.password,
  sessionSecret,
  publicHost: parsed.data.publicHost,
  version: parsed.data.version,
  containerPrefix: parsed.data.containerPrefix,
  timezone: parsed.data.timezone,
  allowedHostPaths,
  clientDir: path.resolve(process.cwd(), 'client/dist'),
};
