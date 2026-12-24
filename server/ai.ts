import type {
  AppTemplate,
  Settings,
  AiReviewFinding,
  AiReviewResult,
  AiTemplateCandidate,
  AiResearchSource,
  AiComposeImport,
  ComposeService,
  TemplateRepairRecord,
} from '../shared/types';
import { APP_CATALOG } from '../shared/catalog';
import { knownDeployFor, knownDeployByName, unsupportedDeployFor, type KnownDeploy } from '../shared/known-deploys';
import { splitImageTag } from '../shared/image';
import { AppError } from './errors';
import { outboundFetch } from './outbound';
import { sanitizeTemplate } from './template';
import { buildComposeInventory } from './compose-import';
import { looksLikeDockerRunCommand, dockerRunToCompose } from './docker-run';
import type { ComposeInventory, ComposeServiceInventory } from './compose-import';
import { researchDeployment, extractWebPortCandidates } from './research';
import { log } from './logger';

const SYSTEM_PROMPT = `你是 Docker 应用模板生成器。根据用户描述，输出一个可通过 Docker 单容器部署的应用模板。
只输出 JSON 对象，不要输出解释或 Markdown 代码块。字段如下：
{
  "id": "小写字母数字与连字符，2-48 位",
  "name": "应用显示名",
  "category": "固定填写「自定义」，所有 AI 添加的模板都进入这个分类",
  "icon": "homarr-labs/dashboard-icons 中可用的小写图标名，不确定就用 id",
  "tagline": "一句话卖点，不超过 40 字",
  "description": "功能说明，不超过 200 字",
  "image": "完整镜像名，如 lscr.io/linuxserver/xxx:latest",
  "ports": [{"host": 空闲主机端口, "container": 容器内端口, "protocol": "tcp", "label": "用途"}],
  "serviceType": "web 或 tcp",
  "probe": {"type": "http 或 tcp", "path": "真实健康路径（仅 http）", "timeoutSeconds": 120, "expectedStatus": [200]},
  "volumes": [{"path": "相对数据目录名", "mount": "/容器内绝对路径", "mode": "rw"}],
  "env": {"KEY": "值"},
  "docs": "官方 https 文档地址",
  "notes": "安装注意事项"
}
严格要求：
1. volumes.path 只能是相对目录名，禁止绝对路径和 ..。
2. ports.host 必须在 1024-65535，且不要使用 23100、23000、9000、8080、3000、3001、8000。
3. 需要密钥的环境变量值必须写 "{RANDOM_PASSWORD}"，不要编造真实密钥。
4. 时区用 "{TZ}" 占位。
5. 只生成单个容器。若用户要求 ERPNext、GitLab、Discourse、OnlyOffice 等明确需要多容器协作的应用，优先内置入口；若仍生成单容器，只能作为主服务模板并在 notes 明确说明其余依赖，不能声称完整支持。
6. 不要把 /etc、/var/run、/proc、/sys 等系统目录作为挂载点。
 7. 数据库等纯 TCP 服务使用 serviceType=tcp 和 tcp 探针；Web 应用填写官方健康检查路径，不确定时用 / 并允许 200/301/302/401/403。
8. 模板不支持 user（运行用户）字段，禁止输出 user（会被系统直接丢弃）。
9. 若镜像入口脚本以 root 启动后需自行降权（如 linuxserver.io 全家桶、madrays/trackferry 等官方支持 PUID/PGID 的镜像），必须在 env 中声明大写 "PUID": "1000"、"PGID": "1000"；服务端据此自动补最小降权能力集（CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID），缺了 PUID/PGID 会因 operation not permitted 退出码 1 反复重启。仅在镜像官方支持 PUID/PGID 时添加，不要给不支持的镜像乱加。`;

const CANDIDATE_SYSTEM_PROMPT = `你是 Docker 部署方案研究员。用户给出镜像名或项目名，服务端已抓取 Docker Hub 与 GitHub 公开资料。
只输出 JSON 数组，包含 1 到 3 个候选方案，按推荐度排序。每项格式：
{
  "id": "候选短标识，小写字母数字连字符",
  "summary": "为什么推荐这个方案，不超过 120 字",
  "confidence": "high|medium|low",
  "builtinAppId": "仅当该应用已内置在 EDock 时填写内置 ID",
  "template": {
    "id": "小写字母数字与连字符，2-48 位",
    "name": "应用显示名",
    "category": "固定填写「自定义」，所有 AI 添加的模板都进入这个分类",
    "icon": "homarr-labs/dashboard-icons 中可用的小写图标名，不确定就用 id",
    "tagline": "不超过 40 字",
    "description": "不超过 200 字",
    "image": "完整镜像名，包含 tag",
    "ports": [{"host": 24000-56000 之间的空闲端口, "container": 容器内端口, "protocol": "tcp", "label": "用途"}],
    "serviceType": "web 或 tcp",
    "probe": {"type": "http 或 tcp", "path": "真实健康路径", "timeoutSeconds": 120, "expectedStatus": [200]},
    "volumes": [{"path": "相对目录名", "mount": "/容器内绝对路径", "mode": "rw"}],
    "env": {"KEY": "值"},
    "docs": "官方 https 文档地址",
    "notes": "安装注意事项"
  }
}
严格要求：
1. 优先采用资料里出现过的官方镜像、端口、环境变量与挂载点；不要编造未出现的端口。
2. 每个候选都必须是单个容器模板。确认为 ERPNext、GitLab、Discourse、OnlyOffice 等多服务应用时，优先输出一个带 builtinAppId 的候选；如仍给出模板，只能代表主服务，并在 notes 说明其余依赖。
3. 密钥写 "{RANDOM_PASSWORD}" 或 "{SECRET:name}"，时区写 "{TZ}"；不要输出明文密码。
4. volumes.path 只能是相对目录名；禁止系统目录、Docker socket、privileged。
5. 不确定的内容用低置信度并在 summary 中说明，不能声称已实际运行。
6. sources 为空表示公开检索失败。此时若你确信该名称对应知名的官方开源项目，可以输出 1 个候选：镜像名按官方仓库惯例（owner/项目名）填写，confidence 用 "low"，summary 首句必须写「公开检索失败，以下基于模型知识，请核对镜像名与端口」；端口不确定时给出该应用文档上最常见的 Web 容器端口。完全不认识这个名称才输出 []。
7. 模板不支持 user（运行用户）字段，禁止输出 user（会被系统直接丢弃）。若镜像入口脚本以 root 启动后需自行 setuid/setgid/chown 降权（如 linuxserver.io 全家桶、madrays/trackferry 等官方支持 PUID/PGID 的镜像），必须在 template.env 中声明大写 "PUID": "1000"、"PGID": "1000"，服务端会据此自动补最小降权能力集（CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID），避免 CapDrop ALL 下报 operation not permitted 退出码 1。仅在镜像官方支持 PUID/PGID 时添加。`;

const COMPOSE_SYSTEM_PROMPT = `你是 Docker Compose / docker run 命令到 EDock 模板的转换助手。用户粘贴了自己找到的 Compose 或 docker run 命令。
只输出 JSON 对象：
{
  "template": { 与单容器模板字段相同 },
  "notes": ["你做的优化与安全调整，每条不超过 80 字"]
}
严格要求：
1. 根据 inventory 与原始部署原文选择最适合作为 Web 入口的单个服务；其余服务只能写进 notes，不能偷偷合并。
2. 保留原镜像与 tag，保留真实容器端口与关键环境变量；主机端口若冲突可改到 24000-56000。
3. 宿主挂载改为 EDock 相对目录名；绝对路径必须来自用户原始部署原文且不能是系统目录。
4. 密钥改为 "{RANDOM_PASSWORD}" 或 "{SECRET:name}"，时区用 "{TZ}"。
5. 禁止自行新增 privileged、devices、host 网络、SYS_ADMIN。原始部署原文已明确写出的 network_mode: host / --network host、devices、privileged: true 与 Docker socket 由服务端确定性保留：你不能改成 bridge、不能删除或新增设备与 privileged，也不能借它们扩大权限。
6. 多服务应用不要拒绝或输出错误标记。选择最适合作为主服务导入的服务生成模板，并在 notes 明确列出其余服务需要单独添加；如果识别到 EDock 内置多容器项目，在 notes 中写明内置 ID。
7. ports 必填（1-8 条）：host 网络应用同样必须给出真实监听端口（container 字段填应用实际监听端口），它只作 Web 入口与健康探针元数据，服务端不会为 host 网络生成端口映射。
8. volumes 每项必须是 {"path": "EDock 相对目录名", "mount": "容器内绝对路径", "mode": "rw 或 ro"}，不能使用其它字段名或省略字段。`;

/** 多服务 Compose 整栈导入：AI 只提供命名、简介与注意事项，结构由确定性转换保证。 */
const STACK_COPY_SYSTEM_PROMPT = `你是 Docker Compose 项目的命名与说明助手。用户粘贴了一个多服务 Compose，服务结构已由程序确定性转换，你不能改变结构。
只输出 JSON 对象：
{
  "name": "项目显示名（使用应用的正式名称，不超过 30 字）",
  "tagline": "一句话简介，不超过 40 字",
  "description": "项目说明：各服务分工与入口地址，不超过 200 字",
  "webService": "最适合作为 Web 入口的服务名（必须是列表中的服务）",
  "notes": ["安装注意事项，如必需的 API Key、初始化步骤，每条不超过 80 字"]
}
要求：
1. webService 必须是真正提供 Web/UI 的服务，绝不能选数据库、缓存、消息队列。
2. 密钥类环境变量（OPENAI_API_KEY 等）在 notes 里提醒用户安装后在详情页填写，不要编造值。
3. 输出的内容全部基于原始 Compose 信息，不要虚构功能。`;

const MANUAL_COMPLETE_SYSTEM_PROMPT = `你是 EDock 手动 JSON 模板的补全助手。用户粘贴了一个 EDock 应用模板 JSON，可能字段不全，也可能有轻微语法问题（尾逗号、注释、单引号）。
只输出 JSON 对象：
{
  "template": { 与 AppTemplate 字段相同 },
  "notes": ["补全说明，每条不超过 80 字"]
}
严格要求：
1. 用户已经写出的 image（含 tag/digest）、ports、volumes、env 的键值、networkMode、stack、devices、privileged、command、entrypoint 是显式意图，必须原样保留，不得修改、增删或「优化」。
2. 只补全用户没写的字段：id、name、category（填「自定义」）、icon、tagline、description、serviceType、probe、webPort、docs、notes、tags。
3. 新增的 volumes.path 只能是相对目录名；禁止绝对路径和 ..。
4. 密钥环境变量值写 "{RANDOM_PASSWORD}" 或 "{SECRET:name}"，时区写 "{TZ}"；不要编造真实密钥。
5. Web 应用 probe 用 http + 真实健康路径（不确定用 /，允许 200/301/302/401/403），纯 TCP 服务用 tcp。
6. 不要声称已实际运行或验证过。
7. notes 说明补了哪些字段。`;

const COMPOSE_SYNTAX_FIX_SYSTEM_PROMPT = `你是 YAML 语法修复助手。用户粘贴的 Docker Compose 因缩进、Tab、引号、尾逗号或换行等语法问题无法解析。
只输出修复后的完整 Compose YAML 原文，不要输出解释、不要 Markdown 代码块、不要改任何内容含义。
严格要求：
1. 只修语法：缩进统一为空格、补缺失引号、去掉非法尾逗号、修正断裂的换行。
2. 严禁改动：镜像名与 tag、端口号、挂载路径、环境变量名与值、服务名、depends_on、网络名、command。
3. 不要新增或删除任何服务、字段、注释之外的行；原注释尽量保留。
4. 输出必须是能被严格 YAML 解析器接受的合法文档。`;

const VALIDATION_EXPLAIN_SYSTEM_PROMPT = `你是 Docker 应用部署排障助手。一个应用模板在隔离环境里真实试跑失败了，你需要给用户一份能看懂的解释。
只输出 JSON 对象：
{
  "explanation": "用 2-4 句话说清失败原因和最可能的修复方向，不超过 300 字",
  "nextSteps": ["用户可以做的具体下一步，每条不超过 80 字，最多 3 条"]
}
严格要求：
1. 只依据给出的真实错误、探针结果和 AI 复核意见，不要编造未出现的信息。
2. 不要声称自己启动或访问过应用，也不要承诺修复后一定成功。
3. 明确区分「配置问题」「镜像/架构问题」「应用初始化问题」等类别。
4. 建议要具体可执行，例如检查某个环境变量、确认某端口、换某个镜像 tag。`;

