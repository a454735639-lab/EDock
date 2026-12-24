import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import {
  Activity,
  ArrowUpRight,
  Box,
  BriefcaseBusiness,
  Check,
  ChevronRight,
  CircleAlert,
  CloudDownload,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileJson,
  FolderOpen,
  Github,
  Gauge,
  Globe2,
  Heart,
  Layers,
  LockKeyhole,
  LogOut,
  Moon,
  Network,
  Package,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Sparkles,
  Square,
  Star,
  Terminal,
  Trash2,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { CATEGORIES } from '../../shared/catalog';
import { applyImageTag, splitImageTag, withDefaultTag } from '../../shared/image';
import { defaultVolumeValues, volumeEditorGroups, volumeOptionOverrides, type VolumeEditorGroup } from '../../shared/volumes';
import { isJobDisplaySuccess, shouldNotifyInstallCompletion } from '../../shared/job-status';
import type { AiDiagnoseReport, AiTemplateCandidate, AppTemplate, AuthState, CatalogApp, DuplicateContainerInfo, HostPortUse, ImageArchResult, ImageTagListResult, InstallJob, MirrorResult, PublicSettings, TemplateValidationReport, UninstallPreview, UpdateCheckResult, UpgradeAssessmentResult } from '../../shared/types';
import { api, ApiError, type InstallOptionsPayload, type RuntimeInfo } from './api';

const HERO_SHOWCASE = [
  { id: 'litedock', name: 'LiteDock', tagline: '轻量 Docker 管理面板' },
  { id: 'hermes-agent', name: 'Hermes Agent', tagline: '多平台 AI 智能体网关' },
  { id: 'home-assistant', name: 'Home Assistant', tagline: '本地智能家居中枢' },
] as const;

const emptySettings: PublicSettings = {
  mirror: 'docker.m.daocloud.io',
  customMirror: '',
  dataRoot: '',
  allowedHostPaths: [],
  proxyConfigured: false,
  proxyDisplay: '',
  ai: { baseUrl: '', model: '', configured: false },
  updatedAt: '',
};

const emptyRuntime: RuntimeInfo = {
  socket: '',
  dataRoot: '',
  dataRootDefault: '',
  containerDataRoot: '',
  allowedHostPaths: [],
  deployedAllowedHostPaths: [],
  timezone: '',
  containerPrefix: 'edock-',
};

/** 剪贴板 API 在 NAS 常见的 HTTP 访问下不可用，回退到隐藏文本框复制并明确报告结果。 */
async function copyTextToClipboard(value: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // 权限被拒绝时继续尝试兼容回退。
    }
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  let copied = false;
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    copied = document.execCommand('copy');
  } finally {
    // execCommand 在部分浏览器中会直接抛异常，也必须移除临时节点并恢复焦点。
    textarea.remove();
    active?.focus();
  }
  if (!copied) throw new Error('浏览器未允许自动复制');
}

const CATEGORY_ICONS: Record<string, ReactNode> = {
  全部应用: <Box size={16} />,
  'AI 智能': <Sparkles size={16} />,
  系统管理: <Wrench size={16} />,
  网站建站: <Globe2 size={16} />,
  文件同步: <FolderOpen size={16} />,
  效率办公: <BriefcaseBusiness size={16} />,
  影音娱乐: <Play size={16} />,
  下载中心: <Download size={16} />,
  网络安全: <ShieldCheck size={16} />,
  自动化: <Zap size={16} />,
  开发工具: <Terminal size={16} />,
  数据库: <Database size={16} />,
  '多容器项目': <Layers size={16} />,
  自定义: <Package size={16} />,
  已安装: <Download size={16} />,
  我的收藏: <Heart size={16} />,
  设置: <Settings2 size={16} />,
};

function iconSlug(value: string | undefined): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

// 少量镜像名与 homarr 图标名不同的别名；默认直接用镜像末段即可命中。
const ICON_ALIASES: Record<string, string> = {
  notediscovery: 'notediscovery',
  dockhand: 'dockhand',
  '1panel': '1panel',
};

function iconCandidates(app: CatalogApp | AppTemplate): string[] {
  const imageBase = 'image' in app && app.image
    ? iconSlug(app.image.split('?')[0].split('/').pop()?.split(':')[0])
    : '';
  const values = [app.icon, imageBase, app.id, app.name].map(iconSlug).filter(Boolean);
  const expanded = values.flatMap((value) => {
    const alias = ICON_ALIASES[value];
    return alias ? [value, alias] : [value];
  });
  return [...new Set(expanded)].slice(0, 6);
}

/**
 * 每个候选图标名先试 EDock 内置图标（随应用打包，国内网络不依赖 jsdelivr），
 * 再回退 homarr CDN，最后才是首字母占位。
 */
function iconSrcCandidates(app: CatalogApp | AppTemplate): string[] {
  return iconCandidates(app).flatMap((slug) => slug === 'litedock'
    ? ['/icons/litedock.png']
    : [`/icons/app/${slug}.png`, `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/${slug}.png`]);
}

function fallbackIconStyle(seed: string, size: number): CSSProperties {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  // 简约清新风格：低饱和柔和色块 + 深色字，避免高饱和渐变方块在列表中喧宾夺主。
  const hue = hash % 360;
  return {
    width: size,
    height: size,
    fontSize: Math.max(13, Math.round(size * 0.38)),
    background: `hsl(${hue} 52% 92%)`,
    color: `hsl(${hue} 58% 38%)`,
  };
}

function AppIcon({ app, size = 46 }: { app: CatalogApp | AppTemplate; size?: number }) {
  const [attempt, setAttempt] = useState(0);
  const sources = iconSrcCandidates(app);
  const src = sources[attempt];
  if (!src) {
    const initials = app.name.split(/\s+/).slice(0, 2).map((word) => word.slice(0, 1)).join('').toUpperCase() || '?';
    return <div className="app-icon app-icon-fallback" style={fallbackIconStyle(app.name, size)}>{initials}</div>;
  }
  return (
    <img
      key={src}
      className="app-icon"
      src={src}
      alt={`${app.name} 图标`}
      width={size}
      height={size}
      loading="lazy"
      onError={() => setAttempt((value) => value + 1)}
    />
  );
}

