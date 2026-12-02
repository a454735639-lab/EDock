import { z } from 'zod';
import { CATEGORIES } from '../shared/catalog';
import { AppError } from './errors';
import type { AppTemplate } from '../shared/types';

const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,47}$/, 'ID 只能包含小写字母、数字和连字符');
const text = z.string().trim().min(1).max(240);
const imageRef = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._/@:-]+$/, '镜像名包含非法字符');
const portNumber = z.number().int().min(1).max(65535);
const relativePath = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, '数据目录只能使用相对路径')
  .refine((value) => !value.split('/').includes('..') && !value.startsWith('/'), '数据目录不能包含 .. 或绝对路径');
const mountPath = z.string().trim().min(1).max(160).regex(/^\/[A-Za-z0-9._/-]+$/, '容器内挂载点必须是绝对路径')
  .refine((value) => !value.split('/').includes('..'), '挂载点不能包含 ..');

const capAllowlist = new Set(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID', 'NET_BIND_SERVICE', 'NET_ADMIN', 'NET_RAW']);
const stackOnlyImages: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /^(?:[\w.-]+\/)?frappe\/erpnext(?::|$)/i,
    message: 'ERPNext 是官方多容器项目，已在 EDock「多容器项目」中列出，不能作为单容器模板添加。请使用官方 Frappe Docker Compose 部署，EDock 不会为它生成错误模板。',
  },
];

const stackOnlyNames: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /erpnext|frappe\s*docker/i,
    message: 'ERPNext 需要 MariaDB、Redis、后端、队列与站点初始化等多个容器。EDock 已在「多容器项目」提供官方入口，请从那里查看部署文档，不要用 AI 单容器添加。',
  },
  {
    pattern: /gitlab|discourse|onlyoffice/i,
    message: '该应用是官方多容器项目，不能用单个容器模板正确部署。请使用官方 Docker Compose；EDock 目前只提供单容器模板与已内置的多容器项目。',
  },
];

const portMappingSchema = z.object({
  host: portNumber,
  container: portNumber,
  protocol: z.enum(['tcp', 'udp']).optional(),
  label: z.string().trim().max(60).optional(),
});
const volumeMappingSchema = z.object({
  path: relativePath,
  mount: mountPath,
  mode: z.enum(['rw', 'ro']).optional(),
  label: z.string().trim().max(80).optional(),
});
const probeSchema = z.object({
  type: z.enum(['http', 'tcp']),
  port: portNumber.optional(),
  fallbackPorts: z.array(portNumber).max(4).optional(),
  path: z.string().trim().max(200).regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/).optional(),
  timeoutSeconds: z.number().int().min(5).max(300).optional(),
  expectedStatus: z.array(z.number().int().min(100).max(599)).max(12).optional(),
});
const networkName = z.string().trim().regex(/^edock-[a-z0-9-]{1,40}$/);

