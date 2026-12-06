import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { APP_CATALOG, CATEGORIES } from '../shared/catalog';
import { applyImageTag, imageBaseName, resolveImage, splitImageTag, withDefaultTag } from '../shared/image';
import { sanitizeTemplate } from '../server/template';
import { assertValidationGrant, consumeValidationGrant, issueValidationGrant, templateHash } from '../server/validation';

test('应用目录包含 100 款应用且 ID 唯一', () => {
  assert.equal(APP_CATALOG.length, 100);
  assert.equal(new Set(APP_CATALOG.map((app) => app.id)).size, 100);
  assert.ok(APP_CATALOG.some((app) => app.id === 'litedock'));
  assert.ok(APP_CATALOG.some((app) => app.category === 'AI 智能'));
  assert.ok((CATEGORIES as readonly string[]).includes('AI 智能'));
  assert.ok((CATEGORIES as readonly string[]).includes('多容器项目'));
});

test('应用目录无重复应用：同一镜像族只允许出现一次（防止双卡片）', () => {
  const seen = new Map<string, string>();
  const offenders: string[] = [];
  for (const app of APP_CATALOG) {
    const family = imageBaseName(app.image); // 只比对主镜像；stack 内辅助服务（如 db）不参与
    const prev = seen.get(family);
    if (prev) offenders.push(`${app.id}(${app.image}) 与 ${prev} 镜像族重复`);
    else seen.set(family, app.id);
  }
  assert.deepEqual(offenders, []);
});

test('应用目录首选宿主端口无冲突（避免默认安装就撞端口）', () => {
  const seen = new Map<number, string>();
  const offenders: string[] = [];
  for (const app of APP_CATALOG) {
    const ports = [...app.ports, ...(app.stack?.services.flatMap((svc) => svc.ports) ?? [])];
    for (const mapping of ports) {
      if (mapping.host === 0) continue; // stack 内部端口可为 0
      // host 网络应用的端口由官方固定、不可改（如 Home Assistant 的 8123），
      // 这类冲突是官方设计使然，不参与"可改端口"防冲突检测；必须在 notes 中说明。
      if (app.networkMode === 'host') continue;
      const prev = seen.get(mapping.host);
      // 同一应用的 TCP/UDP 成对端口（如 BT 6882）允许共存
      if (prev && prev !== app.id) offenders.push(`${app.id} 的宿主端口 ${mapping.host} 与 ${prev} 冲突`);
      else seen.set(mapping.host, app.id);
    }
  }
  assert.deepEqual(offenders, []);
});

test('主机端口占位符的数字必须是对应服务已声明的容器端口（不能写成宿主端口）', () => {
  const offenders: string[] = [];
  // {HOST_URL:x} / {HOST_PORT:x} / {HOST_IP_PORT:x} 中的 x 按容器端口解析，
  // 写成宿主端口会原样注入或 422 拒绝（DeepSeek Harness/Seafile 曾中招）。
  const placeholder = /^\{HOST_(?:URL|PORT|IP_PORT):(\d+)\}$/;
  const check = (scope: string, env: Record<string, string> | undefined, ports: { container: number }[]) => {
    for (const [key, value] of Object.entries(env ?? {})) {
      const match = value.match(placeholder);
      if (!match) continue;
      const port = Number(match[1]);
      if (!ports.some((mapping) => mapping.container === port && mapping.container !== 0)) {
        offenders.push(`${scope}.${key}=${value} 引用了未声明的容器端口 ${port}（声明的容器端口：${ports.map((p) => p.container).join(', ') || '无'}）`);
      }
    }
  };
  for (const app of APP_CATALOG) {
    if (app.stack) {
      for (const svc of app.stack.services) check(`${app.id}/${svc.id}`, svc.env, svc.ports);
    } else {
      check(app.id, app.env, app.ports);
    }
  }
  assert.deepEqual(offenders, []);
});

test('使用 Caddy 登录层的应用必须放行 NET_BIND_SERVICE（CapDrop ALL 下 caddy 无法 exec）', () => {
  for (const app of APP_CATALOG) {
    const usesCaddy = Object.values(app.env ?? {}).some((value) => typeof value === 'string' && value.includes('caddy'))
      || (app.stack?.services ?? []).some((svc) => Object.values(svc.env ?? {}).some((value) => typeof value === 'string' && value.includes('caddy')));
    if (!usesCaddy) continue;
    const caps = [...(app.caps ?? []), ...(app.stack?.services ?? []).flatMap((svc) => svc.caps ?? [])];
    assert.ok(caps.includes('NET_BIND_SERVICE'), `${app.id} 使用 Caddy 但未放行 NET_BIND_SERVICE，容器会崩溃循环`);
  }
  const dsh = APP_CATALOG.find((app) => app.id === 'deepseek-harness')!;
  assert.ok(dsh.caps?.includes('NET_BIND_SERVICE'));
});

