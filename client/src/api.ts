import type {
  AiComposeImport,
  AiDiagnoseReport,
  AiTemplateCandidate,
  AppTemplate,
  AuthState,
  CatalogApp,
  DuplicateContainerInfo,
  HostPortUse,
  ImageArchResult,
  ImageTagListResult,
  InstallJob,
  MirrorResult,
  PublicSettings,
  Settings,
  TemplateValidationReport,
  UpdateCheckResult,
  UpgradeAssessmentResult,
  UninstallPreview,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: {
      'X-Requested-With': 'EDock',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) throw new ApiError(data.error ?? '请求失败', response.status, data.code);
  return data;
}

export interface RuntimeInfo {
  socket: string;
  dataRoot: string;
  dataRootDefault: string;
  containerDataRoot: string;
  allowedHostPaths: string[];
  deployedAllowedHostPaths: string[];
  timezone: string;
  containerPrefix: string;
  /** 本机拉取镜像使用的 Docker 平台，如 linux/amd64。 */
  platform?: string;
}

export interface InstallOptionsPayload {
  port?: number;
  ports?: Record<string, number>;
  volumes?: Record<string, string>;
  env?: Record<string, string>;
  /** 托管密钥自定义值（键为占位符原文），仅 validate 返回，install 时由服务端重新从 compose 解析 */
  secretValues?: Record<string, string>;
  compose?: string;
  imageTag?: string;
  /** 共存模式：冲突端口自动顺延到空闲高位端口（用于与主机已有同款容器并存） */
  conflictStrategy?: 'coexist';
}

