/** 应用分类为开放字符串，支持 AI 生成的自定义分类。 */
export type Category = string;

export interface PortMapping {
  host: number;
  container: number;
  protocol?: 'tcp' | 'udp';
  label?: string;
}

export interface VolumeMapping {
  /** 相对目录名：落在「默认数据目录/<容器名>/」下；也可在安装前改为宿主机绝对路径 */
  path: string;
  /** 容器内挂载点 */
  mount: string;
  mode?: 'rw' | 'ro';
  label?: string;
  /** 仅对 EDock 自动创建的目录设置属主；外部绝对路径永不自动 chown */
  owner?: { uid: number; gid: number };
  /** 多容器项目内跨服务共享的卷，归属项目根而不是单个服务根 */
  shared?: string;
}

/** 安装后的真实服务探针；HTTP 地址使用容器内端口，不依赖镜像是否声明 EXPOSE。 */
export interface AppProbe {
  type: 'http' | 'tcp' | 'exec';
  /** 缺省取 webPort 或第一个 TCP 映射 */
  port?: number;
  /** 首启初始化等场景的备用 TCP 入口；必须同样已映射，不生成长期 Web 链接 */
  fallbackPorts?: number[];
  path?: string;
  /** 仅内置数据库模板使用；自定义模板不能注入任意执行探针 */
  command?: string[];
  timeoutSeconds?: number;
  expectedStatus?: number[];
}

export interface AppTemplate {
  id: string;
  name: string;
  category: Category;
  icon: string;
  tagline: string;
  image: string;
  /** 用户显式版本或 Compose 原始镜像锁：自动修复不得改 tag/digest，失败时保留真实错误。 */
  imagePinned?: boolean;
  ports: PortMapping[];
  /** “打开应用”使用的容器内 Web 端口；缺省取第一个 TCP 映射 */
  webPort?: number;
  /** 数据库等纯 TCP 服务不生成“打开网页”链接 */
  serviceType?: 'web' | 'tcp';
  /** 安装与入库前的真实服务检查 */
  probe?: AppProbe;
  volumes: VolumeMapping[];
  env: Record<string, string>;
  caps?: string[];
  /** 仅受信任的内置 Docker 管理模板可声明；自定义模板 schema 会剥离此字段 */
  dockerSocket?: boolean;
  /** 仅受信任内置模板可指定容器入口参数（如思源笔记的 serve 子命令）；自定义模板 schema 会剥离此字段 */
  command?: string;
  /** 仅受信任内置模板可覆盖容器 Entrypoint（如 trend-radar 的配置预置 shell）；自定义模板 schema 会剥离此字段 */
  entrypoint?: string;
  /** 用户定义的 Docker 网络；EDock 会自动创建 User-defined bridge */
  network?: string;
  /**
   * 官方要求 host 网络的模板（如 Home Assistant/Pi-hole DHCP/Plex 发现）。
   * AI 自报默认剥离；确定性 Compose 证据或用户明确提交的受控验证/入库入口可保留。
   * host 模式下容器直接占用宿主端口，不生成端口映射，端口不可修改。
   */
  networkMode?: 'host';
  /**
   * 宿主设备透传（如 /dev/dri:/dev/dri 或 /dev/dri）。仅部署原文（docker run --device /
   * Compose devices）确定性证据或用户明确提交的受控入口可保留；AI 自报默认剥离。
   */
  devices?: string[];
  /**
   * privileged 模式：比 host 网络更强的权限声明，仅用户部署原文明确写出时保留，
   * AI 与默认清洗一律剥离。启用后不再叠加 CapDrop/no-new-privileges（Docker 视为冲突）。
   */
  privileged?: true;
  /**
   * 少数镜像（如 DeepSeek Harness 的 Caddy+goshu 启动链）在 CapDrop ALL 下即使补回全部
   * 常用 capability 仍无法完成启动。仅内置可信模板可声明，保留 Docker 默认 capability 集合。
   * AI/自定义模板 schema 会剥离此字段，安全基线不变。
   */
  noCapDrop?: boolean;
  /** 已存在但非 EDock 创建的容器名，用于避免重复安装 */
  aliases?: string[];
  docs: string;
  notes?: string;
  tags?: string[];
  hasSecret?: boolean;
  /** 由 AI 或用户手动添加的模板 */
  custom?: boolean;
  source?: 'builtin' | 'custom' | 'ai';
  /** 可选：安装时显示的默认镜像版本，缺省为 latest */
  tag?: string;
  /** 可选：多容器 Compose 项目定义（存在时按项目方式安装） */
  stack?: ComposeStack;
  /** 已存在的外部 Compose 项目，只读展示，不允许 EDock 部分启停或卸载 */
  externalComposeProject?: string;
}