test('noCapDrop 仅内置可信模板可用，自定义模板无法声明（保持安全基线）', async () => {
  const dsh = APP_CATALOG.find((app) => app.id === 'deepseek-harness')!;
  assert.equal(dsh.noCapDrop, true);
  assert.equal(APP_CATALOG.filter((app) => app.noCapDrop).length, 1, '仅 DeepSeek Harness 保留默认 caps');
  const safe = sanitizeTemplate({
    id: 'custom-nodrop', name: 'Custom NoDrop', image: 'nginx:1.27-alpine',
    ports: [{ host: 38081, container: 80 }], volumes: [], env: {},
    noCapDrop: true, networkMode: 'host',
  }, 'custom');
  assert.equal((safe as { noCapDrop?: boolean }).noCapDrop, undefined, 'sanitize 必须剥离 noCapDrop');
  assert.equal((safe as { networkMode?: string }).networkMode, undefined, 'sanitize 必须剥离 networkMode');
});

test('host 网络应用必须声明网络模式说明与 host 端口不可改提示', () => {
  const hostApps = APP_CATALOG.filter((app) => app.networkMode === 'host');
  assert.ok(hostApps.length >= 3, '至少 3 款官方要求 host 网络的应用');
  for (const app of hostApps) {
    assert.ok(app.notes?.includes('host'), `${app.id} 的 notes 必须说明 host 网络`);
    assert.ok(app.ports.every((p) => p.host === p.container), `${app.id} 的 host 模式下宿主端口必须等于容器端口`);
  }
  const ids = hostApps.map((app) => app.id);
  for (const required of ['home-assistant', 'plex', 'lucky', 'music-assistant', 'ddns-go', 'jellyfin', 'syncthing']) {
    assert.ok(ids.includes(required), `${required} 必须使用 host 网络`);
  }
  assert.equal(ids.length, 7, 'host 网络应用清单应明确且可审计');
});

