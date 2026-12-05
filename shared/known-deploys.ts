/**
 * 少量热门应用的官方部署硬事实。
 * 目的：公开搜索里低质/AI 生成文章常把端口、镜像、挂载写错（例如 1panel 被写成 8080、dockhand 被写成 8080），
 * 这些事实用于默认候选；用户显式镜像版本与 Compose 中的 host 证据优先，不能被此处覆盖。
 * 键为镜像 repository（忽略 registry 前缀与 tag）。
 */
export interface KnownDeploy {
  image: string;
  name: string;
  icon: string;
  /** 一句话卖点（≤24 字），展示在应用列表；AI 不可用时也能给出体面的简介。 */
  tagline?: string;
  /** 详情页简介；与 tagline 一样是确定性官方事实，优先于 AI 生成文案。 */
  description?: string;
  webPort: number;
  hostPort: number;
  probePath: string;
  volumes: Array<{ path: string; mount: string }>;
  dockerSocket?: boolean;
  env?: Record<string, string>;
  /** 覆盖 AI 生成的模板说明，明确安全边界，避免配置与文案自相矛盾。 */
  notes?: string;
  docs: string;
  /**
   * 官方部署拓扑，与 EDock 已验证默认方案解耦。
   * 用户显式指定与 image 不同 tag 时应用（如 1Panel 官方安装默认 host 网络）；
   * 即使外网检索不可得也能保留官方网络形态。默认 tag 仍走已验证方案，不受影响。
   */
  official?: {
    networkMode: 'host';
    /** 官方部署的 Web 监听端口；host 下仅作入口/探针/冲突检测元数据，不生成端口映射。 */
    webPort: number;
    probePath?: string;
    dockerSocket?: boolean;
  };
}

const KNOWN: KnownDeploy[] = [
  {
    // 1Panel 官方不发布 Docker 镜像；采用社区维护的 moelin/1panel。
    // 内置默认仍是此前实测过的 v1.10.29-lts；v2 曾在受限环境出现 SSH lock file 初始化失败。
    // 该历史结果只描述默认方案，用户显式选择 v2 时必须按 v2 独立验证，不能自动降级。
    image: 'moelin/1panel:v1.10.29-lts',
    name: '1Panel',
    icon: '1panel',
    tagline: '开源 Linux 服务器运维面板',
    description: '可视化管理的服务器运维面板，支持网站、数据库、计划任务与容器管理。',
    webPort: 10086,
    hostPort: 10086,
    probePath: '/entrance',
    volumes: [{ path: 'data', mount: '/opt' }],
    dockerSocket: true,
    env: { TZ: 'Asia/Shanghai' },
    notes: '镜像为社区维护的 moelin/1panel（v1.10.29-lts，固定版本便于复现）。Docker socket 为面板管理容器所必需，EDock 仅挂载 socket 本身并移除容器全部 capabilities；数据目录为面板专用，请勿与其它用途混用。',
    docs: 'https://hub.docker.com/r/moelin/1panel',
    // 1Panel 官方安装脚本默认 host 网络 + 10086 + 安全入口；显式指定非默认 tag（如 v2）时按此拓扑生成。
    official: { networkMode: 'host', webPort: 10086, probePath: '/entrance', dockerSocket: true },
  },
  {
    image: 'fnsys/dockhand',
    name: 'Dockhand',
    icon: 'dockhand',
    tagline: '轻量 Docker 容器管理面板',
    description: '轻量的容器管理界面，可查看和管理本机容器、镜像与日志。',
    webPort: 3000,
    hostPort: 24000,
    probePath: '/',
    volumes: [{ path: 'data', mount: '/app/data' }],
    dockerSocket: true,
    notes: 'Docker socket 为容器管理功能所必需，EDock 仅挂载 socket 本身并移除容器全部 capabilities；数据目录为应用专用。',
    docs: 'https://github.com/Finsys/dockhand',
  },
  {
    // Portainer CE 官方安装：-p 9443:9443（HTTPS）+ -p 8000:8000（隧道）+ /data + docker.sock。
    // 探针走 9000（HTTP）最稳妥：9443 是自签 TLS，HTTP 探针会失败；CE 默认同时在 9000 提供 HTTP UI。
    image: 'portainer/portainer-ce',
    name: 'Portainer',
    icon: 'portainer',
    tagline: 'Docker 容器可视化管理面板',
    description: '流行的容器管理面板，可管理容器、镜像、网络与卷，支持模板部署与访问控制。',
    webPort: 9000,
    hostPort: 9000,
    probePath: '/',
    volumes: [{ path: 'data', mount: '/data' }],
    dockerSocket: true,
    notes: 'Docker socket 为容器管理功能所必需，EDock 仅挂载 socket 本身并移除容器全部 capabilities；数据目录为 Portainer 专用。Web 入口取 9000（HTTP），如需官方 9443（HTTPS）请自行在高级设置调整。',
    docs: 'https://docs.portainer.io/start/install/server/docker',
  },
  {
    // NoteDiscovery 官方镜像发布在 GHCR；探针用根路径最稳妥（官方 /health 并非所有版本都有）。
    image: 'ghcr.io/gamosoft/notediscovery',
    name: 'NoteDiscovery',
    icon: 'notediscovery',
    tagline: '纯 Markdown 自托管知识库',
    description: '以纯 Markdown 文件存储笔记的自托管知识库，支持维基链接、图谱视图、全文搜索与 MCP 集成。',
    webPort: 8000,
    hostPort: 8025,
    probePath: '/',
    volumes: [{ path: 'data', mount: '/app/data' }],
    docs: 'https://github.com/gamosoft/NoteDiscovery',
  },
];

function normalize(image: string): string {
  const base = image.trim().toLowerCase().split(':')[0];
  const parts = base.split('/');
  // 去掉 registry 域名前缀（docker.io/library/x → library/x → x；ghcr.io/ns/x → ns/x）。
  let value = base;
  if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':'))) {
    value = parts.slice(1).join('/');
  }
  if (value.startsWith('library/')) value = value.slice('library/'.length);
  return value;
}

/** 按镜像 repository 精确匹配官方部署事实；找不到返回 undefined。 */
export function knownDeployFor(image: string): KnownDeploy | undefined {
  const key = normalize(image);
  return KNOWN.find((item) => normalize(item.image) === key);
}

/**
 * 官方不支持/不适合 EDock 单容器安全边界的应用。
 * 命中时不伪造可用模板，而是给出诚实说明与正确部署途径。
 */
export const UNSUPPORTED_DEPLOYS: Array<{ match: RegExp; name: string; reason: string; suggestion: string }> = [
  // 1Panel 已改用社区维护的 moelin/1panel 第三方镜像（bridge 模式 10086 端口），不再列入不支持清单。
];

/** 按应用名匹配不受支持的应用。 */
export function unsupportedDeployFor(query: string) {
  const name = query.trim().toLowerCase().split(':')[0].split('/').pop() ?? '';
  return UNSUPPORTED_DEPLOYS.find((item) => item.match.test(name));
}

/** 按项目名/应用名匹配（用于项目名查询且镜像证据不足时）。 */
export function knownDeployByName(query: string): KnownDeploy | undefined {
  const name = query.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return KNOWN.find((item) => {
    const key = normalize(item.image).split('/').pop() ?? '';
    return key === name || item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === name;
  });
}