const templateSchema = z.object({
  id: slug,
  name: text,
  category: z.string().trim().min(1).max(24).optional(),
  icon: z.string().trim().max(60).optional(),
  tagline: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(1200).optional(),
  image: imageRef,
  /** 用户显式镜像或 Compose 原始镜像的版本锁；只允许自动修复保留，不能借修复关闭。 */
  imagePinned: z.boolean().optional(),
  ports: z.array(portMappingSchema).min(1).max(8),
  webPort: portNumber.optional(),
  serviceType: z.enum(['web', 'tcp']).optional(),
  probe: probeSchema.optional(),
  volumes: z.array(volumeMappingSchema).max(12).default([]),
  env: z.record(z.string(), z.string().max(500)).default({}),
  caps: z.array(z.string()).max(8).optional(),
  // 仅在官方 Compose 明确要求时由确定性代码置位；AI 与用户手工模板不能自行声明。
  dockerSocket: z.boolean().optional(),
  /** host 网络：默认剥离；仅确定性 Compose 证据或用户明确提交的受控入口可放行。 */
  networkMode: z.literal('host').optional(),
  /** 宿主设备透传：默认剥离；仅部署原文证据或用户明确提交的受控入口可放行。 */
  devices: z.array(z.string().trim().regex(/^\/dev\/[A-Za-z0-9._/-]+(?::\/dev\/[A-Za-z0-9._/-]+)?(?::[rwm]{1,3})?$/, '设备路径必须是 /dev/... 形式')).max(8).optional(),
  /** privileged：默认剥离；仅部署原文证据或用户明确提交的受控入口可放行，AI 不能自报。 */
  privileged: z.literal(true).optional(),
  /** 与 networkMode 同理，仅在内置可信模板生效；sanitize 返回值不含此字段，自定义模板无法声明。 */
  noCapDrop: z.literal(true).optional(),
  network: networkName.optional(),
  docs: z.string().trim().max(300).optional(),
  notes: z.string().trim().max(600).optional(),
  tags: z.array(z.string().trim().max(30)).max(8).optional(),
  /** 绑定的已有容器名：内置模板用别名识别主机上的存量容器（如 qnap-*），AI 模板不开放 */
  aliases: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
  /** 多容器项目定义；只有确定性转换代码可以生成，AI 输出中的 stack 会被剥离。 */
  stack: z.object({
    network: networkName,
    webService: slug,
    services: z.array(z.object({
      id: slug,
      name: text,
      image: imageRef,
      tag: z.string().trim().max(60).optional(),
      ports: z.array(portMappingSchema).max(8).default([]),
      volumes: z.array(volumeMappingSchema).max(12).default([]),
      env: z.record(z.string(), z.string().max(500)).default({}),
      caps: z.array(z.string()).max(8).optional(),
      command: z.string().trim().max(500).optional(),
      entrypoint: z.string().trim().max(2000).optional(),
      dependsOn: z.array(slug).max(8).optional(),
      probe: probeSchema.optional(),
      oneShot: z.boolean().optional(),
      hasSecret: z.boolean().optional(),
    })).min(1).max(12),
  }).optional(),
});

const knownCategories = new Set<string>(CATEGORIES);

/**
 * AI 输出与用户手工提交的模板都必须经过这里。
 * 关键安全约束：不允许绝对路径、不允许任意 capabilities、不允许任意网络名、
 * 不允许把密钥明文写进 env。
 */
export function assertSingleContainerImage(
  image: string,
  context?: { id?: string; name?: string; description?: string },
): void {
  const stackOnly = stackOnlyImages.find((item) => item.pattern.test(image));
  if (stackOnly) throw new AppError(stackOnly.message, 422, 'APP_REQUIRES_STACK');
  const text = [context?.id, context?.name, context?.description].filter(Boolean).join(' ');
  const named = stackOnlyNames.find((item) => item.pattern.test(text));
  if (named) throw new AppError(named.message, 422, 'APP_REQUIRES_STACK');
}

