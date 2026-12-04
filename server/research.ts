import type { AiResearchSource, ImageArchResult } from '../shared/types';
import { MIRROR_OPTIONS } from './mirrors';
import { outboundFetch } from './outbound';

export interface DeploymentResearch {
  query: string;
  kind: 'image' | 'project';
  sources: AiResearchSource[];
  /** 从官方 README 原始 YAML 代码块保留的部署证据，供确定性转换使用。 */
  composeSnippets: string[];
  /** 从官方访问示例（例如 http://IP:5211）提取的 Web 容器端口。 */
  webPorts: number[];
  summary: string;
}

interface ResearchEvidence {
  sources: AiResearchSource[];
  composeSnippets: string[];
  webPorts: number[];
}

function emptyEvidence(): ResearchEvidence {
  return { sources: [], composeSnippets: [], webPorts: [] };
}

const UA = 'EDock/1.6 (+https://github.com/eddyyd/edock)';
const TIMEOUT = 10_000;

function clean(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 只重试网络错误、限流和服务端故障；404 等确定性响应立即返回，避免无谓等待。 */
async function fetchPublic(url: string, accept: string): Promise<Response | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await outboundFetch(url, {
        headers: { 'User-Agent': UA, Accept: accept },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.ok || attempt === 1 || (response.status !== 429 && response.status < 500)) return response;
    } catch {
      if (attempt === 1) return null;
    }
  }
  return null;
}

