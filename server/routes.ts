import express from 'express';
import { z } from 'zod';
import { APP_CATALOG } from '../shared/catalog';
import { checkRateLimit, clearSession, createSession, isAuthenticated, passwordMatches, requireAuth, requireCsrf } from './auth';
import { config } from './config';
import { generateAppCandidates, generateAppTemplate, optimizeComposeTemplate, completeManualTemplate, reviewAppTemplate, repairAppTemplate, explainValidationFailure, testAiConnection, diagnoseAppProblems, assessUpgrade } from './ai';
import { inspectImageArchitectures } from './research';
import {
  allTemplates,
  collectDiagnostics,
  createInstallJobSteps,
  deleteCustomAppSafely,
  detectComposePortWarnings,
  finishJob,
  generateCompose,
  getCatalog,
  getLogs,
  getUninstallPreview,
  getUsedHostPorts,
  findDuplicateContainers,
  installApp,
  operateApp,
  pingDocker,
  redeployApp,
  uninstallApp,
  validateAppRuntime,
} from './docker';
import { checkAppUpdate, assertUpdateCheck, listImageTags } from './updates';
import { AppError, NotFoundError } from './errors';
import { allowedRoots, getDataRoot, validateDataRoot } from './paths';
import { hasTraversal, isAbsoluteHostPath, isDangerousHostPath, isPathInside, normalizeHostPath } from './hostpath';
import { appendLog, createJob, deleteJob, getJob, getRunningJobForApp, listJobs, setStep } from './jobs';
import { testAllMirrors } from './mirrors';
import { exportData, getAppSecret, getAppSecretStore, getCustomApps, getSettings, importData, normalizeProxyUrl, publicSettings, saveCustomApp, updateSettings } from './store';
import { testProxy } from './outbound';
import { sanitizeTemplate } from './template';
import { parseComposeInstall } from './compose';
import type { InstallOptions } from './docker';
import type { AppTemplate, AiReviewResult, TemplateValidationReport } from '../shared/types';
import { assertValidationGrant, consumeValidationGrant, issueValidationGrant, templateHash } from './validation';
import { runTemplateRepairLoop } from './validation-loop';

export const apiRouter = express.Router();