test('真实试跑修复项保持官方启动契约', () => {
  const komga = APP_CATALOG.find((app) => app.id === 'komga')!;
  assert.equal(komga.image, 'gotson/komga:1.x');
  assert.equal(komga.webPort, 25600);
  assert.equal(komga.ports[0].container, 25600);
  assert.equal(komga.env.SERVER_PORT, '25600');

  const hermes = APP_CATALOG.find((app) => app.id === 'hermes-agent')!;
  assert.equal(hermes.command, 'gateway run');
  assert.equal(hermes.env.HERMES_DASHBOARD_BASIC_AUTH_USERNAME, 'admin');
  assert.equal(hermes.env.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD, '{SECRET:hermes_dashboard}');
  assert.equal(hermes.hasSecret, true);

  const openclaw = APP_CATALOG.find((app) => app.id === 'openclaw')!;
  const openclawEntrypoint = openclaw.entrypoint ?? '';
  assert.ok(openclawEntrypoint.includes('umask 077'));
  assert.ok(openclawEntrypoint.includes('chmod -R g-s,go-rwx'));
  assert.ok(openclawEntrypoint.includes('/home/node/.openclaw/client'));
  assert.ok(openclawEntrypoint.includes('/home/node/.openclaw/state'));
  assert.ok(openclawEntrypoint.includes('/home/node/.openclaw.update-captures'));
  assert.equal(openclaw.env.TMPDIR, '/tmp');
  assert.ok(openclawEntrypoint.includes('if [ ! -f /home/node/.openclaw/openclaw.json ]'));
  assert.ok(openclawEntrypoint.includes('onboard --non-interactive'));
  assert.ok(openclawEntrypoint.includes('--auth-choice skip'));
  assert.ok(openclawEntrypoint.includes('--gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN'));
  assert.ok(openclawEntrypoint.includes('--no-install-daemon'));
  assert.ok(openclawEntrypoint.includes('exec tini -s -- node /app/docker-entrypoint.mjs node dist/index.js gateway --bind lan --port 18789'));
  assert.ok(!openclawEntrypoint.includes('--allow-unconfigured'));
  assert.equal(openclaw.command, undefined);
  assert.equal(openclaw.probe?.path, '/startupz');
  assert.deepEqual(openclaw.probe?.expectedStatus, [200]);
  assert.equal(openclaw.env.OPENCLAW_GATEWAY_TOKEN, '{SECRET:openclaw_gateway}');
  assert.equal(openclaw.volumes[0].mount, '/home/node/.openclaw');

  const immich = APP_CATALOG.find((app) => app.id === 'immich')!;
  assert.equal(immich.stack?.services.find((svc) => svc.id === 'redis')?.tag, '9');
  const machineLearning = immich.stack?.services.find((svc) => svc.id === 'machine-learning')!;
  assert.deepEqual(machineLearning.probe, {
    type: 'http', port: 3003, path: '/ping', expectedStatus: [200], timeoutSeconds: 240,
  });
  assert.deepEqual(machineLearning.ports, [], '机器学习服务只允许项目内部访问');

  const deeptutor = APP_CATALOG.find((app) => app.id === 'deeptutor')!;
  assert.deepEqual(deeptutor.caps, ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']);
  assert.ok(deeptutor.probe?.expectedStatus?.includes(307), 'DeepTutor 根路径会 307 跳转到实际前端');
  const questarr = APP_CATALOG.find((app) => app.id === 'questarr')!;
  assert.deepEqual(questarr.volumes[0].owner, { uid: 1000, gid: 1000 });
  assert.equal(questarr.env.PUID, '1000');
  assert.equal(questarr.env.PGID, '1000');

  const notebook = APP_CATALOG.find((app) => app.id === 'open-notebook')!;
  const web = notebook.stack?.services.find((svc) => svc.id === 'open-notebook')!;
  const surreal = notebook.stack?.services.find((svc) => svc.id === 'surrealdb')!;
  assert.equal(web.env.SURREAL_URL, 'ws://surrealdb:8000/rpc');
  assert.ok(notebook.probe?.expectedStatus?.includes(307), 'Open Notebook 根路径会 307 跳转到实际前端');
  assert.ok(web.probe?.expectedStatus?.includes(307), 'stack Web 探针必须接受同一种正常跳转');
  assert.equal(web.env.SURREAL_PASSWORD, 'password');
  assert.equal(web.env.SURREAL_NAMESPACE, 'open_notebook');
  assert.ok(surreal.command?.includes('rocksdb:/mydata/mydatabase.db'));
  assert.deepEqual(surreal.volumes[0].owner, { uid: 65532, gid: 65532 });
  assert.deepEqual(surreal.ports, [], 'SurrealDB 只允许项目内部访问，不发布 NAS 宿主端口');
  assert.deepEqual(surreal.probe, { type: 'http', port: 8000, path: '/health', expectedStatus: [200], timeoutSeconds: 120 });
});

test('Joplin 使用真实 /api/ping 响应验证，不把来源校验 404 当作健康', () => {
  const joplin = APP_CATALOG.find((app) => app.id === 'joplin')!;
  const server = joplin.stack?.services.find((service) => service.id === 'server')!;
  assert.deepEqual(joplin.probe, server.probe);
  assert.equal(server.probe?.type, 'exec');
  assert.equal(server.probe?.command?.[0], 'node');
  const script = server.probe?.command?.[2] ?? '';
  assert.ok(script.includes("path:'/api/ping'"));
  assert.ok(script.includes('Host:u.host'));
  assert.ok(script.includes("'X-Forwarded-Proto':u.protocol.slice(0,-1)"));
  assert.ok(script.includes("d.status==='ok'"));
  assert.ok(script.includes("d.message==='Joplin Server is running'"));
  assert.equal(server.probe?.expectedStatus, undefined);
  assert.equal(server.env.TRANSCRIBE_ENABLED, '0');
  assert.ok(joplin.notes?.includes('admin@localhost / admin'));
  assert.ok(!joplin.notes?.includes('托管密码'));
});

test('Paperless-ngx 探针携带 PAPERLESS_URL 的 Host，避免容器 IP 被 Django 拒绝', () => {
  const paperless = APP_CATALOG.find((app) => app.id === 'paperless-ngx')!;
  const web = paperless.stack?.services.find((service) => service.id === 'web')!;
  assert.deepEqual(paperless.probe, web.probe);
  assert.equal(web.probe?.type, 'exec');
  const script = web.probe?.command?.[2] ?? '';
  assert.ok(script.includes('${PAPERLESS_URL#*://}'));
  assert.ok(script.includes('-H "Host: $host"'));
  assert.ok(script.includes('http://127.0.0.1:8000/'));
  for (const status of ['200', '301', '302']) assert.ok(script.includes(`"$code" = ${status}`));
  assert.equal(paperless.env.PAPERLESS_ALLOWED_HOSTS, undefined, '不能为通过探针而用通配符放宽生产 Host 白名单');
});

test('Dify、LibreChat、Seafile 保持官方必需启动配置与持久化密钥', async () => {
  const dify = APP_CATALOG.find((app) => app.id === 'dify')!;
  const pluginDbInit = dify.stack?.services.find((svc) => svc.id === 'plugin-db-init')!;
  const pluginDaemon = dify.stack?.services.find((svc) => svc.id === 'plugin_daemon')!;
  const difyApi = dify.stack?.services.find((svc) => svc.id === 'api')!;
  assert.equal(pluginDbInit.oneShot, true);
  assert.ok(pluginDbInit.script?.includes('pg_isready'));
  assert.ok(pluginDbInit.script?.includes('createdb'));
  assert.ok(pluginDbInit.script?.includes("$DB_PLUGIN_DATABASE"));
  assert.equal(pluginDaemon.env.REDIS_HOST, '{CONTAINER:redis}');
  assert.equal(pluginDaemon.env.REDIS_PORT, '6379');
  assert.ok(pluginDaemon.dependsOn?.includes('plugin-db-init'));
  assert.ok(pluginDaemon.dependsOn?.includes('redis'));
  assert.deepEqual(pluginDaemon.probe?.command, ['curl', '-fsS', 'http://localhost:5002/health/check'], '0.3.0 官方源码只注册 GET /health/check');
  assert.equal(difyApi.env.INNER_API_KEY_FOR_PLUGIN, '{SECRET:dify_inner}');
  for (const serviceId of ['api', 'worker', 'worker_beat']) {
    const service = dify.stack?.services.find((item) => item.id === serviceId)!;
    assert.equal(service.env.STORAGE_TYPE, 'opendal');
    assert.equal(service.env.OPENDAL_SCHEME, 'fs');
    assert.equal(service.env.OPENDAL_FS_ROOT, 'storage', `${serviceId} 必须沿用官方本地存储根，缺少它会触发 root is not specified`);
  }
  const difyNginx = dify.stack?.services.find((item) => item.id === 'nginx')!;
  assert.ok(difyNginx.command?.startsWith('sh -c \'printf "%b"'), '必须解释配置中的换行，不能把字面量 \\n 写进 default.conf');
  for (const route of ['/console/api', '/api', '/v1', '/files', '/explore', '/e/', '/mcp']) {
    assert.ok(difyNginx.command?.includes(`location ${route}`), `缺少 1.9.1 官方路由 ${route}`);
  }
  for (const variable of ['host', 'proxy_add_x_forwarded_for', 'scheme', 'server_port', 'request_uri']) {
    assert.ok(difyNginx.command?.includes(`\\$${variable}`), `Nginx 变量 $${variable} 必须转义，不能由启动 shell 提前展开`);
  }
  assert.ok(difyNginx.command?.includes('proxy_send_timeout 3600s'));
  assert.ok(difyNginx.command?.includes('proxy_set_header Connection \\"\\";'), '空字符串引号必须穿过启动 shell，不能让 Nginx 指令缺参数');
  assert.ok(difyNginx.command?.includes('http://plugin_daemon:5002'));

  const librechat = APP_CATALOG.find((app) => app.id === 'librechat')!;
  const libreApi = librechat.stack?.services.find((svc) => svc.id === 'api')!;
  assert.equal(libreApi.env.HOST, '0.0.0.0');
  assert.equal(libreApi.env.JWT_SECRET, '{SECRET:librechat_jwt:hex}');
  assert.equal(libreApi.env.JWT_REFRESH_SECRET, '{SECRET:librechat_jwt_refresh:hex}');
  assert.equal(libreApi.env.CREDS_KEY, '{SECRET:librechat_creds_key:hex}');
  assert.equal(libreApi.env.CREDS_IV, '{SECRET:librechat_creds_iv:hex16}');
  assert.ok(libreApi.volumes.some((volume) => volume.mount === '/app/uploads'));
  assert.equal(librechat.hasSecret, true);

  process.env.EDOCK_PASSWORD ||= 'catalog-test-password';
  process.env.EDOCK_SESSION_SECRET ||= 'catalog-test-session-secret';
  const { buildEnv } = await import('../server/docker');
  const secrets = new Map<string, string>();
  const values = Object.fromEntries(buildEnv(libreApi.env, secrets).env.map((entry) => {
    const index = entry.indexOf('=');
    return [entry.slice(0, index), entry.slice(index + 1)];
  }));
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'CREDS_KEY']) {
    assert.match(values[key], /^[0-9a-f]{64}$/, `${key} 必须是 32 字节随机 hex`);
  }
  assert.match(values.CREDS_IV, /^[0-9a-f]{32}$/, 'CREDS_IV 必须是 16 字节随机 hex');
  assert.equal(new Set([values.JWT_SECRET, values.JWT_REFRESH_SECRET, values.CREDS_KEY]).size, 3, '不同用途不得共用同一个密钥');
  const reused = buildEnv(libreApi.env, new Map(secrets)).env;
  assert.deepEqual(reused, buildEnv(libreApi.env, new Map(secrets)).env, '同一密钥库必须稳定复用，重装不能轮换加密密钥');
  assert.deepEqual(reused, Object.entries(values).map(([key, value]) => `${key}=${value}`));

  const seafile = APP_CATALOG.find((app) => app.id === 'seafile')!;
  const seafileService = seafile.stack?.services.find((svc) => svc.id === 'seafile')!;
  assert.equal(seafileService.env.JWT_PRIVATE_KEY, '{SECRET:seafile_jwt}');
  assert.equal(seafileService.env.DB_PASSWORD, '{SECRET:seafile_db_user}');
  assert.equal(seafileService.env.INIT_SEAFILE_ADMIN_PASSWORD, '{SECRET:seafile_admin}');
  assert.equal(seafileService.env.ENABLE_SEADOC, 'false');
  assert.equal(seafileService.env.SEAFILE_ADMIN_PASSWORD, undefined, 'Seafile 12.0 不再使用旧管理员变量');
});