async function getJson(url: string): Promise<unknown | null> {
  try {
    const response = await fetchPublic(url, 'application/vnd.github+json, application/json');
    if (!response?.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function getText(url: string): Promise<string | null> {
  try {
    const response = await fetchPublic(url, 'text/plain');
    if (!response?.ok) return null;
    return (await response.text()).slice(0, 120_000);
  } catch {
    return null;
  }
}

/** raw.githubusercontent.com 在部分 NAS 网络不可达时，通过已可用的 GitHub API 读取同一份 README。 */
async function githubReadme(fullName: string, defaultBranch: string): Promise<string | null> {
  const raw = await getText(`https://raw.githubusercontent.com/${fullName}/${defaultBranch}/README.md`);
  if (raw) return raw;
  const payload = await getJson(`https://api.github.com/repos/${fullName}/readme`) as {
    content?: string; encoding?: string;
  } | null;
  if (!payload?.content || payload.encoding !== 'base64') return null;
  try {
    return Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8').slice(0, 120_000);
  } catch {
    return null;
  }
}

function composeSnippet(readme: string): string {
  const blocks = readme.match(/```(?:yaml|yml)?\s*([\s\S]*?)```/gi) ?? [];
  for (const block of blocks) {
    const body = block.replace(/^```(?:yaml|yml)?\s*/i, '').replace(/```\s*$/, '');
    // 保留换行和 /udp 后缀；压成一行会让模型误读端口注释，也无法再做 YAML 静态解析。
    if (/services:/.test(body) && /image:/.test(body)) return body.trim().slice(0, 3500);
  }
  return '';
}

function deploymentHints(readme: string): string {
  return readme.split(/\r?\n/)
    .filter((line) => /打开|访问|默认.*密码|Web|https?:\/\/|latest|FUSE|privileged/i.test(line))
    .join('\n')
    .slice(0, 1600);
}

/**
 * 从文本中提取 Web 端口候选。
 * 排除环回/容器内部地址（localhost、127.0.0.1 等）——它们是服务间内部引用，
 * 不是用户浏览器访问的入口，误收会导致 webPort 选错（如 open_notebook 的 API_URL=localhost:5055）。
 */
export function extractWebPortCandidates(text: string): number[] {
  const fromUrl = [...text.matchAll(/https?:\/\/\S*?:(\d{1,5})/g)]
    .filter((match) => !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)/i.test(match[0]))
    .map((match) => Number(match[1]));
  // host 网络 compose 常把监听端口写成裸值（TRACKFERRY_LISTEN: ":18561"、LISTEN_PORT=18561、
  // PORT: 0.0.0.0:18561），没有 ports: 映射也没有 URL。仅从"端口语义"的赋值行提取，
  // 避免把 PUID: "1000" 这类非端口变量误判成端口。
  const fromListen = [...text.matchAll(/(?:^|[\s,{])([\w.-]*(?:PORT|LISTEN|HTTP|WEB|PANEL|SERVER|ADDR|ADDRESS|BIND)[\w.-]*)\s*[:=]\s*["']?((?:0\.0\.0\.0|\[::\]|\*|localhost|127\.0\.0\.1)?:)?(\d{2,5})\b/gi)]
    .filter((match) => !/^(localhost|127\.0\.0\.1)$/i.test(match[2]?.replace(/:$/, '') ?? ''))
    .filter((match) => !/^(PUID|PGID|UID|GID)$/i.test(match[1]))
    .map((match) => Number(match[3]));
  return [...new Set([...fromUrl, ...fromListen].filter((port) => port >= 1 && port <= 65535))];
}

function webPorts(readme: string): number[] {
  return extractWebPortCandidates(readme);
}

/** 识别 "namespace/name:tag" 或官方镜像名，并保留 registry 域名。 */
function parseImageQuery(query: string): { repository: string; tag?: string } | null {
  const value = query.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._/-]*(?::[a-z0-9._-]+)?$/.test(value)) return null;
  const first = value.split('/')[0];
  const hasRegistry = first.includes('.') || first.includes(':') || first === 'localhost';
  const parts = value.split('/');
  if (!hasRegistry && parts.length < 2) return null; // 官方库镜像没有命名空间时按项目名处理
  const last = parts[parts.length - 1];
  const tagIndex = last.lastIndexOf(':');
  const repository = tagIndex > 0 ? `${parts.slice(0, -1).concat(last.slice(0, tagIndex)).join('/')}` : value;
  const tag = tagIndex > 0 ? last.slice(tagIndex + 1) : undefined;
  if (!/^[a-z0-9][a-z0-9._/-]+$/.test(repository)) return null;
  return { repository, tag };
}

async function dockerHubSources(repository: string, tag?: string): Promise<ResearchEvidence> {
  const hasRegistry = repository.split('/')[0].includes('.') || repository.split('/')[0] === 'localhost';
  if (hasRegistry) return emptyEvidence();
  const url = tag
    ? `https://hub.docker.com/v2/repositories/${repository}/tags/${tag}`
    : `https://hub.docker.com/v2/repositories/${repository}`;
  const payload = await getJson(url) as Record<string, unknown> | null;
  if (!payload) return emptyEvidence();
  const full = typeof payload.full_description === 'string' ? payload.full_description : '';
  const description = typeof payload.description === 'string' ? payload.description : '';
  const snippet = full ? composeSnippet(full) : '';
  const hints = full ? deploymentHints(full) : '';
  const excerpt = [
    clean(description, 500),
    snippet,
    hints || clean(full, 1800),
  ].filter(Boolean).join('\n').slice(0, 5200)
    || `Docker Hub 已确认公开镜像 ${repository}${tag ? `:${tag}` : ''} 存在。`;
  return {
    sources: [{
      title: `Docker Hub · ${repository}${tag ? `:${tag}` : ''}`,
      url: `https://hub.docker.com/r/${repository}`,
      excerpt,
    }],
    composeSnippets: snippet ? [snippet] : [],
    webPorts: full ? webPorts(full) : [],
  };
}

/**
 * Docker Hub 网页 API 不可达时的兜底证据来源：走镜像加速器（registry 代理）的 /v2/ API。
 * 能确定性地确认镜像/标签是否存在，并从 config labels 拿到 OCI 描述与上游地址；
 * 这与拉镜像用的是同一批加速器端点（设置里的 mirror/customMirror）。
 */
function mirrorEndpoint(mirror?: string): string | null {
  const value = (mirror ?? '').trim();
  if (!value) return null;
  const option = MIRROR_OPTIONS.find((item) => item.id === value);
  if (option) return option.endpoint;
  // 自定义加速器直接传 host（与拉镜像的 resolveImage 同一来源）。
  const host = value.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return /^[a-z0-9.-]+(?::\d+)?$/i.test(host) ? `https://${host}/v2/` : null;
}

/** registry 401 时按 WWW-Authenticate 匿名拉取 token 后重试一次（官方源需要；多数加速器免 token）。 */
async function registryAuth(authHeader: string, repository: string): Promise<string | null> {
  try {
    const realm = /realm="([^"]+)"/i.exec(authHeader)?.[1];
    if (!realm) return null;
    const url = new URL(realm);
    // service/scope 必须原样带上：缺 service 时部分加速器签发的 token 无效，manifest 重试仍 401。
    const service = /service="([^"]+)"/i.exec(authHeader)?.[1];
    if (service) url.searchParams.set('service', service);
    url.searchParams.set('scope', `repository:${repository}:pull`);
    const response = await outboundFetch(url.toString(), { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) return null;
    const payload = await response.json() as { token?: string; access_token?: string };
    return payload.token ?? payload.access_token ?? null;
  } catch {
    return null;
  }
}

async function registryManifest(endpoint: string, repository: string, reference: string, token?: string): Promise<{ status: number; manifest?: Record<string, unknown>; authHeader?: string }> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: [
      'application/vnd.oci.image.index.v1+json',
      'application/vnd.oci.image.manifest.v1+json',
      'application/vnd.docker.distribution.manifest.list.v2+json',
      'application/vnd.docker.distribution.manifest.v2+json',
    ].join(', '),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await outboundFetch(`${endpoint}${repository}/manifests/${reference}`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  } catch {
    return { status: 0 };
  }
  const authHeader = /bearer\s+/i.test(response.headers.get('www-authenticate') ?? '')
    ? response.headers.get('www-authenticate') ?? undefined
    : undefined;
  if (response.ok) {
    try {
      return { status: response.status, manifest: await response.json() as Record<string, unknown> };
    } catch {
      return { status: response.status };
    }
  }
  return { status: response.status, ...(authHeader ? { authHeader } : {}) };
}

