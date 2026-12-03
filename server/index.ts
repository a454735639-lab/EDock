import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { AppError } from './errors';
import { log, requestId } from './logger';
import { apiRouter } from './routes';
import { config } from './config';
import { cleanupOrphanedValidations } from './docker';

const app = express();
app.disable('x-powered-by');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net'],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        // 允许在 WorkBuddy 预览面板等跨源 iframe 中显示
        frameAncestors: null,
        // 内网 HTTP 部署不应强制升级为 HTTPS
        upgradeInsecureRequests: null,
      },
    },
    // 与 frame-ancestors 同步，避免旧版浏览器拦截 iframe
    frameguard: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);
// Compose 路由允许 64 KiB 原始 YAML；JSON 转义与包装需要额外空间。
app.use(express.json({ limit: '96kb' }));

app.use((req, res, next) => {
  const id = requestId();
  res.locals.requestId = id;
  const started = Date.now();
  res.on('finish', () => {
    log('info', 'http request', {
      id,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Date.now() - started,
    });
  });
  next();
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, version: config.version });
});

app.use('/api', apiRouter);

app.use(express.static(config.clientDir, { index: false, maxAge: '1h' }));
app.get(/.*/, (_req, res) => {
  const indexFile = path.join(config.clientDir, 'index.html');
  if (!fs.existsSync(indexFile)) {
    res.status(503).send('前端尚未构建，请先执行 npm run build');
    return;
  }
  res.sendFile(indexFile);
});

app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const id = (res.locals.requestId as string) ?? 'unknown';
  if (error instanceof AppError) {
    log('warn', 'request rejected', { id, code: error.code, message: error.message });
    res.status(error.status).json({ error: error.message, code: error.code, requestId: id });
    return;
  }
  if (error instanceof SyntaxError) {
    res.status(400).json({ error: 'JSON 格式错误', code: 'INVALID_JSON', requestId: id });
    return;
  }
  if (error && typeof error === 'object' && 'issues' in error) {
    // 校验错误必须带具体字段与原因，否则用户只看到一句"参数校验失败"无从下手。
    const issues = (error as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues ?? [];
    const summary = issues.slice(0, 5)
      .map((item) => `${(item.path ?? []).join('.') || '参数'}: ${item.message ?? '校验失败'}`)
      .join('；');
    res.status(400).json({ error: `参数校验失败${summary ? `：${summary}` : ''}`, code: 'VALIDATION_ERROR', requestId: id });
    return;
  }
  log('error', 'unhandled error', { id, path: req.path, error: String(error) });
  res.status(500).json({ error: '服务内部错误', code: 'INTERNAL_ERROR', requestId: id });
});

const server = app.listen(config.port, '0.0.0.0', () => {
  log('info', 'EDock started', { port: config.port, dataDir: config.dataDir });
  // 服务重启意味着旧的验证 Promise 已不存在；可回收其随机 ID 资源，不影响正式应用。
  void cleanupOrphanedValidations();
});

function shutdown(): void {
  server.close(() => {
    log('info', 'EDock stopped');
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