test('多容器项目模板结构完整', () => {
  const stacks = APP_CATALOG.filter((app) => app.stack);
  assert.equal(stacks.length, 16);
  for (const app of stacks) {
    assert.ok(app.stack!.services.length >= 2, `${app.id} 至少两个服务`);
    assert.ok(app.stack!.network.startsWith('edock-'), `${app.id} 使用独立网络`);
    const ids = new Set(app.stack!.services.map((s) => s.id));
    for (const svc of app.stack!.services) {
      for (const dep of svc.dependsOn ?? []) assert.ok(ids.has(dep), `${app.id} 依赖 ${dep} 存在`);
    }
  }
});

test('HyperMS 按官方三容器结构部署，DB 连接串使用共享密钥占位符', async () => {
  const app = APP_CATALOG.find((item) => item.id === 'hyperms')!;
  assert.ok(app.stack, 'HyperMS 必须是多容器项目（依赖 PostgreSQL + Redis）');
  const ids = app.stack!.services.map((svc) => svc.id).sort();
  assert.deepEqual(ids, ['hms', 'pgsql', 'redis']);
  const hms = app.stack!.services.find((svc) => svc.id === 'hms')!;
  assert.ok(hms.env.HMS_DB_URL.includes('{SECRET:hms_pg}'), 'DB 连接串密码必须是共享密钥占位符');
  assert.ok(hms.env.HMS_DB_URL.includes('{CONTAINER:pgsql}'), 'DB 主机必须是容器占位符');
  const pgsql = app.stack!.services.find((svc) => svc.id === 'pgsql')!;
  assert.equal(pgsql.env.POSTGRES_PASSWORD, '{SECRET:hms_pg}', '与连接串使用同一密钥');
  // 子串形式的 SECRET 必须在 buildEnv 中与整值形式解析为同一个密钥
  process.env.EDOCK_PASSWORD ||= 'catalog-test-password';
  process.env.EDOCK_SESSION_SECRET ||= 'catalog-test-session-secret';
  const { buildEnv } = await import('../server/docker');
  const store = new Map<string, string>();
  const single = buildEnv({ POSTGRES_PASSWORD: '{SECRET:hms_pg}' }, store);
  const nested = buildEnv({ HMS_DB_URL: hms.env.HMS_DB_URL.replace('{CONTAINER:pgsql}', 'pgsql') }, store);
  const password = single.env[0].split('=')[1];
  assert.ok(password.length >= 16, '密钥必须随机生成');
  assert.ok(nested.env[0].includes(`hyperms:${password}@`), '嵌套子串密钥与整值密钥必须一致');
});