/** 镜像架构兼容提示：只读探测 registry manifest，失败静默隐藏，不阻塞任何操作。 */
function ArchHint({ image, local }: { image: string; local?: string }) {
  const [result, setResult] = useState<ImageArchResult | null>(null);
  useEffect(() => {
    const value = image.trim();
    if (!value) { setResult(null); return; }
    let alive = true;
    const timer = window.setTimeout(() => {
      void api.inspectArchitecture(value).then((data) => { if (alive) setResult(data); }).catch(() => { if (alive) setResult(null); });
    }, 300);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [image]);
  if (!result?.found || !result.architectures.length) return null;
  const compatible = result.compatible === true;
  const localArch = (local || result.local).split('/').pop();
  return (
    <div className={`arch-hint ${compatible ? 'arch-ok' : 'arch-bad'}`} role="status">
      {compatible ? <Check size={13} /> : <CircleAlert size={13} />}
      <span>
        {compatible
          ? <>架构兼容 · 支持 {result.architectures.join(' / ')}，本机 {localArch}</>
          : <>架构不匹配 · 该镜像仅支持 {result.architectures.join(' / ')}，本机为 {localArch}，可能无法部署</>}
      </span>
    </div>
  );
}

function StatusPill({ app }: { app: CatalogApp }) {
  if (app.stack) {
    const oneShots = (app.stackServices ?? []).filter((item) => item.oneShotStatus);
    if (!app.installed) {
      const partial = app.stackServices?.some((item) => item.installed);
      return <span className={`status ${partial ? 'status-stopped' : 'status-idle'}`}>{partial ? '部分安装' : '未安装'}</span>;
    }
    if (oneShots.some((item) => item.oneShotStatus === 'failed')) {
      return <span className="status status-stopped">初始化失败</span>;
    }
    if (oneShots.some((item) => item.oneShotStatus === 'running' || item.oneShotStatus === 'pending')) {
      return <span className="status status-stopped">初始化中</span>;
    }
  }
  if (!app.installed) return <span className="status status-idle">未安装</span>;
  const running = app.status === 'running';
  return <span className={`status ${running ? 'status-running' : 'status-stopped'}`} title={app.stackWarning}>{running ? '运行中' : '已停止'}</span>;
}

/** 明确区分 EDock 部署的容器与用户自行安装的旧容器；自定义应用不再重复显示来源徽标。 */
function OriginBadge({ app }: { app: CatalogApp }) {
  if (!app.installed) return null;
  if (app.custom && app.managed) return null;
  return app.managed
    ? <span className="origin-pill origin-managed" title="由 EDock 部署并纳管，支持启停、重启、卸载与彻底清除">EDock 部署</span>
    : <span className="origin-pill origin-external" title="在主机上自行安装的外部容器；EDock 只能精确启停/移除容器，不会删除其数据与网络">外部容器</span>;
}

function LoginScreen({ onSuccess }: { onSuccess: () => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      await api.login(password);
      setPassword('');
      await onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="login-page">
      <section className="login-card">
        <div className="login-brand">
          <img className="brand-logo" src="/icons/edock-logo.jpg" alt="EDock 图标" width={46} height={46} />
          <div>
            <h1>EDock</h1>
            <p>Easy Docker · 通用容器应用商店</p>
          </div>
        </div>
        <form onSubmit={submit}>
          <label htmlFor="password">访问密码</label>
          <div className="password-field">
            <LockKeyhole size={18} />
            <input
              id="password"
              type="password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="输入部署时设置的密码"
              autoComplete="current-password"
            />
          </div>
          {error && <p className="form-error"><CircleAlert size={15} />{error}</p>}
          <button className="primary-button full" type="submit" disabled={submitting || !password}>
            {submitting ? '正在验证…' : '进入 EDock'}
          </button>
        </form>
        <p className="login-note">Easy Docker · 让容器安装像装 App 一样简单</p>
      </section>
    </main>
  );
}

function SkeletonList() {
  return (
    <div className="app-list" aria-busy="true">
      {Array.from({ length: 8 }).map((_, index) => (
        <div className="app-row skeleton-row" key={index}>
          <div className="skeleton skeleton-icon" />
          <div className="skeleton-lines">
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line short" />
          </div>
          <div className="skeleton skeleton-button" />
        </div>
      ))}
    </div>
  );
}

function AppRow({
  app,
  favorite,
  installing,
  onOpen,
  onInstall,
  onFavorite,
}: {
  app: CatalogApp;
  favorite: boolean;
  installing: boolean;
  onOpen: () => void;
  onInstall: () => void;
  onFavorite: () => void;
}) {
  return (
    <article className="app-row" onClick={onOpen} tabIndex={0} onKeyDown={(event) => event.key === 'Enter' && onOpen()}>
      <AppIcon app={app} />
      <div className="app-row-text">
        <div className="app-row-title">
          <h3>{app.name}</h3>
          <StatusPill app={app} />
          <OriginBadge app={app} />
          {app.stack && <span className="stack-pill">{app.stack.services.length} 容器</span>}
        </div>
        <p>{app.tagline}</p>
      </div>
      <div className="app-row-actions">
        <button
          className={`icon-button subtle ${favorite ? 'favorite-on' : ''}`}
          aria-label={favorite ? '取消收藏' : '收藏'}
          onClick={(event) => { event.stopPropagation(); onFavorite(); }}
        >
          <Star size={16} fill={favorite ? 'currentColor' : 'none'} />
        </button>
        {app.installed && app.openUrl ? (
          <a className="small-button" href={app.openUrl} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
            打开 <ArrowUpRight size={14} />
          </a>
        ) : (
          <button className={`small-button ${installing ? 'installing' : ''}`} disabled={app.installed} onClick={(event) => { event.stopPropagation(); onInstall(); }}>
            {app.installed ? '已安装' : installing ? '安装中' : '安装'}
          </button>
        )}
        <button className="icon-button subtle" aria-label={`查看 ${app.name} 详情`} onClick={(event) => { event.stopPropagation(); onOpen(); }}>
          <ChevronRight size={18} />
        </button>
      </div>
    </article>
  );
}

const CUSTOM_IMAGE_TAG = '__edock_custom_image_tag__';

function DetailDrawer({
  app,
  busy,
  runtime,
  favorite,
  installing,
  onClose,
  onInstall,
  onRedeploy,
  onOperate,
  onUninstall,
  onDeleteCustom,
  onFavorite,
}: {
  app: CatalogApp;
  busy: boolean;
  runtime: RuntimeInfo;
  favorite: boolean;
  installing: boolean;
  onClose: () => void;
  onInstall: (options: InstallOptionsPayload) => void;
  onRedeploy: (options: InstallOptionsPayload) => void;
  onOperate: (action: 'start' | 'stop' | 'restart') => void;
  onUninstall: (mode: 'containers' | 'purge', previewHash: string) => Promise<{ ok: boolean; message?: string; code?: string }>;
  onDeleteCustom: () => Promise<{ ok: boolean; message?: string }>;
  onFavorite: () => void;
}) {
  const [portValues, setPortValues] = useState<Record<number, string>>(() =>
    Object.fromEntries(app.ports.map((mapping, index) => {
      // 已安装应用优先展示 Docker 实时映射（安装时端口冲突改配会导致记录值过期）。
      const live = app.livePorts?.find((item) =>
        item.container === mapping.container && (item.protocol ?? 'tcp') === (mapping.protocol ?? 'tcp'));
      return [index, String(live?.host ?? mapping.host)];
    })),
  );
  const volumeGroups = useMemo(() => volumeEditorGroups(app), [app]);
  const [volumeValues, setVolumeValues] = useState<Record<string, string>>(() =>
    defaultVolumeValues(volumeGroups),
  );
  const [pickerVolume, setPickerVolume] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState('');
  // 密钥复制反馈：每个值各有复制按钮，只反馈被点的那一行。
  const [secretCopyState, setSecretCopyState] = useState<'idle' | 'ok' | 'failed'>('idle');
  const [secretCopyKey, setSecretCopyKey] = useState<string | null>(null);
  const secretCopyTimer = useRef<number | null>(null);
  const secretCopyRequest = useRef(0);
  useEffect(() => () => {
    if (secretCopyTimer.current !== null) window.clearTimeout(secretCopyTimer.current);
  }, []);
  const runtimeAllowedPaths = runtime.allowedHostPaths ?? [];
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [uninstallPreview, setUninstallPreview] = useState<UninstallPreview | null>(null);
  const [uninstallMode, setUninstallMode] = useState<'containers' | 'purge'>('containers');
  const [uninstallLoading, setUninstallLoading] = useState(false);
  const [uninstallError, setUninstallError] = useState('');
  const [confirmDeleteCustom, setConfirmDeleteCustom] = useState(false);
  const [deleteCustomLoading, setDeleteCustomLoading] = useState(false);
  const [deleteCustomError, setDeleteCustomError] = useState('');
  const [compose, setCompose] = useState<string | null>(null);
  const [composeDirty, setComposeDirty] = useState(false);
  const [composeApplied, setComposeApplied] = useState(false);
  const [composeMessage, setComposeMessage] = useState('');
  const [composePortWarnings, setComposePortWarnings] = useState<string[]>([]);
  const [logs, setLogs] = useState<string | null>(null);
  const [panel, setPanel] = useState<'none' | 'compose' | 'logs'>('none');
  const [panelBusy, setPanelBusy] = useState(false);
  const [redeployArmed, setRedeployArmed] = useState(false);
  const [diagnosis, setDiagnosis] = useState<AiDiagnoseReport | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnoseError, setDiagnoseError] = useState('');
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateLoading, setUpdateLoading] = useState(false);
  const [assessment, setAssessment] = useState<UpgradeAssessmentResult | null>(null);
  const [assessing, setAssessing] = useState(false);
  const versionService = app.stack?.services.find((service) => service.id === app.stack!.webService);
  const versionImage = versionService?.image ?? app.image;
  const defaultImageTag = versionService?.tag ?? app.tag ?? splitImageTag(versionImage).tag;
  const [imageTag, setImageTag] = useState(defaultImageTag);
  const [imageTagOptions, setImageTagOptions] = useState<ImageTagListResult | null>(null);
  const [imageTagLoading, setImageTagLoading] = useState(false);
  const [imageTagLoadError, setImageTagLoadError] = useState('');
  const [customTagMode, setCustomTagMode] = useState(false);
  const imageTagRequest = useRef(0);
  const [logService, setLogService] = useState<string>('');
  const [tagError, setTagError] = useState('');
  const [usedPorts, setUsedPorts] = useState<HostPortUse[] | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateContainerInfo[] | null>(null);
  const [secretInfo, setSecretInfo] = useState<{ secret?: string; store: Record<string, string> } | null>(null);
  const [secretLoading, setSecretLoading] = useState(false);
  const [secretError, setSecretError] = useState('');
  const displayImage = (() => {
    try { return applyImageTag(versionImage, imageTag || defaultImageTag); } catch { return withDefaultTag(versionImage); }
  })();
  const availableImageTags = useMemo(
    () => [...new Set([defaultImageTag, 'latest', ...(imageTagOptions?.tags ?? [])])],
    [defaultImageTag, imageTagOptions],
  );
  const showCustomTagInput = customTagMode || !availableImageTags.includes(imageTag);

  const loadImageTags = useCallback(async () => {
    const request = ++imageTagRequest.current;
    setImageTagLoading(true);
    setImageTagLoadError('');
    try {
      const result = await api.imageTags(app.id);
      if (request !== imageTagRequest.current) return;
      setImageTagOptions(result);
      setImageTagLoadError(result.error ?? '');
    } catch (err) {
      if (request !== imageTagRequest.current) return;
      setImageTagOptions(null);
      setImageTagLoadError(`${err instanceof Error ? err.message : '在线版本查询失败'}；可继续使用默认版本或手动输入`);
    } finally {
      if (request === imageTagRequest.current) setImageTagLoading(false);
    }
  }, [app.id]);

  useEffect(() => {
    if (app.installed) return;
    void loadImageTags();
    return () => { imageTagRequest.current += 1; };
  }, [app.id, app.installed, loadImageTags]);

  // 安装前端口冲突检测：读取真实 Docker 端口占用（不含本应用自身），纯确定性查询，不依赖 AI。
  useEffect(() => {
    if (app.installed) return;
    let alive = true;
    api.usedPorts()
      .then((list) => { if (alive) setUsedPorts(list); })
      .catch(() => { if (alive) setUsedPorts([]); });
    return () => { alive = false; };
  }, [app.id, app.installed]);

  // 同款容器检测：主机上是否已有与本应用同镜像族的存量容器（手动装的旧副本）。
  useEffect(() => {
    let alive = true;
    api.duplicates(app.id)
      .then((list) => { if (alive) setDuplicates(list); })
      .catch(() => { if (alive) setDuplicates([]); });
    return () => { alive = false; };
  }, [app.id]);

  /** 共存安装：冲突端口由服务端自动顺延到空闲高位端口。 */
  const installCoexist = () => {
    onInstall({ ...buildOptions(), conflictStrategy: 'coexist' });
  };

  /** 返回该端口映射当前的冲突提示；没有问题返回 null。tone: error=已占用，warn=保留端口建议。 */
  const portConflictHint = (index: number): { text: string; tone: 'error' | 'warn' } | null => {
    if (app.installed) return null;
    const mapping = app.ports[index];
    if (!mapping) return null;
    const value = Number(portValues[index]);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
    const protocol = mapping.protocol ?? 'tcp';
    // 本应用自己（含套装各服务）的容器不算冲突，只对比外部容器。
    const ownPrefix = `${runtime.containerPrefix}${app.id}`;
    const external = (usedPorts ?? [])
      .filter((use) => use.container !== app.containerName && !use.container.startsWith(ownPrefix));
    const hit = external.find((use) => use.port === value && use.protocol === protocol);
    if (hit) {
      if (hit.source === 'host') {
        return { text: `已被宿主机系统服务占用（${protocol.toUpperCase()}），常见如管理界面 80/443、SSH 22、SMB 445`, tone: 'error' };
      }
      return { text: `已被容器 ${hit.container} 占用（${hit.protocol.toUpperCase()}）`, tone: 'error' };
    }
    // 模板内不同映射抢同一个宿主机端口（同协议）也会安装失败。
    const duplicate = app.ports.some((other, otherIndex) =>
      otherIndex !== index
      && Number(portValues[otherIndex]) === value
      && (other.protocol ?? 'tcp') === protocol
      && mapping.container !== other.container);
    if (duplicate) return { text: '与同一模板中的其它端口映射冲突', tone: 'error' };
    // 系统保留端口：当前未被占用，但多数设备的管理/Web/文件服务使用 1-1023，仍建议避开。
    if (value < 1024) {
      return { text: '系统保留端口（1-1023），多数设备的管理服务会占用其中一部分；建议改用 1024 以上的高位端口', tone: 'warn' };
    }
    return null;
  };

  const previewPath = (value: string, group: VolumeEditorGroup): string => {
    const trimmed = value.trim();
    if (!trimmed) return '（默认）';
    if (/^\/|^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed;
    const ownerId = group.shared ?? (app.stack ? `${app.id}-${group.targets[0].serviceId}` : app.id);
    return `${runtime.dataRoot || metaDataRootFallback}/${runtime.containerPrefix}${ownerId}/${trimmed}`;
  };

  const invalidateCompose = () => {
    setComposeApplied(false);
    setComposeDirty(false);
    setComposePortWarnings([]);
    setComposeMessage('安装参数已变化；如需使用 Compose 编辑，请重新生成并校验。');
  };

  const updateImageTag = (next: string) => {
    setImageTag(next);
    invalidateCompose();
    try {
      applyImageTag(versionImage, next);
      setTagError('');
    } catch (err) {
      setTagError(err instanceof Error ? err.message : '版本不合法');
    }
  };

  const buildOptions = (): InstallOptionsPayload => {
    const ports: Record<string, number> = {};
    app.ports.forEach((mapping, index) => {
      const value = Number(portValues[index]);
      if (value && value !== mapping.host) ports[String(index)] = value;
    });
    const volumes = volumeOptionOverrides(volumeGroups, volumeValues);
    return composeApplied && compose
      ? { compose }
      : { ports, volumes, imageTag: imageTag.trim() || undefined };
  };

  const showPanel = async (next: 'compose' | 'logs') => {
    if (panel === next) {
      setPanel('none');
      return;
    }
    setPanelBusy(true);
    try {
      if (next === 'compose') {
        const options = buildOptions();
        delete options.compose;
        setCompose(await api.compose(app.id, options));
        setComposeDirty(false);
        setComposeApplied(false);
        setComposeMessage('可编辑端口、数据路径、既有环境变量和镜像版本；修改后必须先校验。');
      } else {
        setLogs(await api.logs(app.id, logService || undefined));
      }
      setPanel(next);
    } catch (err) {
      setLogs(err instanceof Error ? err.message : '获取失败');
      setPanel('logs');
    } finally {
      setPanelBusy(false);
    }
  };

  const applyComposeEdits = async () => {
    if (!compose) return;
    setPanelBusy(true);
    setComposeMessage('');
    setComposePortWarnings([]);
    try {
      const result = await api.validateCompose(app.id, compose);
      setCompose(result.compose);
      setComposeDirty(false);
      setComposeApplied(true);
      setComposePortWarnings(result.portWarnings ?? []);
      const customSecretNote = result.options.secretValues && Object.keys(result.options.secretValues).length
        ? ' 已识别自定义密钥，其值会以明文显示在此 Compose 中，请勿外传。'
        : '';
      setComposeMessage((app.installed
        ? '校验通过，编辑内容已转换为受限安装参数；点击「重新部署」即可移除旧容器（数据保留）并用新配置重建。'
        : '校验通过，编辑内容已转换为受限安装参数；一键安装时服务端还会再次校验。') + customSecretNote);
    } catch (err) {
      setComposeApplied(false);
      setComposeDirty(true);
      setComposePortWarnings([]);
      setComposeMessage(err instanceof Error ? err.message : 'Compose 校验失败');
    } finally {
      setPanelBusy(false);
    }
  };

  /** 重新部署需二次确认：第一次点击进入待确认状态，4 秒内再点才执行。 */
  const requestRedeploy = () => {
    if (!redeployArmed) {
      setRedeployArmed(true);
      window.setTimeout(() => setRedeployArmed(false), 4000);
      return;
    }
    setRedeployArmed(false);
    onRedeploy(buildOptions());
  };

  const openUninstall = async () => {
    setConfirmUninstall(true);
    setUninstallLoading(true);
    setUninstallPreview(null);
    setUninstallMode('containers');
    setUninstallError('');
    try {
      setUninstallPreview(await api.uninstallPreview(app.id));
    } catch (err) {
      setUninstallError(err instanceof Error ? err.message : '无法生成卸载预览');
    } finally {
      setUninstallLoading(false);
    }
  };

  const executeUninstall = async () => {
    if (!uninstallPreview) return;
    setUninstallLoading(true);
    setUninstallError('');
    const result = await onUninstall(uninstallMode, uninstallPreview.hash);
    if (!result.ok) {
      setUninstallError(
        result.code === 'UNINSTALL_PREVIEW_STALE'
          ? '预览已变化：容器或挂载在打开窗口后发生了改变。请关闭后重新打开卸载窗口，核对最新列表再执行。'
          : result.message
            ? `操作未完整完成：${result.message}`
            : '操作未完整完成，请关闭后重新打开卸载窗口核对最新预览。',
      );
      setUninstallPreview(null);
    }
    setUninstallLoading(false);
  };

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // 剪贴板不可用时忽略
    }
  };

  const copyPath = async (value: string) => {
    try {
      await copyTextToClipboard(value);
      setCopiedPath(value);
      window.setTimeout(() => setCopiedPath(''), 2000);
    } catch {
      setCopiedPath('');
    }
  };

  const loadSecret = async () => {
    setSecretLoading(true);
    setSecretError('');
    try {
      setSecretInfo(await api.appSecret(app.id));
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : '无法读取托管密钥');
    } finally {
      setSecretLoading(false);
    }
  };

  const secretEntries = secretInfo
    ? Object.entries(secretInfo.store).filter(([, value]) => value)
    : [];
  const primarySecret = secretInfo?.secret ?? secretEntries[0]?.[1];

  const copySecret = async (key: string, value: string) => {
    const request = ++secretCopyRequest.current;
    if (secretCopyTimer.current !== null) window.clearTimeout(secretCopyTimer.current);
    let ok = true;
    try {
      await copyTextToClipboard(value);
    } catch {
      ok = false;
    }
    if (request !== secretCopyRequest.current) return;
    setSecretCopyKey(key);
    setSecretCopyState(ok ? 'ok' : 'failed');
    secretCopyTimer.current = window.setTimeout(() => {
      setSecretCopyState('idle');
      setSecretCopyKey(null);
      secretCopyTimer.current = null;
    }, ok ? 2600 : 5000);
  };

  const renderSecretCopy = (key: string, value: string) => {
    const active = secretCopyKey === key;
    return (
      <button
        type="button"
        className={`secret-row-copy ${active ? secretCopyState : ''}`}
        aria-live="polite"
        title={active && secretCopyState === 'ok' ? '已写入剪贴板' : active && secretCopyState === 'failed' ? '复制失败，请手动选中复制' : `复制 ${key}`}
        onClick={() => void copySecret(key, value)}
      >
        {active && secretCopyState === 'ok' ? <Check size={14} /> : active && secretCopyState === 'failed' ? <CircleAlert size={14} /> : <Copy size={14} />}
      </button>
    );
  };

  const executeDeleteCustom = async () => {
    setDeleteCustomLoading(true);
    setDeleteCustomError('');
    try {
      const result = await onDeleteCustom();
      if (!result.ok) {
        setDeleteCustomError(result.message ?? '删除自定义模板失败，请稍后重试');
        setDeleteCustomLoading(false);
      }
      // 成功后父组件会关闭详情并刷新目录，无需再更新已卸载组件的状态。
    } catch (err) {
      setDeleteCustomError(err instanceof Error ? err.message : '删除自定义模板失败，请稍后重试');
      setDeleteCustomLoading(false);
    }
  };

  const runDiagnose = async () => {
    setDiagnosing(true);
    setDiagnoseError('');
    setDiagnosis(null);
    try {
      setDiagnosis(await api.diagnose(app.id));
    } catch (err) {
      setDiagnoseError(err instanceof Error ? err.message : 'AI 诊断失败');
    } finally {
      setDiagnosing(false);
    }
  };

  const runUpdateCheck = async () => {
    setUpdateLoading(true);
    setAssessment(null);
    setUpdateInfo(null);
    try {
      setUpdateInfo(await api.updateCheck(app.id));
    } catch (err) {
      setUpdateInfo({
        image: app.image, repo: '', currentTag: splitImageTag(app.image).tag || 'latest', floating: false,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : '检查更新失败',
      });
    } finally {
      setUpdateLoading(false);
    }
  };

  const runAssess = async () => {
    setAssessing(true);
    try {
      setAssessment(await api.upgradeAssess(app.id));
    } catch (err) {
      setAssessment({ risk: 'unknown', safe: false, summary: err instanceof Error ? err.message : 'AI 评估失败', actions: [] });
    } finally {
      setAssessing(false);
    }
  };

  const deleteCustomButton = app.custom ? (
    <button
      className="secondary-button danger-action custom-delete-button"
      disabled={busy || installing || app.installed}
      title={app.installed ? '请先卸载该应用；如仍需删除模板，请在卸载时选择「彻底清除」' : '仅删除自定义模板，不会主动删除任何容器或数据'}
      onClick={() => { setDeleteCustomError(''); setConfirmDeleteCustom(true); }}
    >
      <Trash2 size={17} /> 删除模板
    </button>
  ) : null;

  return (
    <>
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(event) => event.stopPropagation()}>
        <header className="drawer-header">
          <div className="drawer-title">
            <AppIcon app={app} size={54} />
            <div>
              <h2>{app.name} <OriginBadge app={app} /></h2>
              <p>{app.category} · {app.tagline}</p>
            </div>
          </div>
          <div className="drawer-head-actions">
            <button className={`icon-button ${favorite ? 'favorite-on' : ''}`} onClick={onFavorite} aria-label="收藏">
              <Star size={18} fill={favorite ? 'currentColor' : 'none'} />
            </button>
            <button className="icon-button" onClick={onClose} aria-label="关闭详情"><X size={20} /></button>
          </div>
        </header>

        <div className="drawer-body">

          <section className="detail-section">
            <h4><Package size={16} /> 镜像版本</h4>
            <code className="code-block">{displayImage}</code>
            <ArchHint image={displayImage} local={runtime.platform} />
            {!app.installed && (
              <div className="tag-editor">
                <div className="tag-editor-heading">
                  <label htmlFor="image-tag-select">部署版本</label>
                  <span>{app.stack ? '仅修改 Web 主服务，依赖服务保持模板版本' : '选择在线候选，或手动输入其他版本'}</span>
                </div>
                <div className="tag-selector-row">
                  <select
                    id="image-tag-select"
                    aria-label="部署版本"
                    aria-describedby="image-tag-feedback"
                    value={showCustomTagInput ? CUSTOM_IMAGE_TAG : imageTag}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === CUSTOM_IMAGE_TAG) {
                        setCustomTagMode(true);
                        updateImageTag('');
                        return;
                      }
                      setCustomTagMode(false);
                      updateImageTag(next);
                    }}
                  >
                    {availableImageTags.map((tag) => (
                      <option value={tag} key={tag}>
                        {tag}{tag === defaultImageTag ? '（模板默认）' : tag === 'latest' ? '（浮动最新）' : ''}
                      </option>
                    ))}
                    <option value={CUSTOM_IMAGE_TAG}>手动输入其他版本…</option>
                  </select>
                  <button
                    type="button"
                    className="secondary-button tag-refresh-button"
                    disabled={imageTagLoading}
                    onClick={() => void loadImageTags()}
                    aria-label="刷新在线版本"
                    title="重新查询镜像仓库的公开标签；不会拉取镜像"
                  >
                    <RefreshCw size={14} className={imageTagLoading ? 'spin' : ''} />
                    {imageTagLoading ? '查询中…' : '刷新'}
                  </button>
                </div>
                {showCustomTagInput && (
                  <div className="tag-custom-input">
                    <label htmlFor="image-tag">其他版本</label>
                    <input
                      id="image-tag"
                      value={imageTag}
                      placeholder={defaultImageTag}
                      autoFocus
                      spellCheck={false}
                      aria-invalid={Boolean(tagError)}
                      aria-describedby={tagError ? 'image-tag-error' : 'image-tag-custom-hint'}
                      onChange={(event) => updateImageTag(event.target.value)}
                    />
                    <small id="image-tag-custom-hint">留空使用模板默认版本 {defaultImageTag}；安装时服务端仍会校验标签。</small>
                  </div>
                )}
                <div id="image-tag-feedback" className="tag-feedback" aria-live="polite">
                  {imageTagLoading ? (
                    <span>正在查询在线版本；当前仍可安装或手动输入。</span>
                  ) : imageTagLoadError ? (
                    <span className="tag-fetch-error" role="alert"><CircleAlert size={13} />{imageTagLoadError}</span>
                  ) : imageTagOptions ? (
                    <span>已加载 {availableImageTags.length} 个候选 · {imageTagOptions.registry}/{imageTagOptions.repo}</span>
                  ) : (
                    <span>在线版本只读查询，不会拉取镜像或修改容器。</span>
                  )}
                </div>
                {tagError && <small id="image-tag-error" className="tag-error" role="alert">{tagError}</small>}
              </div>
            )}
          </section>

          {app.stack && (
            <section className="detail-section">
              <h4><Layers size={16} /> Compose 服务（{app.stack.services.length}）</h4>
              <div className="stack-services">
                {app.stack.services.map((svc) => {
                  const status = app.stackServices?.find((item) => item.id === svc.id);
                  const oneShotState = status?.oneShotStatus;
                  const stateLabel = svc.oneShot
                    ? oneShotState === 'running' ? '初始化中'
                      : oneShotState === 'succeeded' ? '已完成'
                        : oneShotState === 'recycled' ? '已完成 · 容器已回收'
                          : oneShotState === 'unrecorded' ? '已回收 · 结果未记录'
                            : oneShotState === 'failed' ? `初始化失败（退出码 ${status?.exitCode ?? '未知'}）`
                              : oneShotState === 'pending' ? '等待初始化' : '未创建'
                    : status?.installed ? status.status === 'running' ? '运行中' : '已停止' : '未创建';
                  const stateTone = oneShotState === 'failed' || oneShotState === 'unrecorded'
                    ? 'status-stopped'
                    : status?.status === 'running' || oneShotState === 'succeeded' || oneShotState === 'recycled'
                      ? 'status-running' : 'status-idle';
                  return (
                    <div className="stack-service" key={svc.id}>
                      <div className="stack-service-head">
                        <strong>{svc.name}</strong>
                        <span className={`status ${stateTone}`} title={oneShotState === 'unrecorded' ? app.stackWarning : undefined}>{stateLabel}</span>
                      </div>
                      <code>{svc.id === app.stack!.webService ? applyImageTag(svc.image, imageTag || svc.tag || 'latest') : withDefaultTag(svc.tag ? applyImageTag(svc.image, svc.tag) : svc.image)}</code>
                      <div className="stack-service-meta">
                        {svc.ports.length ? `端口 ${svc.ports.map((p) => p.host).join(', ')}` : '仅内部网络'}
                        {svc.dependsOn?.length ? ` · 依赖 ${svc.dependsOn.join(', ')}` : ''}
                      </div>
                      {status?.installed && (
                        <button className="mini-link" onClick={() => { setLogService(svc.id); setPanel('none'); void showPanel('logs'); }}>查看日志</button>
                      )}
                    </div>
                  );
                })}
              </div>
              {app.stackWarning && <p className="notice stack-warning"><CircleAlert size={15} />{app.stackWarning}</p>}
            </section>
          )}

          {duplicates && duplicates.length > 0 && (
            <section className={`detail-section duplicate-section ${app.installed ? 'duplicate-info' : 'duplicate-conflict'}`}>
              <h4><CircleAlert size={16} /> {app.installed ? '发现主机上的同款容器' : '主机上已有同款容器'}</h4>
              <div className="duplicate-list">
                {duplicates.map((item) => (
                  <div className="duplicate-item" key={item.name}>
                    <div className="duplicate-meta">
                      <strong>{item.name}</strong>
                      <span className={`status ${item.state === 'running' ? 'status-running' : 'status-stopped'}`}>
                        {item.state === 'running' ? '运行中' : '已停止'}
                      </span>
                      <code>{item.image}</code>
                      {item.ports.length > 0 && <small>端口 {item.ports.join('、')}</small>}
                    </div>
                  </div>
                ))}
              </div>
              {app.installed ? (
                <p className="detail-hint">
                  它与本应用相互独立：数据、端口互不通用，若端口相同会互相抢占。请在原部署工具中移除多余副本，或保留现状互不影响。
                </p>
              ) : (
                <p className="detail-hint">
                  继续安装会得到第二份实例，两者抢端口会导致其中一份启动失败。可选择「共存安装」自动换到空闲端口；如需统一管理现有容器，请在原部署工具中处理后重新安装。
                </p>
              )}
              {!app.installed && (
                <div className="duplicate-choices">
                  <button className="mini-link" disabled={busy} onClick={installCoexist}>
                    共存安装：自动换到空闲端口，与本容器并存
                  </button>
                </div>
              )}
            </section>
          )}

          <section className="detail-section">
            <h4><Server size={16} /> {app.networkMode === 'host' ? '服务监听端口' : '端口映射'}</h4>
            <div className="detail-table">
              {app.ports.map((mapping, index) => {
                const conflict = portConflictHint(index);
                // host 网络：容器直接占用宿主端口，没有 Docker 端口映射可言；
                // 端口值只是监听元数据，不允许像映射那样编辑，避免误导用户以为存在映射。
                if (app.networkMode === 'host') {
                  return (
                    <div className={`detail-row ${conflict?.tone === 'error' ? 'detail-row-conflict' : ''}`} key={`${mapping.container}-${mapping.protocol ?? 'tcp'}`}>
                      <span>{mapping.label ?? '服务端口'}</span>
                      <div className="inline-edit">
                        <code>{portValues[index] ?? mapping.container}/{mapping.protocol ?? 'tcp'} · 宿主机直接监听，无端口映射</code>
                        {conflict && (
                          <small className={`port-conflict ${conflict.tone === 'warn' ? 'port-warn' : ''}`} role="alert">
                            <CircleAlert size={13} /> {conflict.text}
                          </small>
                        )}
                      </div>
                    </div>
                  );
                }
                return (
                  <div className={`detail-row ${conflict?.tone === 'error' ? 'detail-row-conflict' : ''}`} key={`${mapping.container}-${mapping.protocol ?? 'tcp'}`}>
                    <span>{mapping.label ?? '服务端口'}</span>
                    <div className="inline-edit">
                      <input
                        aria-label={`${mapping.label ?? '端口'} 主机端口`}
                        type="number"
                        min={1}
                        max={65535}
                        disabled={app.installed}
                        value={portValues[index] ?? ''}
                        onChange={(event) => { setPortValues({ ...portValues, [index]: event.target.value }); invalidateCompose(); }}
                      />
                      <code>→ {mapping.container}/{mapping.protocol ?? 'tcp'}</code>
                      {conflict && (
                        <small className={`port-conflict ${conflict.tone === 'warn' ? 'port-warn' : ''}`} role="alert">
                          <CircleAlert size={13} /> {conflict.text}
                        </small>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {!app.installed && (
              <p className="detail-hint">
                {app.networkMode === 'host'
                  ? 'host 网络模式：容器直接监听宿主机端口，安装时不生成任何 Docker 端口映射；监听端口由应用自身配置决定（改端口需改应用配置，不是改映射）。端口占用冲突仍会实时检测，安装时服务端也会再做最终校验。'
                  : usedPorts === null
                    ? '正在读取当前宿主机端口占用…'
                    : '端口提示来自实时查询：其它容器与宿主机系统服务（如管理界面、SSH）占用的端口会标红，1-1023 保留端口会标橙提醒，安装时服务端仍会再做一次最终校验。'}
              </p>
            )}
          </section>

          <section className="detail-section">
            <div className="detail-section-heading">
              <h4><Database size={16} /> 数据目录</h4>
              {runtimeAllowedPaths.length > 0 && <span className="detail-section-meta">{runtimeAllowedPaths.length} 个白名单目录可填入</span>}
            </div>
            <div className="detail-table">
              {volumeGroups.map((group) => {
                const currentValue = volumeValues[group.key] ?? group.path;
                const mounts = [...new Set(group.targets.map((target) => target.volume.mount))];
                const modes = [...new Set(group.targets.map((target) => target.volume.mode ?? 'rw'))];
                const serviceNames = [...new Set(group.targets.map((target) => target.serviceName))];
                return (
                  <div className={`detail-row volume-row ${pickerVolume === group.key ? 'picker-open' : ''}`} key={group.key}>
                    <div className="volume-description">
                      <span>
                        {group.label}
                        {group.shared && <em className="volume-shared-badge">共享 · {serviceNames.length} 个服务</em>}
                        {!app.installed && currentValue !== group.path && (
                          <button className="mini-link" onClick={() => { setVolumeValues({ ...volumeValues, [group.key]: group.path }); invalidateCompose(); }}>恢复默认</button>
                        )}
                      </span>
                      <small>
                        {mounts.join('、')} · {modes.join('/')} · 部署路径：<code>{previewPath(currentValue, group)}</code>
                      </small>
                      {app.stack && <small className="volume-service-list">{group.shared ? '引用服务' : '所属服务'}：{serviceNames.join('、')}</small>}
                    </div>
                    <div className="volume-control">
                      <div className="volume-input-line">
                        <input
                          aria-label={`${group.label} 主机路径`}
                          disabled={app.installed}
                          placeholder={group.path}
                          value={currentValue}
                          onChange={(event) => { setVolumeValues({ ...volumeValues, [group.key]: event.target.value }); invalidateCompose(); }}
                        />
                        <button
                          type="button"
                          className={`whitelist-trigger ${pickerVolume === group.key ? 'active' : ''}`}
                          disabled={app.installed || !runtimeAllowedPaths.length}
                          title={runtimeAllowedPaths.length ? '从已放行的主机路径中复制或一键填入' : '请先在设置页添加白名单目录'}
                          onClick={() => setPickerVolume(pickerVolume === group.key ? null : group.key)}
                        >
                          <FolderOpen size={13} /> 白名单
                        </button>
                      </div>
                      {pickerVolume === group.key && (
                        <div className="whitelist-picker">
                          <div className="whitelist-picker-heading">
                            <span>已放行的主机路径</span>
                            <button className="mini-link" onClick={() => setPickerVolume(null)}>收起</button>
                          </div>
                          {runtimeAllowedPaths.map((item) => (
                            <div className="whitelist-picker-row" key={item}>
                              <code title={item}>{item}</code>
                              <button className="mini-link" onClick={() => void copyPath(item)}>
                                {copiedPath === item ? <><Check size={12} /> 已复制</> : <><Copy size={12} /> 复制</>}
                              </button>
                              <button
                                className="mini-link"
                                disabled={app.installed}
                                onClick={() => {
                                  setVolumeValues({ ...volumeValues, [group.key]: item });
                                  invalidateCompose();
                                  setPickerVolume(null);
                                }}
                              >填入</button>
                            </div>
                          ))}
                          {!runtimeAllowedPaths.length && <p className="detail-hint">当前没有白名单目录，请先在设置页添加。</p>}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              {!volumeGroups.length && <div className="detail-row"><span>该应用不需要持久化目录</span></div>}
            </div>
            <p className="detail-hint">
              相对路径写入 <code>{runtime.dataRoot || metaDataRootFallback}/&lt;容器名&gt;/</code>；共享目录修改一次即同步到全部引用服务。点击“白名单”可复制或填入已放行目录，绝对路径仍需通过服务端白名单校验。
            </p>
          </section>

          <section className="detail-section">
            <h4><Terminal size={16} /> 高级</h4>
            <div className="drawer-actions">
              <button className="secondary-button" disabled={panelBusy} onClick={() => void showPanel('compose')}>
                <FileJson size={15} /> {panel === 'compose' ? '收起 Compose' : '查看 Compose'}
              </button>
              <button className="secondary-button" disabled={panelBusy || !app.installed} onClick={() => void showPanel('logs')}>
                <Activity size={15} /> {panel === 'logs' ? '收起日志' : '容器日志'}
              </button>
            </div>
            {panel === 'compose' && compose && (
              <div className="code-panel compose-editor-panel">
                <button className="panel-copy" onClick={() => void copy(compose)}><Copy size={13} /> 复制</button>
                <textarea
                  className="compose-editor"
                  aria-label="受控 Compose 编辑器"
                  spellCheck={false}
                  value={compose}
                  onChange={(event) => {
                    setCompose(event.target.value);
                    setComposeDirty(true);
                    setComposeApplied(false);
                    setComposePortWarnings([]);
                    setComposeMessage('内容已修改，请先通过服务端安全校验，再一键安装或重新部署。');
                  }}
                />
                <div className="compose-editor-actions">
                  <button className="secondary-button" disabled={panelBusy || !composeDirty} onClick={() => void applyComposeEdits()}>
                    <ShieldCheck size={14} /> {panelBusy ? '正在校验…' : '校验并应用编辑'}
                  </button>
                  {composeApplied && <span className="probe-success"><Check size={14} /> 已应用安全编辑</span>}
                </div>
                {composeMessage && <p className={`detail-hint ${composeDirty ? 'tag-error' : ''}`}>{composeMessage}</p>}
                {composePortWarnings.length > 0 && (
                  <div className="compose-port-warning">
                    <strong><CircleAlert size={14} /> 端口占用提醒</strong>
                    {composePortWarnings.map((warning, index) => <span key={index}>{warning}</span>)}
                    <small>这是提醒而非拦截；如不更换端口，一键安装时服务端仍会因冲突而失败。</small>
                  </div>
                )}
                <p className="detail-hint">原始 YAML 不会交给 Docker 执行；危险字段、系统目录、任意命令和提权配置会被拒绝。</p>
              </div>
            )}
            {panel === 'logs' && logs && (
              <div className="code-panel">
                <button className="panel-copy" onClick={() => void copy(logs)}><Copy size={13} /> 复制</button>
                <pre>{logs || '暂无日志'}</pre>
              </div>
            )}
          </section>

          {(diagnosis || diagnoseError) && (
            <section className="detail-section">
              <h4><ShieldCheck size={16} /> AI 诊断报告</h4>
              {diagnoseError && <p className="form-error"><CircleAlert size={15} />{diagnoseError}</p>}
              {diagnosis && (
                <div className="validation-report">
                  <section className={`validation-section runtime-review ${diagnosis.status === 'passed' ? 'success' : diagnosis.status === 'critical' ? 'failure' : ''}`}>
                    <h4>{diagnosis.status === 'passed' ? <Check size={15} /> : <CircleAlert size={15} />} {diagnosis.status === 'passed' ? '运行正常' : diagnosis.status === 'critical' ? '发现需要处理的问题' : diagnosis.status === 'unavailable' ? '诊断不可用' : '存在潜在问题'}</h4>
                    <p>{diagnosis.summary}</p>
                  </section>
                  {diagnosis.findings.map((finding, index) => (
                    <section className={`review-finding ${finding.severity}`} key={index}>
                      <h4>{finding.severity === 'critical' ? '严重' : finding.severity === 'warning' ? '警告' : '提示'} · {finding.category}</h4>
                      <p>{finding.message}</p>
                      {finding.suggestion && <small>建议：{finding.suggestion}</small>}
                    </section>
                  ))}
                  {diagnosis.actions.length > 0 && (
                    <section className="validation-section runtime-review">
                      <h4><Wrench size={15} /> 建议操作</h4>
                      <ol>{diagnosis.actions.map((action, index) => <li key={index}>{action}</li>)}</ol>
                    </section>
                  )}
                </div>
              )}
            </section>
          )}

          {(updateInfo || assessment) && (
            <section className="detail-section">
              <h4><RefreshCw size={16} /> 升级检查</h4>
              {updateInfo && (
                <div className="validation-report">
                  <section className={`validation-section runtime-review ${updateInfo.error ? 'failure' : 'success'}`}>
                    <h4>{updateInfo.error ? <CircleAlert size={15} /> : <Check size={15} />} {updateInfo.error ? '检查失败' : updateInfo.floating ? '浮动标签' : updateInfo.upToDate ? '已是最新' : '有可用更新'}</h4>
                    <p>{updateInfo.error
                      ? updateInfo.error
                      : updateInfo.floating
                        ? `当前镜像使用浮动标签 ${updateInfo.currentTag}，无法比较具体版本；建议在安装参数中固定版本。`
                        : `当前 ${updateInfo.currentTag}${updateInfo.upToDate ? ' 已是最新版本' : ` → 可更新到 ${updateInfo.latestTag}`}。`}</p>
                  </section>
                  {assessment && (
                    <>
                      <section className={`validation-section runtime-review ${assessment.risk === 'low' ? 'success' : assessment.risk === 'high' ? 'failure' : ''}`}>
                        <h4>{assessment.risk === 'low' ? <Check size={15} /> : <CircleAlert size={15} />} 风险评估：{{ low: '低', medium: '中', high: '高', unknown: '无法确定' }[assessment.risk]}</h4>
                        <p>{assessment.summary}</p>
                      </section>
                      {assessment.actions.length > 0 && (
                        <section className="validation-section runtime-review">
                          <h4><Wrench size={15} /> 升级注意事项</h4>
                          <ol>{assessment.actions.map((action, index) => <li key={index}>{action}</li>)}</ol>
                        </section>
                      )}
                    </>
                  )}
                  {updateInfo.latestTag && !assessment && !assessing && (
                    <button className="secondary-button" onClick={() => void runAssess()}><Sparkles size={14} /> AI 评估升级风险</button>
                  )}
                  {assessing && <p className="detail-hint">AI 正在评估升级风险…</p>}
                </div>
              )}
            </section>
          )}

          {app.notes && <p className="notice"><CircleAlert size={16} />{app.notes}</p>}

          {app.hasSecret && app.installed && (
            <div className="secret-reveal">
              {secretInfo && primarySecret ? (
                <div className="secret-value">
                  {secretEntries.length > 1
                    ? secretEntries.map(([key, value]) => (
                      <div className="secret-row" key={key}>
                        <small>{key}</small>
                        <code>{value}</code>
                        {renderSecretCopy(key, value)}
                      </div>
                    ))
                    : <div className="secret-row">
                        <code>{primarySecret}</code>
                        {renderSecretCopy('secret', primarySecret)}
                      </div>}
                </div>
              ) : (
                <button className="secondary-button compact" disabled={secretLoading} onClick={() => void loadSecret()}>
                  <LockKeyhole size={14} /> {secretLoading ? '读取中…' : '查看访问授权码'}
                </button>
              )}
              {secretError && <small className="form-error">{secretError}</small>}
            </div>
          )}

          <a className="doc-link" href={app.docs} target="_blank" rel="noreferrer">
            查看官方文档 <ExternalLink size={14} />
          </a>
        </div>

        <footer className="drawer-footer">
          {app.installed ? (
            <div className="drawer-actions">
              {app.openUrl && <a className="primary-button" href={app.openUrl} target="_blank" rel="noreferrer">打开应用 <ArrowUpRight size={15} /></a>}
              {app.externalComposeProject ? (
                <span className="detail-hint">这是外部 Compose 项目，EDock 保持只读；请在原部署工具中管理容器。</span>
              ) : (
                <>
                  <button className="secondary-button" disabled={busy} onClick={() => onOperate('restart')}><RotateCcw size={15} /> 重启</button>
                  <button className="secondary-button" disabled={busy} onClick={() => onOperate(app.status === 'running' ? 'stop' : 'start')}>
                    {app.status === 'running' ? <Square size={15} /> : <Play size={15} />}
                    {app.status === 'running' ? '停止' : '启动'}
                  </button>
                  <button
                    className={`secondary-button ${redeployArmed ? 'danger-action armed' : ''}`}
                    disabled={busy || composeDirty}
                    title={composeDirty ? '请先校验并应用 Compose 编辑' : '移除现有容器（数据全部保留），并用当前安装参数重建；Compose 编辑需先校验应用'}
                    onClick={requestRedeploy}
                  >
                    <RefreshCw size={15} /> {redeployArmed ? '确认重建？' : '重新部署'}
                  </button>
                  <button className="secondary-button danger-action" disabled={busy} onClick={() => void openUninstall()}><Trash2 size={15} /> 卸载</button>
                  <button className="secondary-button" disabled={diagnosing} onClick={() => void runDiagnose()}><ShieldCheck size={15} /> {diagnosing ? '诊断中…' : 'AI 诊断'}</button>
                  <button className="secondary-button" disabled={updateLoading} onClick={() => void runUpdateCheck()}><RefreshCw size={15} /> {updateLoading ? '检查中…' : '检查更新'}</button>
                  {deleteCustomButton}
                  {app.custom && <span className="detail-hint custom-delete-hint">删除模板前请先卸载；若还要删除模板，请选择「彻底清除」，避免遗留数据、网络或密钥。</span>}
                  {!app.managed && <span className="detail-hint">未完整纳管：只操作精确匹配的容器；没有 EDock 资源清单的旧容器只能移除容器，数据和网络始终保留。</span>}
                </>
              )}
            </div>
          ) : app.externalComposeProject ? (
            <div className="external-project-note">
              <CircleAlert size={16} />
              <p>这是官方多容器项目，AI 和 EDock 都不会把它伪装成单容器安装。请使用官方文档中的 Compose 部署；EDock 不修改它的容器与数据。</p>
              {app.docs && app.docs !== '#' && <a href={app.docs} target="_blank" rel="noreferrer"><ExternalLink size={13} /> 查看官方部署文档</a>}
            </div>
          ) : (
            <div className={`drawer-actions ${app.custom ? 'custom-install-actions' : ''}`}>
              <button className="primary-button full" disabled={busy || composeDirty || Boolean(tagError)} title={tagError || (composeDirty ? '请先校验并应用 Compose 编辑' : undefined)} onClick={() => onInstall(buildOptions())}>
                <CloudDownload size={17} /> {busy ? '正在创建任务…' : installing ? '查看安装进度' : '一键安装'}
              </button>
              {deleteCustomButton}
            </div>
          )}
        </footer>
      </aside>
    </div>
    {confirmUninstall && (
      <div className="drawer-backdrop uninstall-backdrop" onClick={() => !uninstallLoading && setConfirmUninstall(false)}>
        <section className="progress-modal uninstall-modal" onClick={(event) => event.stopPropagation()}>
          <header className="progress-header">
            <div>
              <span className="hero-kicker"><Trash2 size={13} /> 卸载 {app.name}</span>
              <h2>先核对资源，再选择删除范围</h2>
            </div>
            <button className="icon-button" disabled={uninstallLoading} onClick={() => setConfirmUninstall(false)} aria-label="关闭卸载预览"><X size={20} /></button>
          </header>
          <div className="progress-body uninstall-body">
            {uninstallLoading && !uninstallPreview && (
              <div className="validation-running"><RefreshCw size={17} className="spin" /><div><strong>正在读取实际容器和资源清单</strong><p>只生成预览，此步骤不会删除任何内容。</p></div></div>
            )}
            {uninstallPreview && (
              <>
                <div className="uninstall-modes" role="radiogroup" aria-label="卸载方式">
                  <label className={uninstallMode === 'containers' ? 'selected' : ''}>
                    <input type="radio" name="uninstall-mode" checked={uninstallMode === 'containers'} onChange={() => setUninstallMode('containers')} />
                    <span><strong>仅移除容器</strong><small>保留全部数据目录和密钥，之后可重新安装并继续使用。</small></span>
                  </label>
                  <label className={`${uninstallMode === 'purge' ? 'selected' : ''} ${!uninstallPreview.canPurge ? 'disabled' : ''}`}>
                    <input type="radio" name="uninstall-mode" disabled={!uninstallPreview.canPurge} checked={uninstallMode === 'purge'} onChange={() => setUninstallMode('purge')} />
                    <span>
                      <strong>彻底清除</strong>
                      <small>
                        {uninstallPreview.hasOwnedData
                          ? '删除容器、EDock 拥有的专属数据、已登记的新建网络和应用密钥。'
                          : '本次没有专属数据目录可删；将移除容器、已登记网络和密钥，所有数据保留。'}
                      </small>
                    </span>
                  </label>
                </div>
                {uninstallPreview.warnings.map((warning) => <p className="notice" key={warning}><CircleAlert size={15} />{warning}</p>)}
                <section className="uninstall-resource-section">
                  <h4>将移除的容器（{uninstallPreview.containers.length}）</h4>
                  <ul>{uninstallPreview.containers.map((item) => <li key={item}><code>{item}</code></li>)}</ul>
                </section>
                {uninstallMode === 'purge' && (
                  <>
                    <section className="uninstall-resource-section danger-zone">
                      <h4>将永久删除的专属数据目录（{uninstallPreview.ownedDataRoots.length}）</h4>
                      {uninstallPreview.ownedDataRoots.length
                        ? <ul>{uninstallPreview.ownedDataRoots.map((item) => <li key={item}><code>{item}</code></li>)}</ul>
                        : <p><strong>没有可删除的专属目录</strong>：外部或共享目录会全部保留，此模式不会删除数据。</p>}
                      {uninstallPreview.networks.length > 0 && <p>同时删除本次安装新建的网络：{uninstallPreview.networks.join('、')}</p>}
                    </section>
                    {uninstallPreview.hasOwnedData && (
                      <p className="irreversible-warning"><strong>⚠️ 此操作非常危险，可能导致不可逆的数据丢失！</strong>删除后的应用数据无法通过 EDock 恢复。</p>
                    )}
                  </>
                )}
                <section className="uninstall-resource-section preserved">
                  <h4>始终保留的外部或共享目录（{uninstallPreview.preservedPaths.length}）</h4>
                  {uninstallPreview.preservedPaths.length
                    ? <ul>{uninstallPreview.preservedPaths.map((item) => <li key={item}><code>{item}</code></li>)}</ul>
                    : <p>{uninstallMode === 'purge' ? '没有外部挂载目录。' : '所有应用数据也会保留。'}</p>}
                </section>
              </>
            )}
            {uninstallError && <p className="form-error"><CircleAlert size={15} />{uninstallError}</p>}
          </div>
          <footer className="progress-footer">
            <button className="secondary-button" disabled={uninstallLoading} onClick={() => setConfirmUninstall(false)}>取消</button>
            <button
              className="danger-button"
              disabled={!uninstallPreview || uninstallLoading}
              onClick={() => void executeUninstall()}
            >
              {uninstallLoading
                ? '正在执行…'
                : uninstallMode === 'purge'
                  ? uninstallPreview?.hasOwnedData ? '永久删除已列出的资源' : '移除容器与网络（不删数据）'
                  : '确认仅移除容器'}
            </button>
          </footer>
        </section>
      </div>
    )}
    {confirmDeleteCustom && (
      <div className="drawer-backdrop uninstall-backdrop" onClick={() => !deleteCustomLoading && setConfirmDeleteCustom(false)}>
        <section
          className="progress-modal custom-delete-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-delete-title"
          onClick={(event) => event.stopPropagation()}
        >
          <header className="progress-header">
            <div>
              <span className="hero-kicker"><Trash2 size={13} /> 仅限自定义应用</span>
              <h2 id="custom-delete-title">删除「{app.name}」模板？</h2>
            </div>
            <button className="icon-button" disabled={deleteCustomLoading} onClick={() => setConfirmDeleteCustom(false)} aria-label="关闭删除模板确认"><X size={20} /></button>
          </header>
          <div className="progress-body uninstall-body">
            <p className="custom-delete-lead">此操作只移除应用库中的自定义模板卡片，<strong>不会主动删除容器、数据目录、网络或密钥</strong>。</p>
            <div className="notice"><CircleAlert size={16} /><span>如果仍有容器或卸载后保留的资源，EDock 会拒绝删除。请先完成卸载；确认不再需要数据时使用「彻底清除」。</span></div>
            <p className="detail-hint">模板 ID：<code>{app.id}</code>。删除后可以重新通过 AI 或手动 JSON 添加；内置应用没有此操作。</p>
            {deleteCustomError && <p className="form-error" role="alert"><CircleAlert size={15} />{deleteCustomError}</p>}
          </div>
          <footer className="progress-footer">
            <button className="secondary-button" disabled={deleteCustomLoading} onClick={() => setConfirmDeleteCustom(false)}>取消</button>
            <button className="danger-button" disabled={deleteCustomLoading || busy} onClick={() => void executeDeleteCustom()}>
              <Trash2 size={15} /> {deleteCustomLoading ? '正在检查并删除…' : '确认删除模板'}
            </button>
          </footer>
        </section>
      </div>
    )}
    </>
  );
}

const metaDataRootFallback = '数据根目录';

function InstallProgressModal({
  job,
  appName,
  onBackground,
  onClose,
}: {
  job?: InstallJob;
  appName: string;
  onBackground: () => void;
  onClose: () => void;
}) {
  const logRef = useRef<HTMLPreElement>(null);
  const running = !job || job.status === 'running';

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [job?.logs.length]);

  return (
    <div className="drawer-backdrop">
      <section className="progress-modal">
        <header className="progress-header">
          <div>
            <span className="hero-kicker">一键安装</span>
            <h2>{running ? '正在安装' : '安装结果'} {job?.appName ?? appName}</h2>
          </div>
          <button className="icon-button" onClick={running ? onBackground : onClose} aria-label={running ? '转到后台安装' : '关闭'}><X size={20} /></button>
        </header>
        <div className="progress-body">
          <div className="progress-steps">
            {(job?.steps ?? []).map((step) => (
              <div className={`progress-step ${step.status}`} key={step.key}>
                <span className="step-mark">
                  {step.status === 'done' ? <Check size={14} /> : step.status === 'error' ? <X size={14} /> : step.status === 'running' ? <RefreshCw size={14} className="spin" /> : <span className="step-dot" />}
                </span>
                <div><strong>{step.label}</strong>{step.message && <small>{step.message}</small>}</div>
              </div>
            ))}
            {!job && <p className="detail-hint">正在连接任务…</p>}
          </div>
          <div className="log-box">
            <div className="log-head"><Terminal size={14} /> 实时日志</div>
            <pre ref={logRef}>{(job?.logs ?? []).join('\n')}</pre>
          </div>
          {job?.status === 'error' && <p className="form-error"><CircleAlert size={15} />{job.error ?? '安装失败'}</p>}
        </div>
        <footer className="progress-footer">
          {running ? (
            <>
              <span>关闭窗口不会中断下载，可随时从任务中心回来。</span>
              <button className="secondary-button" onClick={onBackground}><CloudDownload size={15} /> 后台安装</button>
            </>
          ) : (
            <button className="primary-button" onClick={onClose}>完成</button>
          )}
        </footer>
      </section>
    </div>
  );
}

function TaskCenterModal({
  jobs,
  onClose,
  onSelect,
  onDelete,
}: {
  jobs: InstallJob[];
  onClose: () => void;
  onSelect: (job: InstallJob) => void;
  onDelete: (job: InstallJob) => void;
}) {
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <section className="task-modal" onClick={(event) => event.stopPropagation()}>
        <header className="progress-header">
          <div><span className="hero-kicker">后台任务</span><h2>任务中心</h2></div>
          <button className="icon-button" onClick={onClose} aria-label="关闭任务中心"><X size={20} /></button>
        </header>
        <p className="task-hint">已完成的任务保留 24 小时，最多 80 条；可随时用右侧 × 删除。</p>
        <div className="task-list">
          {!jobs.length && <div className="task-empty"><CloudDownload size={28} /><h3>暂无后台任务</h3><p>安装或 AI 入库验证后，即使关闭页面也能在这里查看进度。</p></div>}
          {jobs.map((job) => {
            const currentStep = job.steps.find((step) => step.status === 'running')
              ?? [...job.steps].reverse().find((step) => step.status === 'done' || step.status === 'error');
            const isValidation = job.kind === 'validation';
            const displaySuccess = isJobDisplaySuccess(job);
            const doneLabel = isValidation ? '验证完成' : '安装完成';
            const failLabel = isValidation ? '验证失败' : '安装失败';
            return (
              <div className="task-row" key={job.id}>
                <button className="task-row-open" onClick={() => onSelect(job)}>
                  <span className={`task-status-icon ${job.status === 'running' ? 'running' : displaySuccess ? 'success' : 'error'}`}>
                    {job.status === 'running' ? <RefreshCw size={17} className="spin" /> : displaySuccess ? <Check size={17} /> : <CircleAlert size={17} />}
                  </span>
                  <span className="task-row-main">
                    <strong>{job.appName}{isValidation && <em className="task-kind">入库验证</em>}</strong>
                    <small>{job.status === 'running' ? (currentStep?.message || currentStep?.label || '正在处理') : displaySuccess ? doneLabel : (job.error ?? failLabel)}</small>
                    <time>{new Date(job.startedAt).toLocaleString('zh-CN', { hour12: false })}</time>
                  </span>
                  <span className="task-row-action">{job.status === 'running' ? '查看进度' : '查看结果'}<ChevronRight size={15} /></span>
                </button>
                <button
                  className="icon-button subtle task-delete"
                  disabled={job.status === 'running'}
                  title={job.status === 'running' ? '运行中的任务不能删除' : '删除这条任务记录'}
                  aria-label={`删除任务 ${job.appName}`}
                  onClick={() => onDelete(job)}
                ><X size={16} /></button>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function AiAddModal({
  configured,
  jobs,
  initialJobId,
  onClose,
  onAdded,
  onConfigure,
  onOpenTasks,
  embedded = false,
}: {
  configured: boolean;
  jobs: InstallJob[];
  initialJobId?: string | null;
  onClose: () => void;
  onAdded: () => Promise<void>;
  onConfigure: () => void;
  onOpenTasks: () => void;
  /** 以独立页面渲染（侧边栏「AI 添加应用」），不再用弹窗。 */
  embedded?: boolean;
}) {
  const [prompt, setPrompt] = useState('');
  const [template, setTemplate] = useState<AppTemplate | null>(null);
  const [report, setReport] = useState<TemplateValidationReport | null>(null);
  const [mode, setMode] = useState<'search' | 'compose' | 'manual'>('search');
  const [candidates, setCandidates] = useState<AiTemplateCandidate[]>([]);
  const [selectedCandidate, setSelectedCandidate] = useState<string | null>(null);
  const [composeText, setComposeText] = useState('');
  const [composeNotes, setComposeNotes] = useState<string[]>([]);
  // 服务端把与内置目录冲突的应用 ID 自动让位（如 portainer → portainer-custom）时展示的提示。
  const [idAdjusted, setIdAdjusted] = useState<{ from: string; to: string } | null>(null);
  const [manualJson, setManualJson] = useState('{\n  "name": "My App",\n  "image": "image:tag",\n  "ports": [{ "host": 3009, "container": 80 }],\n  "volumes": [{ "path": "data", "mount": "/data" }],\n  "env": {}\n}');
  const [manualNotes, setManualNotes] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [validating, setValidating] = useState(Boolean(initialJobId));
  const [validationJobId, setValidationJobId] = useState<string | null>(initialJobId ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const requestVersion = useRef(0);

  const invalidateValidation = () => {
    requestVersion.current += 1;
    setReport(null);
    setValidationJobId(null);
  };

  const validationJob = jobs.find((job) => job.id === validationJobId);

  useEffect(() => {
    if (!validationJobId) return;
    const job = jobs.find((item) => item.id === validationJobId);
    if (!job || job.status === 'running') return;
    setValidating(false);
    setValidationJobId(null);
    if (job.status === 'error') {
      setError(job.error ?? '验证任务失败');
      return;
    }
    if (job.validationResult) {
      setTemplate(job.validationResult.template);
      setReport(job.validationResult.report);
      setIdAdjusted(null);
    } else {
      setError('任务已完成，但没有返回验证报告，请重新验证');
    }
  }, [jobs, validationJobId]);

  const generate = async () => {
    invalidateValidation();
    setLoading(true);
    setError('');
    setCandidates([]);
    setSelectedCandidate(null);
    setTemplate(null);
    try {
      const found = await api.generateCandidates(prompt);
      setCandidates(found);
      if (found.length === 1) {
        setSelectedCandidate(found[0].id);
        setTemplate(found[0].template);
        setIdAdjusted(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI 检索生成失败');
    } finally {
      setLoading(false);
    }
  };

  const optimizeCompose = async () => {
    invalidateValidation();
    setLoading(true);
    setError('');
    setTemplate(null);
    setComposeNotes([]);
    try {
      const result = await api.optimizeCompose(composeText);
      setTemplate(result.template);
      setComposeNotes(result.notes);
      setIdAdjusted(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Compose 优化失败');
    } finally {
      setLoading(false);
    }
  };

  const selectCandidate = (candidate: AiTemplateCandidate) => {
    invalidateValidation();
    setSelectedCandidate(candidate.id);
    setTemplate(candidate.template);
    setIdAdjusted(null);
    if (candidate.builtinAppId) {
      setError(`「${candidate.template.name}」已内置在 EDock，可关闭本窗口后直接使用，无需重复添加。`);
    }
  };

  const validate = async (candidate: AppTemplate) => {
    const version = ++requestVersion.current;
    setValidating(true);
    setReport(null);
    setError('');
    try {
      const result = await api.validateApp(candidate);
      if (version !== requestVersion.current) return;
      setTemplate(result.template);
      setValidationJobId(result.jobId);
      setIdAdjusted(result.idAdjusted ?? null);
    } catch (err) {
      if (version === requestVersion.current) {
        setValidating(false);
        setError(err instanceof Error ? err.message : '模板验证失败');
      }
    }
  };

  const completeManual = async () => {
    invalidateValidation();
    setLoading(true);
    setError('');
    setManualNotes([]);
    setTemplate(null);
    try {
      const result = await api.completeManual(manualJson);
      setTemplate(result.template);
      setManualNotes(result.notes);
      setIdAdjusted(null);
      // 补全后的完整 JSON 回填文本框，用户可继续手动微调再验证。
      setManualJson(JSON.stringify(result.template, null, 2));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI 补全失败');
    } finally {
      setLoading(false);
    }
  };

  const validateManual = () => {
    try {
      const parsed = JSON.parse(manualJson) as Record<string, unknown>;
      // 手动 JSON 中的镜像也是用户显式意图；后续 AI 修复不能擅自换版本。
      void validate({ ...parsed, id: String(parsed.id ?? '').trim(), imagePinned: true } as AppTemplate);
    } catch (err) {
      invalidateValidation();
      setError(err instanceof Error ? `JSON 解析失败：${err.message}` : 'JSON 解析失败');
    }
  };

  const save = async () => {
    if (!template || !report?.canSave || !report.token) return;
    setSaving(true);
    setError('');
    try {
      await api.saveCustomApp(template, report.token);
      await onAdded();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
      if (err instanceof ApiError && (err.code === 'VALIDATION_REQUIRED' || err.code === 'TEMPLATE_HASH_CHANGED')) {
        invalidateValidation();
      }
    } finally {
      setSaving(false);
    }
  };

  const patch = (changes: Partial<AppTemplate>) => {
    invalidateValidation();
    setTemplate((current) => current ? { ...current, ...changes } : current);
  };

  const switchMode = (next: 'search' | 'compose' | 'manual') => {
    invalidateValidation();
    setError('');
    setMode(next);
    setTemplate(null);
    setCandidates([]);
    setSelectedCandidate(null);
    setComposeNotes([]);
  };

  const header = (
    <header className="progress-header">
      <div>
        <span className="hero-kicker"><Sparkles size={13} /> AI 自定义添加</span>
        <h2>先真实验证，再确认入库</h2>
      </div>
      {!embedded && <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={20} /></button>}
    </header>
  );
  const body = (
        <div className="ai-body">
          <p className="ai-intro">AI 生成候选 → 真实试跑与自动修复 → 通过后才能入库。</p>
          {!configured && mode !== 'manual' && (
            <div className="ai-setup-note">
              <CircleAlert size={17} />
              <div><strong>还没有配置 AI 接口</strong><p>先在设置中保存接口地址和模型，再回来生成模板。</p></div>
              <button className="secondary-button" onClick={onConfigure}>去配置</button>
            </div>
          )}
          <div className="mode-switch">
            <button className={mode === 'search' ? 'active' : ''} onClick={() => switchMode('search')}><Sparkles size={14} /> 关键词 / 镜像</button>
            <button className={mode === 'compose' ? 'active' : ''} onClick={() => switchMode('compose')}><FileJson size={14} /> 粘贴 Compose</button>
            <button className={mode === 'manual' ? 'active' : ''} onClick={() => switchMode('manual')}><Wrench size={14} /> 手动 JSON</button>
          </div>
          {mode === 'search' && (
            <>
              <label className="field-label" htmlFor="ai-prompt">镜像名或项目名称</label>
              <textarea
                id="ai-prompt"
                rows={3}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="例如：linuxserver/qbittorrent，或 uptime-kuma、gitea"
              />
              <p className="detail-hint">先查 Docker Hub / GitHub 公开资料，AI 生成候选；选中后进入真实试跑。</p>
              <button className="primary-button" disabled={!configured || loading || validating || prompt.trim().length < 4} onClick={() => void generate()}>
                <Sparkles size={16} /> {loading ? '正在检索公开资料并生成候选…' : '检索并生成候选'}
              </button>
              {candidates.length > 1 && (
                <div className="candidate-list">
                  {candidates.map((candidate) => (
                    <button
                      key={candidate.id}
                      className={`candidate-card ${selectedCandidate === candidate.id ? 'selected' : ''}`}
                      onClick={() => selectCandidate(candidate)}
                    >
                      <span className="candidate-head"><strong>{candidate.template.name}</strong><span className={`confidence ${candidate.confidence}`}>{candidate.confidence}</span></span>
                      <small>{candidate.template.image}</small>
                      <p>{candidate.summary}</p>
                      {candidate.sources.length > 0 && (
                        <span className="candidate-sources">来源：{candidate.sources.slice(0, 2).map((source) => source.title).join(' · ')}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          {mode === 'compose' && (
            <>
              <p className="detail-hint">粘贴完整 Compose 或 docker run 命令：host 网络、端口、挂载、环境变量按原文硬证据转换，单服务转单容器，多服务整体转多容器项目，验证后入库。</p>
              <label className="field-label" htmlFor="compose-text">Compose YAML / docker run 命令</label>
              <textarea
                id="compose-text"
                className="json-area"
                rows={12}
                value={composeText}
                onChange={(event) => { invalidateValidation(); setComposeText(event.target.value); }}
                placeholder={'services:\n  app:\n    image: example/app:1\n    ports:\n      - "3000:80"\n    volumes:\n      - ./data:/data:rw'}
              />
              <button className="primary-button" disabled={!configured || loading || validating || composeText.trim().length < 20} onClick={() => void optimizeCompose()}>
                <Sparkles size={16} /> {loading ? 'AI 正在优化…' : 'AI 优化为 EDock 模板'}
              </button>
              {composeNotes.length > 0 && (
                <ul className="compose-notes">{composeNotes.map((note) => <li key={note}>{note}</li>)}</ul>
              )}
            </>
          )}
          {mode === 'manual' && (
            <>
              <p className="detail-hint">直接粘贴 EDock 模板 JSON（可以只写一部分），AI 补全剩余字段；你写的镜像、端口、挂载和环境变量原样保留。与 AI 模板走同一套安全校验，验证通过才能入库。</p>
              <textarea
                className="json-area"
                rows={14}
                value={manualJson}
                onChange={(event) => {
                  invalidateValidation();
                  setManualJson(event.target.value);
                  setManualNotes([]);
                }}
              />
              <div className="manual-actions">
                <button className="secondary-button" disabled={!configured || loading || validating || saving} onClick={() => void completeManual()}>
                  <Sparkles size={16} /> {loading ? 'AI 正在补全…' : 'AI 补全字段 / 修复格式'}
                </button>
                <button className="primary-button" disabled={validating || saving || loading} onClick={validateManual}>
                  <ShieldCheck size={16} /> {validating ? '后台验证进行中…' : '校验并真实验证'}
                </button>
              </div>
              {manualNotes.length > 0 && (
                <ul className="compose-notes">{manualNotes.map((note, index) => <li key={`${index}-${note}`}>{note}</li>)}</ul>
              )}
            </>
          )}
          {template && (
            <div className="ai-preview">
              <div className="ai-preview-head">
                <AppIcon app={template} size={38} />
                <div><strong>{template.name}</strong><small>{template.image}</small></div>
                <span className="source-pill">{report ? '已规范化' : '待验证'}</span>
              </div>
              <ArchHint image={template.image} />
              {(template.imagePinned || template.networkMode === 'host') && (
                <div className="notice ai-intent-note">
                  <LockKeyhole size={16} />
                  <span>
                    {template.imagePinned && <>镜像已按你的输入锁定（仓库与版本），自动修复不得更换。</>}
                    {template.networkMode === 'host' && <> host 网络直接监听宿主端口，不会生成 Compose <code>ports</code> 映射。</>}
                  </span>
                </div>
              )}
              {idAdjusted && (
                <div className="notice ai-intent-note">
                  <CircleAlert size={16} />
                  <span>
                    应用 ID「{idAdjusted.from}」属于内置应用目录（卸载不会释放内置 ID），已自动调整为「<strong>{idAdjusted.to}</strong>」，无需修改名称。
                  </span>
                </div>
              )}
              <div className="ai-fields">
                <label>名称<input value={template.name} onChange={(event) => patch({ name: event.target.value })} /></label>
                <label>分类<select value={template.category} onChange={(event) => patch({ category: event.target.value })}>
                  {[...new Set([...CATEGORIES, template.category])].map((item) => <option key={item} value={item}>{item}</option>)}
                </select></label>
                <label className="wide">镜像<input value={template.image} onChange={(event) => patch({ image: event.target.value, imagePinned: true })} /></label>
                <label>{template.networkMode === 'host' ? '宿主监听端口' : '主机端口'}<input type="number" readOnly={template.networkMode === 'host'} value={template.ports[0]?.host ?? ''} onChange={(event) => {
                  const host = Number(event.target.value);
                  patch({ ports: template.ports.map((item, index) => index === 0 ? { ...item, host } : item) });
                }} /></label>
                <label>{template.networkMode === 'host' ? '容器监听端口（同源）' : '容器端口'}<input type="number" readOnly={template.networkMode === 'host'} value={template.ports[0]?.container ?? ''} onChange={(event) => {
                  const container = Number(event.target.value);
                  patch({ ports: template.ports.map((item, index) => index === 0 ? { ...item, container } : item) });
                }} /></label>
                <label className="wide">首个数据目录<input value={template.volumes[0]?.path ?? ''} onChange={(event) => {
                  const value = event.target.value;
                  patch({ volumes: template.volumes.map((item, index) => index === 0 ? { ...item, path: value } : item) });
                }} /></label>
              </div>
              <label className="ai-socket-check">
                <input
                  type="checkbox"
                  checked={template.dockerSocket === true}
                  onChange={(event) => patch({ dockerSocket: event.target.checked ? true : undefined })}
                />
                <span>挂载 Docker socket（Portainer / 1Panel / Dockhand 等管理面板必需；容器仍保持 CapDrop ALL 安全基线，修改后需重新验证）</span>
              </label>
              <p className="detail-hint">{template.networkMode === 'host'
                ? 'host 模式的监听端口来自部署证据，不可当作桥接映射修改；真实验证失败会保留原始错误并阻止入库。'
                : '修改任意字段会作废旧验证；试跑用随机端口和临时目录，不会装进应用列表。'}数据目录只接受相对目录名（宿主侧固定在数据根目录下）；需要挂载 Docker socket 的管理类应用，请勾选上方「挂载 Docker socket」，不要把 socket 路径填进数据目录。</p>
              <button className="secondary-button" disabled={validating || saving} onClick={() => void validate(template)}>
                <ShieldCheck size={16} /> {validating ? '后台验证进行中…' : report ? '重新执行完整验证' : 'AI 审核并真实验证'}
              </button>
            </div>
          )}
          {validating && (
            <div className="validation-running" role="status">
              <RefreshCw size={17} className="spin" />
              <div>
                <strong>验证已转入后台任务</strong>
                <p>可关闭窗口或页面；验证完成后会自动回到这里，也能在“任务中心”查看进度。</p>
                {validationJob && (
                  <ul className="validation-steps">
                    {validationJob.steps.map((step) => (
                      <li key={step.key} className={step.status}>
                        <strong>{step.label}</strong>
                        {step.message && <small>{step.message}</small>}
                      </li>
                    ))}
                  </ul>
                )}
                <button className="secondary-button compact" onClick={onOpenTasks}>打开任务中心</button>
              </div>
            </div>
          )}
          {report && template && (
            <div className="validation-report">
              <div className="validation-report-head">
                <div>
                  <span className="hero-kicker"><ShieldCheck size={13} /> 验证报告</span>
                  <h3>{report.canSave ? '真实服务验证通过，可以确认添加' : '验证未通过，已阻止入库'}</h3>
                </div>
                <span className={`validation-badge ${report.canSave ? 'success' : 'failure'}`}>{report.canSave ? '可保存' : '已阻断'}</span>
              </div>
              <div className="validation-meta">模板 SHA-256：{report.hash.slice(0, 16)}… · {new Date(report.checkedAt).toLocaleString('zh-CN', { hour12: false })}</div>
              <section className="validation-section">
                <h4><Check size={15} /> 确定性安全检查</h4>
                <ul>{report.staticChecks.map((item) => <li key={item}>{item}</li>)}</ul>
              </section>
              <section className={`validation-section ai-review ${report.ai.status}`}>
                <h4><Sparkles size={15} /> AI 复核 · {report.ai.status === 'passed' ? '未发现问题' : report.ai.status === 'warnings' ? '有注意事项' : report.ai.status === 'blocked' ? '发现阻断问题' : '审核不可用'}</h4>
                <p>{report.ai.summary}</p>
                {report.ai.findings.map((finding, index) => (
                  <div className={`review-finding ${finding.severity}`} key={`${finding.category}-${index}`}>
                    <strong>{finding.severity === 'critical' ? '阻断' : finding.severity === 'warning' ? '警告' : '提示'} · {finding.category}</strong>
                    <p>{finding.message}</p>
                    {finding.suggestion && <small>建议：{finding.suggestion}</small>}
                  </div>
                ))}
              </section>
              {(Boolean(report.repairs?.length) || report.repairStopReason) && (
                <section className="validation-section repair-history">
                  <h4><Wrench size={15} /> AI 自动修复{report.repairs?.length ? ` · ${report.repairs.length} 轮` : ''}</h4>
                  {report.repairs?.map((repair) => (
                    <div className="repair-record" key={repair.attempt}>
                      <strong>第 {repair.attempt} 轮</strong>
                      <p>{repair.summary}</p>
                      <small>触发错误：{repair.error}</small>
                      {repair.changes.length > 0 && (
                        <ul>{repair.changes.map((field) => <li key={field}>{field}</li>)}</ul>
                      )}
                    </div>
                  ))}
                  {report.repairStopReason && <p className="repair-stop-reason">{report.repairStopReason}</p>}
                </section>
              )}
              <section className={`validation-section runtime-review ${report.runtime.ok ? 'success' : 'failure'}`}>
                <h4>{report.runtime.ok ? <Check size={15} /> : <CircleAlert size={15} />} 真实运行验证</h4>
                <p>{report.runtime.ok ? `${report.runtime.probe} 通过，耗时 ${(report.runtime.durationMs / 1000).toFixed(1)} 秒；临时容器、网络与专属测试目录已清理。` : report.runtime.error || '真实服务探针未通过。'}</p>
              </section>
              {!report.canSave && report.failureHelp && (
                <section className="validation-section ai-review">
                  <h4><Sparkles size={15} /> AI 排障建议 · 仅供参考</h4>
                  <p>{report.failureHelp.explanation}</p>
                  {report.failureHelp.nextSteps.length > 0 && (
                    <ul>{report.failureHelp.nextSteps.map((step, index) => <li key={`${index}-${step}`}>{step}</li>)}</ul>
                  )}
                  <small>解释基于真实试跑日志生成，不改变验证结论；按建议修改后需重新验证。</small>
                </section>
              )}
              {report.canSave && report.token && (
                <div className="validation-confirm">
                  <p><LockKeyhole size={14} /> 此凭证仅绑定当前模板，30 分钟内有效且只能使用一次。AI 警告仍需你自行确认。</p>
                  <button className="primary-button" disabled={saving || validating} onClick={() => void save()}>
                    <Check size={16} /> {saving ? '正在加入…' : '确认加入 EDock'}
                  </button>
                </div>
              )}
            </div>
          )}
          {error && <p className="form-error"><CircleAlert size={15} />{error}</p>}
        </div>
  );
  if (embedded) {
    return <section className="ai-modal ai-page">{header}{body}</section>;
  }
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <section className="ai-modal" onClick={(event) => event.stopPropagation()}>
        {header}
        {body}
      </section>
    </div>
  );
}

function SettingsPanel({
  settings,
  runtime,
  meta,
  dockerReady,
  onSave,
  onLogout,
  onChanged,
}: {
  settings: PublicSettings;
  runtime: RuntimeInfo;
  meta: AuthState;
  dockerReady: boolean | null;
  onSave: (patch: Partial<PublicSettings> & { apiKey?: string }) => Promise<void>;
  onLogout: () => void;
  onChanged: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings);
  const [proxyDraft, setProxyDraft] = useState(settings.proxyDisplay);
  const [proxyTouched, setProxyTouched] = useState(false);
  const [proxyTest, setProxyTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingProxy, setTestingProxy] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [apiKeyTouched, setApiKeyTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mirrors, setMirrors] = useState<Record<string, MirrorResult>>({});
  const [testingMirrors, setTestingMirrors] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [message, setMsg] = useState('');
  const [newAllowedPath, setNewAllowedPath] = useState('');
  const [pathCopyFeedback, setPathCopyFeedback] = useState<{ id: string; path: string; ok: boolean } | null>(null);
  const copyFeedbackTimer = useRef<number | null>(null);
  const messageTimer = useRef<number | null>(null);
  const copyRequest = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  // 设置页提示统一 3 秒后自动消失，避免“设置已保存”长期挂在页面底部。
  const showMessage = (text: string, ttlMs = 3200) => {
    if (messageTimer.current !== null) window.clearTimeout(messageTimer.current);
    setMsg(text);
    if (text && ttlMs > 0) {
      messageTimer.current = window.setTimeout(() => {
        setMsg('');
        messageTimer.current = null;
      }, ttlMs);
    }
  };

  useEffect(() => {
    setDraft(settings);
    setProxyDraft(settings.proxyDisplay);
    setProxyTouched(false);
    setProxyTest(null);
  }, [settings]);
  useEffect(() => () => {
    copyRequest.current += 1;
    if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current);
    if (messageTimer.current !== null) window.clearTimeout(messageTimer.current);
  }, []);

  const save = async (): Promise<boolean> => {
    setSaving(true);
    showMessage('');
    try {
      await onSave({
        mirror: draft.mirror,
        customMirror: draft.customMirror,
        dataRoot: draft.dataRoot,
        allowedHostPaths: draft.allowedHostPaths,
        ai: { baseUrl: draft.ai.baseUrl, model: draft.ai.model, configured: draft.ai.configured },
        ...(apiKeyTouched ? { apiKey } : {}),
        ...(proxyTouched ? { proxyUrl: proxyDraft } : {}),
      });
      setApiKeyTouched(false);
      setProxyTouched(false);
      showMessage('设置已保存');
      await onChanged();
      return true;
    } catch (err) {
      showMessage(err instanceof Error ? err.message : '保存失败');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const testProxyNow = async () => {
    setTestingProxy(true);
    setProxyTest(null);
    showMessage('');
    try {
      const result = await api.testProxy(proxyTouched ? proxyDraft : undefined);
      setProxyTest({
        ok: result.ok,
        text: result.ok
          ? `代理可用 · 官方源返回 ${result.status ?? 'OK'} · ${result.latencyMs} ms`
          : `代理不可用 · ${result.error ?? (result.status ? `HTTP ${result.status}` : '连接失败')}`,
      });
    } catch (err) {
      setProxyTest({ ok: false, text: `测试失败 · ${err instanceof Error ? err.message : '请检查代理地址'}` });
    } finally {
      setTestingProxy(false);
    }
  };

  const testMirrors = async () => {
    setTestingMirrors(true);
    try {
      const results = await api.testMirrors(draft.customMirror);
      setMirrors(Object.fromEntries(results.map((item) => [item.id, item])));
    } catch (err) {
      showMessage(err instanceof Error ? err.message : '测试失败');
    } finally {
      setTestingMirrors(false);
    }
  };

  const testAi = async () => {
    setTestingAi(true);
    setAiTestResult(null);
    showMessage('');
    try {
      const result = await api.testAi({
        baseUrl: draft.ai.baseUrl.trim(),
        model: draft.ai.model.trim(),
        ...(apiKeyTouched ? { apiKey: apiKey.trim() } : {}),
      });
      setAiTestResult({ ok: true, text: `连接成功 · ${result.model} · ${result.latencyMs} ms` });
    } catch (err) {
      setAiTestResult({ ok: false, text: `连接失败 · ${err instanceof Error ? err.message : '请检查接口配置后重试'}` });
    } finally {
      setTestingAi(false);
    }
  };

  const addAllowedPath = () => {
    const value = newAllowedPath.trim();
    if (!/^\/|^[A-Za-z]:[\\/]/.test(value) || value.replace(/\\/g, '/').split('/').includes('..')) {
      showMessage('请输入不包含 .. 的宿主机绝对路径');
      return;
    }
    const duplicate = draft.allowedHostPaths.some((item) => item.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase() === value.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
    if (!duplicate) setDraft({ ...draft, allowedHostPaths: [...draft.allowedHostPaths, value] });
    setNewAllowedPath('');
    showMessage('目录已加入待保存列表，请点击“保存白名单”生效');
  };

  const copyAllowedPath = async (id: string, value: string) => {
    const request = ++copyRequest.current;
    if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current);
    let ok = true;
    try {
      await copyTextToClipboard(value);
    } catch {
      ok = false;
    }
    // 快速连续点击时，只允许最后一次操作更新按钮和复位计时器。
    if (request !== copyRequest.current) return;
    setPathCopyFeedback({ id, path: value, ok });
    copyFeedbackTimer.current = window.setTimeout(() => {
      setPathCopyFeedback(null);
      copyFeedbackTimer.current = null;
    }, ok ? 2600 : 5000);
  };

  const pathCopyButton = (id: string, value: string) => {
    const feedback = pathCopyFeedback?.id === id ? pathCopyFeedback : null;
    const label = feedback ? feedback.ok ? '已复制' : '复制失败' : '复制';
    return (
      <button
        type="button"
        className={`path-copy-button ${feedback ? feedback.ok ? 'copied' : 'failed' : ''}`}
        aria-label={feedback ? `${label}：${value}` : `复制目录 ${value}`}
        aria-live="polite"
        title={feedback?.ok ? '完整目录已写入剪贴板，可粘贴到路径输入框' : feedback ? '自动复制失败，请选中左侧目录手动复制' : '复制完整目录'}
        onClick={() => void copyAllowedPath(id, value)}
      >
        {feedback ? feedback.ok ? <Check size={14} /> : <CircleAlert size={14} /> : <Copy size={14} />}
        <span>{label}</span>
      </button>
    );
  };

  const exportConfig = async () => {
    try {
      const data = await api.exportData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `edock-config-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showMessage(err instanceof Error ? err.message : '导出失败');
    }
  };

  const importConfig = async (file: File) => {
    try {
      const payload = JSON.parse(await file.text()) as unknown;
      const result = await api.importData(payload);
      showMessage(result.skipped > 0
        ? `设置已导入；${result.skipped} 个自定义模板已跳过，请在目标主机逐个真实验证后再添加`
        : `已导入 ${result.apps} 个自定义应用`);
      await onChanged();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : '导入失败');
    }
  };

  const mirrorOptions = [
    { value: 'none', label: '官方源', url: 'registry-1.docker.io', link: 'https://hub.docker.com/' },
    { value: 'docker.m.daocloud.io', label: 'DaoCloud', url: 'docker.m.daocloud.io', link: 'https://www.daocloud.io/mirror' },
    { value: 'docker.1ms.run', label: '1MS', url: 'docker.1ms.run', link: 'https://1ms.run/' },
    { value: 'hub.rat.dev', label: 'Rat.dev', url: 'hub.rat.dev', link: 'https://rat.dev/' },
    { value: 'custom', label: '自定义', url: '域名或 IP:端口', link: '' },
  ];
  return (
    <div className="settings-view">
      <section className="settings-card">
        <div className="settings-heading">
          <div>
            <h2>默认数据目录</h2>
            <p>新安装应用的数据都创建在该目录下。</p>
          </div>
          <FolderOpen size={21} />
        </div>
        <label className="field-label" htmlFor="data-root">宿主机绝对路径</label>
        <input
          id="data-root"
          className="path-input"
          value={draft.dataRoot}
          onChange={(event) => setDraft({ ...draft, dataRoot: event.target.value })}
          placeholder="/share/Container 或 /volume1/docker 或 C:/Docker"
        />
        <div className="settings-actions">
          <button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存全部设置'}</button>
          <button
            className="secondary-button"
            disabled={!runtime.dataRootDefault}
            onClick={() => setDraft({ ...draft, dataRoot: runtime.dataRootDefault })}
          >
            恢复部署默认
          </button>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div>
            <h2>外部宿主机目录白名单</h2>
            <p>放行需要挂载进应用的下载、媒体等目录；系统根目录始终不放行。</p>
          </div>
          <ShieldCheck size={21} />
        </div>
        <label className="field-label" htmlFor="allowed-path-input">新增白名单目录</label>
        <div className="path-editor-row">
          <input
            id="allowed-path-input"
            aria-label="新增宿主机白名单目录"
            value={newAllowedPath}
            onChange={(event) => setNewAllowedPath(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addAllowedPath(); } }}
            placeholder="/share/Downloads、/volume1/media 或 D:/DockerData"
          />
          <button className="secondary-button" disabled={!newAllowedPath.trim()} onClick={addAllowedPath}>添加目录</button>
        </div>
        <div className="allowed-path-heading">
          <span>待保存的白名单</span>
          <small>{draft.allowedHostPaths.length} 个目录</small>
        </div>
        <div className="allowed-path-list">
          {draft.allowedHostPaths.map((item, index) => (
            <div className="allowed-path-row" key={item}>
              <code>{item}</code>
              <div className="allowed-path-actions">
                {pathCopyButton(`draft:${index}`, item)}
                <button
                  className="icon-button danger-icon"
                  aria-label={`从白名单移除 ${item}`}
                  title="从待保存列表移除；点击保存白名单后生效"
                  onClick={() => setDraft({ ...draft, allowedHostPaths: draft.allowedHostPaths.filter((path) => path !== item) })}
                ><Trash2 size={15} /></button>
              </div>
            </div>
          ))}
          {!draft.allowedHostPaths.length && <p className="detail-hint">尚未添加目录；默认数据目录始终可用。</p>}
        </div>
        <p className="detail-hint path-list-hint">点击“复制”取得完整路径，可粘贴到应用的绝对数据目录输入框。添加或移除后仍需保存才会生效。</p>
        <div className="settings-actions">
          <button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存白名单'}</button>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div>
            <h2>镜像加速器</h2>
            <p>只影响 EDock 发起的拉取，不修改 Docker daemon 配置。</p>
          </div>
          <Globe2 size={21} />
        </div>
        <div className="mirror-grid">
          {mirrorOptions.map((mirror) => {
            const result = mirrors[mirror.value];
            return (
              <button
                key={mirror.value}
                className={`mirror-option ${draft.mirror === mirror.value ? 'active' : ''}`}
                onClick={() => setDraft({ ...draft, mirror: mirror.value })}
              >
                <span className="radio-dot">{draft.mirror === mirror.value && <Check size={12} />}</span>
                <span className="mirror-text">
                  <strong>{mirror.label}</strong>
                  {mirror.link ? (
                    <a href={mirror.link} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()} className="mirror-url" title="打开官网">
                      {mirror.url} <ExternalLink size={10} />
                    </a>
                  ) : <small>{mirror.url}</small>}
                </span>
                {result && (
                  <span className={`latency ${result.ok ? 'latency-ok' : 'latency-bad'}`}>
                    {result.ok ? `${result.latencyMs} ms` : '不可达'}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {draft.mirror === 'custom' && (
          <div className="custom-mirror">
            <label htmlFor="custom-mirror">自定义加速器地址</label>
            <input
              id="custom-mirror"
              value={draft.customMirror}
              onChange={(event) => setDraft({ ...draft, customMirror: event.target.value })}
              placeholder="docker.example.com"
            />
          </div>
        )}
        <div className="settings-actions">
          <button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存设置'}</button>
          <button className="secondary-button" disabled={testingMirrors} onClick={() => void testMirrors()}>
            <RefreshCw size={15} className={testingMirrors ? 'spin' : ''} /> 测试延迟
          </button>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div>
            <h2>网络代理</h2>
            <p>启用后，EDock 的全部出站请求（官方源探测、资料检索、AI 接口、版本检查，以及官方源拉镜像）都经代理；不改系统代理。localhost / 内网地址自动直连，代理故障时请求自动直连兜底。</p>
          </div>
          <Globe2 size={21} />
        </div>
        <div className="proxy-settings">
          <label htmlFor="proxy-url">HTTP / HTTPS 代理地址</label>
          <div className="proxy-input-row">
            <input
              id="proxy-url"
              value={proxyDraft}
              onChange={(event) => {
                setProxyDraft(event.target.value);
                setProxyTouched(true);
                setProxyTest(null);
              }}
              placeholder="http://代理主机IP:7890 或 http://user:pass@host:port"
              spellCheck={false}
            />
            <button className="secondary-button" disabled={testingProxy} onClick={() => void testProxyNow()}>
              {testingProxy ? '测试中…' : '测试代理'}
            </button>
          </div>
          <p className="detail-hint">
            请填代理程序实际运行主机的地址：若代理开在电脑上，填该电脑的局域网 IP（并开启「允许局域网连接」），不要填 NAS 自身地址，除非代理就装在 NAS 上。
          </p>
          <p className="detail-hint">
            {settings.proxyConfigured
              ? `当前已配置${proxyTouched ? '（有未保存修改）' : ''}；密码不会回显。清空输入框并保存即关闭代理。`
              : '未配置：EDock 的全部出站请求将直连。'}
          </p>
          {proxyTest && <p className={`settings-message ${proxyTest.ok ? 'ok' : 'error'}`}>{proxyTest.text}</p>}
        </div>
        <div className="settings-actions">
          <button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存代理设置'}</button>
          <button className="secondary-button" disabled={!settings.proxyConfigured && !proxyTouched} onClick={() => {
            setProxyDraft('');
            setProxyTouched(true);
            setProxyTest(null);
          }}>清空</button>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div>
            <h2>AI 自定义添加</h2>
            <p>支持任何兼容 OpenAI Chat Completions 的接口；本地免密接口可留空 API Key，Key 不会返回到浏览器。</p>
          </div>
          <Sparkles size={21} />
        </div>
        <div className="ai-settings-grid">
          <label>接口地址<input value={draft.ai.baseUrl} onChange={(event) => { setAiTestResult(null); setDraft({ ...draft, ai: { ...draft.ai, baseUrl: event.target.value } }); }} placeholder="https://api.deepseek.com/v1" /></label>
          <label>模型名称<input value={draft.ai.model} onChange={(event) => { setAiTestResult(null); setDraft({ ...draft, ai: { ...draft.ai, model: event.target.value } }); }} placeholder="deepseek-chat" /></label>
          <label className="wide">API Key
            <input
              type="password"
              value={apiKey}
              onChange={(event) => { setApiKey(event.target.value); setApiKeyTouched(true); setAiTestResult(null); }}
              placeholder={settings.ai.configured ? '已保存配置；留空表示不修改 Key' : '粘贴 API Key（本地免密接口可留空）'}
              autoComplete="off"
            />
          </label>
        </div>
        <div className="settings-actions">
          <button className="primary-button" disabled={saving || testingAi} onClick={() => void save()}>{saving ? '保存中…' : '保存 AI 设置'}</button>
          <button className="secondary-button" disabled={testingAi || saving || !draft.ai.baseUrl.trim() || !draft.ai.model.trim()} onClick={() => void testAi()}>
            <Activity size={15} className={testingAi ? 'spin' : ''} /> {testingAi ? '正在测试…' : '测试连接'}
          </button>
          <span className="detail-hint">{settings.ai.configured ? '当前状态：已配置' : '当前状态：未配置'}</span>
        </div>
        <p className="detail-hint ai-test-note">测试使用当前填写的内容，不会自动保存；用于 AI 生成前请点击“保存 AI 设置”。</p>
        {testingAi && (
          <p className="ai-test-feedback testing" role="status"><Activity size={16} className="spin" />正在连接接口并验证模型响应，最长约 20 秒…</p>
        )}
        {aiTestResult && (
          <p className={`ai-test-feedback ${aiTestResult.ok ? 'success' : 'failure'}`} role={aiTestResult.ok ? 'status' : 'alert'}>
            {aiTestResult.ok ? <Check size={16} /> : <CircleAlert size={16} />}{aiTestResult.text}
          </p>
        )}
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div><h2>运行环境与路径</h2><p>部署参数来自 Compose，修改请编辑部署文件后重建容器。</p></div>
          <Gauge size={21} />
        </div>
        <div className="env-grid">
          <div><span>版本</span><code>{meta.version}</code></div>
          <div><span>架构（本机）</span><code>{runtime.platform || meta.platform || '—'}</code></div>
          <div><span>Docker 状态</span><code className={dockerReady ? 'ok' : 'bad'}>{dockerReady === null ? '检测中' : dockerReady ? '正常' : '不可用'}</code></div>
          <div><span>当前生效数据目录（宿主机）</span><code>{runtime.dataRoot || meta.dataRoot}</code></div>
          <div><span>部署默认值</span><code>{runtime.dataRootDefault || meta.dataRoot}</code></div>
          <div><span>Docker Socket</span><code>{runtime.socket || meta.dockerSocket}</code></div>
          <div><span>时区 / 容器名前缀</span><code>{runtime.timezone || 'Asia/Shanghai'} · {runtime.containerPrefix}</code></div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div><h2>配置备份与迁移</h2><p>导出自定义应用与设置，导入到另一台设备即可复用。</p></div>
          <Network size={21} />
        </div>
        <div className="settings-actions">
          <button className="secondary-button" onClick={() => void exportConfig()}><Download size={15} /> 导出配置</button>
          <button className="secondary-button" onClick={() => fileRef.current?.click()}><FileJson size={15} /> 导入配置</button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void importConfig(file);
              event.target.value = '';
            }}
          />
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-heading">
          <div><h2>账户</h2><p>EDock v{meta.version}</p></div>
          <ShieldCheck size={21} />
        </div>
        <div className="settings-actions">
          <button className="secondary-button" onClick={onLogout}><LogOut size={15} /> 退出登录</button>
        </div>
      </section>

      {message && <p className="settings-message">{message}</p>}
    </div>
  );
}

export default function App() {
  const [meta, setMeta] = useState<AuthState | null>(null);
  const [apps, setApps] = useState<CatalogApp[]>([]);
  const [settings, setSettings] = useState<PublicSettings>(emptySettings);
  const [runtime, setRuntime] = useState<RuntimeInfo>(emptyRuntime);
  const [view, setView] = useState<string>('全部应用');
  const [query, setQuery] = useState('');
  const [heroSlide, setHeroSlide] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);
  const [sort, setSort] = useState('default');
  const [selected, setSelected] = useState<CatalogApp | null>(null);
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('edock-favorites') ?? '[]') as string[];
    } catch {
      return [];
    }
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [dockerReady, setDockerReady] = useState<boolean | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobName, setJobName] = useState('');
  const [jobs, setJobs] = useState<InstallJob[]>([]);
  const [taskCenterOpen, setTaskCenterOpen] = useState(false);
  const observedJobs = useRef(new Map<string, InstallJob['status']>());
  const notifiedJobs = useRef(new Set<string>());
  const [aiValidationJobId, setAiValidationJobId] = useState<string | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try { return localStorage.getItem('edock-theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  });

  useEffect(() => {
    if (heroPaused || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => {
      setHeroSlide((current) => (current + 1) % HERO_SHOWCASE.length);
    }, 4200);
    return () => window.clearInterval(timer);
  }, [heroPaused]);

  const loadPrivateData = useCallback(async () => {
    const [nextApps, nextSettings, nextRuntime, nextJobs] = await Promise.all([api.apps(), api.settings(), api.runtime(), api.jobs()]);
    setApps(nextApps);
    setSettings(nextSettings);
    setRuntime(nextRuntime);
    setJobs(nextJobs);
  }, []);

  const handleLoginSuccess = useCallback(async () => {
    const state = await api.meta();
    setMeta(state);
    if (state.authenticated) await loadPrivateData();
  }, [loadPrivateData]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const state = await api.meta();
      setMeta(state);
      if (state.authenticated) await loadPrivateData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法连接 EDock 服务');
    } finally {
      setLoading(false);
    }
  }, [loadPrivateData]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!meta?.authenticated) return;
    const timer = window.setInterval(() => {
      api.apps().then(setApps).catch(() => undefined);
      api.ready().then((state) => setDockerReady(state.docker)).catch(() => setDockerReady(false));
    }, 6000);
    return () => window.clearInterval(timer);
  }, [meta?.authenticated]);

  const hasRunningJobs = jobs.some((job) => job.status === 'running');

  useEffect(() => {
    if (!meta?.authenticated) return;
    let alive = true;
    const poll = () => api.jobs().then((next) => { if (alive) setJobs(next); }).catch(() => undefined);
    void poll();
    const timer = window.setInterval(poll, hasRunningJobs ? 1200 : 8000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [meta?.authenticated, hasRunningJobs]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 9000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    localStorage.setItem('edock-favorites', JSON.stringify(favorites));
  }, [favorites]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('edock-theme', theme); } catch { /* 忽略隐私模式 */ }
  }, [theme]);

  const toggleFavorite = (id: string) => {
    setFavorites((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  };

  const categories = useMemo(() => {
    const extra = [...new Set(apps.map((app) => app.category))].filter((item) => !(CATEGORIES as readonly string[]).includes(item));
    return [...CATEGORIES, ...extra];
  }, [apps]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const result = apps.filter((app) => {
      if (view === '已安装' && !app.installed) return false;
      if (view === '我的收藏' && !favorites.includes(app.id)) return false;
      // 多容器项目是虚拟视图：只聚合内置目录的多容器套装；AI 添加的应用已归入「自定义」，不再重复出现在这里。
      if (view === '多容器项目' && (!app.stack || app.custom)) return false;
      if (view !== '已安装' && view !== '我的收藏' && view !== '全部应用' && view !== '多容器项目' && app.category !== view) return false;
      if (!keyword) return true;
      return `${app.name} ${app.tagline} ${app.category} ${(app.tags ?? []).join(' ')}`.toLowerCase().includes(keyword);
    });
    if (sort === 'name') result.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 'installed') result.sort((a, b) => Number(b.installed) - Number(a.installed));
    if (sort === 'category') result.sort((a, b) => a.category.localeCompare(b.category, 'zh-CN'));
    return result;
  }, [apps, query, view, favorites, sort]);

  const installedCount = apps.filter((app) => app.installed).length;
  const runningCount = apps.filter((app) => app.installed && app.status === 'running').length;
  const runningJobs = jobs.filter((job) => job.status === 'running');

  const openHeroApp = (id: string, name: string) => {
    const target = apps.find((app) => app.id === id);
    setQuery(target?.name ?? name);
    setView('全部应用');
    if (target) setSelected(target);
  };

  const heroAction = (id: string, name: string, app?: CatalogApp) => {
    if (app?.installed && app.openUrl) {
      window.open(app.openUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    openHeroApp(id, name);
  };

  const openJob = (job: InstallJob) => {
    setTaskCenterOpen(false);
    if (job.kind === 'validation') {
      setAiValidationJobId(job.id);
      setView('AI 添加应用');
      return;
    }
    setJobName(job.appName);
    setJobId(job.id);
  };

  const removeJob = async (job: InstallJob) => {
    try {
      await api.deleteJob(job.id);
      setJobs((current) => current.filter((item) => item.id !== job.id));
      if (jobId === job.id) setJobId(null);
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : '删除任务失败');
    }
  };

  const install = async (app: CatalogApp, options: InstallOptionsPayload = {}) => {
    const running = jobs.find((job) => job.appId === app.id && job.status === 'running');
    if (running) {
      openJob(running);
      return;
    }
    setBusy(true);
    try {
      const id = await api.install(app.id, options);
      observedJobs.current.set(id, 'running');
      setJobName(app.name);
      setJobId(id);
      setTaskCenterOpen(false);
      void api.jobs().then(setJobs).catch(() => undefined);
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : '安装失败');
    } finally {
      setBusy(false);
    }
  };

  const redeploy = async (app: CatalogApp, options: InstallOptionsPayload = {}) => {
    const running = jobs.find((job) => job.appId === app.id && job.status === 'running');
    if (running) {
      openJob(running);
      return;
    }
    setBusy(true);
    try {
      const id = await api.redeploy(app.id, options);
      observedJobs.current.set(id, 'running');
      setJobName(app.name);
      setJobId(id);
      setTaskCenterOpen(false);
      void api.jobs().then(setJobs).catch(() => undefined);
      setToast(`正在重新部署 ${app.name}：旧容器将按数据保留方式移除后重建`);
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : '重新部署失败');
    } finally {
      setBusy(false);
    }
  };

  const finishInstall = async (job: InstallJob) => {
    if (job.status === 'success' && job.result) {
      setToast(job.result.secret ? `${job.result.message} · 初始密码：${job.result.secret}` : job.result.message);
    } else {
      setToast(job.error ?? '安装失败');
    }
    await loadPrivateData();
    if (selected) {
      const refreshed = (await api.apps()).find((item) => item.id === selected.id);
      if (refreshed) setSelected(refreshed);
    }
  };

  useEffect(() => {
    for (const job of jobs) {
      const previous = observedJobs.current.get(job.id);
      if (previous === 'running' && job.status !== 'running' && !notifiedJobs.current.has(job.id) && shouldNotifyInstallCompletion(job)) {
        notifiedJobs.current.add(job.id);
        void finishInstall(job);
      }
      observedJobs.current.set(job.id, job.status);
    }
  }, [jobs]);

  const operate = async (app: CatalogApp, action: 'start' | 'stop' | 'restart') => {
    setBusy(true);
    try {
      const result = await api.operate(app.id, action);
      setToast(result.message);
      await loadPrivateData();
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const uninstall = async (
    app: CatalogApp,
    mode: 'containers' | 'purge',
    previewHash: string,
  ): Promise<{ ok: boolean; message?: string; code?: string }> => {
    setBusy(true);
    try {
      const result = await api.uninstall(app.id, mode, previewHash);
      setToast(result.message);
      setSelected(null);
      await loadPrivateData();
      return { ok: true };
    } catch (err) {
      const message = err instanceof ApiError ? err.message : '卸载失败';
      setToast(message);
      await loadPrivateData().catch(() => undefined);
      return { ok: false, message, ...(err instanceof ApiError ? { code: err.code } : {}) };
    } finally {
      setBusy(false);
    }
  };

  const deleteCustom = async (app: CatalogApp): Promise<{ ok: boolean; message?: string }> => {
    if (!app.custom) return { ok: false, message: '内置应用不允许删除，只能删除自定义模板' };
    setBusy(true);
    try {
      await api.deleteCustomApp(app.id);
      setSelected(null);
      setFavorites((current) => current.filter((id) => id !== app.id));
      setToast(`已删除自定义模板「${app.name}」`);
      await loadPrivateData().catch(() => {
        setToast('模板已删除，但目录刷新失败；请重新连接或刷新页面');
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err instanceof ApiError ? err.message : '删除自定义模板失败' };
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = async (patch: Partial<PublicSettings> & { apiKey?: string }) => {
    setSettings(await api.saveSettings(patch));
  };

  const logout = async () => {
    await api.logout();
    setMeta((current) => current ? { ...current, authenticated: false } : current);
    setApps([]);
    setJobs([]);
    setJobId(null);
    setTaskCenterOpen(false);
    setView('全部应用');
  };

  if (loading) {
    return <main className="boot-screen"><div className="boot-mark"><img src="/icons/edock-logo.jpg" alt="" width={38} height={38} /></div><p>正在启动 EDock…</p></main>;
  }

  if (error) {
    return (
      <main className="boot-screen">
        <div className="boot-mark error"><CircleAlert size={28} /></div>
        <h2>连接失败</h2>
        <p>{error}</p>
        <button className="primary-button" onClick={() => void load()}>重新连接</button>
      </main>
    );
  }

  if (!meta?.authenticated) return <LoginScreen onSuccess={handleLoginSuccess} />;

  return (
    <main className="shell">
      <div className="app-window">
        <aside className="sidebar">
          <div className="sidebar-brand">
            <img className="brand-logo" src="/icons/edock-logo.jpg" alt="EDock 图标" width={38} height={38} />
            <div><strong>EDock</strong><span>Easy Docker</span></div>
          </div>
          <nav className="side-nav">
            {categories.map((category) => (
              <button key={category} className={view === category ? 'active' : ''} onClick={() => setView(category)}>
                <span>{CATEGORY_ICONS[category] ?? <Package size={16} />}{category}</span>
                {category !== '多容器项目' && <em>{category === '全部应用'
                  ? apps.length
                  : apps.filter((app) => app.category === category).length}</em>}
              </button>
            ))}
            <div className="nav-divider" />
            <button className={view === '已安装' ? 'active' : ''} onClick={() => setView('已安装')}>
              <span>{CATEGORY_ICONS.已安装} 已安装</span><em>{installedCount}</em>
            </button>
            <button className={view === '我的收藏' ? 'active' : ''} onClick={() => setView('我的收藏')}>
              <span>{CATEGORY_ICONS.我的收藏} 我的收藏</span><em>{favorites.length}</em>
            </button>
            <button className={view === 'AI 添加应用' ? 'active' : ''} onClick={() => setView('AI 添加应用')}>
              <span><Sparkles size={16} /> AI 添加应用</span>
            </button>
            <button className={view === '设置' ? 'active' : ''} onClick={() => setView('设置')}>
              <span>{CATEGORY_ICONS.设置} 设置</span>
            </button>
          </nav>
          <div className="sidebar-foot">
            <div className="foot-line">
              <Activity size={15} />
              <span>Docker {dockerReady === false ? '不可用' : '已连接'}</span>
            </div>
            <span className="foot-version">v{meta?.version ?? '1.2.0'}</span>
          </div>
        </aside>

        <section className="content">
          <header className="topbar">
            <div className="search-box">
              <Search size={18} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索应用、分类或标签…"
                aria-label="搜索应用"
              />
              {query && <button className="icon-button subtle" onClick={() => setQuery('')} aria-label="清空搜索"><X size={16} /></button>}
            </div>
            <div className="topbar-right">
              <span className="topbar-badge"><span className="pulse-dot" /> {runningCount} 个运行中</span>
              <select className="sort-select" value={sort} onChange={(event) => setSort(event.target.value)} aria-label="排序方式">
                <option value="default">默认排序</option>
                <option value="name">按名称</option>
                <option value="installed">已安装优先</option>
                <option value="category">按分类</option>
              </select>
              <button className={`task-top-button ${runningJobs.length ? 'has-running' : ''}`} onClick={() => setTaskCenterOpen(true)} aria-label={`安装任务中心，${runningJobs.length} 个进行中`}>
                <CloudDownload size={16} /><span>任务</span>{runningJobs.length > 0 && <em>{runningJobs.length}</em>}
              </button>
              <button className="ai-top-button" onClick={() => setView('AI 添加应用')}><Sparkles size={15} /> AI 添加</button>
              <button className="icon-button" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} aria-label={theme === 'light' ? '切换到暗色主题' : '切换到浅色主题'} title={theme === 'light' ? '暗色主题' : '浅色主题'}>
                {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
              </button>
              <button className="icon-button" onClick={() => setView('设置')} aria-label="打开设置"><Settings2 size={19} /></button>
            </div>
          </header>

          <div className="content-scroll">
            {view === 'AI 添加应用' ? (
              <AiAddModal
                embedded
                configured={settings.ai.configured}
                jobs={jobs}
                initialJobId={aiValidationJobId}
                onClose={() => { setView('全部应用'); setAiValidationJobId(null); }}
                onAdded={loadPrivateData}
                onConfigure={() => { setAiValidationJobId(null); setView('设置'); }}
                onOpenTasks={() => setTaskCenterOpen(true)}
              />
            ) : view === '设置' ? (
              <SettingsPanel
                settings={settings}
                runtime={runtime}
                meta={meta}
                dockerReady={dockerReady}
                onSave={saveSettings}
                onLogout={() => void logout()}
                onChanged={loadPrivateData}
              />
            ) : (
              <>
                {view === '全部应用' && !query && (
                  <section className="hero">
                    <div className="hero-copy">
                      <span className="hero-kicker">EDock•你的私人 Docker 应用商店</span>
                      <h1>让部署，更简单</h1>
                      <div className="hero-actions">
                        <button className="hero-button" onClick={() => setView('AI 添加应用')}><Sparkles size={15} /> AI 添加应用 <ChevronRight size={16} /></button>
                        <button className="hero-button ghost" onClick={() => setView('多容器项目')}><Layers size={15} /> 多容器项目 <ChevronRight size={16} /></button>
                      </div>
                    </div>
                    <div className="hero-visual">
                      <div
                        className="hero-window main-window"
                        aria-label="精选应用"
                        onMouseEnter={() => setHeroPaused(true)}
                        onMouseLeave={() => setHeroPaused(false)}
                        onFocus={() => setHeroPaused(true)}
                        onBlur={() => setHeroPaused(false)}
                      >
                        <div className="store-head">
                          <div className="window-dots">
                            {HERO_SHOWCASE.map((item, index) => (
                              <button
                                key={item.id}
                                type="button"
                                className={index === heroSlide ? 'active' : ''}
                                onClick={() => setHeroSlide(index)}
                                aria-label={`查看 ${item.name}`}
                                aria-current={index === heroSlide ? 'true' : undefined}
                              />
                            ))}
                          </div>
                          <span className="store-eyebrow">EDOCK 精选</span>
                        </div>
                        <div className="hero-slides-viewport">
                          <div className="hero-slides" style={{ transform: `translateX(-${heroSlide * 100}%)` }}>
                            {HERO_SHOWCASE.map((item) => {
                              const app = apps.find((entry) => entry.id === item.id);
                              const installing = runningJobs.some((job) => job.appId === item.id);
                              const statusText = installing
                                ? '安装中'
                                : app?.installed
                                  ? app.status === 'running' ? '运行中' : '已安装'
                                  : '未安装';
                              const statusClass = app?.installed ? (app.status === 'running' ? 'running' : 'installed') : 'idle';
                              const actionText = installing
                                ? '安装中'
                                : app?.installed
                                  ? app.openUrl ? '打开' : '详情'
                                  : '安装';
                              return (
                                <div className="hero-slide store-slide" key={item.id}>
                                  <div
                                    className="store-main"
                                    role="button"
                                    tabIndex={0}
                                    aria-label={`查看 ${app?.name ?? item.name} 详情`}
                                    onClick={() => openHeroApp(item.id, item.name)}
                                    onKeyDown={(event) => {
                                      if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        openHeroApp(item.id, item.name);
                                      }
                                    }}
                                  >
                                    <div className="store-icon">
                                      {app ? <AppIcon app={app} size={44} /> : <div className="store-icon-fallback">{item.name.slice(0, 1)}</div>}
                                    </div>
                                    <div className="store-copy">
                                      <div className="store-title">{app?.name ?? item.name}</div>
                                      <div className="store-tagline">{app?.tagline ?? item.tagline}</div>
                                      <div className={`store-status ${statusClass}`}><i /> {statusText}</div>
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    className="store-action"
                                    disabled={installing}
                                    onClick={() => heroAction(item.id, item.name, app)}
                                  >
                                    {actionText} <ChevronRight size={12} />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                      <a
                        className="hero-window floating-window"
                        href="https://github.com/chqmoon/EDock"
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label="在新标签页打开 EDock GitHub 主页"
                        title="https://github.com/chqmoon/EDock"
                      >
                        <Github size={17} /> GitHub 主页
                      </a>
                    </div>
                  </section>
                )}

                <div className="section-heading">
                  <div>
                    <h2>{query ? '搜索结果' : view}</h2>
                    <span>{filtered.length} 款应用</span>
                  </div>
                  <button className="filter-button" onClick={() => setView('全部应用')}><SlidersHorizontal size={15} /> 全部应用</button>
                </div>

                {loading ? <SkeletonList /> : filtered.length === 0 ? (
                  <div className="empty-state">
                    <Package size={30} />
                    <h3>没有找到应用</h3>
                    <p>换个关键词，或者用 AI 把想要的应用加进来。</p>
                    <button className="secondary-button" onClick={() => setView('AI 添加应用')}><Sparkles size={14} /> AI 添加应用</button>
                  </div>
                ) : (
                  <div className="app-list">
                    {filtered.map((app) => (
                      <AppRow
                        key={app.id}
                        app={app}
                        favorite={favorites.includes(app.id)}
                        installing={runningJobs.some((job) => job.appId === app.id)}
                        onOpen={() => setSelected(app)}
                        onInstall={() => void install(app)}
                        onFavorite={() => toggleFavorite(app.id)}
                      />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      {selected && (
        <DetailDrawer
          app={selected}
          busy={busy}
          runtime={runtime}
          favorite={favorites.includes(selected.id)}
          installing={runningJobs.some((job) => job.appId === selected.id)}
          onClose={() => setSelected(null)}
          onInstall={(options) => void install(selected, options)}
          onRedeploy={(options) => void redeploy(selected, options)}
          onOperate={(action) => void operate(selected, action)}
          onUninstall={(mode, previewHash) => uninstall(selected, mode, previewHash)}
          onDeleteCustom={() => deleteCustom(selected)}
          onFavorite={() => toggleFavorite(selected.id)}
        />
      )}
      {jobId && (
        <InstallProgressModal
          job={jobs.find((job) => job.id === jobId)}
          appName={jobName}
          onBackground={() => { setJobId(null); setSelected(null); }}
          onClose={() => setJobId(null)}
        />
      )}
      {taskCenterOpen && (
        <TaskCenterModal
          jobs={jobs}
          onClose={() => setTaskCenterOpen(false)}
          onSelect={openJob}
          onDelete={(job) => void removeJob(job)}
        />
      )}
      {runningJobs.length > 0 && !jobId && !taskCenterOpen && (
        <button className="background-task-pill" onClick={() => setTaskCenterOpen(true)}>
          <RefreshCw size={16} className="spin" />
          <span>{runningJobs.length === 1 ? `${runningJobs[0].appName} 正在后台处理` : `${runningJobs.length} 个任务正在后台处理`}</span>
          <strong>查看进度</strong><ChevronRight size={14} />
        </button>
      )}
      {toast && (
        <div className="toast-message" role="status">
          <Check size={16} /><span>{toast}</span>
          <button onClick={() => setToast('')} aria-label="关闭提示"><X size={14} /></button>
        </div>
      )}
    </main>
  );
}