async function registryConfig(endpoint: string, repository: string, manifest: Record<string, unknown>, token?: string): Promise<{ labels: Record<string, string>; exposedPorts: string[] }> {
  const config = manifest.config as { digest?: unknown } | undefined;
  if (!config || typeof config.digest !== 'string') return { labels: {}, exposedPorts: [] };
  try {
    const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/octet-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await outboundFetch(`${endpoint}${repository}/blobs/${config.digest}`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) return { labels: {}, exposedPorts: [] };
    const blob = await response.json() as { config?: { labels?: Record<string, unknown>; exposedPorts?: Record<string, unknown> } };
    const labels = Object.fromEntries(Object.entries(blob.config?.labels ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0));
    // ExposedPorts 是镜像构建时的确定性元数据（如 {"9000/tcp":{}}），比 AI 臆测可靠。
    const exposedPorts = Object.keys(blob.config?.exposedPorts ?? {})
      .map((key) => key.trim().toLowerCase())
      .filter((key) => /^\d{1,5}\/(?:tcp|udp)$/.test(key));
    return { labels, exposedPorts };
  } catch {
    return { labels: {}, exposedPorts: [] };
  }
}

/** 多架构 manifest index/list 下钻到 linux/amd64（缺省取第一项），返回单平台 manifest。 */
async function resolvePlatformManifest(endpoint: string, repository: string, manifest: Record<string, unknown>, token?: string): Promise<Record<string, unknown>> {
  const type = typeof manifest.mediaType === 'string' ? manifest.mediaType : '';
  const isIndex = type.includes('index') || type.includes('list') || Array.isArray(manifest.manifests);
  if (!isIndex) return manifest;
  const entries = (manifest.manifests as Array<Record<string, unknown>>) ?? [];
  const amd64 = entries.find((item) => {
    const platform = item.platform as { architecture?: unknown; os?: unknown } | undefined;
    return platform?.architecture === 'amd64' && (platform?.os === undefined || platform?.os === 'linux');
  }) ?? entries[0];
  if (!amd64 || typeof amd64.digest !== 'string') return manifest;
  const next = await registryManifest(endpoint, repository, amd64.digest, token);
  return next.manifest ?? manifest;
}