test('历史同名自定义模板不能劫持内置 ERPNext 的 Compose 与安装定义', async () => {
  process.env.EDOCK_PASSWORD ||= 'catalog-test-password';
  process.env.EDOCK_SESSION_SECRET ||= 'catalog-test-session-secret';
  const { allTemplates } = await import('../server/docker');
  const builtin = APP_CATALOG.find((app) => app.id === 'erpnext')!;
  const legacy = { ...builtin, stack: undefined, image: 'frappe/erpnext:legacy' };
  const resolved = allTemplates([legacy]).find((app) => app.id === 'erpnext');
  assert.equal(resolved?.stack?.services.length, 11);
  assert.notEqual(resolved?.image, 'frappe/erpnext:legacy');
});

test('所有内置服务都声明真实探针，Web 与数据库入口不能混用', () => {
  for (const app of APP_CATALOG) {
    const services = app.stack?.services ?? [{
      id: app.id,
      ports: app.ports,
      probe: app.probe,
    }];
    assert.equal(services.length, app.stack?.services.length ?? 1);
    for (const service of services) {
      if ('oneShot' in service && service.oneShot) {
        assert.ok(!service.probe, `${app.id}/${service.id} 一次性任务应以退出码验证`);
        assert.ok('script' in service && service.script, `${app.id}/${service.id} 一次性任务缺少初始化脚本`);
        continue;
      }
      assert.ok(service.probe, `${app.id}/${service.id} 缺少真实探针`);
      if (service.probe.type === 'exec') {
        assert.ok(service.probe.command?.length, `${app.id}/${service.id} 执行探针为空`);
      } else {
        const containerPort = service.probe.port ?? app.webPort
          ?? service.ports.find((port) => (port.protocol ?? 'tcp') === 'tcp')?.container;
        const internalOnly = Boolean(app.stack && service.id !== app.stack.webService
          && service.ports.length === 0 && service.probe.port);
        assert.ok(internalOnly || service.ports.some((port) => port.container === containerPort && (port.protocol ?? 'tcp') === 'tcp'),
          `${app.id}/${service.id} 探针端口未发布，也未声明为显式容器内部探针`);
        for (const fallbackPort of service.probe.fallbackPorts ?? []) {
          assert.ok(internalOnly || service.ports.some((port) => port.container === fallbackPort && (port.protocol ?? 'tcp') === 'tcp'),
            `${app.id}/${service.id} 备用探针端口 ${fallbackPort} 未发布，也未声明为容器内部探针`);
        }
      }
    }
    if (app.serviceType === 'tcp') assert.equal(app.webPort, undefined, `${app.id} 纯 TCP 服务不应生成 Web 入口`);
    // SYS_ADMIN 一律不放行（曾经唯一例外 iVentoy 已下架：privileged 级权限不适合一键部署）。
    assert.ok(!app.caps?.includes('SYS_ADMIN'), `${app.id} 不应默认开放 SYS_ADMIN`);
    for (const service of app.stack?.services ?? []) {
      assert.ok(!service.caps?.includes('SYS_ADMIN'), `${app.id}/${service.id} 不应默认开放 SYS_ADMIN`);
    }
  }
  assert.deepEqual(APP_CATALOG.filter((app) => app.dockerSocket).map((app) => app.id).sort(),
    ['flatnas', 'litedock', 'portainer']);
});