export function completionUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (base.endsWith('/chat/completions')) return base;
  if (base.endsWith('/v1')) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

/** 兼容字符串、内容块数组以及少数兼容网关的文本字段。 */
export function extractContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') throw new Error('模型返回格式错误');
  const body = payload as {
    choices?: Array<{ message?: { content?: unknown }; text?: unknown }>;
    output_text?: unknown;
  };
  const choice = body.choices?.[0];
  const raw = choice?.message?.content;
  let content = '';
  if (typeof raw === 'string') content = raw;
  else if (Array.isArray(raw)) {
    content = raw.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part) return String((part as { text: unknown }).text ?? '');
      return '';
    }).join('');
  } else if (typeof choice?.text === 'string') content = choice.text;
  else if (typeof body.output_text === 'string') content = body.output_text;
  if (!content.trim()) throw new Error('模型没有返回内容');
  return content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
}

function normalizeAiOutput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const wrapped = raw as Record<string, unknown>;
  const source = (wrapped.template && typeof wrapped.template === 'object' && !Array.isArray(wrapped.template)
    ? wrapped.template
    : raw) as Record<string, unknown>;
  const next = { ...source };
  const image = String(next.image ?? '').trim();
  let id = String(next.id ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(id)) {
    const imageName = image.split('/').pop()?.split(':')[0] ?? 'custom-app';
    id = imageName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(id)) id = 'custom-app';
  }
  next.id = id;
  if (Array.isArray(next.ports)) {
    next.ports = next.ports.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const port = { ...(item as Record<string, unknown>) };
      if (typeof port.host === 'string') port.host = Number(port.host);
      if (typeof port.container === 'string') port.container = Number(port.container);
      return port;
    });
  }
  if (next.env && typeof next.env === 'object' && !Array.isArray(next.env)) {
    next.env = Object.fromEntries(Object.entries(next.env).map(([key, value]) => [key, String(value ?? '')]));
  }
  return next;
}

interface EvidencePort {
  published: number;
  target: number;
  protocol: 'tcp' | 'udp';
}

function parseEvidencePort(raw: string): EvidencePort | undefined {
  const match = raw.match(/^(?:(\d+):)?(\d+)\/(tcp|udp)$/i);
  if (!match) return undefined;
  const published = Number(match[1] ?? match[2]);
  const target = Number(match[2]);
  if (published < 1 || published > 65535 || target < 1 || target > 65535) return undefined;
  return { published, target, protocol: match[3].toLowerCase() as 'tcp' | 'udp' };
}

/** 把真实 Compose 清单转换为安全模板；AI 只能润色，不能推翻这些已解析的硬证据。 */
export function templateFromComposeInventory(
  inventory: ComposeInventory,
  options: { webPorts?: number[]; docs?: string; notes?: string[]; serviceName?: string; probePath?: string } = {},
): AppTemplate | undefined {
  const webPorts = options.webPorts ?? [];
  if (inventory.services.length > 1 && inventory.services.some((item) => item.networkMode === 'host')) {
    throw new AppError('多服务 Compose 含 host 网络，不能静默改成桥接项目；请拆分并逐个确认宿主端口与权限', 422, 'COMPOSE_IMPORT_HOST_STACK_UNSUPPORTED');
  }
  const evidencePorts = (item: ComposeServiceInventory): string[] => item.networkMode === 'host'
    ? [...new Set([...item.expose, ...item.ports])]
    : item.ports;
  const service = options.serviceName
    ? inventory.services.find((item) => item.name === options.serviceName) ?? inventory.services[0]
    : inventory.services.find((item) => evidencePorts(item).some((raw) => {
      const port = parseEvidencePort(raw);
      return port?.protocol === 'tcp' && webPorts.includes(port.target);
    })) ?? inventory.services.find((item) => evidencePorts(item).some((raw) => parseEvidencePort(raw))) ?? inventory.services[0];
  if (!service) return undefined;

  const hostNetwork = service.networkMode === 'host';
  const ports: AppTemplate['ports'] = [];
  const reserved = new Set<string>();
  const commonPorts = new Set([23100, 23000, 9000, 8080, 3000, 3001, 8000]);
  const rawPortEvidence = evidencePorts(service);
  // 官方 host Compose 常只写 network_mode（如 1Panel 用 env PORT=10086 声明端口）。
  // 监听端口按证据强度依次取：Compose 自带 env → 已知部署的官方拓扑 → 同一份公开资料中的访问地址。
  if (hostNetwork && !rawPortEvidence.length) {
    // 端口型 env：精确 PORT 类 key 优先，其次 *_LISTEN / *_PORT 等带语义前缀的 key
    // （如 TRACKFERRY_LISTEN=":18561"）。值可能是裸数字、":18561"、"0.0.0.0:18561" 或 "*"。
    const envKeys = Object.keys(service.envPairs ?? {});
    const envPortKey = envKeys.find((key) => /^(PORT|WEB_PORT|HTTP_PORT|PANEL_PORT|SERVER_PORT|LISTEN_PORT)$/i.test(key))
      ?? envKeys.find((key) => /(?:PORT|LISTEN|HTTP|WEB|PANEL|SERVER|ADDR|ADDRESS|BIND)$/i.test(key));
    const rawPortValue = envPortKey ? String(service.envPairs[envPortKey] ?? '') : '';
    const portMatch = rawPortValue.match(/(\d{2,5})(?!\d)/);
    const envPort = portMatch ? Number(portMatch[1]) : NaN;
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
      rawPortEvidence.push(`${envPort}/tcp`);
    } else {
      const known = knownDeployFor(service.image);
      if (known?.official?.networkMode === 'host') rawPortEvidence.push(`${known.official.webPort}/tcp`);
      else if (known) rawPortEvidence.push(`${known.webPort}/tcp`);
      else rawPortEvidence.push(...webPorts.slice(0, 8).map((port) => `${port}/tcp`));
    }
  }
  for (const raw of rawPortEvidence) {
    const parsed = parseEvidencePort(raw);
    if (!parsed) continue;
    let host = hostNetwork ? parsed.target : parsed.published;
    if (!hostNetwork && (host < 1024 || commonPorts.has(host))) host = 24000 + ports.length;
    while (reserved.has(`${host}/${parsed.protocol}`)) {
      if (hostNetwork) break;
      host = host >= 56000 ? 24000 : host + 1;
    }
    if (reserved.has(`${host}/${parsed.protocol}`)) continue;
    reserved.add(`${host}/${parsed.protocol}`);
    ports.push({
      host,
      container: parsed.target,
      protocol: parsed.protocol,
      label: webPorts.includes(parsed.target) && parsed.protocol === 'tcp' ? 'Web 面板' : `${parsed.protocol.toUpperCase()} ${parsed.target}`,
    });
    if (ports.length >= 8) break;
  }
  const web = ports.find((port) => port.protocol === 'tcp' && webPorts.includes(port.container))
    ?? ports.find((port) => port.protocol === 'tcp');
  if (!web) return undefined;
  if (hostNetwork) web.label = 'Web 面板';

  const notes: string[] = [];
  let needsDockerSocket = false;
  const volumes = service.volumes.slice(0, 12).flatMap((raw, index) => {
    const match = raw.match(/^(.*):(\/[A-Za-z0-9._/-]+)(?::([^:]+))?$/);
    if (!match) return [];
    const source = match[1].trim().replace(/^\.\//, '').replace(/\\/g, '/');
    const target = match[2];
    // Docker socket 是明确的特殊挂载：必须登记为 dockerSocket 能力，绝不能伪造成本地目录，
    // 否则应用页面能打开但无法管理容器（dockhand/1panel 等工具的典型故障）。
    if (target === '/var/run/docker.sock' || source === '/var/run/docker.sock') {
      needsDockerSocket = true;
      return [];
    }
    let safeSource = source;
    if (source.startsWith('/')) {
      // 其它宿主绝对路径不在自定义模板安全边界内：保留为数据目录，并明确警告语义差异。
      safeSource = `data-${index + 1}`;
      notes.push(`原始 Compose 使用宿主绝对路径 ${source}，EDock 已改为专属相对目录；依赖该宿主路径的功能可能需要手工调整。`);
    } else if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(source) || source.split('/').includes('..')) {
      safeSource = `data-${index + 1}`;
    }
    return [{ path: safeSource, mount: target, mode: match[3] === 'ro' ? 'ro' as const : 'rw' as const }];
  });
  if (needsDockerSocket) notes.push('官方 Compose 要求挂载 Docker socket；EDock 已按内置 Portainer 同等安全方式放行（仅挂载 socket，容器仍为 CapDrop ALL）。该能力可管理本机容器，请仅在你信任此应用时使用。');
  const env = Object.fromEntries(service.envKeys.slice(0, 24).map((key) => {
    const normalized = key.trim().toUpperCase();
    const value = normalized === 'TZ' ? '{TZ}' : /^(PASSWORD|TOKEN|SECRET|KEY|ADMIN)/i.test(normalized) ? '{RANDOM_PASSWORD}' : '';
    return [normalized, value];
  }));
  const imageBase = service.image.split('/').pop()?.split(':')[0] ?? '';
  const rawId = (service.name || imageBase || 'custom-app')
    .toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const id = rawId.length >= 2 ? rawId : `${rawId || 'custom'}-app`;
  return sanitizeTemplate({
    id,
    name: service.name,
    category: '自定义',
    // 用镜像名末段而非服务 id（app/main/web），更容易命中 homarr 原生图标。
    icon: (imageBase || id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    tagline: '根据公开 Compose 转换的部署方案',
    description: '镜像、端口、协议与挂载来自实际 Compose 清单；入库前仍需通过 EDock 的真实隔离验证。',
    image: service.image,
    imagePinned: true,
    ports,
    webPort: web.container,
    serviceType: 'web',
    probe: { type: 'http', port: web.container, path: options.probePath ?? '/', timeoutSeconds: 120, expectedStatus: [200, 301, 302, 401, 403] },
    ...(needsDockerSocket ? { dockerSocket: true } : {}),
    ...(hostNetwork ? { networkMode: 'host' as const } : {}),
    ...(service.devices.length ? { devices: service.devices } : {}),
    ...(service.privileged === true ? { privileged: true as const } : {}),
    // Compose 原文 cap_add 是确定性证据：按白名单过滤后写入模板，避免验证容器 CapDrop ALL 下缺 setuid 所需能力。
    ...(service.caps?.length ? { caps: service.caps } : {}),
    volumes,
    env,
    docs: options.docs ?? '#',
    notes: [...inventory.warnings, ...notes, ...(options.notes ?? [])].join('；').slice(0, 600),
  }, 'ai', {
    allowDockerSocket: needsDockerSocket,
    allowHostNetwork: hostNetwork,
    allowDevices: service.devices.length > 0,
    allowPrivileged: service.privileged === true,
  });
}

/** 服务名/镜像名转 slug；与 sanitizeTemplate 的 id 规则一致。 */
function slugify(value: string): string {
  const raw = value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return /^[a-z0-9][a-z0-9-]{1,47}$/.test(raw) ? raw : 'custom-app';
}

/**
 * 用户显式给出的镜像版本（含 tag 或 digest）是硬约束。
 * 已知部署校准只能修正端口/挂载等事实，不能偷偷换成另一版本。
 * 带命名空间的引用（owner/name）即使没有 tag，也是对仓库本身的显式选择：
 * 基础仓库名必须保留，版本按惯例取 latest，同样不得被内置模板顶替。
 */
export function requestedImage(query: string): {
  base: string;
  tag: string;
  digest?: string;
  explicit: boolean;
  namespaced: boolean;
  full: string;
} | null {
  const raw = query.trim();
  if (!raw) return null;
  const parsed = splitImageTag(raw);
  const base = parsed.base.toLowerCase();
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(base)) return null;
  const explicit = raw.lastIndexOf(':') > raw.lastIndexOf('/') || raw.includes('@');
  return {
    base,
    tag: parsed.tag,
    ...(parsed.digest ? { digest: parsed.digest } : {}),
    explicit,
    namespaced: base.includes('/'),
    full: parsed.digest ? `${parsed.base}@${parsed.digest}` : `${parsed.base}:${parsed.tag}`,
  };
}

/**
 * 把候选镜像恢复成用户指定的引用：
 * - 显式 tag/digest：锁定该版本（仓库一致时生效）；
 * - 带命名空间但未指定 tag：仓库是用户选的，锁定候选解析出的版本（来自官方证据或兜底 latest），
 *   不擅自改写版本——官方 tag（如 beta/stable）必须原样保留。
 * 不带命名空间的单词查询（如 portainer）不算仓库选择，不在此处理。
 */