/**
 * 加速器 registry 证据收集，带多加速器接力：先试用户配置的端点，
 * 不通（401 无 token / 403 / 429 / 网络故障）就依次换其它加速器——
 * 实测各加速器可用性差异很大（同一镜像 DaoCloud 403、Sparkcr 限流、1ms.run 可用）。
 * 全部可达加速器均 404 才认定为「镜像不存在」（确定性否定证据）。
 */
async function registryMirrorWithFallback(repository: string, tag: string, configured?: string): Promise<{ evidence: ResearchEvidence; missing?: boolean }> {
  const order: string[] = [];
  if (configured?.trim()) order.push(configured.trim());
  for (const item of MIRROR_OPTIONS) if (!order.includes(item.id)) order.push(item.id);
  let missing = false;
  for (const id of order) {
    const endpoint = mirrorEndpoint(id);
    if (!endpoint) continue;
    const result = await registryMirrorSources(repository, tag, endpoint);
    if (result.evidence.sources.length) return result;
    if (result.missing) missing = true;
  }
  return { evidence: emptyEvidence(), ...(missing ? { missing: true } : {}) };
}

async function registryMirrorSources(repository: string, tag: string, endpoint: string): Promise<{ evidence: ResearchEvidence; missing?: boolean }> {
  const reference = tag || 'latest';
  let first = await registryManifest(endpoint, repository, reference);
  let token: string | undefined;
  if (first.status === 401 && first.authHeader) {
    token = (await registryAuth(first.authHeader, repository)) ?? undefined;
    if (token) first = await registryManifest(endpoint, repository, reference, token);
  }
  if (first.status === 404) {
    // 加速器对不存在的仓库/标签返回 404（registry 协议语义），这是确定性的否定证据。
    return { evidence: emptyEvidence(), missing: true };
  }
  if (!first.manifest) return { evidence: emptyEvidence() };
  const resolved = await resolvePlatformManifest(endpoint, repository, first.manifest, token);
  const { labels, exposedPorts } = await registryConfig(endpoint, repository, resolved, token);
  const description = labels['org.opencontainers.image.description'] ?? '';
  const sourceUrl = labels['org.opencontainers.image.source'] ?? labels['org.opencontainers.image.documentation'] ?? '';
  const excerpt = [
    `已通过镜像加速器 registry API 确认镜像 ${repository}:${reference} 存在。`,
    clean(description, 500),
    exposedPorts.length ? `镜像元数据（Dockerfile ExposedPorts）声明暴露端口：${exposedPorts.join('、')}；可作为 Web 入口候选，但非必然是 Web 端口。` : '',
    sourceUrl ? `上游地址：${sourceUrl}` : '',
    `加速器端点：${endpoint.replace(/\/+$/, '')}`,
  ].filter(Boolean).join('\n');
  return {
    evidence: {
      sources: [{
        title: `镜像加速器 · ${repository}:${reference}`,
        url: `https://hub.docker.com/r/${repository}`,
        excerpt,
      }],
      composeSnippets: [],
      webPorts: exposedPorts
        .map((key) => Number(key.split('/')[0]))
        .filter((port) => port >= 1 && port <= 65535),
    },
  };
}