test('镜像版本解析与拼接', () => {
  assert.deepEqual(splitImageTag('jellyfin/jellyfin:10.11.0'), { base: 'jellyfin/jellyfin', tag: '10.11.0' });
  assert.deepEqual(splitImageTag('postgres:17-alpine'), { base: 'postgres', tag: '17-alpine' });
  assert.deepEqual(splitImageTag('ghcr.io/open-webui/open-webui:main'), { base: 'ghcr.io/open-webui/open-webui', tag: 'main' });
  assert.deepEqual(splitImageTag('nginx'), { base: 'nginx', tag: 'latest' });
  assert.equal(withDefaultTag('nginx'), 'nginx:latest');
  assert.equal(applyImageTag('jellyfin/jellyfin:10.11.0', 'latest'), 'jellyfin/jellyfin:latest');
  assert.equal(applyImageTag('postgres:17-alpine', '18'), 'postgres:18');
  assert.equal(applyImageTag('localhost:5000/app', 'v1'), 'localhost:5000/app:v1');
  assert.throws(() => applyImageTag('app', 'bad tag'));
});

test('ERPNext 是真实官方多容器项目，不是只读入口或单容器伪装', () => {
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  assert.ok(app.stack);
  assert.equal(app.externalComposeProject, undefined);
  assert.equal(app.stack.webService, 'frontend');
  assert.equal(app.stack.services.length, 11);
  assert.ok(app.stack.services.some((service) => service.oneShot && service.script));
  const configurator = app.stack.services.find((service) => service.id === 'configurator')!;
  assert.match(configurator.script!, /^set -e\n/);
  assert.match(configurator.script!, /if \[ ! -e sites\/common_site_config\.json \]; then/);
  assert.ok(configurator.script!.indexOf('common_site_config.json') < configurator.script!.indexOf('bench set-config'),
    '绑定目录首次挂载为空时，必须先补 {} 再执行 bench set-config');
  assert.ok(app.stack.services.some((service) => service.image === 'mariadb' && service.tag === '11.8'));
  assert.equal(app.stack.services.filter((service) => service.image === 'redis' && service.tag === '6.2-alpine').length, 2);
  const backend = app.stack.services.find((service) => service.id === 'backend')!;
  const backendProbe = backend.probe?.command?.join(' ') ?? '';
  assert.equal(backend.probe?.type, 'exec');
  assert.ok(backendProbe.includes('Host: frontend'), '后端 ping 必须带站点 Host，否则 Frappe 返回 404');
  assert.ok(backendProbe.includes('/api/method/ping'));
  const frontend = app.stack.services.find((service) => service.id === 'frontend')!;
  assert.equal(frontend.probe?.path, '/api/method/ping');
  for (const id of ['queue-long', 'queue-short', 'scheduler', 'websocket']) {
    const probe = app.stack.services.find((service) => service.id === id)!.probe!;
    const command = probe.command?.join(' ') ?? '';
    assert.equal(probe.type, 'exec');
    assert.ok(command.includes('/proc/[0-9]*/cmdline'), `${id} 不应依赖镜像里不存在的 pgrep`);
    assert.ok(!command.includes('pgrep'), `${id} 不应使用 pgrep`);
  }
  for (const service of app.stack.services) {
    if (service.image === 'frappe/erpnext' && service.id !== 'frontend') {
      assert.equal(service.env.PYTHONDONTWRITEBYTECODE, '1', `${service.id} 不应持续生成 .pyc 消耗 NAS inode`);
    }
    for (const volume of service.volumes) {
      assert.equal(volume.shared, 'erpnext', `${service.id} 必须使用共享项目卷`);
    }
  }
});

test('MariaDB 探针使用容器内密钥执行 SELECT，不依赖权限异常的健康检查配置', () => {
  for (const appId of ['wordpress-stack', 'erpnext']) {
    const app = APP_CATALOG.find((item) => item.id === appId)!;
    const probe = app.stack!.services.find((service) => service.id === 'db')!.probe!;
    const command = probe.command?.join(' ') ?? '';
    assert.equal(probe.type, 'exec');
    assert.ok(command.includes('MARIADB_ROOT_PASSWORD'));
    assert.ok(command.includes('SELECT 1'));
    assert.ok(!command.includes('healthcheck.sh'));
  }
});