/** 一个 Compose 项目中的单个服务 */
export interface ComposeService {
  id: string;
  name: string;
  image: string;
  tag?: string;
  ports: PortMapping[];
  volumes: VolumeMapping[];
  env: Record<string, string>;
  caps?: string[];
  network?: string;
  command?: string;
  /** 受信任内置项目可指定入口程序；自定义模板不能注入 */
  entrypoint?: string;
  /** 受信任内置项目的一次性初始化脚本，作为 bash -c 的单个参数执行 */
  script?: string;
  /** 一次性任务：以退出码 0 为成功，不要求容器持续运行 */
  oneShot?: boolean;
  probe?: AppProbe;
  /** 依赖的其它服务 id，按顺序启动 */
  dependsOn?: string[];
  hasSecret?: boolean;
}

/** 多容器项目：一次安装创建多个容器并共享网络 */
export interface ComposeStack {
  network: string;
  /** 真正提供 Web 入口的服务，不能用第一个数据库服务代替 */
  webService: string;
  services: ComposeService[];
}

export type OneShotStatus =
  | 'missing'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'recycled'
  | 'unrecorded';

/** 项目内单个服务的运行状态 */
export interface StackServiceStatus {
  id: string;
  name: string;
  installed: boolean;
  status: AppStatus;
  /** 一次性初始化任务的真实退出码；0 才表示完成。 */
  exitCode?: number;
  /** 一次性任务的生命周期；recycled 只用于已有持久化成功记录，unrecorded 不表示成功。 */
  oneShotStatus?: OneShotStatus;
  containerName: string;
  openUrl?: string;
}

export type AppStatus = 'running' | 'exited' | 'paused' | 'created' | 'unknown';

/** 宿主机上已被占用的端口；用于安装前端口冲突提示。 */
export interface HostPortUse {
  port: number;
  protocol: 'tcp' | 'udp';
  container: string;
  /** container=运行中容器占用；host=宿主机系统服务监听；reserved=系统保留端口（未占用但建议避开）。 */
  source?: 'container' | 'host' | 'reserved';
}

export interface CatalogApp extends AppTemplate {
  installed: boolean;
  managed: boolean;
  status: AppStatus;
  containerName?: string;
  openUrl?: string;
  /** 安装后容器的实际端口映射（来自 Docker 实时查询）；记录值可能因安装时端口冲突改配而过期，展示优先用本字段。 */
  livePorts?: AppTemplate['ports'];
  hasSecret: boolean;
  stackServices?: StackServiceStatus[];
  /** 旧版一次性任务容器已回收但没有退出结果时，明确提示初始化历史不可证明。 */
  stackWarning?: string;
}

export interface AiSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** 返回给前端的版本，永不包含 API Key */
export interface PublicAiSettings {
  baseUrl: string;
  model: string;
  configured: boolean;
}

export interface Settings {
  mirror: string;
  customMirror: string;
  /** 一键安装时使用的宿主机默认数据目录；可在设置页修改，无需重建容器 */
  dataRoot: string;
  /** 用户在设置页额外放行的宿主机目录；部署时的白名单始终生效 */
  allowedHostPaths: string[];
  /**
   * EDock 自身出站 HTTP 请求使用的代理（http(s)://[user:pass@]host:port），空字符串表示直连。
   * 只作用于探测/检索/AI 接口等应用内请求；dockerd 拉镜像仍由镜像加速器设置控制。
   */
  proxyUrl: string;
  ai: AiSettings;
  updatedAt: string;
}

export interface PublicSettings {
  mirror: string;
  customMirror: string;
  dataRoot: string;
  allowedHostPaths: string[];
  /** 代理是否配置；凭据永不回显给前端 */
  proxyConfigured: boolean;
  /** 脱敏后的代理地址（密码以 ****** 代替），仅用于展示 */
  proxyDisplay: string;
  ai: PublicAiSettings;
  updatedAt: string;
}

export interface AiResearchSource {
  title: string;
  url: string;
  excerpt: string;
}

export interface AiTemplateCandidate {
  id: string;
  template: AppTemplate;
  summary: string;
  confidence: 'high' | 'medium' | 'low';
  sources: AiResearchSource[];
  /** 已存在于内置目录时给出 appId，前端可直接跳转，不必重复入库。 */
  builtinAppId?: string;
}

export interface AiComposeImport {
  template: AppTemplate;
  sourceService: string;
  notes: string[];
}

export interface AiReviewFinding {
  severity: 'info' | 'warning' | 'critical';
  category: string;
  message: string;
  suggestion?: string;
}

export interface AiReviewResult {
  status: 'passed' | 'warnings' | 'blocked' | 'unavailable';
  summary: string;
  findings: AiReviewFinding[];
}

export interface TemplateRepairRecord {
  /** 第几轮修复（从 1 开始） */
  attempt: number;
  /** 触发本轮修复的真实试跑失败摘要 */
  error: string;
  /** AI 给出的修复说明 */
  summary: string;
  /** 字段级变更摘要（如 image、env.SEARXNG_BASE_URL） */
  changes: string[];
}