/** 项目名没有命名空间时，先通过 Docker Hub 搜索发现真实镜像，避免模型臆造 owner/image。 */
async function dockerHubProjectSources(query: string): Promise<ResearchEvidence> {
  const payload = await getJson(`https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(query)}&page_size=5`) as {
    results?: Array<{ repo_name?: unknown; is_official?: unknown }>;
  } | null;
  const needle = query.trim().toLowerCase();
  const repositories = [...new Set((payload?.results ?? []).flatMap((item) => {
    if (typeof item.repo_name !== 'string') return [];
    const raw = item.repo_name.trim().toLowerCase();
    if (raw.split('/').pop() !== needle || !/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/.test(raw)) return [];
    return [item.is_official === true && !raw.includes('/') ? `library/${raw}` : raw];
  }))].slice(0, 3);
  const matches = await Promise.all(repositories.map((repository) => dockerHubSources(repository)));
  return {
    sources: matches.flatMap((item) => item.sources),
    composeSnippets: matches.flatMap((item) => item.composeSnippets),
    webPorts: [...new Set(matches.flatMap((item) => item.webPorts))],
  };
}

async function githubSources(query: string, directRepository?: string): Promise<{
  sources: AiResearchSource[];
  composeSnippets: string[];
  webPorts: number[];
}> {
  // namespace/name 往往同时就是官方 GitHub 仓库；项目名则先查精确名称，避免把“提到该项目”的仓库当成本体。
  const direct = directRepository && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(directRepository)
    && !directRepository.split('/')[0].includes('.') ? directRepository : undefined;
  const [exactSearch, composeSearch] = await Promise.all([
    direct ? Promise.resolve(null) : getJson(`https://api.github.com/search/repositories?q=${encodeURIComponent(`${query} in:name`)}&per_page=5`),
    getJson(`https://api.github.com/search/repositories?q=${encodeURIComponent(`${query} docker compose`)}&per_page=5`),
  ]) as Array<{ items?: Array<{ full_name?: string }> } | null>;
  // 只保留仓库名与查询精确同名（或用户显式指定的仓库），剔除同组织兄弟产品与 fork：
  // 例如查 1panel 时 MaxKB/CordysCRM 会污染端口，查 dockhand 时 mcp-dockhand 会给出 8080。
  const needle = query.trim().toLowerCase();
  const repoName = (fullName: string) => fullName.split('/').pop()?.toLowerCase() ?? '';
  const exactNames = (exactSearch?.items ?? [])
    .flatMap((item) => typeof item.full_name === 'string' ? [item.full_name] : [])
    .filter((name) => repoName(name) === needle || repoName(name) === `${needle}-docker`);
  const composeNames = (composeSearch?.items ?? [])
    .flatMap((item) => typeof item.full_name === 'string' ? [item.full_name] : [])
    .filter((name) => repoName(name) === needle || repoName(name) === `${needle}-docker`);
  const names = [...new Set([
    direct,
    ...exactNames,
    ...composeNames,
  ].filter((item): item is string => Boolean(item)))].slice(0, 3);
  // 仓库之间并行读取；单个仓库的 Raw/README API 故障不会拖住或清空其它仓库证据。
  const repositories = await Promise.all(names.map(async (fullName): Promise<ResearchEvidence> => {
    const item = await getJson(`https://api.github.com/repos/${fullName}`) as {
      full_name?: string; html_url?: string; description?: string; default_branch?: string;
    } | null;
    if (!item?.full_name || !item.html_url) return emptyEvidence();
    const branch = item.default_branch ?? 'main';
    const readme = await githubReadme(item.full_name, branch);
    const readmeSnippet = readme ? composeSnippet(readme) : '';
    // README 之外再查仓库根目录常见 Compose 文件；raw 不可达时由现有 404 快速跳过。
    const composeFiles = await Promise.all(['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].map(async (file) => {
      const text = await getText(`https://raw.githubusercontent.com/${item.full_name}/${branch}/${file}`);
      if (!text || !/services:/.test(text) || !/image:/.test(text)) return null;
      return { file, text: text.trim().slice(0, 3500), url: `${item.html_url}/blob/${branch}/${file}` };
    }));
    const composeFile = composeFiles.find((value): value is { file: string; text: string; url: string } => Boolean(value));
    const snippets = [readmeSnippet, composeFile?.text].filter((value): value is string => Boolean(value));
    const evidence = [...snippets, readme ? deploymentHints(readme) : ''].filter(Boolean).join('\n');
    return {
      sources: [
        {
          title: `GitHub · ${item.full_name}`,
          url: item.html_url,
          excerpt: [clean(item.description ?? '', 300), evidence].filter(Boolean).join('\n').slice(0, 5200),
        },
        ...(composeFile ? [{
          title: `GitHub · ${item.full_name}/${composeFile.file}`,
          url: composeFile.url,
          excerpt: composeFile.text.slice(0, 5200),
        }] : []),
      ],
      composeSnippets: snippets,
      webPorts: [...new Set([
        ...(readme ? webPorts(readme) : []),
        ...(composeFile ? webPorts(composeFile.text) : []),
      ])],
    };
  }));
  return {
    sources: repositories.flatMap((item) => item.sources),
    composeSnippets: repositories.flatMap((item) => item.composeSnippets),
    webPorts: [...new Set(repositories.flatMap((item) => item.webPorts))],
  };
}