test('Nginx Proxy Manager 使用管理端口并只补齐必要 capabilities', () => {
  const app = APP_CATALOG.find((item) => item.id === 'nginx-proxy-manager');
  assert.ok(app);
  assert.equal(app.webPort, 81);
  assert.deepEqual(app.caps, ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID', 'NET_BIND_SERVICE']);
});

test('应用模板不会映射 NAS 系统目录', () => {
  for (const app of APP_CATALOG) {
    for (const volume of app.volumes) {
      assert.ok(!volume.path.startsWith('/'), `${app.id} 使用了绝对主机路径`);
      assert.ok(!volume.path.split('/').includes('..'), `${app.id} 使用了上级目录`);
    }
  }
});

test('镜像加速器只重写 Docker Hub 镜像', () => {
  assert.equal(resolveImage('jellyfin/jellyfin:10.11.0', 'docker.m.daocloud.io'), 'docker.m.daocloud.io/jellyfin/jellyfin:10.11.0');
  assert.equal(resolveImage('ghcr.io/home-assistant/home-assistant:stable', 'docker.m.daocloud.io'), 'ghcr.io/home-assistant/home-assistant:stable');
  assert.equal(resolveImage('jellyfin/jellyfin:10.11.0', ''), 'jellyfin/jellyfin:10.11.0');
});

test('Docker Hub 官方镜像补 library 命名空间且不被 tag 冒号误判为 registry', () => {
  assert.equal(resolveImage('alpine:3.20', 'docker.m.daocloud.io'), 'docker.m.daocloud.io/library/alpine:3.20');
  assert.equal(resolveImage('postgres:16', 'docker.1ms.run'), 'docker.1ms.run/library/postgres:16');
  assert.equal(resolveImage('alpine', 'docker.m.daocloud.io'), 'docker.m.daocloud.io/library/alpine');
  assert.equal(resolveImage('localhost:5000/private/app:1', 'docker.m.daocloud.io'), 'localhost:5000/private/app:1');
  assert.equal(resolveImage('ghcr.io/open-webui/open-webui:main', 'docker.m.daocloud.io'), 'ghcr.io/open-webui/open-webui:main');
  assert.equal(resolveImage('alpine:3.20', ''), 'alpine:3.20');
});

test('模板校验拒绝绝对路径、危险 capabilities 与明文密钥', () => {
  const base = {
    id: 'my-app',
    name: 'My App',
    image: 'example/app:1',
    ports: [{ host: 34567, container: 80 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: { TOKEN: 'sk-123456', TZ: '{TZ}' },
    caps: ['SYS_ADMIN', 'NET_ADMIN'],
  };
  const safe = sanitizeTemplate(base, 'ai');
  assert.equal(safe.env.TOKEN, '{RANDOM_PASSWORD}');
  assert.deepEqual(safe.caps, ['NET_ADMIN']);
  assert.equal(safe.source, 'ai');

  assert.throws(() => sanitizeTemplate({ ...base, volumes: [{ path: '/etc', mount: '/data' }] }));
  assert.throws(() => sanitizeTemplate({ ...base, volumes: [{ path: '../etc', mount: '/data' }] }));
  assert.throws(() => sanitizeTemplate({ ...base, ports: [{ host: 70000, container: 80 }] }));
});

test('备用真实探针只能使用已映射的 TCP 端口', () => {
  const base = {
    id: 'probe-fallback', name: 'Probe Fallback', image: 'example/app:1',
    ports: [{ host: 38080, container: 80 }, { host: 33000, container: 3000 }],
    webPort: 80,
    probe: { type: 'http', port: 80, fallbackPorts: [3000, 3000], path: '/' },
    volumes: [], env: {},
  };
  const safe = sanitizeTemplate(base, 'custom');
  assert.deepEqual(safe.probe?.fallbackPorts, [3000]);
  assert.throws(() => sanitizeTemplate({
    ...base,
    probe: { ...base.probe, fallbackPorts: [8080] },
  }, 'custom'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'INVALID_APP_PROBE');
    return true;
  });
});

test('自定义应用不能占用隔离验证保留 ID', () => {
  assert.throws(() => sanitizeTemplate({
    id: 'validate-abcdef123456', name: 'Reserved', image: 'nginx:1.27-alpine',
    ports: [{ host: 34569, container: 80 }], volumes: [], env: {},
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'RESERVED_APP_ID');
    return true;
  });
});

test('真实验证令牌绑定模板哈希、只能消费一次且修改后失效', () => {
  const safe = sanitizeTemplate({
    id: 'validated-app',
    name: 'Validated App',
    image: 'example/app:1',
    ports: [{ host: 34568, container: 80 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: {},
  }, 'custom');
  const grant = issueValidationGrant(safe);
  assert.equal(grant.hash, templateHash(safe));
  assert.doesNotThrow(() => assertValidationGrant(safe, grant.token));
  assert.throws(() => assertValidationGrant({ ...safe, name: 'Changed' }, grant.token), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'TEMPLATE_HASH_CHANGED');
    return true;
  });
  consumeValidationGrant(grant.token);
  assert.throws(() => assertValidationGrant(safe, grant.token), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'VALIDATION_REQUIRED');
    return true;
  });
});

test('ERPNext 等多容器应用不能作为单容器模板保存', () => {
  const template = {
    id: 'erpnext',
    name: 'ERPNext',
    image: 'frappe/erpnext:latest',
    ports: [{ host: 8080, container: 8080 }],
    volumes: [],
    env: {},
  };
  assert.throws(() => sanitizeTemplate(template, 'ai'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'APP_REQUIRES_STACK');
    assert.match((error as Error).message, /多容器项目/);
    return true;
  });
  assert.throws(() => sanitizeTemplate({
    id: 'my-erp', name: 'ERPNext', image: 'myregistry.example/custom/erp:1',
    ports: [{ host: 8080, container: 8080 }], volumes: [], env: {},
  }, 'ai'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'APP_REQUIRES_STACK');
    return true;
  });
});