export interface TemplateValidationReport {
  hash: string;
  checkedAt: string;
  canSave: boolean;
  token?: string;
  staticChecks: string[];
  ai: AiReviewResult;
  runtime: { ok: boolean; probe: string; durationMs: number; error?: string };
  /** AI 自动修复循环历史：真实试跑失败后由 AI 修复模板并重试的记录，仅单容器模板启用 */
  repairs?: TemplateRepairRecord[];
  /** 未配置 AI、无有效变更、达到上限等原因导致循环终止时，向用户明确说明 */
  repairStopReason?: string;
  /** 验证失败时 AI 结合真实错误给出的通俗解释与下一步建议；不替代真实结论，仅失败时生成 */
  failureHelp?: { explanation: string; nextSteps: string[] };
}

export interface AiDiagnoseReport {
  status: 'passed' | 'warnings' | 'critical' | 'unavailable';
  summary: string;
  findings: AiReviewFinding[];
  actions: string[];
}

export interface UpdateCheckResult {
  image: string;
  repo: string;
  currentTag: string;
  latestTag?: string;
  upToDate?: boolean;
  floating: boolean;
  checkedAt: string;
  error?: string;
}

/** 镜像架构探测结果：从 registry manifest 读取，不拉取镜像。 */
export interface ImageArchResult {
  image: string;
  /** 本机平台，如 linux/amd64。 */
  local: string;
  /** 镜像 manifest 声明支持的架构列表（如 amd64、arm64）。 */
  architectures: string[];
  /** 本机架构是否在镜像支持列表内；无法判断时为 null。 */
  compatible: boolean | null;
  /** 是否成功读到 manifest；false 时前端应隐藏架构提示而非报错。 */
  found: boolean;
  checkedAt: string;
}

/** 详情页部署版本候选；网络不可用时仍返回默认标签，并携带 error 供手动输入回退。 */
export interface ImageTagListResult {
  image: string;
  registry: string;
  repo: string;
  defaultTag: string;
  tags: string[];
  source: 'docker-hub' | 'registry' | 'fallback';
  checkedAt: string;
  error?: string;
}

export interface UpgradeAssessmentResult {
  risk: 'low' | 'medium' | 'high' | 'unknown';
  safe: boolean;
  summary: string;
  actions: string[];
}

/** 主机上与本应用同款（镜像同族）的外部容器；EDock 未管理。 */
export interface DuplicateContainerInfo {
  name: string;
  state: 'running' | 'exited' | 'paused' | 'created' | 'unknown';
  image: string;
  /** 形如 "8080:80/tcp" 的发布端口描述 */
  ports: string[];
}

export interface AppResourceRecord {
  version: 1;
  appId: string;
  /** 安装时的数据根目录，避免设置变化后从新路径反推删除范围 */
  dataRoot: string;
  /** 仅 EDock 默认数据根目录下的应用专属目录 */
  ownedDataRoots: string[];
  /** 外部媒体、下载和共享目录，任何卸载模式都不能删除 */
  preservedPaths: string[];
  containers: string[];
  /** 仅记录由本次安装新建的网络；复用网络不删除 */
  networks: string[];
  createdAt: string;
  /** 新版安装流程的状态；旧版记录缺省，只能按 unrecorded 兼容，不能反推初始化成功。 */
  stackStatus?: 'installing' | 'complete';
  /** 每个一次性任务退出码为 0 后立即持久化；容器之后被回收也仍有完成证据。 */
  oneShotCompletions?: Record<string, { exitCode: 0; finishedAt: string }>;
}

export interface UninstallPreview {
  appId: string;
  appName: string;
  hash: string;
  generatedAt: string;
  canPurge: boolean;
  /** 是否真的有可删除的 EDock 专属目录；false 时 purge 等价于只删容器/网络/密钥。 */
  hasOwnedData: boolean;
  containers: string[];
  networks: string[];
  ownedDataRoots: string[];
  preservedPaths: string[];
  warnings: string[];
}

export interface InstallResult {
  id: string;
  name: string;
  status: AppStatus;
  openUrl?: string;
  secret?: string;
  message: string;
}

export type JobStatus = 'running' | 'success' | 'error';
export type BackgroundJobKind = 'install' | 'validation';

export interface JobStep {
  key: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'error';
  message?: string;
}

export interface InstallJob {
  id: string;
  appId: string;
  appName: string;
  status: JobStatus;
  kind: BackgroundJobKind;
  steps: JobStep[];
  logs: string[];
  result?: InstallResult;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  /** 验证任务完成后用于把报告和规范化模板交还给创建它的界面。 */
  validationResult?: { report: TemplateValidationReport; template: AppTemplate };
}

export interface MirrorResult {
  id: string;
  label: string;
  endpoint: string;
  ok: boolean;
  latencyMs?: number;
  httpStatus?: number;
  error?: string;
}

export interface LoginRequest {
  password: string;
}

export interface AuthState {
  authenticated: boolean;
  version: string;
  dataRoot: string;
  dataRootDefault: string;
  containerDataRoot: string;
  dockerSocket: string;
  allowedHostPaths: string[];
  publicHost?: string;
  /** 本机拉取镜像使用的 Docker 平台，如 linux/amd64。 */
  platform?: string;
}