/**
 * 服务端真实检索 Docker Hub 与 GitHub README，提取可用于生成模板的 Compose 片段。
 * Docker Hub 网页 API 不可达时，走镜像加速器的 registry /v2/ API 兜底（与拉镜像同一批端点），
 * 能确认镜像存在性并读取 OCI labels；外网完全不可用时返回空来源，AI 生成仍可继续，但会明确标注证据不足。
 */
export async function researchDeployment(query: string, mirror?: string): Promise<DeploymentResearch> {
  const cleanQuery = query.trim().slice(0, 200);
  const image = parseImageQuery(cleanQuery);
  const keyword = image ? image.repository.split('/').pop() ?? cleanQuery : cleanQuery;
  const [dockerImage, dockerProject, github] = await Promise.all([
    image ? dockerHubSources(image.repository, image.tag) : Promise.resolve(emptyEvidence()),
    image ? Promise.resolve(emptyEvidence()) : dockerHubProjectSources(cleanQuery),
    githubSources(keyword, image?.repository),
  ]);
  // hub.docker.com 网页 API 无果时，用加速器 registry API 兜底（与拉镜像同一批端点，多加速器接力）。
  // Docker Hub 官方镜像需要 library/ 前缀，但 parseImageQuery 只认带命名空间的查询，这里天然满足。
  let registry: { evidence: ResearchEvidence; missing?: boolean } | null = null;
  if (image && !dockerImage.sources.length) {
    registry = await registryMirrorWithFallback(image.repository, image.tag ?? '', mirror);
  }
  const sources = [...dockerImage.sources, ...dockerProject.sources, ...github.sources, ...(registry?.evidence.sources ?? [])];
  const summary = sources.length
    ? `已从 Docker Hub / GitHub / 镜像加速器读取 ${sources.length} 个公开来源，优先采用带 Compose 示例且与镜像一致的方案。`
    : registry?.missing && image
      ? `镜像加速器 registry API 确认 ${image.repository}:${image.tag ?? 'latest'} 不存在（404）；请核对镜像名与标签拼写，或确认该仓库已公开推送。`
      : registry
        ? '外网资料暂时不可用：Docker Hub / GitHub 与各镜像加速器 registry API 均未取得证据，只能依据模型知识生成候选；请重点核对镜像名和端口后再验证。'
        : '外网资料暂时不可用，只能依据模型知识生成候选；请重点核对镜像名和端口后再验证。';
  return {
    query: cleanQuery,
    kind: image ? 'image' : 'project',
    sources,
    composeSnippets: [...dockerImage.composeSnippets, ...dockerProject.composeSnippets, ...github.composeSnippets],
    webPorts: [...new Set([...dockerImage.webPorts, ...dockerProject.webPorts, ...github.webPorts])],
    summary,
  };
}