export function sanitizeTemplate(
  raw: unknown,
  source: 'custom' | 'ai' = 'custom',
  options: {
    allowExistingStackOnly?: boolean;
    allowDockerSocket?: boolean;
    allowHostNetwork?: boolean;
    allowDevices?: boolean;
    allowPrivileged?: boolean;
  } = {},
): AppTemplate {
  // 预处理：用户在数据目录里显式填写 Docker socket 挂载（编辑模式/手动 JSON）时，
  // 转为受控的 dockerSocket 能力而不是当作普通挂载——普通挂载的宿主侧固定在数据根目录下，
  // 无法表达真实 socket；仅在 allowDockerSocket（用户明确提交的受控入口）开启时授予能力。
  let normalized = raw;
  if (normalized && typeof normalized === 'object' && Array.isArray((normalized as { volumes?: unknown }).volumes)) {
    const source = normalized as { volumes: unknown[] };
    const isSockVolume = (item: unknown): boolean => {
      if (!item || typeof item !== 'object') return false;
      const record = item as Record<string, unknown>;
      return [record.path, record.mount]
        .some((value) => typeof value === 'string' && value.includes('docker.sock'));
    };
    if (source.volumes.some(isSockVolume)) {
      normalized = {
        ...source,
        volumes: source.volumes.filter((item) => !isSockVolume(item)),
        ...(options.allowDockerSocket ? { dockerSocket: true } : {}),
      };
    }
  }
  const parsed = templateSchema.parse(normalized);
  const hostNetwork = options.allowHostNetwork === true && parsed.networkMode === 'host';
  const privileged = options.allowPrivileged === true && parsed.privileged === true;
  const devices = options.allowDevices === true
    ? [...new Set(parsed.devices ?? [])].slice(0, 8)
    : [];
  if (hostNetwork && parsed.stack) {
    throw new AppError('多容器 Compose 中的 host 网络需逐服务人工评估，不能自动转换为桥接项目', 422, 'COMPOSE_IMPORT_HOST_STACK_UNSUPPORTED');
  }
  if (parsed.id.startsWith('validate-')) {
    throw new AppError('应用 ID 的 validate- 前缀由隔离验证资源保留，请更换 ID', 422, 'RESERVED_APP_ID');
  }
  // 多容器项目不走单容器限制检查（如 ERPNext 镜像在 stack 内是合法的）；
  // 但 stack 结构本身必须自洽：webService 必须存在，服务 id 不重复。
  if (parsed.stack) {
    const ids = new Set(parsed.stack.services.map((svc) => svc.id));
    if (ids.size !== parsed.stack.services.length) {
      throw new AppError('多容器项目中存在重复的服务 ID', 422, 'INVALID_STACK_SERVICE');
    }
    if (!ids.has(parsed.stack.webService)) {
      throw new AppError(`多容器项目的 Web 入口服务 ${parsed.stack.webService} 不在服务列表中`, 422, 'INVALID_STACK_WEB_SERVICE');
    }
  } else if (!options.allowExistingStackOnly) {
    assertSingleContainerImage(parsed.image, {
      id: parsed.id,
      name: parsed.name,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
    });
  }

  const category = parsed.category && knownCategories.has(parsed.category)
    ? parsed.category
    : parsed.category || '自定义';

  const seenPorts = new Set<string>();
  const ports = parsed.ports
    // host 网络没有发布端口：host 仅作为监听端口的兼容元数据，始终等于容器端口。
    .map((mapping) => hostNetwork ? { ...mapping, host: mapping.container } : mapping)
    .filter((mapping) => {
      const key = `${mapping.host}/${mapping.protocol ?? 'tcp'}`;
      if (seenPorts.has(key)) return false;
      seenPorts.add(key);
      return true;
    });

  const seenMounts = new Set<string>();
  const volumes = parsed.volumes.filter((volume) => {
    if (seenMounts.has(volume.mount)) return false;
    seenMounts.add(volume.mount);
    return true;
  });

  const env: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(parsed.env)) {
    const key = rawKey.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || Object.keys(env).length >= 24) continue;
    let value = rawValue.trim();
    if (/^(PASSWORD|TOKEN|SECRET|KEY|ADMIN)/i.test(key) && !value.startsWith('{')) {
      value = '{RANDOM_PASSWORD}';
    } else if (/^\{[^{}]+\}$/.test(value)) {
      const placeholder = value.slice(1, -1);
      if (placeholder !== 'TZ' && placeholder !== 'RANDOM_PASSWORD'
        && !/^CONTAINER:[a-z0-9-]+$/.test(placeholder)
        && !/^SECRET:[a-zA-Z0-9_-]+(?::hex16|:hex)?$/.test(placeholder)
        && !/^HOST_PORT:\d+$/.test(placeholder)
        && !/^HOST_URL:\d+$/.test(placeholder)) {
        value = '';
      }
    }
    env[key] = value;
  }

  const declaredCaps = (parsed.caps ?? []).filter((cap) => capAllowlist.has(cap.toUpperCase())).map((cap) => cap.toUpperCase());
  /**
   * 降权变量（PUID/PGID 等）是"镜像启动时要切换 uid/gid"的确定性结构证据：CapDrop ALL 下
   * 若不放开 setuid/setgid/chown，容器必然以 operation not permitted 退出码 1 反复重启
   * （linuxserver.io 全家桶及 trackferry 等均属此类）。这不是 AI 臆测能力，而是 env 声明
   * 推导出的最小必需集，全部落在既有 capAllowlist 内，且仍受 CapDrop ALL + no-new-privileges 约束。
   * privileged / noCapDrop 模板本就持有这些能力，无需补。
   */
  const privilegeDropKeys = new Set(['PUID', 'PGID', 'PUID_ONLY', 'USER_ID', 'GROUP_ID', 'LOCAL_UID', 'LOCAL_GID']);
  const needsPrivilegeDrop = !privileged && parsed.noCapDrop !== true
    && Object.keys(env).some((key) => privilegeDropKeys.has(key));
  const privilegeDropCaps = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'];
  const caps = needsPrivilegeDrop
    ? [...new Set([...declaredCaps, ...privilegeDropCaps])].slice(0, 8)
    : declaredCaps;

  /** 多容器项目：每个服务的 env/caps 走与顶层一致的安全处理，网络统一为 stack.network。 */
  const stackResult = parsed.stack
    ? (() => {
      const sanitizeServiceEnv = (raw: Record<string, string>): Record<string, string> => {
        const result: Record<string, string> = {};
        for (const [rawKey, rawValue] of Object.entries(raw)) {
          const key = rawKey.trim().toUpperCase();
          if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || Object.keys(result).length >= 24) continue;
          let value = rawValue.trim();
          if (/^(PASSWORD|TOKEN|SECRET|KEY|ADMIN)/i.test(key) && !value.startsWith('{')) {
            value = '{RANDOM_PASSWORD}';
          } else if (/^\{[^{}]+\}$/.test(value)) {
            const placeholder = value.slice(1, -1);
            if (placeholder !== 'TZ' && placeholder !== 'RANDOM_PASSWORD'
              && !/^CONTAINER:[a-z0-9-]+$/.test(placeholder)
              && !/^SECRET:[a-zA-Z0-9_-]+(?::hex16|:hex)?$/.test(placeholder)
              && !/^HOST_PORT:\d+$/.test(placeholder)
              && !/^HOST_URL:\d+$/.test(placeholder)) {
              value = '';
            }
          }
          result[key] = value;
        }
        return result;
      };
      const webServicePorts = parsed.stack.services.find((svc) => svc.id === parsed.stack!.webService)?.ports ?? [];
      // 顶层端口必须与 Web 入口服务的端口一致，详情页端口编辑与探针校验才有意义。
      const webPortKeys = new Set(webServicePorts.map((port) => `${port.container}/${port.protocol ?? 'tcp'}`));
      const normalizedPorts = parsed.ports.filter((port) => webPortKeys.has(`${port.container}/${port.protocol ?? 'tcp'}`));
      if (!normalizedPorts.length) {
        throw new AppError('多容器项目的顶层端口必须与 Web 入口服务的端口一致', 422, 'INVALID_STACK_PORTS');
      }
      return {
        stack: {
          network: parsed.stack.network,
          webService: parsed.stack.webService,
          services: parsed.stack.services.map((svc) => ({
            id: svc.id,
            name: svc.name,
            image: svc.image,
            ...(svc.tag ? { tag: svc.tag } : {}),
            ports: svc.ports,
            volumes: svc.volumes.filter((volume, index, list) => list.findIndex((item) => item.mount === volume.mount) === index),
            env: sanitizeServiceEnv(svc.env),
            ...((svc.caps ?? []).filter((cap) => capAllowlist.has(cap.toUpperCase())).map((cap) => cap.toUpperCase()).length
              ? { caps: (svc.caps ?? []).filter((cap) => capAllowlist.has(cap.toUpperCase())).map((cap) => cap.toUpperCase()) }
              : {}),
            ...(svc.command ? { command: svc.command } : {}),
            ...(svc.dependsOn?.length ? { dependsOn: svc.dependsOn.filter((id) => parsed.stack!.services.some((item) => item.id === id)) } : {}),
            ...(svc.probe ? { probe: svc.probe } : {}),
            ...(svc.oneShot ? { oneShot: true } : {}),
            ...(svc.hasSecret ? { hasSecret: true } : {}),
            network: parsed.stack!.network,
          })),
        },
        normalizedPorts,
      };
    })()
    : undefined;
  const stack = stackResult?.stack;

  const docs = parsed.docs && /^https?:\/\/[^\s]+$/.test(parsed.docs) ? parsed.docs : '#';
  // sanitize 会向 notes 追加确定性说明；入库时同一模板会被再次清洗，
  // 必须先剥离上次追加的说明再重新追加，否则 notes 翻倍导致凭证哈希校验失败（TEMPLATE_HASH_CHANGED）。
  const appendedNotePatterns = [
    /；?host 网络已保留[^；]*/,
    /；?privileged 模式已按部署原文保留[^；]*/,
    /；?宿主设备透传已按部署原文保留[^；]*/,
    /；?已按 PUID\/PGID 等降权变量放开[^；]*/,
  ];
  let baseNotes = (parsed.notes ?? '').replace(/；{2,}/g, '；');
  for (const pattern of appendedNotePatterns) {
    // 说明总是追加在末尾且内部不含分隔符，截断产生的残片也能被完整剥离。
    baseNotes = baseNotes.replace(pattern, '').replace(/；+$/, '').trim();
  }
  const notes = [
    baseNotes || undefined,
    hostNetwork ? 'host 网络已保留：容器直接监听宿主端口，端口字段仅用于 Web 入口、探针与冲突检测，Compose 不生成 ports 映射。' : '',
    privileged ? 'privileged 模式已按部署原文保留：容器获得近乎宿主级权限，Docker 规则下不再叠加 CapDrop 与 no-new-privileges，请仅对可信镜像使用。' : '',
    devices.length ? `宿主设备透传已按部署原文保留：${devices.join('、')}。` : '',
    needsPrivilegeDrop ? '已按 PUID/PGID 等降权变量放开 setuid 所需能力（CHOWN、DAC_OVERRIDE、FOWNER、SETGID、SETUID），仍保留 CapDrop ALL 与 no-new-privileges 基线。' : '',
  ].filter(Boolean).join('；').slice(0, 600) || undefined;
  const serviceType = parsed.serviceType ?? 'web';
  const rawProbe = parsed.probe ?? { type: serviceType === 'tcp' ? 'tcp' as const : 'http' as const, path: '/', timeoutSeconds: 120 };
  const probePort = rawProbe.port ?? parsed.webPort ?? ports.find((port) => (port.protocol ?? 'tcp') === 'tcp')?.container;
  if (!probePort || !ports.some((port) => port.container === probePort && (port.protocol ?? 'tcp') === 'tcp')) {
    throw new AppError('真实服务探针必须对应一个已映射的容器 TCP 端口', 422, 'INVALID_APP_PROBE');
  }
  const fallbackPorts = [...new Set(rawProbe.fallbackPorts ?? [])].filter((port) => port !== probePort);
  if (fallbackPorts.some((probeFallback) => !ports.some((port) =>
    port.container === probeFallback && (port.protocol ?? 'tcp') === 'tcp'))) {
    throw new AppError('备用服务探针必须对应已映射的容器 TCP 端口', 422, 'INVALID_APP_PROBE');
  }
  const probe = {
    type: rawProbe.type,
    port: probePort,
    ...(fallbackPorts.length ? { fallbackPorts } : {}),
    ...(rawProbe.type === 'http' ? { path: rawProbe.path ?? '/' } : {}),
    timeoutSeconds: rawProbe.timeoutSeconds ?? 120,
    ...(rawProbe.expectedStatus?.length ? { expectedStatus: rawProbe.expectedStatus } : {}),
  };

  return {
    id: parsed.id,
    name: parsed.name,
    category,
    // 与前端 homarr 图标 slug 规则一致：非字母数字转连字符，而不是直接删除。
    icon: (parsed.icon ?? parsed.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || parsed.id,
    tagline: parsed.tagline ?? '自定义容器应用',
    image: parsed.image,
    ...(parsed.imagePinned === true ? { imagePinned: true as const } : {}),
    ...(stack ? { ports: stackResult.normalizedPorts } : { ports }),
    serviceType,
    probe,
    ...(parsed.webPort && serviceType === 'web' && ports.some((port) => port.container === parsed.webPort) ? { webPort: parsed.webPort } : {}),
    volumes,
    env,
    ...(caps.length ? { caps } : {}),
    ...(options.allowDockerSocket && parsed.dockerSocket ? { dockerSocket: true as const } : {}),
    ...(hostNetwork ? { networkMode: 'host' as const } : {}),
    ...(devices.length ? { devices } : {}),
    ...(privileged ? { privileged: true as const } : {}),
    ...(stack ? { stack } : {}),
    ...(parsed.network && !stack && !hostNetwork ? { network: parsed.network } : {}),
    docs,
    ...(notes ? { notes } : {}),
    ...(parsed.tags?.length ? { tags: parsed.tags.slice(0, 8) } : {}),
    ...(parsed.aliases?.length ? { aliases: parsed.aliases.slice(0, 6) } : {}),
    custom: true,
    source,
  };
}