export const api = {
  meta: () => request<AuthState>('/meta'),
  usedPorts: () => request<HostPortUse[]>('/ports/used'),
  login: (password: string) =>
    request<{ ok: boolean }>('/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  apps: async () => (await request<{ apps: CatalogApp[]; categories: string[] }>('/apps')).apps,
  ready: () => request<{ docker: boolean }>('/ready'),
  settings: async () =>
    (await request<{ settings: PublicSettings; docker: RuntimeInfo }>('/settings')).settings,
  runtime: async () => (await request<{ settings: PublicSettings; docker: RuntimeInfo }>('/settings')).docker,
  saveSettings: async (settings: Partial<PublicSettings> & { apiKey?: string; proxyUrl?: string }) => {
    const { apiKey, proxyUrl, ...patch } = settings;
    const body = {
      ...patch,
      ...(patch.ai || apiKey !== undefined ? {
        ai: { ...patch.ai, ...(apiKey !== undefined ? { apiKey } : {}) },
      } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    };
    return (await request<{ settings: PublicSettings }>('/settings', { method: 'PATCH', body: JSON.stringify(body) })).settings;
  },
  testProxy: (proxyUrl?: string) =>
    request<{ ok: boolean; latencyMs: number; status?: number; error?: string }>('/proxy/test', {
      method: 'POST',
      body: JSON.stringify({ proxyUrl }),
    }),
  testMirrors: async (customMirror?: string) =>
    (await request<{ results: MirrorResult[] }>('/mirrors/test', {
      method: 'POST',
      body: JSON.stringify({ customMirror }),
    })).results,
  testAi: (config: { baseUrl?: string; model?: string; apiKey?: string } = {}) =>
    request<{ ok: boolean; model: string; latencyMs: number }>('/ai/test', {
      method: 'POST',
      body: JSON.stringify(config),
    }),
  generateApp: async (prompt: string) =>
    (await request<{ template: AppTemplate }>('/ai/generate', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })).template,
  generateCandidates: async (prompt: string) =>
    (await request<{ candidates: AiTemplateCandidate[] }>('/ai/candidates', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })).candidates,
  optimizeCompose: (compose: string, hint = '') =>
    request<AiComposeImport>('/ai/compose/optimize', {
      method: 'POST',
      body: JSON.stringify({ compose, hint }),
    }),
  completeManual: (json: string) =>
    request<{ template: AppTemplate; notes: string[]; syntaxFixed: boolean }>('/ai/manual/complete', {
      method: 'POST',
      body: JSON.stringify({ json }),
    }),
  validateApp: (template: AppTemplate) =>
    request<{ jobId: string; template: AppTemplate; idAdjusted?: { from: string; to: string } }>('/apps/validate', {
      method: 'POST',
      body: JSON.stringify({ template }),
    }),
  saveCustomApp: async (template: AppTemplate, validationToken: string) =>
    (await request<{ template: AppTemplate }>('/apps/custom', {
      method: 'POST',
      body: JSON.stringify({ template, validationToken }),
    })).template,
  deleteCustomApp: (id: string) =>
    request<{ ok: boolean }>(`/apps/custom/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  compose: async (id: string, options: InstallOptionsPayload = {}) => {
    return (await request<{ compose: string }>(`/apps/${encodeURIComponent(id)}/compose/preview`, {
      method: 'POST',
      body: JSON.stringify(options),
    })).compose;
  },
  validateCompose: (id: string, compose: string) =>
    request<{ options: InstallOptionsPayload; compose: string; portWarnings?: string[] }>(`/apps/${encodeURIComponent(id)}/compose/validate`, {
      method: 'POST',
      body: JSON.stringify({ compose }),
    }),
  install: async (id: string, options: InstallOptionsPayload = {}) =>
    (await request<{ jobId: string }>(`/apps/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      body: JSON.stringify(options),
    })).jobId,
  redeploy: async (id: string, options: InstallOptionsPayload = {}) =>
    (await request<{ jobId: string }>(`/apps/${encodeURIComponent(id)}/redeploy`, {
      method: 'POST',
      body: JSON.stringify(options),
    })).jobId,
  jobs: async () => (await request<{ jobs: InstallJob[] }>('/jobs')).jobs,
  job: async (id: string) => (await request<{ job: InstallJob }>(`/jobs/${encodeURIComponent(id)}`)).job,
  operate: (id: string, action: 'start' | 'stop' | 'restart') =>
    request<{ message: string }>(`/apps/${encodeURIComponent(id)}/${action}`, { method: 'POST' }),
  uninstallPreview: async (id: string) =>
    (await request<{ preview: UninstallPreview }>(`/apps/${encodeURIComponent(id)}/uninstall-preview`)).preview,
  uninstall: (id: string, mode: 'containers' | 'purge', previewHash: string) =>
    request<{ message: string }>(`/apps/${encodeURIComponent(id)}/uninstall`, {
      method: 'POST',
      body: JSON.stringify({ mode, previewHash }),
    }),
  deleteJob: (id: string) =>
    request<{ ok: boolean }>(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  logs: async (id: string, service?: string) =>
    (await request<{ logs: string }>(`/apps/${encodeURIComponent(id)}/logs${service ? `?service=${encodeURIComponent(service)}` : ''}`)).logs,
  diagnose: async (id: string) =>
    (await request<{ report: AiDiagnoseReport }>(`/apps/${encodeURIComponent(id)}/diagnose`, { method: 'POST' })).report,
  updateCheck: async (id: string) =>
    (await request<{ update: UpdateCheckResult }>(`/apps/${encodeURIComponent(id)}/update-check`)).update,
  imageTags: async (id: string) =>
    (await request<{ versions: ImageTagListResult }>(`/apps/${encodeURIComponent(id)}/image-tags`)).versions,
  /** 只读探测镜像支持的架构，不拉取镜像。 */
  inspectArchitecture: (image: string) =>
    request<ImageArchResult>('/image/architecture', { method: 'POST', body: JSON.stringify({ image }) }),
  upgradeAssess: async (id: string) =>
    (await request<{ assessment: UpgradeAssessmentResult }>(`/apps/${encodeURIComponent(id)}/upgrade-assess`, { method: 'POST' })).assessment,
  duplicates: async (id: string) =>
    (await request<{ duplicates: DuplicateContainerInfo[] }>(`/apps/${encodeURIComponent(id)}/duplicates`)).duplicates,
  appSecret: async (id: string) =>
    await request<{ secret?: string; store: Record<string, string> }>(`/apps/${encodeURIComponent(id)}/secret`),
  exportData: () => request<unknown>('/export'),
  importData: (payload: unknown) =>
    request<{ apps: number; skipped: number }>('/import', { method: 'POST', body: JSON.stringify(payload) }),
};

export type { AppTemplate, CatalogApp, InstallJob, MirrorResult, PublicSettings, Settings, AiDiagnoseReport, UpdateCheckResult, UpgradeAssessmentResult, DuplicateContainerInfo };