export function honorRequestedImage<T extends { image: string; notes?: string; imagePinned?: boolean }>(template: T, query: string): T {
  const wanted = requestedImage(query);
  if (!wanted) return template;
  if (!wanted.explicit && !wanted.namespaced) return template;
  const current = splitImageTag(template.image);
  if (current.base.toLowerCase() !== wanted.base) return template;
  if (!wanted.explicit) {
    if (!wanted.digest && current.digest) return template;
    const lockNote = `已锁定你指定的镜像仓库 ${template.image}（版本来自官方资料或 latest 兜底），自动修复不得更换仓库或版本；真实验证失败将如实报告。`;
    return {
      ...template,
      imagePinned: true,
      ...(template.notes?.includes(lockNote) ? {} : { notes: [template.notes, lockNote].filter(Boolean).join('；').slice(0, 600) }),
    };
  }
  const currentVersion = current.digest ? `sha256:${current.digest}` : current.tag;
  const wantedVersion = wanted.digest ? `sha256:${wanted.digest}` : wanted.tag;
  const lockNote = `已锁定你指定的镜像版本 ${wanted.full}，自动修复不得更改；真实验证失败将如实报告。`;
  const lock = { imagePinned: true as const, ...(template.notes?.includes(lockNote) ? {} : { notes: [template.notes, lockNote].filter(Boolean).join('；').slice(0, 600) }) };
  if (currentVersion === wantedVersion) return { ...template, ...lock };
  return { ...template, image: wanted.full, ...lock, notes: lock.notes ?? template.notes };
}

/**
 * 内置模板何时可以顶替用户查询生成的候选：
 * 用户显式指定了别的仓库或版本时不行；带命名空间的查询只有同仓库的内置模板才能顶替。
 */
export function builtinSubstitutionAllowed(builtin: { image: string }, wanted: ReturnType<typeof requestedImage>): boolean {
  if (!wanted) return true;
  const ref = splitImageTag(builtin.image);
  if (wanted.explicit) {
    if (ref.tag !== wanted.tag) return false;
    return !wanted.digest || ref.digest === wanted.digest;
  }
  // 带命名空间的查询是用户对仓库本身的显式选择：只有同仓库的内置模板才能顶替。
  if (wanted.namespaced) return ref.base.toLowerCase() === wanted.base;
  return true;
}

/**
 * 多服务 Compose → 整体多容器项目模板（stack）。
 * 全确定性转换：镜像/端口/挂载/依赖全部来自原始 Compose，AI 只能润色文案与建议 Web 入口，
 * 不能增删服务或改端口。密钥与 ${VAR} 引用转占位符，Docker socket 挂载丢弃并注明。
 */