test('第二批 27 款应用具备本地图标且不依赖高风险宿主能力', () => {
  const expected = [
    'paperless-ngx', 'actual-budget', 'mealie', 'freshrss', 'umami', 'planka',
    'vikunja', 'gokapi', 'linkding', 'sftpgo', 'duplicati', 'seerr', 'lidarr',
    'bazarr', 'kavita', 'calibre-web', 'node-red', 'gotify', 'changedetection',
    'it-tools', 'excalidraw', 'jenkins', 'jupyter', 'prometheus', 'mariadb',
    'mongodb', 'meilisearch',
  ];
  const apps = expected.map((id) => {
    const app = APP_CATALOG.find((item) => item.id === id);
    assert.ok(app, `${id} 必须在内置目录中`);
    return app;
  });
  assert.equal(apps.length, 27);
  assert.ok((CATEGORIES as readonly string[]).includes('效率办公'));
  for (const app of apps) {
    assert.ok(existsSync(resolve('client/public/icons/app', `${app.icon}.png`)), `${app.id} 缺少本地 PNG 图标`);
    assert.equal(app.networkMode, undefined, `${app.id} 不应依赖 host 网络`);
    assert.equal(app.dockerSocket, undefined, `${app.id} 不应依赖 Docker socket`);
    assert.equal(app.noCapDrop, undefined, `${app.id} 不应绕过 CapDrop 基线`);
    assert.ok(!app.notes?.includes('/share/'), `${app.id} 不应写死 NAS 品牌路径`);
  }
});

test('新增四个多容器项目使用真实 Web 入口、认证数据库与共享密钥', () => {
  const cases = [
    { id: 'paperless-ngx', services: 3, secret: 'paperless_db', env: 'PAPERLESS_DBPASS' },
    { id: 'mealie', services: 2, secret: 'mealie_db', env: 'POSTGRES_PASSWORD' },
    { id: 'umami', services: 2, secret: 'umami_db', env: 'DATABASE_URL' },
    { id: 'planka', services: 2, secret: 'planka_db', env: 'DATABASE_URL' },
  ];
  for (const item of cases) {
    const app = APP_CATALOG.find((candidate) => candidate.id === item.id)!;
    assert.equal(app.stack?.webService, 'web', `${item.id} Web 入口必须指向主服务`);
    assert.equal(app.stack?.services.length, item.services);
    const db = app.stack?.services.find((service) => service.id === 'db')!;
    const web = app.stack?.services.find((service) => service.id === 'web')!;
    assert.equal(db.image, 'postgres');
    assert.equal(db.tag, '17-alpine');
    assert.deepEqual(db.ports, [], `${item.id} 数据库不能暴露宿主端口`);
    assert.equal(db.env.POSTGRES_HOST_AUTH_METHOD, undefined, `${item.id} 禁止 trust 认证`);
    assert.equal(db.env.POSTGRES_PASSWORD, `{SECRET:${item.secret}}`);
    assert.ok(web.env[item.env]?.includes(`{SECRET:${item.secret}}`), `${item.id} 主服务必须复用数据库密钥`);
    assert.ok(web.dependsOn?.includes('db'));
    // Paperless 必须从回环地址携带 PAPERLESS_URL 的 Host，避免 Django 拒绝容器 IP。
    assert.equal(web.probe?.type, item.id === 'paperless-ngx' ? 'exec' : 'http');
    assert.equal(db.probe?.type, 'exec');
  }
});

test('新增数据库、Jupyter 与生产搜索服务启用认证且入口类型正确', () => {
  for (const id of ['mariadb', 'mongodb']) {
    const app = APP_CATALOG.find((candidate) => candidate.id === id)!;
    assert.equal(app.serviceType, 'tcp');
    assert.equal(app.webPort, undefined);
    assert.equal(app.probe?.type, 'exec');
    assert.ok(app.probe?.command?.join(' ').includes('PASSWORD'));
  }
  const jupyter = APP_CATALOG.find((app) => app.id === 'jupyter')!;
  assert.ok(jupyter.env.NOTEBOOK_ARGS.includes('--IdentityProvider.token={SECRET:jupyter_token}'));
  assert.ok(jupyter.image.startsWith('quay.io/jupyter/'));
  const meilisearch = APP_CATALOG.find((app) => app.id === 'meilisearch')!;
  assert.equal(meilisearch.env.MEILI_ENV, 'production');
  assert.equal(meilisearch.env.MEILI_MASTER_KEY, '{SECRET:meili_master}');
  assert.equal(meilisearch.probe?.path, '/health');
});

test('全部 100 款模板都能生成语法有效的 Compose', async () => {
  const { generateCompose } = await import('../server/docker');
  for (const app of APP_CATALOG) {
    const document = parse(generateCompose(app)) as { services?: Record<string, unknown> };
    assert.ok(document.services && Object.keys(document.services).length > 0, `${app.id} Compose 缺少服务`);
  }
});