const loginSchema = z.object({ password: z.string().min(1) });
const settingsSchema = z.object({
  mirror: z.enum(['none', 'docker.m.daocloud.io', 'docker.1ms.run', 'hub.rat.dev', 'custom']).optional(),
  customMirror: z.string().max(120).optional(),
  dataRoot: z.string().trim().max(500).optional(),
  allowedHostPaths: z.array(z.string().trim().max(500)).max(30).optional(),
  proxyUrl: z.string().trim().max(500).optional(),
  ai: z.object({
    baseUrl: z.string().trim().max(300).optional(),
    apiKey: z.string().trim().max(300).optional(),
    model: z.string().trim().max(120).optional(),
  }).optional(),
});
const installSchema = z.object({
  port: z.number().int().min(1).max(65535).optional(),
  ports: z.record(z.string(), z.number().int().min(1).max(65535)).optional(),
  volumes: z.record(z.string(), z.string().max(500)).optional(),
  compose: z.string().trim().min(1).max(65535).optional(),
  imageTag: z.string().trim().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$|^sha256:[a-f0-9]{8,64}$/).optional(),
  conflictStrategy: z.enum(['coexist']).optional(),
});
const actionSchema = z.enum(['start', 'stop', 'restart']);
const uninstallSchema = z.object({
  mode: z.enum(['containers', 'purge']),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const promptSchema = z.object({ prompt: z.string().trim().min(4).max(4000) });
const composeImportSchema = z.object({
  compose: z.string().trim().min(20).max(65535),
  hint: z.string().trim().max(500).optional(),
});
const manualCompleteSchema = z.object({ json: z.string().trim().min(2).max(65535) });
const aiTestSchema = z.object({
  baseUrl: z.string().trim().max(300).optional(),
  model: z.string().trim().max(120).optional(),
  apiKey: z.string().trim().max(300).optional(),
});
const templateBodySchema = z.object({ template: z.unknown(), validationToken: z.string().min(20).max(200) });
let runtimeValidationActive = false;

function requestHost(req: express.Request): string | undefined {
  const host = config.publicHost || req.hostname;
  return host && host !== '0.0.0.0' ? host : undefined;
}

function findApp(id: string): AppTemplate {
  // 与目录去重共用同一规则：内置模板优先，避免历史同名自定义模板劫持 Compose、安装和卸载。
  const app = allTemplates(getCustomApps()).find((item) => item.id === id);
  if (!app) throw new NotFoundError('应用不存在');
  return app;
}

apiRouter.use((req, _res, next) => {
  if (req.method !== 'GET') requireCsrf(req, _res, next);
  else next();
});

function localDockerPlatform(): string {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const os = process.platform === 'win32' ? 'linux' : process.platform;
  return `${os}/${arch}`;
}

apiRouter.get('/meta', (req, res) => {
  res.json({
    authenticated: isAuthenticated(req),
    version: config.version,
    dataRoot: getDataRoot(),
    dataRootDefault: config.hostDataRoot,
    containerDataRoot: config.containerDataRoot,
    dockerSocket: config.dockerSocket,
    allowedHostPaths: allowedRoots(),
    publicHost: config.publicHost,
    platform: localDockerPlatform(),
  });
});

apiRouter.post('/auth/login', (req, res, next) => {
  try {
    checkRateLimit(req.ip ?? 'unknown');
    const input = loginSchema.parse(req.body);
    if (!passwordMatches(input.password)) throw new AppError('密码不正确', 401, 'BAD_PASSWORD');
    createSession(res);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/auth/logout', (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

apiRouter.use(requireAuth);

apiRouter.get('/apps', async (req, res, next) => {
  try {
    const extra = getCustomApps();
    res.json({ apps: await getCatalog(requestHost(req), extra), categories: extra.map((app) => app.category) });
  } catch (error) {
    next(error);
  }
});

// 当前宿主机上被运行中容器占用的端口；详情页在安装前实时提示冲突。
apiRouter.get('/ports/used', async (_req, res, next) => {
  try {
    res.json(await getUsedHostPorts());
  } catch (error) {
    next(error);
  }
});

// ---- 同款容器检测（安装预检） ----
apiRouter.get('/apps/:id/duplicates', async (req, res, next) => {
  try {
    res.json({ duplicates: await findDuplicateContainers(findApp(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

// ---- AI 故障诊断 / 升级管家 ----
apiRouter.post('/apps/:id/diagnose', async (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const diagnostics = await collectDiagnostics(app);
    res.json({ report: await diagnoseAppProblems(app, diagnostics, getSettings()) });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/apps/:id/update-check', async (req, res, next) => {
  try {
    res.json({ update: await checkAppUpdate(findApp(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

// 详情页部署版本：只查询 Web 主服务镜像；网络失败由接口返回可回退的手动输入状态。
apiRouter.get('/apps/:id/image-tags', async (req, res, next) => {
  try {
    res.json({ versions: await listImageTags(findApp(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/upgrade-assess', async (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const update = await checkAppUpdate(app);
    assertUpdateCheck(update);
    if (!update.latestTag) {
      res.json({ assessment: { risk: 'unknown', safe: false, summary: update.floating
        ? `当前使用浮动标签 ${update.currentTag}，无法比较版本。建议固定到具体版本后再评估升级。`
        : '已经是最新版本，无需升级。', actions: [] } });
      return;
    }
    res.json({ assessment: await assessUpgrade(app, update.currentTag, update.latestTag, getSettings()), update });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/settings', (_req, res) => {
  res.json({
    settings: publicSettings(),
    docker: {
      socket: config.dockerSocket,
      dataRoot: getDataRoot(),
      dataRootDefault: config.hostDataRoot,
      containerDataRoot: config.containerDataRoot,
      allowedHostPaths: allowedRoots(),
      deployedAllowedHostPaths: config.allowedHostPaths,
      timezone: config.timezone,
      containerPrefix: config.containerPrefix,
      platform: localDockerPlatform(),
    },
  });
});

apiRouter.post('/image/architecture', async (req, res, next) => {
  try {
    const image = typeof req.body?.image === 'string' ? req.body.image.trim().slice(0, 300) : '';
    if (!image) throw new AppError('缺少镜像名称', 400, 'INVALID_IMAGE');
    const settings = getSettings();
    const mirror = settings.mirror === 'custom' ? settings.customMirror : settings.mirror;
    res.json(await inspectImageArchitectures(image, mirror));
  } catch (error) {
    next(error);
  }
});

apiRouter.patch('/settings', (req, res, next) => {
  try {
    const input = settingsSchema.parse(req.body);
    const current = getSettings();
    let customMirror = input.customMirror ?? current.customMirror;
    const mirror = input.mirror ?? current.mirror;
    if (mirror === 'custom' && !/^[a-z0-9.-]+(?::\d+)?$/i.test(customMirror.trim())) {
      throw new AppError('自定义加速器只能填写域名或 IP:端口', 400, 'INVALID_MIRROR');
    }
    if (mirror !== 'custom') customMirror = '';
    const proxyUrl = input.proxyUrl === undefined ? current.proxyUrl : normalizeProxyUrl(input.proxyUrl);
    if (proxyUrl === null) throw new AppError('代理地址无效：需为 http(s)://host:port（可含账号密码）', 400, 'INVALID_PROXY_URL');
    const aiPatch = { ...current.ai };
    if (input.ai?.baseUrl !== undefined) {
      const baseUrl = input.ai.baseUrl.trim();
      if (baseUrl && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new AppError('AI 接口地址必须是 http(s) URL', 400, 'INVALID_AI_URL');
      aiPatch.baseUrl = baseUrl;
    }
    if (input.ai?.apiKey !== undefined) aiPatch.apiKey = input.ai.apiKey.trim();
    if (input.ai?.model !== undefined) aiPatch.model = input.ai.model.trim();

    const dataRoot = input.dataRoot !== undefined ? validateDataRoot(input.dataRoot) : current.dataRoot;
    const extraRoots = new Set<string>();
    const requestedRoots = input.allowedHostPaths === undefined ? current.allowedHostPaths : input.allowedHostPaths;
    for (const raw of requestedRoots) {
      if (!isAbsoluteHostPath(raw) || hasTraversal(raw) || isDangerousHostPath(raw)) {
        throw new AppError(`路径 ${raw} 不能作为允许目录`, 400, 'INVALID_ALLOWED_PATH');
      }
      extraRoots.add(normalizeHostPath(raw));
    }
    if (![...config.allowedHostPaths, ...extraRoots].some((root) => isPathInside(dataRoot, root))) {
      extraRoots.add(dataRoot);
    }

    updateSettings({ mirror, customMirror, dataRoot, allowedHostPaths: [...extraRoots], proxyUrl, ai: aiPatch });
    res.json({ settings: publicSettings() });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/mirrors/test', async (req, res, next) => {
  try {
    const customMirror = typeof req.body?.customMirror === 'string'
      ? req.body.customMirror
      : getSettings().customMirror;
    res.json({ results: await testAllMirrors(customMirror) });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/proxy/test', async (req, res, next) => {
  try {
    const raw = typeof req.body?.proxyUrl === 'string' ? req.body.proxyUrl : getSettings().proxyUrl;
    res.json(await testProxy(raw));
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/ai/test', async (req, res, next) => {
  try {
    const input = aiTestSchema.parse(req.body ?? {});
    const current = getSettings();
    const candidate = {
      ...current,
      ai: { ...current.ai, ...input },
    };
    if (candidate.ai.baseUrl && !/^https?:\/\/[^\s]+$/i.test(candidate.ai.baseUrl)) {
      throw new AppError('AI 接口地址必须是 http(s) URL', 400, 'INVALID_AI_URL');
    }
    // 测试使用当前表单内容，但不写入设置；API Key 未修改时沿用已保存值。
    res.json(await testAiConnection(candidate));
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/ai/generate', async (req, res, next) => {
  try {
    const { prompt } = promptSchema.parse(req.body);
    const template = await generateAppTemplate(prompt, getSettings());
    res.json({ template });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/ai/candidates', async (req, res, next) => {
  try {
    const { prompt } = promptSchema.parse(req.body);
    const candidates = await generateAppCandidates(prompt, getSettings());
    res.json({ candidates });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/ai/compose/optimize', async (req, res, next) => {
  try {
    const { compose, hint } = composeImportSchema.parse(req.body ?? {});
    res.json(await optimizeComposeTemplate(compose, hint ?? '', getSettings()));
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/ai/manual/complete', async (req, res, next) => {
  try {
    const { json } = manualCompleteSchema.parse(req.body ?? {});
    res.json(await completeManualTemplate(json, getSettings()));
  } catch (error) {
    next(error);
  }
});

async function performTemplateValidation(
  safe: AppTemplate,
  host: string | undefined,
  jobId: string,
): Promise<{ report: TemplateValidationReport; template: AppTemplate }> {
  setStep(jobId, 'static', 'running');
  appendLog(jobId, `开始校验 ${safe.name}：${safe.image}`);
  setStep(jobId, 'static', 'done', '模板结构与安全边界通过');

  setStep(jobId, 'ai', 'running');
  let ai: AiReviewResult;
  try {
    ai = await reviewAppTemplate(safe, getSettings());
    appendLog(jobId, `AI 复核状态：${ai.status}`);
  } catch (error) {
    ai = {
      status: 'unavailable',
      summary: `AI 审核未完成：${error instanceof Error ? error.message : String(error)}。真实运行验证仍会独立执行。`,
      findings: [{ severity: 'warning', category: 'other', message: '不能把未完成的 AI 审核理解为 AI 已通过。' }],
    };
    appendLog(jobId, `AI 审核未完成：${ai.summary}`);
  }
  setStep(jobId, 'ai', 'done', ai.status === 'blocked' ? '提出阻断意见，等待真实试跑裁决' : ai.status);

  let finalTemplate = safe;
  let repairs: TemplateValidationReport['repairs'] = [];
  let repairStopReason: string | undefined;
  let runtime: TemplateValidationReport['runtime'] = { ok: false, probe: '未执行', durationMs: 0 };
  if (runtimeValidationActive) {
    runtime.error = '另一个应用的隔离验证正在进行，请等待其结束后重新验证';
    setStep(jobId, 'runtime', 'error', runtime.error);
  } else {
    setStep(jobId, 'runtime', 'running', '正在拉取镜像并执行真实探针');
    // 同一把锁覆盖全部修复重试，避免两个验证任务交叉创建隔离资源；任何退出路径都会释放。
    runtimeValidationActive = true;
    try {
      const result = await runTemplateRepairLoop(
        safe,
        (candidate) => validateAppRuntime(candidate, host),
        (candidate, request) => repairAppTemplate(candidate, request, getSettings()),
        {
          progress: (message) => setStep(jobId, 'runtime', 'running', message),
          log: (message) => appendLog(jobId, message),
        },
      );
      finalTemplate = result.template;
      runtime = result.runtime;
      repairs = result.repairs;
      repairStopReason = result.repairStopReason;
      if (runtime.ok) {
        setStep(jobId, 'runtime', 'done', `${runtime.probe}${repairs?.length ? ` · 自动修复 ${repairs.length} 轮后通过` : ''}`);
      } else {
        const failure = runtime.error ?? '真实服务探针未通过';
        setStep(jobId, 'runtime', 'error', failure.slice(0, 200));
      }
    } finally {
      runtimeValidationActive = false;
    }
  }
  // AI 只提供意见，不能越过真实试跑直接判死刑；试跑通过时用真实证据把阻断降级为提醒。
  let finalAi = ai;
  if (ai.status === 'blocked' && runtime.ok) {
    finalAi = {
      ...ai,
      status: 'warnings',
      summary: `AI 提出阻断意见，但真实隔离试跑已通过；已按提醒处理。${ai.summary}`,
      findings: ai.findings.map((finding) => finding.severity === 'critical'
        ? {
          ...finding,
          severity: 'warning' as const,
          suggestion: `${finding.suggestion ? `${finding.suggestion}；` : ''}真实试跑已通过，该项仅作提醒。`,
        }
        : finding),
    };
    appendLog(jobId, 'AI 阻断意见经真实试跑反证后已降级为提醒');
  }
  // 验证失败时：AI 结合真实错误给出通俗解释与下一步，纯辅助信息，不改 canSave 与真实结论。
  let failureHelp: TemplateValidationReport['failureHelp'];
  if (!runtime.ok) {
    failureHelp = await explainValidationFailure(finalTemplate, runtime, finalAi, getSettings());
  }
  // 报告、一次性入库凭证与返回给前端的对象必须全部指向最终通过试跑的修复版。
  const hash = templateHash(finalTemplate);
  const canSave = runtime.ok;
  const grant = canSave ? issueValidationGrant(finalTemplate) : undefined;
  const report: TemplateValidationReport = {
    hash,
    checkedAt: new Date().toISOString(),
    canSave,
    ...(grant ? { token: grant.token } : {}),
    staticChecks: [
      '模板 Schema 与危险镜像规则通过',
      '端口、挂载、capabilities 与探针边界通过',
      finalTemplate.dockerSocket
        ? 'Docker socket 已按官方 Compose 证据放行（仅挂载 socket，容器 CapDrop ALL）；任意命令与宿主系统目录未开放'
        : 'Docker socket、任意命令和宿主系统目录未开放',
    ],
    ai: finalAi,
    runtime,
    ...(repairs?.length ? { repairs } : {}),
    ...(repairStopReason ? { repairStopReason } : {}),
    ...(failureHelp ? { failureHelp } : {}),
  };
  return { report, template: finalTemplate };
}

/**
 * 内置目录 ID 永久保留：卸载只清安装实例，内置模板本体编译在程序里，ID 不会释放。
 * 自定义应用撞上内置 ID 时不再要求用户手动改名——确定性让位为 `-custom`（必要时 `-custom-2`…），
 * 并把调整信息返回给前端展示。调整发生在验证之前，验证、凭证与入库全程使用调整后的 ID。
 * 只对内置目录让位；与既有自定义应用同 ID 时仍按原语义覆盖（那是“重新提交同一应用”）。
 */
export function resolveBuiltinIdConflict(template: AppTemplate): { template: AppTemplate; adjusted?: { from: string; to: string } } {
  if (!APP_CATALOG.some((app) => app.id === template.id)) return { template };
  const taken = new Set(APP_CATALOG.map((app) => app.id));
  // 基座截断到 38，保证追加最长后缀后仍满足 slug ≤48 且不与原 ID 相同（避免死循环）。
  const base = template.id.slice(0, 38);
  let id = `${base}-custom`;
  let serial = 2;
  while (taken.has(id)) {
    id = `${base}-custom-${serial}`;
    serial += 1;
  }
  return { template: { ...template, id }, adjusted: { from: template.id, to: id } };
}

apiRouter.post('/apps/validate', async (req, res, next) => {
  try {
    const { template } = z.object({ template: z.unknown() }).parse(req.body ?? {});
    // host 只在用户明确提交时进入受控验证；不会在这里改成 bridge，最终仍需真实运行成功与一次性凭证才能入库。
    const sanitized = { ...sanitizeTemplate(template, 'custom', { allowDockerSocket: true, allowHostNetwork: true, allowDevices: true, allowPrivileged: true }), category: '自定义' };
    const { template: safe, adjusted } = resolveBuiltinIdConflict(sanitized);
    const job = createJob(`validate-${safe.id}`, `${safe.name} · 入库验证`, [
      { key: 'static', label: '模板安全检查' },
      { key: 'ai', label: 'AI 复核' },
      { key: 'runtime', label: '隔离试跑与自动修复' },
    ], 'validation');
    const host = requestHost(req);
    res.status(202).json({ jobId: job.id, template: safe, ...(adjusted ? { idAdjusted: adjusted } : {}) });
    void (async () => {
      try {
        const result = await performTemplateValidation(safe, host, job.id);
        finishJob(job.id, 'success', undefined, undefined, result);
      } catch (error) {
        finishJob(job.id, 'error', undefined, error instanceof Error ? error.message : String(error));
      }
    })();
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/custom', (req, res, next) => {
  try {
    const { template, validationToken } = templateBodySchema.parse(req.body);
    const sanitized = { ...sanitizeTemplate(template, 'custom', { allowDockerSocket: true, allowHostNetwork: true, allowDevices: true, allowPrivileged: true }), category: '自定义' };
    // 入库的模板 ID 已在验证阶段让位（凭证绑定调整后的 ID）；这里再跑一次同一函数保证直连提交也一致。
    const { template: safe } = resolveBuiltinIdConflict(sanitized);
    assertValidationGrant(safe, validationToken);
    saveCustomApp(safe);
    consumeValidationGrant(validationToken);
    res.json({ ok: true, template: safe });
  } catch (error) {
    next(error);
  }
});

apiRouter.delete('/apps/custom/:id', async (req, res, next) => {
  try {
    await deleteCustomAppSafely(req.params.id);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// 托管密钥查询：应用详情页"查看授权码"使用，避免安装时一次性展示后无处可查。
apiRouter.get('/apps/:id/secret', (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const secret = getAppSecret(app.id);
    const store = getAppSecretStore(app.id);
    if (!secret && Object.keys(store).length === 0) {
      throw new AppError('未找到托管密钥（应用可能尚未安装，或密钥已被卸载清除）', 404, 'SECRET_NOT_FOUND');
    }
    res.json({ secret, store });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/apps/:id/compose', (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const port = req.query.port ? Number(req.query.port) : undefined;
    const imageTag = typeof req.query.imageTag === 'string' ? req.query.imageTag : undefined;
    const options: InstallOptions = {
      ...(port && Number.isInteger(port) ? { port } : {}),
      ...(imageTag ? { imageTag } : {}),
    };
    res.json({ compose: generateCompose(app, options) });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/compose/preview', (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const options = installSchema.parse(req.body ?? {}) as InstallOptions;
    res.json({ compose: generateCompose(app, options) });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/compose/validate', async (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const input = z.object({ compose: z.string().trim().min(1).max(65535) }).parse(req.body ?? {});
    const options = parseComposeInstall(app, input.compose);
    // 端口占用提醒：复用安装阶段同一套确定性检测，校验阶段只提示不拦截。
    const portWarnings = await detectComposePortWarnings(app, options);
    res.json({ options, compose: generateCompose(app, options), portWarnings });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/install', (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const body = installSchema.parse(req.body ?? {});
    const options = body.compose ? parseComposeInstall(app, body.compose) : body as InstallOptions;
    const running = getRunningJobForApp(app.id);
    if (running) {
      res.status(202).json({ jobId: running.id });
      return;
    }
    const job = createJob(app.id, app.name, createInstallJobSteps(app));
    void (async () => {
      try {
        const result = await installApp(app, requestHost(req), options, job.id);
        finishJob(job.id, 'success', result);
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        finishJob(job.id, 'error', undefined, message);
      }
    })();
    res.status(202).json({ jobId: job.id });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/redeploy', (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const body = installSchema.parse(req.body ?? {});
    const options = body.compose ? parseComposeInstall(app, body.compose) : body as InstallOptions;
    const running = getRunningJobForApp(app.id);
    if (running) {
      res.status(202).json({ jobId: running.id });
      return;
    }
    const job = createJob(app.id, app.name, createInstallJobSteps(app));
    void (async () => {
      try {
        const result = await redeployApp(app, requestHost(req), options, job.id);
        finishJob(job.id, 'success', result);
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        finishJob(job.id, 'error', undefined, message);
      }
    })();
    res.status(202).json({ jobId: job.id });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/jobs', (_req, res) => {
  res.json({ jobs: listJobs() });
});

apiRouter.delete('/jobs/:id', (req, res, next) => {
  try {
    if (!deleteJob(req.params.id)) throw new AppError('任务不存在，或正在运行，不能删除', 409, 'JOB_NOT_DELETABLE');
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/jobs/:id', (req, res, next) => {
  try {
    const job = getJob(req.params.id);
    if (!job) throw new NotFoundError('任务不存在或已过期');
    res.json({ job });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/apps/:id/uninstall-preview', async (req, res, next) => {
  try {
    res.json({ preview: await getUninstallPreview(findApp(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/uninstall', async (req, res, next) => {
  try {
    const input = uninstallSchema.parse(req.body ?? {});
    res.json(await uninstallApp(findApp(req.params.id), input.mode, input.previewHash));
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/apps/:id/:action', async (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const action = actionSchema.parse(req.params.action);
    res.json(await operateApp(app, action, requestHost(req)));
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/apps/:id/logs', async (req, res, next) => {
  try {
    const app = findApp(req.params.id);
    const serviceId = typeof req.query.service === 'string' ? req.query.service : undefined;
    res.json({ logs: await getLogs(app, serviceId) });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/export', (_req, res) => {
  res.json(exportData());
});

apiRouter.post('/import', (req, res, next) => {
  try {
    res.json(importData(req.body));
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/ready', async (_req, res) => {
  res.json({ docker: await pingDocker(), settings: publicSettings() });
});