export function stackFromComposeInventory(
  inventory: ComposeInventory,
  options: { webPorts?: number[]; docs?: string; extraNotes?: string[]; webService?: string } = {},
): AppTemplate {
  const webPorts = [...new Set(options.webPorts ?? [])];
  if (inventory.services.some((service) => service.networkMode === 'host')) {
    throw new AppError('多服务 Compose 含 host 网络，不能自动转换为共享桥接网络；请拆分并逐个确认', 422, 'COMPOSE_IMPORT_HOST_STACK_UNSUPPORTED');
  }
  const tcpServices = inventory.services.filter((service) =>
    service.ports.some((raw) => parseEvidencePort(raw)?.protocol === 'tcp'));
  if (!inventory.services.length) throw new AppError('Compose 中没有任何服务', 422, 'COMPOSE_IMPORT_INVALID');
  if (!tcpServices.length) {
    throw new AppError('所有服务都没有映射 TCP 端口，无法确定 Web 入口；纯后台项目请单独评估后再手动添加', 422, 'COMPOSE_IMPORT_NO_WEB');
  }
  // Web 入口：用户/AI 建议 → 官方示例端口命中 → 第一个有 TCP 端口的服务。
  const suggested = options.webService
    ? tcpServices.find((service) => service.name === options.webService)
    : undefined;
  const web = suggested
    ?? tcpServices.find((service) => service.ports.some((raw) => {
      const parsed = parseEvidencePort(raw);
      return parsed?.protocol === 'tcp' && webPorts.includes(parsed.target);
    }))
    ?? tcpServices[0];

  // 全项目共享的端口占用表：跨服务冲突、<1024 与常见占用端口自动重排。
  const reserved = new Set<string>();
  const commonPorts = new Set([23100, 23000, 9000, 8080, 3000, 3001, 8000]);
  const usedPaths = new Set<string>();
  const volumeNotes: string[] = [];
  const mapPorts = (service: ComposeServiceInventory): ComposeService['ports'] => {
    const ports: ComposeService['ports'] = [];
    for (const raw of service.ports) {
      const parsed = parseEvidencePort(raw);
      if (!parsed) continue;
      let host = parsed.published;
      if (host < 1024 || commonPorts.has(host)) host = 24000 + ports.length;
      while (reserved.has(`${host}/${parsed.protocol}`)) host = host >= 56000 ? 24000 : host + 1;
      reserved.add(`${host}/${parsed.protocol}`);
      ports.push({
        host,
        container: parsed.target,
        protocol: parsed.protocol,
        label: webPorts.includes(parsed.target) && parsed.protocol === 'tcp'
          ? 'Web 面板'
          : `${parsed.protocol.toUpperCase()} ${parsed.target}`,
      });
      if (ports.length >= 8) break;
    }
    return ports;
  };
  const mapVolumes = (service: ComposeServiceInventory): ComposeService['volumes'] => {
    const result: ComposeService['volumes'] = [];
    service.volumes.forEach((raw, index) => {
      const match = raw.match(/^(.*):(\/[A-Za-z0-9._/-]+)(?::([^:]+))?$/);
      if (!match) return;
      const source = match[1].trim().replace(/^\.\//, '').replace(/\\/g, '/');
      const target = match[2];
      if (target === '/var/run/docker.sock' || source === '/var/run/docker.sock') {
        volumeNotes.push(`服务 ${service.name} 的 Docker socket 挂载已丢弃；多容器项目暂不提供该能力。`);
        return;
      }
      let safeSource = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(source) && !source.split('/').includes('..') && !source.startsWith('/')
        ? source
        : `data-${index + 1}`;
      if (source.startsWith('/')) {
        volumeNotes.push(`服务 ${service.name} 使用宿主绝对路径 ${source}，已改为专属相对目录。`);
      }
      if (usedPaths.has(safeSource)) safeSource = `${slugify(service.name)}-${safeSource}`.slice(0, 100);
      usedPaths.add(safeSource);
      result.push({
        path: /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(safeSource) ? safeSource : `data-${index + 1}`,
        mount: target,
        mode: match[3] === 'ro' ? 'ro' as const : 'rw' as const,
      });
    });
    return result.slice(0, 12);
  };
  const mapEnv = (service: ComposeServiceInventory): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const [rawKey, rawValue] of Object.entries(service.envPairs)) {
      const key = rawKey.trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || Object.keys(result).length >= 24) continue;
      const value = rawValue.trim();
      result[key] = key === 'TZ'
        ? '{TZ}'
        : /(PASSWORD|TOKEN|SECRET)|^(KEY|ADMIN)|KEY$/i.test(key) || /^\$\{[A-Za-z0-9_]+\}$/.test(value)
          ? '{RANDOM_PASSWORD}'
          : value.slice(0, 500);
    }
    return result;
  };

  const idByName = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const service of inventory.services) {
    let id = slugify(service.name);
    for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${slugify(service.name)}-${suffix}`.slice(0, 48);
    usedIds.add(id);
    idByName.set(service.name, id);
  }
  const stackId = slugify(web.name === web.image ? `${web.name}-stack` : web.name);
  const network = `edock-${stackId.slice(0, 40)}`;
  const services: ComposeService[] = inventory.services.map((service) => ({
    id: idByName.get(service.name)!,
    name: service.name,
    image: service.image,
    ports: mapPorts(service),
    volumes: mapVolumes(service),
    env: mapEnv(service),
    ...(service.caps?.length ? { caps: service.caps } : {}),
    ...(service.command ? { command: service.command } : {}),
    ...(service.dependsOn.length
      ? { dependsOn: service.dependsOn.map((name) => idByName.get(name)).filter((id): id is string => Boolean(id)) }
      : {}),
  }));
  const webId = idByName.get(web.name)!;
  const webPortsMapped = services.find((svc) => svc.id === webId)!.ports;
  const webTcp = webPortsMapped.find((port) => port.protocol === 'tcp' && webPorts.includes(port.container))
    ?? webPortsMapped.find((port) => port.protocol === 'tcp');
  if (!webTcp) throw new AppError(`Web 入口服务 ${web.name} 没有 TCP 端口映射`, 422, 'COMPOSE_IMPORT_NO_WEB');
  webTcp.label = 'Web 面板';
  const webSvc = services.find((svc) => svc.id === webId)!;
  const imageBase = web.image.split('/').pop()?.split(':')[0] ?? stackId;
  return sanitizeTemplate({
    id: stackId,
    name: web.name,
    category: '自定义',
    icon: imageBase.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    tagline: `根据 Compose 整体转换的 ${services.length} 容器项目`,
    description: `整份 Compose 作为一个多容器项目导入：${services.map((svc) => svc.name).join('、')} 共享内部网络，一次安装全部创建。镜像、端口与挂载来自原始 Compose。`,
    image: web.image,
    ports: webPortsMapped,
    webPort: webTcp.container,
    serviceType: 'web',
    probe: { type: 'http', port: webTcp.container, path: '/', timeoutSeconds: 120, expectedStatus: [200, 301, 302, 401, 403] },
    volumes: webSvc.volumes,
    env: webSvc.env,
    stack: { network, webService: webId, services },
    docs: options.docs ?? '#',
    notes: [...inventory.warnings, ...volumeNotes, ...(options.extraNotes ?? [])].join('；').slice(0, 600),
  }, 'ai');
}

function applyDeploymentEvidence(
  raw: unknown,
  evidence: AppTemplate | undefined,
  preservePortSubset = false,
  webOnly = false,
): { value: unknown; corrected: boolean } {
  const normalized = normalizeAiOutput(raw);
  // AI 候选不允许自带多容器结构；stack 只能由确定性转换代码生成。
  if (normalized && typeof normalized === 'object' && !Array.isArray(normalized)) {
    delete (normalized as Record<string, unknown>).stack;
    delete (normalized as Record<string, unknown>).command;
    delete (normalized as Record<string, unknown>).entrypoint;
  }
  if (!evidence || !normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    return { value: normalized, corrected: false };
  }
  const next = { ...(normalized as Record<string, unknown>) };
  // 用镜像 base 比较（忽略 registry 镜像加速前缀与 tag 差异），否则模型写 fnsys/dockhand
  // 而证据是加速域名/fnsys/dockhand:latest 时校准整段被跳过，端口/探针全靠模型猜。
  const candidateBase = splitImageTag(String(next.image ?? '').trim()).base.toLowerCase();
  const evidenceBase = splitImageTag(evidence.image).base.toLowerCase();
  const sameImage = candidateBase === evidenceBase
    || candidateBase.split('/').pop() === evidenceBase.split('/').pop();
  if (!sameImage) {
    return { value: next, corrected: false };
  }
  let ports = evidence.ports;
  const requestedPorts = Array.isArray(next.ports) ? next.ports : [];
  // 候选可以表达“完整 / 精简”部署：只允许选择官方证据中的端口子集，不能编造端口或协议。
  // 粘贴 Compose 不走这个分支，必须逐项保留原始端口。
  const webContainer = evidence.webPort ?? evidence.probe?.port;
  const webPort = evidence.ports.find((port) => port.container === webContainer && (port.protocol ?? 'tcp') === 'tcp');
  if (webOnly && webPort) {
    ports = [webPort];
  } else if (preservePortSubset && requestedPorts.length) {
    const selected = evidence.ports.filter((port) => requestedPorts.some((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const requested = item as Record<string, unknown>;
      const protocol = String(requested.protocol ?? 'tcp').toLowerCase();
      return Number(requested.container) === port.container && protocol === (port.protocol ?? 'tcp');
    }));
    if (selected.length) {
      const web = evidence.ports.find((port) => port.container === webContainer && (port.protocol ?? 'tcp') === 'tcp');
      if (web && !selected.includes(web)) selected.unshift(web);
      ports = selected;
    }
  }
  const corrected = JSON.stringify({
    image: next.image, imagePinned: next.imagePinned, networkMode: next.networkMode,
    ports: next.ports, probe: next.probe, serviceType: next.serviceType, webPort: next.webPort,
  }) !== JSON.stringify({
    image: evidence.image, imagePinned: evidence.imagePinned, networkMode: evidence.networkMode,
    ports, probe: evidence.probe, serviceType: evidence.serviceType, webPort: evidence.webPort,
  });
  next.image = evidence.image;
  if (evidence.imagePinned) next.imagePinned = true;
  if (evidence.networkMode === 'host') next.networkMode = 'host';
  next.ports = ports;
  next.probe = evidence.probe;
  next.serviceType = evidence.serviceType;
  next.webPort = evidence.webPort;
  // 有官方证据时卷以证据为准：AI 常编造路径或把 docker.sock 误挂成目录。
  if (evidence.volumes.length) next.volumes = evidence.volumes;
  if (evidence.dockerSocket) next.dockerSocket = true;
  if (corrected && evidence.notes) next.notes = evidence.notes;
  return { value: next, corrected };
}

export function parseTemplate(content: string): AppTemplate {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new AppError('模型未返回 JSON 对象，请重试', 502, 'AI_JSON_INVALID');
  let raw: unknown;
  try {
    raw = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new AppError('AI 返回的 JSON 不完整，请重试或缩短应用描述', 502, 'AI_JSON_INVALID');
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)
    && (raw as Record<string, unknown>).error === 'MULTI_CONTAINER_NOT_SUPPORTED') {
    throw new AppError('该应用需要多个容器协作，不能作为单容器模板生成。请在 EDock「多容器项目」查看官方部署入口。', 422, 'APP_REQUIRES_STACK');
  }
  try {
    return sanitizeTemplate(normalizeAiOutput(raw), 'ai');
  } catch (error) {
    if (error instanceof Error && 'issues' in error) {
      throw new AppError('AI 生成的模板字段不完整，请补充镜像名和端口后重试', 422, 'AI_TEMPLATE_INVALID');
    }
    throw error;
  }
}

async function fetchAi(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await outboundFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AppError('AI 接口响应超时，请检查网络、模型名称或稍后重试', 504, 'AI_TIMEOUT');
    }
    const detail = error instanceof Error ? error.message.slice(0, 120) : '未知网络错误';
    throw new AppError(`无法连接 AI 接口：${detail}`, 502, 'AI_UNREACHABLE');
  }
}

function authHeaders(settings: Settings): Record<string, string> {
  return settings.ai.apiKey ? { Authorization: `Bearer ${settings.ai.apiKey}` } : {};
}

async function callChat(
  settings: Settings,
  prompt: string,
  responseFormat: boolean,
  systemPrompt = SYSTEM_PROMPT,
  timeoutMs = 90_000,
): Promise<Response> {
  const url = completionUrl(settings.ai.baseUrl);
  if (!/^https?:\/\//i.test(url)) throw new AppError('请先在设置中配置 AI 接口地址', 400, 'AI_NOT_CONFIGURED');
  return fetchAi(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(settings),
    },
    body: JSON.stringify({
      model: settings.ai.model,
      messages: [
        { role: 'system', content: systemPrompt },
        // 直接生成接口已在路由限制为 4000 字；检索资料和 Compose 转换需要保留完整上下文。
        // 这里只设最终安全上限，不能把数 KB 的 Compose 截成无效 YAML/JSON。
        { role: 'user', content: prompt.slice(0, 32_000) },
      ],
      temperature: 0.2,
      stream: false,
      ...(responseFormat ? { response_format: { type: 'json_object' } } : {}),
    }),
  }, timeoutMs);
}

function assertConfigured(settings: Settings): void {
  if (!settings.ai.baseUrl || !settings.ai.model) {
    throw new AppError('请先在设置中填写兼容 OpenAI 的接口地址和模型名；本地免密接口可留空 API Key', 400, 'AI_NOT_CONFIGURED');
  }
}

/** 通过 OpenAI 兼容接口生成应用模板，返回值只做预览，用户确认后才写入目录。 */
export async function generateAppTemplate(prompt: string, settings: Settings): Promise<AppTemplate> {
  assertConfigured(settings);
  let response = await callChat(settings, prompt, true);
  if (!response.ok && [400, 422, 501].includes(response.status)) {
    // 部分兼容接口不支持 response_format，降级重试一次。
    response = await callChat(settings, prompt, false);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240);
    throw new AppError(`AI 接口返回 ${response.status}${detail ? `：${detail}` : ''}`, 502, 'AI_REQUEST_FAILED');
  }
  try {
    return honorRequestedImage(parseTemplate(extractContent(await response.json())), prompt);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(`解析 AI 结果失败：${error instanceof Error ? error.message.slice(0, 160) : '未知错误'}`, 502, 'AI_PARSE_FAILED');
  }
}

function parseJsonPayload(content: string): unknown {
  const start = Math.min(
    ...[content.indexOf('{'), content.indexOf('[')].filter((index) => index >= 0),
  );
  const end = Math.max(content.lastIndexOf('}'), content.lastIndexOf(']'));
  if (!Number.isFinite(start) || end <= start) throw new AppError('模型未返回 JSON，请重试', 502, 'AI_JSON_INVALID');
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new AppError('AI 返回的 JSON 不完整，请重试或缩短描述', 502, 'AI_JSON_INVALID');
  }
}

async function callChatJson(
  settings: Settings,
  system: string,
  prompt: string,
  timeoutMs: number,
  jsonObject = true,
): Promise<unknown> {
  assertConfigured(settings);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 候选接口要求数组；不要向模型声明 json_object，否则部分网关会强制包一层对象。
    let response = await callChat(settings, prompt, jsonObject, system, timeoutMs);
    if (!response.ok && jsonObject && [400, 422, 501].includes(response.status)) {
      response = await callChat(settings, prompt, false, system, timeoutMs);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 240);
      throw new AppError(`AI 接口返回 ${response.status}${detail ? `：${detail}` : ''}`, 502, 'AI_REQUEST_FAILED');
    }
    try {
      return parseJsonPayload(extractContent(await response.json()));
    } catch (error) {
      // 兼容网关偶发截断或夹带说明时重试一次；HTTP、鉴权和字段校验错误不盲目重试。
      if (attempt === 0 && error instanceof AppError && error.code === 'AI_JSON_INVALID') {
        log('warn', 'AI returned incomplete JSON; retrying once', { code: error.code });
        continue;
      }
      throw error;
    }
  }
  throw new AppError('AI 返回的 JSON 不完整，请重试或缩短描述', 502, 'AI_JSON_INVALID');
}

function builtinByQuery(query: string): AppTemplate | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return APP_CATALOG.find((app) => {
    const keys = [app.id, app.name, ...(app.tags ?? [])].map((item) => item.toLowerCase());
    return keys.some((key) => key.length >= 4 && (needle === key || needle.includes(key)));
  });
}

/** 用官方部署硬事实校准候选模板，避免低质公开文章把端口/镜像/挂载写错。 */
function applyKnownDeploy(template: AppTemplate, known: KnownDeploy): AppTemplate {
  const identity = {
    name: known.name,
    icon: known.icon,
    ...(known.tagline ? { tagline: known.tagline } : {}),
    ...(known.description ? { description: known.description } : {}),
    docs: known.docs,
  };
  // 内置已知方案是默认建议，不是覆盖用户显式部署事实的权限。
  // 官方 host Compose 已确定网络、端口、挂载与探针时，只补充名称和文档等展示信息。
  if (template.networkMode === 'host') {
    return {
      ...template,
      ...identity,
      notes: [template.notes, '已保留原始 Compose 的 host 网络与镜像版本；内置默认部署方案未覆盖这些显式事实。']
        .filter(Boolean).join('；').slice(0, 600),
    };
  }
  const hostPort = known.hostPort;
  const ports = [{ host: hostPort, container: known.webPort, protocol: 'tcp' as const, label: 'Web 面板' }];
  const image = template.imagePinned ? template.image : known.image;
  const notes = (template.imagePinned
    ? [template.notes, `已按已知部署事实校准 Web 端口 ${known.webPort}${known.dockerSocket ? '与受控 Docker socket 能力' : ''}；镜像保持 ${template.image}。`]
    : [known.notes ?? [template.notes, `已按官方部署校准：镜像 ${known.image}，Web 端口 ${known.webPort}${known.dockerSocket ? '，已放行 Docker socket（仅挂载 socket，容器 CapDrop ALL）' : ''}。`].filter(Boolean).join('；')]
  ).filter(Boolean).join('；').slice(0, 600);
  return {
    ...template,
    ...identity,
    image,
    ports,
    webPort: known.webPort,
    serviceType: 'web',
    probe: { type: 'http', port: known.webPort, path: known.probePath, timeoutSeconds: 120, expectedStatus: [200, 301, 302, 401, 403] },
    volumes: known.volumes,
    ...(known.dockerSocket ? { dockerSocket: true as const } : {}),
    ...(known.env ? { env: { ...template.env, ...known.env } } : {}),
    notes,
  };
}

/**
 * 用户显式指定与已验证默认方案不同的 tag 时，应用 known-deploy 记录的官方部署拓扑（如 host 网络）。
 * 该拓扑来自官方安装方式，属确定性事实——即使外网检索不可得也必须保留，不能回退成 bridge 端口映射。
 * 默认 tag（未显式指定或与 known.image 同版本）仍走已验证方案，不受影响。
 */
function applyOfficialTopology(template: AppTemplate, known: KnownDeploy, wanted: ReturnType<typeof requestedImage>): AppTemplate {
  const official = known.official;
  if (!official || official.networkMode !== 'host' || !wanted?.explicit) return template;
  const current = splitImageTag(template.image);
  const knownImage = splitImageTag(known.image);
  if (current.base.toLowerCase() !== knownImage.base.toLowerCase()) return template;
  const currentVersion = current.digest ? `sha256:${current.digest}` : current.tag;
  const knownVersion = knownImage.digest ? `sha256:${knownImage.digest}` : knownImage.tag;
  if (currentVersion === knownVersion) return template;
  return {
    ...template,
    networkMode: 'host',
    ports: [{ host: official.webPort, container: official.webPort, protocol: 'tcp' as const, label: 'Web 面板' }],
    webPort: official.webPort,
    serviceType: 'web',
    probe: {
      type: 'http',
      port: official.webPort,
      path: official.probePath ?? known.probePath,
      timeoutSeconds: 120,
      expectedStatus: [200, 301, 302, 401, 403],
    },
    ...(official.dockerSocket || known.dockerSocket ? { dockerSocket: true as const } : {}),
    notes: [
      template.notes,
      `已按官方部署方式保留 host 网络：直接监听宿主 ${official.webPort} 端口，不生成端口映射；镜像保持你指定的版本。`,
    ].filter(Boolean).join('；').slice(0, 600),
  };
}

/** 关键词/镜像名 → 真实公开资料检索 → 多个候选模板，用户选择后才进入验证。 */
export async function generateAppCandidates(prompt: string, settings: Settings): Promise<AiTemplateCandidate[]> {
  const wanted = requestedImage(prompt);
  // 官方不支持单容器部署的应用：诚实拒绝并给出正确安装途径，不伪造会功能残缺的模板。
  const unsupported = unsupportedDeployFor(prompt);
  if (unsupported) {
    throw new AppError(`${unsupported.reason} ${unsupported.suggestion}`, 422, 'APP_NOT_SINGLE_CONTAINER');
  }
  // 公开资料检索与拉镜像共用同一批加速器端点：hub.docker.com 网页 API 被阻断时走加速器 registry API 兜底。
  const mirror = settings.mirror === 'custom' ? settings.customMirror : settings.mirror;
  const research = await researchDeployment(prompt, mirror);
  const fallback = builtinByQuery(prompt);
  // 官方部署硬事实：优先按查询镜像匹配，其次按项目名匹配。
  const known = knownDeployFor(prompt) ?? knownDeployByName(research.kind === 'image' ? splitImageTag(prompt).base.split('/').pop() ?? prompt : prompt);
  const privilegeNote = research.sources.some((source) => /FUSE|privileged|\/dev\/fuse/i.test(source.excerpt))
    ? '官方资料包含 FUSE、privileged 或设备权限要求；EDock 不会静默开放这些高风险能力，未开放时挂载相关功能不可用。'
    : '';
  let evidence: AppTemplate | undefined;
  for (const snippet of research.composeSnippets) {
    try {
      const snippetInventory = buildComposeInventory(snippet);
      // 官方 Compose 是多服务强依赖组合（如 open_notebook + 数据库）时，整体转成
      // 多容器项目候选；拆成单容器装不起来，只会误导用户。
      evidence = snippetInventory.services.length > 1
        ? stackFromComposeInventory(snippetInventory, {
          webPorts: research.webPorts,
          docs: research.sources.find((source) => source.title.startsWith('GitHub'))?.url,
        })
        : templateFromComposeInventory(buildComposeInventory(snippet), {
          webPorts: research.webPorts,
          docs: research.sources.find((source) => source.title.startsWith('GitHub'))?.url,
          notes: privilegeNote ? [privilegeNote] : [],
        });
    } catch {
      continue;
    }
    if (evidence) break;
  }

  let payload: unknown = [];
  let aiFailure = '';
  try {
    payload = await callChatJson(settings, CANDIDATE_SYSTEM_PROMPT, JSON.stringify({
      query: prompt,
      kind: research.kind,
      research: research.summary,
      sources: research.sources.map((source) => ({ title: source.title, url: source.url, excerpt: source.excerpt })),
    }), 75_000, false);
  } catch (error) {
    // 官方 Compose 证据或已知应用硬事实都能独立产出候选；只有两者皆无时才让 AI 故障中断整个请求。
    if (!evidence && !known) throw error;
    aiFailure = error instanceof Error ? error.message : String(error);
    log('warn', 'AI candidate generation unavailable; using official Compose evidence', { error: aiFailure.slice(0, 300) });
  }
  const wrapped = !Array.isArray(payload) && payload && typeof payload === 'object'
    ? payload as Record<string, unknown>
    : undefined;
  const nested = wrapped?.candidates ?? wrapped?.options ?? wrapped?.items;
  const entries = Array.isArray(payload) ? payload : Array.isArray(nested) ? nested : [payload];
  const candidates: AiTemplateCandidate[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (raw.error === 'MULTI_CONTAINER_NOT_SUPPORTED') break;
    const builtinId = typeof raw.builtinAppId === 'string' ? raw.builtinAppId.trim().toLowerCase() : '';
    const builtinMatch = builtinId ? APP_CATALOG.find((app) => app.id === builtinId) : undefined;
    // 用户显式指定 tag 或带命名空间的仓库时，内置版本不能顶替；否则静默变成另一个镜像。
    const builtin = builtinMatch && builtinSubstitutionAllowed(builtinMatch, wanted)
      ? builtinMatch
      : undefined;
    const rawTemplate = raw.template && typeof raw.template === 'object' && !Array.isArray(raw.template)
      ? raw.template as Record<string, unknown>
      : {};
    const candidateText = [raw.id, raw.summary, rawTemplate.name, rawTemplate.tagline, rawTemplate.description]
      .map((value) => String(value ?? '')).join(' ');
    // AI 偶尔回空 probe.path（tcp 探针本不需要路径）；补默认值，避免整个候选被 schema 拒绝。
    if (rawTemplate.probe && typeof rawTemplate.probe === 'object') {
      const probe = rawTemplate.probe as Record<string, unknown>;
      if (probe.path === '' || probe.path == null) probe.path = '/';
    }
    const minimalCandidate = /精简|轻量|仅\s*web|web[-_\s]?min/i.test(candidateText);
    const webOnlyCandidate = /仅\s*web|不(?:映射|开放)[^；。]*(?:magnet|\d{2,5})/i.test(candidateText);
    const adjusted = applyDeploymentEvidence(raw.template, evidence, minimalCandidate, webOnlyCandidate);
    let template: AppTemplate;
    try {
      template = builtin ?? sanitizeTemplate(adjusted.value, 'ai', {
        allowDockerSocket: Boolean(known && adjusted.value && typeof adjusted.value === 'object' && (adjusted.value as Record<string, unknown>).dockerSocket)
          || evidence?.dockerSocket === true,
        allowHostNetwork: evidence?.networkMode === 'host'
          && Boolean(adjusted.value && typeof adjusted.value === 'object' && (adjusted.value as Record<string, unknown>).networkMode === 'host'),
      });
    } catch (error) {
      // 不记录 API Key；只保留候选字段与校验错误，便于修复真实模型兼容问题。
      log('warn', 'AI candidate rejected', {
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
        candidate: JSON.stringify(raw).slice(0, 2000),
      });
      continue;
    }
    // 先建立显式版本锁，再进入已知部署校准；否则校准说明会留下旧版本文案。
    template = honorRequestedImage(template, prompt);
    // 官方硬事实可校准默认方案的端口/挂载，但不能推翻已锁定的镜像或 host 证据。
    if (known && !builtin) {
      const candidateBase = splitImageTag(template.image).base.toLowerCase().split('/').pop();
      const knownBase = splitImageTag(known.image).base.toLowerCase().split('/').pop();
      const identity = `${template.id} ${template.name} ${template.image}`.toLowerCase();
      if (candidateBase === knownBase || identity.includes(knownBase ?? '') || identity.includes(prompt.toLowerCase())) {
        template = sanitizeTemplate(applyKnownDeploy(template, known), 'ai', {
          allowDockerSocket: Boolean(known.dockerSocket) || template.dockerSocket === true,
          allowHostNetwork: template.networkMode === 'host',
        });
      }
    }
    template = honorRequestedImage(template, prompt);
    // 官方部署拓扑：用户显式指定非默认 tag 时按官方方式保留 host 网络（builtin 回退路径同样适用）；
    // 默认 tag 走已验证方案，不做任何改动。
    if (known) {
      const withOfficial = applyOfficialTopology(template, known, wanted);
      if (withOfficial !== template) {
        template = sanitizeTemplate(withOfficial, 'ai', {
          allowDockerSocket: withOfficial.dockerSocket === true,
          allowHostNetwork: true,
        });
      }
    }
    if (APP_CATALOG.some((app) => app.id === template.id)) {
      const existing = APP_CATALOG.find((app) => app.id === template.id)!;
      // 显式版本或带命名空间的仓库与内置版本不同时保留自定义候选，不用内置卡片覆盖用户指定的镜像。
      if (builtinSubstitutionAllowed(existing, wanted)) template = existing;
    }
    if (research.kind === 'image' && wanted) {
      const candidateImage = splitImageTag(template.image);
      if (candidateImage.base.toLowerCase() !== wanted.base) continue;
      if (wanted.explicit) {
        const candidateVersion = candidateImage.digest ? `sha256:${candidateImage.digest}` : candidateImage.tag;
        const wantedVersion = wanted.digest ? `sha256:${wanted.digest}` : wanted.tag;
        if (candidateVersion !== wantedVersion) continue;
        // 用户指定版本时，官方证据可能来自 README 的固定 tag；只要仓库一致就保留校准结果。
        if (evidence && splitImageTag(evidence.image).base.toLowerCase() !== wanted.base) continue;
      } else if (evidence && template.image.toLowerCase() !== evidence.image.toLowerCase()) {
        // 未指定版本时，官方 Compose 证据代表的版本就是推荐候选。
        continue;
      }
    }
    if (research.kind === 'project') {
      const query = research.query.toLowerCase();
      const identity = `${template.id} ${template.name} ${template.image}`.toLowerCase();
      if (!identity.includes(query)) {
        log('warn', 'unrelated AI candidate rejected', { query, candidateId: template.id, image: template.image });
        continue;
      }
    }
    if (seen.has(template.id)) continue;
    seen.add(template.id);
    const confidence = ['high', 'medium', 'low'].includes(String(raw.confidence))
      ? raw.confidence as AiTemplateCandidate['confidence']
      : 'low';
    const rawSummary = String(raw.summary ?? (builtin ? 'EDock 已内置该应用，可直接使用。' : 'AI 根据公开资料生成的候选方案。'));
    // 自定义应用也需要体面的一句话简介：AI 没给 tagline 时用候选摘要兜底，
    // 避免应用列表里出现千篇一律的“自定义容器应用”。
    if (!builtin && template.tagline === '自定义容器应用') {
      const intro = String(raw.tagline ?? rawSummary).trim().replace(/[。；;\s]+$/g, '');
      if (intro) template = { ...template, tagline: intro.slice(0, 40) };
    }
    const calibratedSummary = adjusted.corrected
      ? `${[
          webOnlyCandidate ? '仅 Web 入口方案' : minimalCandidate ? '精简部署方案' : '完整官方端口方案',
          // 模型对旧草案的端口描述可能已过期，只保留不含端口声明的推荐理由。
          (/端口|TCP|UDP|magnet|\d{2,5}/i.test(rawSummary) ? '' : rawSummary).replace(/[；。\s]+$/g, ''),
          '已按官方 Compose 校准镜像与 Web 入口',
          template.networkMode === 'host'
            ? `host 网络直接监听：${template.ports.map((port) => `${port.container}/${port.protocol ?? 'tcp'}`).join('、')}；不生成端口映射`
            : `实际端口映射：${template.ports.map((port) => `${port.host}:${port.container}/${port.protocol ?? 'tcp'}`).join('、')}`, 
        ].filter(Boolean).join('；')}。`
      : rawSummary;
    // builtinAppId 仅在候选镜像确实是内置目录同一仓库时标注（前端据此提示“可直接使用内置”）；
    // 兜底候选换成用户指定仓库后 ID 可能仍与内置相同，但已不是内置卡片。
    const builtinSameRepo = APP_CATALOG.find((app) => app.id === template.id);
    candidates.push({
      id: String(raw.id ?? template.id).slice(0, 48),
      template,
      summary: calibratedSummary.slice(0, 300),
      confidence,
      sources: research.sources,
      ...(builtinSameRepo && splitImageTag(builtinSameRepo.image).base.toLowerCase() === splitImageTag(template.image).base.toLowerCase()
        ? { builtinAppId: template.id }
        : {}),
    });
  }
  const hasFullEvidence = evidence && candidates.some((item) => {
    const sameImage = wanted?.explicit
      ? splitImageTag(item.template.image).base.toLowerCase() === splitImageTag(evidence.image).base.toLowerCase()
      : item.template.image.toLowerCase() === evidence.image.toLowerCase();
    if (!sameImage || item.template.networkMode !== evidence.networkMode) return false;
    const actual = item.template.ports.map((port) => `${port.container}/${port.protocol ?? 'tcp'}`).sort();
    const expected = evidence.ports.map((port) => `${port.container}/${port.protocol ?? 'tcp'}`).sort();
    return item.template.webPort === evidence.webPort && JSON.stringify(actual) === JSON.stringify(expected);
  });
  if (evidence && !hasFullEvidence) {
    let fullEvidence = honorRequestedImage(evidence, prompt);
    if (seen.has(fullEvidence.id)) {
      const base = `${evidence.id}-full`.slice(0, 48).replace(/-+$/g, '');
      let id = base;
      for (let suffix = 2; seen.has(id); suffix += 1) id = `${base.slice(0, 44)}-${suffix}`;
      fullEvidence = { ...evidence, id, name: `${evidence.name}（完整官方）` };
    }
    candidates.unshift({
      id: fullEvidence.id,
      template: fullEvidence,
      summary: `已直接根据官方 Compose 生成完整安全候选${wanted?.explicit || wanted?.namespaced ? `；镜像按你指定的 ${wanted.full}` : ''}${aiFailure ? `；AI 本轮未完成：${aiFailure}` : ''}。`.slice(0, 300),
      confidence: 'high',
      sources: research.sources,
    });
    seen.add(fullEvidence.id);
  }
  // 官方证据是多容器项目时，AI 给出的“同镜像单容器”候选装不起来（缺数据库等依赖），直接剔除防误导。
  if (evidence?.stack) {
    const evidenceBase = splitImageTag(evidence.image).base.toLowerCase();
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const item = candidates[index];
      if (item.template.stack) continue;
      if (splitImageTag(item.template.image).base.toLowerCase() === evidenceBase) {
        candidates.splice(index, 1);
      }
    }
  }
  // 官方硬事实兜底：只要命中已知应用且没有内置候选，就把确定性校准候选固定放到首位。
  // 否则"官方证据完整候选"或 AI 波动产出会抢占首选，导致端口标签、挂载路径与
  // Docker socket 能力与真实部署要求不一致（dockhand 曾因此入库未校准配置）。
  if (known && !candidates.some((item) => item.builtinAppId)) {
    const knownBase = splitImageTag(known.image).base.toLowerCase();
    const calibrated = candidates.find((item) => {
      const base = splitImageTag(item.template.image).base.toLowerCase();
      if (!(base === knownBase || base.split('/').pop() === knownBase.split('/').pop())) return false;
      return item.template.ports.some((port) => port.label === 'Web 面板' && port.container === known.webPort);
    });
    if (calibrated) {
      const calibratedTemplate = honorRequestedImage(calibrated.template, prompt);
      candidates.splice(candidates.indexOf(calibrated), 1);
      candidates.unshift({
        ...calibrated,
        template: calibratedTemplate,
        summary: `已按官方/社区部署事实校准 ${known.name} 方案：镜像 ${calibratedTemplate.image}，Web 端口 ${known.webPort}${known.dockerSocket ? '，含受控 Docker socket 能力' : ''}。`,
      });
    } else {
      const baseId = knownBase.split('/').pop() ?? 'custom-app';
      let id = baseId;
      for (let suffix = 2; seen.has(id); suffix += 1) id = `${baseId}-${suffix}`.slice(0, 48);
      // 用户查询带命名空间（owner/name）时，兜底候选必须用用户指定的仓库，不得换回内置官方镜像；
      // 部署事实（端口/挂载/socket）仍按已知方案校准，honorRequestedImage 会锁定仓库并标记 imagePinned。
      const fallbackImage = wanted?.namespaced
        ? wanted.full
        : known.image;
      const baseTemplate = honorRequestedImage(sanitizeTemplate({
        id,
        name: known.name,
        category: '自定义',
        icon: known.icon,
        image: fallbackImage,
        ...(known.tagline ? { tagline: known.tagline } : {}),
        ...(known.description ? { description: known.description } : {}),
        ports: [{ host: known.hostPort, container: known.webPort, protocol: 'tcp', label: 'Web 面板' }],
        webPort: known.webPort,
        serviceType: 'web',
        probe: { type: 'http', port: known.webPort, path: known.probePath, timeoutSeconds: 120 },
        volumes: known.volumes,
        env: known.env ?? {},
        ...(known.dockerSocket ? { dockerSocket: true } : {}),
        // 显式版本或命名空间候选不能携带内置默认版本的说明，避免镜像已恢复而文案仍写旧 tag/仓库。
        ...(known.notes && !wanted?.explicit && !wanted?.namespaced ? { notes: known.notes } : {}),
        docs: known.docs,
      }, 'ai', { allowDockerSocket: Boolean(known.dockerSocket) }), prompt);
      candidates.unshift({
        id,
        template: baseTemplate,
        summary: `已按官方/社区部署事实校准 ${known.name} 方案：镜像 ${baseTemplate.image}，Web 端口 ${known.webPort}${known.dockerSocket ? '，含受控 Docker socket 能力' : ''}。`,
        confidence: 'high',
        sources: research.sources,
      });
      seen.add(id);
    }
  }
  if (!candidates.length && fallback && builtinSubstitutionAllowed(fallback, wanted)) {
    candidates.push({
      id: fallback.id,
      template: fallback,
      summary: 'EDock 已内置该应用，可直接使用；AI 未能生成额外候选。',
      confidence: 'high',
      sources: research.sources,
      builtinAppId: fallback.id,
    });
  }
  if (!candidates.length) {
    throw new AppError(
      research.sources.length
        ? '没有生成可用候选：公开资料已取到，但 AI 没有产出合规方案。请补充完整镜像名（含 owner，如 lfnovo/open_notebook:v1-latest）或直接粘贴官方 Compose'
        : wanted?.namespaced
          ? `没有生成可用候选：外网检索（Docker Hub / GitHub）当前不可达，且 EDock 部署事实库没有「${wanted.base}」的记录，无法确定端口与挂载。请直接粘贴该镜像的官方 Compose 或 docker run 命令（原文证据优先，无需外网）；也可以稍后重试检索`
          : '没有生成可用候选：公开资料检索可能被网络阻断（Docker Hub / GitHub 不可达）。请填写完整镜像名，或直接粘贴官方 Compose，都可以跳过检索',
      422,
      'AI_NO_CANDIDATES',
    );
  }
  return candidates.slice(0, 3);
}

/** 从 AI 返回的模板草稿中提取监听端口提示；仅作确定性管线缺失信息的补充，不做结构依据。 */
function extractAiPortHint(payload: Record<string, unknown>): number | undefined {
  const template = payload.template && typeof payload.template === 'object'
    ? payload.template as Record<string, unknown>
    : {};
  const candidates: unknown[] = [template.webPort];
  const ports = Array.isArray(template.ports) ? template.ports : [];
  for (const item of ports) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      candidates.push(record.container, record.target, record.port);
    }
  }
  for (const candidate of candidates) {
    const port = Number(candidate);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return undefined;
}

/** 粘贴 Compose → 提取清单 → 单服务转单容器模板 / 多服务整体转多容器项目 → 进入同一套验证流程。 */
export async function optimizeComposeTemplate(
  compose: string,
  hint: string,
  settings: Settings,
): Promise<AiComposeImport> {
  // docker run/create 命令与 Compose 同等对待：先确定性转换成清单，再走同一套证据链与验证。
  const cli = looksLikeDockerRunCommand(compose) ? dockerRunToCompose(compose) : undefined;
  const rawCompose = cli ? cli.compose : compose;
  let inventory: ComposeInventory;
  let syntaxFixed = false;
  try {
    inventory = buildComposeInventory(rawCompose);
  } catch (parseError) {
    // 语法错（缩进/Tab/引号等）：让 AI 只修语法，不改任何语义；修复后仍走原来的严格解析。
    // 结构性问题（无 services / 超 12 服务 / 缺 image）不会被「修格式」掩盖，仍如实报错。
    const message = parseError instanceof Error ? parseError.message : String(parseError);
    if (!/解析失败|YAML|mapping|indent|Tab|quote|flow|block|scalar|unexpected|end of stream/i.test(message)) throw parseError;
    if (!settings.ai.baseUrl || !settings.ai.model) throw parseError;
    let fixedText: string;
    try {
      const response = await callChat(settings, rawCompose.slice(0, 16_000), false, COMPOSE_SYNTAX_FIX_SYSTEM_PROMPT, 30_000);
      if (!response.ok) throw parseError;
      fixedText = extractContent(await response.json()).trim();
      // 模型偶尔套 ```yaml ``` 代码块，剥掉再解析。
      fixedText = fixedText.replace(/^```(?:yaml|yml)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
    } catch {
      throw parseError;
    }
    inventory = buildComposeInventory(fixedText); // 修复后仍严格解析：改坏了照样拒绝
    if (cli) inventory.warnings.unshift(...cli.warnings);
    syntaxFixed = true;
  }
  if (cli?.warnings.length && !syntaxFixed) inventory.warnings.unshift(...cli.warnings);
  // 原文（Compose 或 CLI 命令）中明确的 host 网络是确定性证据，不依赖证据模板是否生成成功。
  const hostEvidence = inventory.services.some((service) => service.networkMode === 'host');
  const cliImage = cli ? inventory.services[0]?.image : undefined;
  const webPorts = extractWebPortCandidates(`${compose}\n${hint}`);
  let evidence = templateFromComposeInventory(inventory, { webPorts });
  const sourceService = inventory.services.find((service) => service.image === evidence?.image)?.name
    ?? inventory.services[0]?.name ?? '主服务';

  // 多服务 Compose：整体转成一个多容器项目。强依赖组合（如应用+数据库）拆开装不起来，
  // 也不需要 AI 生成结构——结构必须与用户粘贴的原始 Compose 一致，AI 只负责命名与说明。
  if (inventory.services.length > 1) {
    let aiCopy: { name?: unknown; tagline?: unknown; description?: unknown; notes?: unknown; webService?: unknown } = {};
    let aiFailure = '';
    try {
      aiCopy = await callChatJson(settings, STACK_COPY_SYSTEM_PROMPT, JSON.stringify({
        hint: hint.slice(0, 500),
        services: inventory.services.map((service) => ({
          name: service.name, image: service.image, ports: service.ports,
          envKeys: service.envKeys, dependsOn: service.dependsOn,
        })),
        originalComposeFirstLines: compose.slice(0, 2000),
      }), 45_000) as typeof aiCopy;
    } catch (error) {
      aiFailure = error instanceof Error ? error.message : String(error);
      log('warn', 'AI stack copywriting unavailable; using deterministic conversion', { error: aiFailure.slice(0, 300) });
    }
    const suggestedWeb = typeof aiCopy.webService === 'string' && tcpServiceNames(inventory).includes(aiCopy.webService)
      ? aiCopy.webService
      : undefined;
    const notes: string[] = [];
    if (aiFailure) notes.push(`AI 文案生成本轮未完成：${aiFailure}；已使用确定性转换结果。`);
    const copyName = typeof aiCopy.name === 'string' && aiCopy.name.trim() ? aiCopy.name.trim().slice(0, 60) : '';
    let template: AppTemplate | undefined;
    try {
      template = stackFromComposeInventory(inventory, {
        webPorts,
        webService: suggestedWeb,
        docs: undefined,
        extraNotes: [
          ...notes,
          ...(Array.isArray(aiCopy.notes) ? aiCopy.notes.filter((item): item is string => typeof item === 'string').slice(0, 6).map((item) => item.slice(0, 120)) : []),
        ],
      });
    } catch (error) {
      // 极少：Compose 全部服务无 TCP 端口。如实报错，不要退化成会装不起来的单服务模板。
      throw error;
    }
    if (copyName) template = { ...template, name: copyName };
    const copyTagline = typeof aiCopy.tagline === 'string' && aiCopy.tagline.trim() ? aiCopy.tagline.trim().slice(0, 120) : '';
    if (copyTagline) template = { ...template, tagline: copyTagline };
    const finalNotes = [
      ...(syntaxFixed ? ['原始 Compose 存在 YAML 语法错误，已由 AI 按原文修正（镜像、端口、路径、环境变量值均未改动）；请核对修复结果。'] : []),
      `实际端口映射：${template.ports.map((port) => `${port.host}:${port.container}/${port.protocol ?? 'tcp'}`).join('、')}。`,
      `${inventory.services.length} 个服务将作为一个多容器项目一起安装并共享内部网络；卸载时也会整体移除。`,
    ];
    return { template, sourceService: template.stack?.webService ?? sourceService, notes: finalNotes };
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = await callChatJson(settings, COMPOSE_SYSTEM_PROMPT, JSON.stringify({
      hint: hint.slice(0, 500),
      inventory,
      compose: compose.slice(0, 16000),
    }), 75_000) as Record<string, unknown>;
  } catch (error) {
    if (!evidence) throw error;
    const message = error instanceof Error ? error.message : String(error);
    log('warn', 'AI Compose optimization unavailable; using static conversion', { error: message.slice(0, 300) });
    return {
      template: evidence,
      sourceService,
      notes: [`AI 优化本轮未完成：${message}；已使用原始 Compose 的确定性转换结果。`, ...inventory.warnings].map((item) => item.slice(0, 120)),
    };
  }
  if (payload.error === 'MULTI_CONTAINER_NOT_SUPPORTED') {
    // AI 的多服务标记只作为信号；单服务 Compose 不受影响，继续走单容器路径。
    log('warn', 'AI flagged multi-service Compose; using deterministic conversion', {
      services: inventory.services.length,
    });
    payload = {};
  }
  const adjusted = applyDeploymentEvidence(payload.template, evidence);
  let template: AppTemplate;
  const notes = Array.isArray(payload.notes)
    ? payload.notes.filter((item): item is string => typeof item === 'string').slice(0, 8).map((item) => item.slice(0, 120))
    : [];
  try {
    // 设备透传、privileged 与 cap_add 只来自部署原文（docker run / Compose），确定性注入，AI 不能新增也不能删除。
    const evidencePower = {
      ...(evidence?.devices?.length ? { devices: evidence.devices } : {}),
      ...(evidence?.privileged === true ? { privileged: true as const } : {}),
      ...(evidence?.caps?.length ? { caps: evidence.caps } : {}),
    };
    const adjustedValue = adjusted.value as Record<string, unknown> | undefined;
    // 环境变量键来自部署原文是确定性证据：AI 常把 env 输出成空对象，导致应用缺关键配置
    // （如 TRACKFERRY_LISTEN 空会让应用监听默认端口而非 compose 指定端口，探针失败）。
    // 仅在 AI 未给出任何 env 时用证据模板的占位符 env 兜底，不覆盖 AI 正常输出的配置。
    const aiEnv = adjustedValue?.env;
    const aiEnvEmpty = !aiEnv || (typeof aiEnv === 'object' && !Array.isArray(aiEnv) && Object.keys(aiEnv).length === 0);
    const envFallback = aiEnvEmpty && evidence?.env && Object.keys(evidence.env).length
      ? { env: { ...evidence.env } }
      : {};
    template = sanitizeTemplate({ ...adjustedValue, ...envFallback, ...evidencePower }, 'ai', {
      allowDockerSocket: evidence?.dockerSocket === true,
      allowHostNetwork: evidence?.networkMode === 'host' || hostEvidence,
      allowDevices: Object.hasOwn(evidencePower, 'devices'),
      allowPrivileged: evidence?.privileged === true,
    });
    if (evidence && template.image.toLowerCase() !== evidence.image.toLowerCase()) {
      throw new AppError('AI 擅自替换了原 Compose 镜像', 422, 'AI_IMAGE_MISMATCH');
    }
    if (!evidence && cli && cliImage && template.image.toLowerCase() !== cliImage.toLowerCase()) {
      throw new AppError(`AI 擅自替换了原 docker run 命令的镜像（${cliImage} → ${template.image}）`, 422, 'AI_IMAGE_MISMATCH');
    }
    if (hostEvidence && template.networkMode !== 'host') {
      // 原文明确写了 host 网络（network_mode: host 或 --network host），AI 不得改成桥接。
      template = { ...template, networkMode: 'host' as const };
      notes.unshift('已按原始部署原文保留 host 网络，不生成 ports 端口映射。');
    }
    if (!evidence && cli && cliImage) {
      template = { ...template, image: cliImage };
      if (splitImageTag(cliImage).tag) template = { ...template, imagePinned: true };
    }
    if (adjusted.corrected) notes.unshift('已按原始 Compose 校准镜像、Web 入口与 TCP/UDP 协议。');
  } catch (error) {
    if (!evidence && cli && hostEvidence) {
      // CLI 命令原文是完整证据，仅缺监听端口时从 AI 结果提取提示，用确定性清单重建模板。
      const hintPort = extractAiPortHint(payload);
      const rebuilt = hintPort ? templateFromComposeInventory(inventory, { webPorts: [hintPort] }) : undefined;
      if (rebuilt) {
        template = rebuilt;
        notes.unshift('AI 返回内容未通过校验，已按原始命令原文重建模板；监听地址取 AI 提示值，安装前请核对。');
      } else if (error && typeof error === 'object' && 'issues' in error) {
        const issues = (error as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues
          .slice(0, 5)
          .map((item) => `${(item.path ?? []).join('.') || '模板'}: ${item.message ?? '校验失败'}`)
          .join('；');
        throw new AppError(`AI 返回的模板未通过静态校验，且原始部署原文无法自动兜底：${issues}`, 422, 'AI_TEMPLATE_INVALID');
      } else {
        throw error;
      }
    } else if (!evidence) {
      // 无确定性证据可兜底时，把具体失败字段如实告诉用户，而不是让 ZodError 逃逸成一句"参数校验失败"。
      if (error && typeof error === 'object' && 'issues' in error) {
        const issues = (error as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues
          .slice(0, 5)
          .map((item) => `${(item.path ?? []).join('.') || '模板'}: ${item.message ?? '校验失败'}`)
          .join('；');
        throw new AppError(`AI 返回的模板未通过静态校验，且原始部署原文证据不足无法自动兜底：${issues}`, 422, 'AI_TEMPLATE_INVALID');
      }
      throw error;
    } else {
      log('warn', 'AI Compose result rejected; using static conversion', {
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
      template = evidence;
      notes.unshift('AI 返回内容未通过校验，已改用原始部署原文的确定性转换结果。');
    }
  }
  for (const warning of inventory.warnings) if (!notes.includes(warning)) notes.push(warning.slice(0, 120));
  // AI 的端口说明可能描述校准前的草案；只保留最终模板生成的一条确定性说明。
  const finalNotes = notes
    .map((item) => /已按原始 Compose 校准/.test(item) ? '已按原始 Compose 校准镜像与 Web 服务。' : item)
    .filter((item) => !/端口|TCP|UDP|入口|映射|\d{2,5}/i.test(item));
  finalNotes.unshift(template.networkMode === 'host'
    ? `已保留 host 网络：容器直接监听 ${template.ports.map((port) => `${port.container}/${port.protocol ?? 'tcp'}`).join('、')}，Compose 不生成 ports 端口映射。`
    : `实际端口映射：${template.ports.map((port) => `${port.host}:${port.container}/${port.protocol ?? 'tcp'}`).join('、')}。`);
  // 语法修复提示含「端口」字样会被上面的去重过滤器误删，这里在过滤后补回，确保用户可见。
  if (syntaxFixed) finalNotes.unshift('原始 Compose 存在 YAML 语法错误，已由 AI 按原文修正（镜像、端口、路径、环境变量值均未改动）；请核对修复结果。');
  return { template, sourceService, notes: finalNotes.slice(0, 10) };
}

/** 手动 JSON：AI 补全 + 语法修复。用户显式字段（镜像/端口/挂载/env/特权）原样锁定，AI 只补空缺。 */
export async function completeManualTemplate(text: string, settings: Settings): Promise<{ template: AppTemplate; notes: string[]; syntaxFixed: boolean }> {
  assertConfigured(settings);
  let explicit: Record<string, unknown> = {};
  let syntaxFixed = false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      explicit = parsed as Record<string, unknown>;
    }
  } catch (error) {
    // 语法错：交给 AI 一次性「修语法 + 补全」，但仍要把原文里能确定性提取的显式字段保住。
    syntaxFixed = true;
  }

  const userImage = typeof explicit.image === 'string' && explicit.image.trim() ? explicit.image.trim() : undefined;
  let payload: Record<string, unknown>;
  try {
    payload = await callChatJson(settings, MANUAL_COMPLETE_SYSTEM_PROMPT, JSON.stringify({
      syntaxFixed,
      ...(syntaxFixed ? { rawText: text.slice(0, 16_000) } : { parsed: explicit }),
      ...(userImage ? { userImage } : {}),
    }), 45_000) as Record<string, unknown>;
  } catch (error) {
    throw new AppError(`AI 补全失败：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 502, 'AI_MANUAL_COMPLETE_FAILED');
  }

  const rawTemplate = payload.template && typeof payload.template === 'object' && !Array.isArray(payload.template)
    ? payload.template as Record<string, unknown>
    : {};
  // 用户显式字段覆盖 AI 输出：键来自原文，值也来自原文，AI 无从篡改。
  const merged = { ...rawTemplate, ...explicit };
  if (userImage) merged.image = userImage;
  const notes: string[] = Array.isArray(payload.notes)
    ? payload.notes.filter((item): item is string => typeof item === 'string').slice(0, 8).map((item) => item.slice(0, 120))
    : [];
  let template: AppTemplate;
  try {
    template = sanitizeTemplate(merged, 'ai', {
      allowDockerSocket: explicit.dockerSocket === true,
      allowHostNetwork: explicit.networkMode === 'host',
      allowDevices: Array.isArray(explicit.devices) && explicit.devices.length > 0,
      allowPrivileged: explicit.privileged === true,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const issues = error && typeof error === 'object' && 'issues' in error
      ? (error as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues
        .slice(0, 5).map((item) => `${(item.path ?? []).join('.') || '模板'}: ${item.message ?? '校验失败'}`).join('；')
      : String(error).slice(0, 300);
    throw new AppError(`AI 补全结果未通过静态校验：${issues}`, 422, 'AI_MANUAL_INVALID');
  }
  // 用户显式写的镜像是硬意图：sanitize 后核对，AI 改了就报错而不是静默替换。
  if (userImage) {
    template = { ...template, imagePinned: true };
    if (template.image.toLowerCase() !== userImage.toLowerCase()) {
      throw new AppError(`AI 擅自替换了你填写的镜像（${userImage} → ${template.image}）`, 422, 'AI_IMAGE_MISMATCH');
    }
  }
  const prefix = syntaxFixed ? ['已按原文修复 JSON 语法错误'] : ['已补全你未填写的字段'];
  return { template, notes: [...prefix, ...notes].slice(0, 10), syntaxFixed };
}

function tcpServiceNames(inventory: ComposeInventory): string[] {
  return inventory.services
    .filter((service) => service.ports.some((raw) => parseEvidencePort(raw)?.protocol === 'tcp'))
    .map((service) => service.name);
}

export async function reviewAppTemplate(template: AppTemplate, settings: Settings): Promise<AiReviewResult> {
  if (!settings.ai.baseUrl || !settings.ai.model) {
    return { status: 'unavailable', summary: '未配置 AI，已跳过 AI 意见；确定性安全检查与真实运行验证仍会执行。', findings: [] };
  }
  const system = `你是 Docker 应用模板审核员。你只提供结构化意见，不能声称实际启动或访问过应用。
检查镜像名与版本、容器端口、Web 健康路径、挂载用途、运行用户、环境变量、密钥占位符、数据库或缓存依赖，以及是否错误地把多容器应用当成单容器。
只输出 JSON：{"summary":"不超过300字","findings":[{"severity":"info|warning|critical","category":"image|port|volume|env|dependency|security|other","message":"问题","suggestion":"修复建议"}]}。
critical 仅用于明确的启动阻断、安全越权或错误部署模型；不确定的事项用 warning，不要臆造测试结果。`;
  const prompt = JSON.stringify({ template, note: '密钥均为占位符。请审核模板本身，真实试跑由另一项独立检查完成。' });
  // 复核只是辅助意见，不能长时间阻塞真实试跑；超时按 unavailable 处理。
  let response = await callChat(settings, prompt, true, system, 25_000);
  if (!response.ok && [400, 422, 501].includes(response.status)) response = await callChat(settings, prompt, false, system, 25_000);
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240);
    throw new AppError(`AI 审核接口返回 ${response.status}${detail ? `：${detail}` : ''}`, 502, 'AI_REVIEW_FAILED');
  }
  const content = extractContent(await response.json());
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new AppError('AI 审核没有返回 JSON', 502, 'AI_REVIEW_INVALID');
  const raw = JSON.parse(content.slice(start, end + 1)) as { summary?: unknown; findings?: unknown };
  const findings: AiReviewFinding[] = (Array.isArray(raw.findings) ? raw.findings : []).slice(0, 20).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const finding = item as Record<string, unknown>;
    const severity = ['info', 'warning', 'critical'].includes(String(finding.severity)) ? finding.severity as AiReviewFinding['severity'] : 'info';
    return [{
      severity,
      category: String(finding.category ?? 'other').slice(0, 40),
      message: String(finding.message ?? '').slice(0, 500),
      ...(finding.suggestion ? { suggestion: String(finding.suggestion).slice(0, 500) } : {}),
    }];
  }).filter((item) => item.message);
  const status = findings.some((item) => item.severity === 'critical') ? 'blocked' : findings.some((item) => item.severity === 'warning') ? 'warnings' : 'passed';
  return { status, summary: String(raw.summary ?? 'AI 审核完成').slice(0, 800), findings };
}

export interface TemplateRepairRequest {
  attempt: number;
  error: string;
  diagnostics?: string;
  previousRepairs: TemplateRepairRecord[];
}

export interface TemplateRepairResult {
  template: AppTemplate;
  summary: string;
  changes: string[];
}

/** 变更清单由程序对比生成，不采用模型自报，避免漏报或夸大修复范围。 */
function repairChanges(before: AppTemplate, after: AppTemplate): string[] {
  const changes: string[] = [];
  const fields: Array<keyof AppTemplate> = [
    'image', 'ports', 'webPort', 'serviceType', 'probe', 'volumes',
    'icon', 'tagline', 'docs', 'notes', 'tags',
  ];
  for (const field of fields) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) changes.push(field);
  }
  const envKeys = new Set([...Object.keys(before.env), ...Object.keys(after.env)]);
  for (const key of envKeys) {
    if (before.env[key] !== after.env[key]) changes.push(`env.${key}`);
  }
  return changes;
}

/**
 * 根据真实失败与容器日志修复单容器模板。
 * AI 只能修改部署参数；应用身份和权限边界由服务端锁死，修复版仍需重新真实试跑。
 */
export async function repairAppTemplate(
  template: AppTemplate,
  request: TemplateRepairRequest,
  settings: Settings,
): Promise<TemplateRepairResult> {
  assertConfigured(settings);
  if (template.stack) {
    throw new AppError('多容器项目暂不支持 AI 自动修复，请根据真实错误手动调整', 422, 'AI_REPAIR_STACK_UNSUPPORTED');
  }
  const system = `你是 Docker 单容器模板修复器。输入包含当前模板、真实试跑错误、容器日志与既往修复记录。
只输出 JSON：{"summary":"根因与修复说明，不超过300字","template":{修复后的完整单容器模板}}。
要求：
1. 先依据错误和日志判断根因，只做必要且最小的修改；证据不足或无法修复时原样返回 template，并在 summary 说明，禁止为改而改。
2. 优先修正环境变量、容器端口、挂载路径或真实健康路径；保持 id、name 不变。仅当输入 imagePinned !== true 时才可调整镜像 tag；imagePinned=true 时完整镜像引用是硬锁。
3. 禁止新增或扩大 capabilities、Docker socket、host 网络、command、entrypoint、stack、系统目录挂载等权限；原模板已有 host 或 imagePinned 时必须原样保留，不能靠改 bridge 或降级镜像伪造修复。
4. 模板不支持 user（运行用户）字段：任何 user 输出都会被系统静默丢弃，禁止在 template 里输出 user，也禁止只在 notes 里写「已设置 user=...」冒充修复。
5. 入口降权失败专用路径：若容器日志显示入口脚本以 root 启动后执行 setuid/setgid/chown 报 operation not permitted（退出码 1、反复重启），且该镜像官方支持 PUID/PGID（如 linuxserver.io、madrays/trackferry），正确修复是在 env 中补大写 "PUID": "1000" 和 "PGID": "1000"。服务端检测到 env 含 PUID/PGID 会自动推导最小降权能力集（CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID），这属于系统认可的 env 声明，不违反第 3 条。不要反复尝试无效的 user 字段。若镜像不支持 PUID/PGID 而必须指定运行用户，请在 summary 如实说明需改用官方 Compose 手动指定 user 部署，不要伪造已修复。
6. 不得把失败伪装成成功：不能把 Web 探针改为 TCP，不能把 5xx 加入 expectedStatus，不能只靠延长超时掩盖启动错误。
7. 不要重复既往无效修复。密钥仍用 {RANDOM_PASSWORD} 或 {SECRET:name}，时区用 {TZ}，不要编造真实密钥。`;
  const payload = await callChatJson(settings, system, JSON.stringify({
    template,
    attempt: request.attempt,
    error: request.error.slice(0, 2000),
    diagnostics: request.diagnostics?.slice(0, 12000) ?? '未采集到容器日志',
    previousRepairs: request.previousRepairs,
  }), 60_000) as { template?: unknown; summary?: unknown };
  if (!payload || typeof payload !== 'object' || !payload.template || typeof payload.template !== 'object' || Array.isArray(payload.template)) {
    throw new AppError('AI 修复结果缺少完整模板，已停止自动重试', 502, 'AI_REPAIR_INVALID');
  }

  // 先剔除 AI 不应控制的字段，再走与新生成模板相同的解析与安全闸。
  const candidate: Record<string, unknown> = {
    ...(payload.template as Record<string, unknown>),
    id: template.id,
    name: template.name,
    category: template.category,
  };
  for (const field of ['stack', 'command', 'entrypoint', 'networkMode', 'noCapDrop', 'dockerSocket', 'aliases', 'network', 'devices', 'privileged', 'user']) {
    delete candidate[field];
  }
  if (template.caps?.length) candidate.caps = [...template.caps];
  else delete candidate.caps;
  const parsed = parseTemplate(JSON.stringify(candidate));
  if (template.imagePinned && parsed.image !== template.image) {
    throw new AppError(`用户显式镜像 ${template.image} 已锁定，AI 不能通过更换版本伪造修复`, 422, 'AI_REPAIR_IMAGE_LOCKED');
  }
  // parseTemplate 的 ai 模式会剥离 host/dockerSocket；只恢复受控入口已有的证据与锁，绝不接受新增。
  const repaired = sanitizeTemplate({
    ...parsed,
    id: template.id,
    name: template.name,
    category: template.category,
    ...(template.caps?.length ? { caps: [...template.caps] } : {}),
    ...(template.dockerSocket === true ? { dockerSocket: true as const } : {}),
    ...(template.networkMode === 'host' ? { networkMode: 'host' as const } : {}),
    ...(template.imagePinned === true ? { imagePinned: true as const } : {}),
    ...(template.devices?.length ? { devices: [...template.devices] } : {}),
    ...(template.privileged === true ? { privileged: true as const } : {}),
    ...(template.network ? { network: template.network } : {}),
    ...(template.aliases?.length ? { aliases: [...template.aliases] } : {}),
  }, 'custom', {
    allowDockerSocket: template.dockerSocket === true,
    allowHostNetwork: template.networkMode === 'host',
    allowDevices: Boolean(template.devices?.length),
    allowPrivileged: template.privileged === true,
  });

  if (template.probe?.type === 'http' && repaired.probe?.type !== 'http') {
    throw new AppError('AI 修复不能把 Web 探针降级为 TCP，已停止自动重试', 422, 'AI_REPAIR_PROBE_BYPASS');
  }
  if (template.serviceType !== 'tcp' && repaired.serviceType === 'tcp') {
    throw new AppError('AI 修复不能把 Web 应用改成纯 TCP 服务，已停止自动重试', 422, 'AI_REPAIR_PROBE_BYPASS');
  }
  if (repaired.probe?.expectedStatus?.some((status) => status >= 500)) {
    throw new AppError('AI 修复不能把 5xx 错误视为验证通过，已停止自动重试', 422, 'AI_REPAIR_PROBE_BYPASS');
  }
  const changes = repairChanges(template, repaired);
  if (!changes.length) {
    throw new AppError('AI 未能给出有效模板变更，已保留真实错误并停止自动重试', 422, 'AI_REPAIR_NO_CHANGE');
  }
  const summary = String(payload.summary ?? '已根据真实错误调整部署参数').trim().slice(0, 400);
  return { template: repaired, summary: summary || '已根据真实错误调整部署参数', changes };
}

/** 验证失败后的人话解释：只读真实错误与复核意见，不改验证结论。失败时静默返回 undefined。 */
export async function explainValidationFailure(
  template: AppTemplate,
  runtime: { ok: boolean; probe: string; error?: string },
  aiReview: AiReviewResult,
  settings: Settings,
): Promise<{ explanation: string; nextSteps: string[] } | undefined> {
  if (!settings.ai.baseUrl || !settings.ai.model) return undefined;
  try {
    const payload = await callChatJson(settings, VALIDATION_EXPLAIN_SYSTEM_PROMPT, JSON.stringify({
      app: { name: template.name, image: template.image, ports: template.ports, envKeys: Object.keys(template.env) },
      probe: runtime.probe,
      runtimeError: (runtime.error ?? '').slice(0, 2000),
      aiFindings: aiReview.findings.slice(0, 8).map((finding) => ({ severity: finding.severity, message: finding.message, suggestion: finding.suggestion })),
    }), 25_000) as Record<string, unknown>;
    const explanation = typeof payload.explanation === 'string' ? payload.explanation.trim().slice(0, 400) : '';
    if (!explanation) return undefined;
    const nextSteps = Array.isArray(payload.nextSteps)
      ? payload.nextSteps.filter((item): item is string => typeof item === 'string').slice(0, 3).map((item) => item.slice(0, 120))
      : [];
    return { explanation, nextSteps };
  } catch (error) {
    log('warn', 'AI validation explanation unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return undefined;
  }
}

export async function testAiConnection(settings: Settings): Promise<{ ok: boolean; model: string; latencyMs: number }> {
  assertConfigured(settings);
  const started = Date.now();
  const response = await fetchAi(completionUrl(settings.ai.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(settings),
    },
    body: JSON.stringify({
      model: settings.ai.model,
      messages: [{ role: 'user', content: '回复 OK 两个字母即可' }],
      max_tokens: 8,
      stream: false,
    }),
  }, 20_000);
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240);
    throw new AppError(`连接失败（HTTP ${response.status}）：${detail}`, 502, 'AI_TEST_FAILED');
  }
  const payload = await response.json().catch(() => null) as { choices?: unknown[] } | null;
  if (!payload?.choices?.length) throw new AppError('接口已响应，但返回内容不是 OpenAI Chat Completions 格式', 502, 'AI_TEST_FAILED');
  return { ok: true, model: settings.ai.model, latencyMs: Date.now() - started };
}

/* ============ AI 运维：故障诊断、升级评估 ============ */

export interface DiagnoseReport {
  status: 'passed' | 'warnings' | 'critical' | 'unavailable';
  summary: string;
  findings: AiReviewFinding[];
  actions: string[];
}

/** AI 故障诊断：基于只读采集的容器状态与日志给出结构化结论。 */
export async function diagnoseAppProblems(
  app: AppTemplate,
  diagnostics: { containers: Array<{ name: string; image: string; state: string; status: string; restartCount: number; exitCode?: number; ports: string[]; logs: string }> },
  settings: Settings,
): Promise<DiagnoseReport> {
  if (!settings.ai.baseUrl || !settings.ai.model) {
    return { status: 'unavailable', summary: '未配置 AI，无法智能诊断；可先在应用详情查看容器日志自行排查。', findings: [], actions: [] };
  }
  const system = `你是 Docker 运维诊断专家。根据容器状态、重启次数、退出码与最近日志诊断问题。
只输出 JSON：{"status":"passed|warnings|critical","summary":"不超过300字的结论","findings":[{"severity":"info|warning|critical","category":"log|state|port|config|resource|other","message":"发现的问题","suggestion":"修复建议"}],"actions":["按优先级排列的下一步操作，最多5条"]}。
passed 表示一切正常；critical 只用于已确认的故障根因。不要臆造日志里不存在的内容；日志不足时如实说明。`;
  const prompt = JSON.stringify({
    app: { id: app.id, name: app.name, image: app.image, webPort: app.webPort, ports: app.ports },
    containers: diagnostics.containers,
  });
  let raw: unknown;
  try {
    raw = await callChatJson(settings, system, prompt, 45_000);
  } catch (error) {
    return { status: 'unavailable', summary: `AI 诊断失败：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}`, findings: [], actions: [] };
  }
  const data = (raw ?? {}) as Record<string, unknown>;
  const rawStatus = String(data.status ?? 'warnings');
  const status = (['passed', 'warnings', 'critical'].includes(rawStatus) ? rawStatus : 'warnings') as DiagnoseReport['status'];
  const findingsRaw = Array.isArray(data.findings) ? data.findings : [];
  const findings: AiReviewFinding[] = findingsRaw.slice(0, 15).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const finding = item as Record<string, unknown>;
    const severity = ['info', 'warning', 'critical'].includes(String(finding.severity)) ? finding.severity as AiReviewFinding['severity'] : 'info';
    return [{
      severity,
      category: String(finding.category ?? 'other').slice(0, 40),
      message: String(finding.message ?? '').slice(0, 500),
      ...(finding.suggestion ? { suggestion: String(finding.suggestion).slice(0, 500) } : {}),
    }];
  }).filter((item) => item.message);
  const actions = (Array.isArray(data.actions) ? data.actions : [])
    .map((item) => String(item ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, 5);
  return { status, summary: String(data.summary ?? '诊断完成').slice(0, 800), findings, actions };
}

export interface UpgradeAssessment {
  risk: 'low' | 'medium' | 'high' | 'unknown';
  safe: boolean;
  summary: string;
  actions: string[];
}

/** AI 升级风险评估：结合当前与最新版本给出是否建议升级。 */
export async function assessUpgrade(
  app: AppTemplate,
  currentTag: string,
  latestTag: string,
  settings: Settings,
): Promise<UpgradeAssessment> {
  if (!settings.ai.baseUrl || !settings.ai.model) {
    return { risk: 'unknown', safe: false, summary: '未配置 AI，无法评估升级风险；请自行查阅该项目更新日志后决定。', actions: [] };
  }
  const system = `你是 Docker 应用升级顾问。根据应用的镜像构成、当前版本与最新版本，评估升级风险。
重点：是否跨大版本（破坏性变更高发）、是否含数据库/存储组件（需要数据迁移）、镜像是否为浮动标签。
只输出 JSON：{"risk":"low|medium|high|unknown","safe":true|false,"summary":"不超过300字","actions":["升级前后注意事项，最多5条"]}。
拿不准时 risk=unknown、safe=false，诚实说明无法确认，不要编造 changelog。`;
  const prompt = JSON.stringify({
    app: { id: app.id, name: app.name, image: app.image, isStack: Boolean(app.stack), volumes: app.volumes.map((volume) => volume.mount) },
    currentTag,
    latestTag,
  });
  let raw: unknown;
  try {
    raw = await callChatJson(settings, system, prompt, 45_000);
  } catch (error) {
    return { risk: 'unknown', safe: false, summary: `AI 评估失败：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}`, actions: [] };
  }
  const data = (raw ?? {}) as Record<string, unknown>;
  const risk = (['low', 'medium', 'high', 'unknown'].includes(String(data.risk)) ? data.risk : 'unknown') as UpgradeAssessment['risk'];
  const actions = (Array.isArray(data.actions) ? data.actions : [])
    .map((item) => String(item ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, 5);
  return {
    risk,
    safe: risk === 'low' && data.safe === true,
    summary: String(data.summary ?? '').slice(0, 800) || 'AI 未给出有效评估。',
    actions,
  };
}