/**
 * 只读探测镜像支持的 CPU 架构：读 registry manifest（index/list 的 platform 字段，
 * 单架构 manifest 读 config blob 的 architecture），不拉取镜像、不落盘。
 * 用于前端提示「该镜像是否支持本机架构」，避免多架构镜像在部署时才卡在 manifest 匹配。
 * 任何网络/鉴权失败都返回 found=false，由前端静默隐藏，绝不阻塞主流程。
 */
export async function inspectImageArchitectures(image: string, mirror?: string): Promise<ImageArchResult> {
  const localArch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const localOs = process.platform === 'win32' ? 'linux' : process.platform;
  const local = `${localOs}/${localArch}`;
  const checkedAt = new Date().toISOString();
  const empty: ImageArchResult = { image, local, architectures: [], compatible: null, found: false, checkedAt };

  const parsed = parseImageQuery(image);
  if (!parsed) return empty;
  const { repository, tag } = parsed;
  const reference = tag ?? 'latest';
  const firstSegment = repository.split('/')[0] ?? '';
  const isDockerHub = !firstSegment.includes('.') && !firstSegment.includes(':') && firstSegment !== 'localhost';
  // 候选端点：Docker Hub 镜像优先用户加速器再逐个兜底；带域名的仓库（ghcr.io/quay.io 等）直连其 registry。
  const endpoints: string[] = isDockerHub
    ? [...new Set([mirrorEndpoint(mirror), ...MIRROR_OPTIONS.map((item) => item.endpoint)].filter((item): item is string => Boolean(item)))]
    : [`https://${firstSegment}/v2/`];
  const hubRepository = isDockerHub && !repository.includes('/') ? `library/${repository}` : repository;
  const remoteRepo = isDockerHub ? hubRepository : repository.split('/').slice(1).join('/');
  if (!remoteRepo) return empty;

  for (const endpoint of endpoints) {
    let first = await registryManifest(endpoint, remoteRepo, reference);
    let token: string | undefined;
    if (first.status === 401 && first.authHeader) {
      token = (await registryAuth(first.authHeader, remoteRepo)) ?? undefined;
      if (token) first = await registryManifest(endpoint, remoteRepo, reference, token);
    }
    if (!first.manifest) continue;
    const manifest = first.manifest;
    const entries = manifest.manifests as Array<{ platform?: { architecture?: unknown; os?: unknown } }> | undefined;
    let architectures: string[] = [];
    if (Array.isArray(entries) && entries.length) {
      architectures = [...new Set(entries
        .map((item) => item.platform?.architecture)
        .filter((value): value is string => typeof value === 'string' && value.length > 0 && value.toLowerCase() !== 'unknown'))];
    } else {
      // 单架构 manifest：architecture 在 config blob 内。
      const config = manifest.config as { digest?: unknown } | undefined;
      if (config && typeof config.digest === 'string') {
        try {
          const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/octet-stream' };
          if (token) headers.Authorization = `Bearer ${token}`;
          const response = await outboundFetch(`${endpoint}${remoteRepo}/blobs/${config.digest}`, {
            headers, signal: AbortSignal.timeout(6000),
          });
          if (response.ok) {
            const blob = await response.json() as { architecture?: unknown };
            if (typeof blob.architecture === 'string' && blob.architecture) architectures = [blob.architecture];
          }
        } catch { /* 读不到 config 就当作未知，不影响主流程 */ }
      }
    }
    if (!architectures.length) continue;
    return {
      image, local, architectures,
      compatible: architectures.includes(localArch) ? true : false,
      found: true, checkedAt,
    };
  }
  return empty;
}
