import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { APP_CATALOG } from '../shared/catalog';

process.env.EDOCK_DATA_DIR = path.join(os.tmpdir(), 'edock-compose-test');
process.env.EDOCK_PASSWORD = 'compose-test-password';
process.env.EDOCK_SESSION_SECRET = 'compose-test-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';
process.env.EDOCK_ALLOWED_HOST_PATHS = '/srv/docker,/srv/media';

async function modules() {
  return {
    docker: await import('../server/docker'),
    compose: await import('../server/compose'),
    template: await import('../server/template'),
  };
}

test('卸载资源清单保留外部目录，绝不间接删除专属根内的绝对路径覆盖', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  const volumes = app.volumes;
  const external = docker.buildResourceRecord(app, [{
    id: app.id,
    volumes,
    hostPaths: ['/srv/docker/edock-jellyfin/config', '/srv/media/movies'],
    overrides: { media: '/srv/media/movies' },
  }], []);
  assert.deepEqual(external.ownedDataRoots, ['/srv/docker/edock-jellyfin']);
  assert.deepEqual(external.preservedPaths, ['/srv/media/movies']);

  const nestedAbsolute = docker.buildResourceRecord(app, [{
    id: app.id,
    volumes,
    hostPaths: ['/srv/docker/edock-jellyfin/user-selected', '/srv/media/movies'],
    overrides: { config: '/srv/docker/edock-jellyfin/user-selected', media: '/srv/media/movies' },
  }], []);
  assert.deepEqual(nestedAbsolute.ownedDataRoots, []);
  assert.ok(nestedAbsolute.preservedPaths.includes('/srv/docker/edock-jellyfin'));
  assert.ok(nestedAbsolute.preservedPaths.includes('/srv/media/movies'));

  const nestedByMount = docker.buildResourceRecord(app, [{
    id: app.id,
    volumes,
    hostPaths: ['/srv/docker/edock-jellyfin/user-selected', '/srv/media/movies'],
    overrides: { '/config': '/srv/docker/edock-jellyfin/user-selected', '/media': '/srv/media/movies' },
  }], []);
  assert.deepEqual(nestedByMount.ownedDataRoots, []);
  assert.ok(nestedByMount.preservedPaths.includes('/srv/docker/edock-jellyfin'));
});

test('多容器共享卷归属项目根，彻底清除只删除一个专属目录', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  const frontend = app.stack!.services.find((svc) => svc.id === 'frontend')!;
  const db = app.stack!.services.find((svc) => svc.id === 'db')!;
  const record = docker.buildResourceRecord(app, [
    { id: frontend.id, volumes: frontend.volumes, hostPaths: ['/srv/docker/edock-erpnext/sites', '/srv/docker/edock-erpnext/logs'] },
    { id: db.id, volumes: db.volumes, hostPaths: ['/srv/docker/edock-erpnext/db'] },
  ], []);
  assert.deepEqual(record.ownedDataRoots, ['/srv/docker/edock-erpnext']);
  assert.deepEqual(record.containers, ['edock-erpnext-frontend', 'edock-erpnext-db']);

  const qaRoot = '/srv/docker/edock-erpnext-qa-deadbeef';
  const allExternal = docker.buildResourceRecord(app, [
    {
      id: frontend.id,
      volumes: frontend.volumes,
      hostPaths: [`${qaRoot}/sites`, `${qaRoot}/logs`],
      overrides: { sites: `${qaRoot}/sites`, logs: `${qaRoot}/logs` },
    },
    {
      id: db.id,
      volumes: db.volumes,
      hostPaths: [`${qaRoot}/db`],
      overrides: { db: `${qaRoot}/db` },
    },
  ], ['edock-erpnext']);
  assert.deepEqual(allExternal.ownedDataRoots, []);
  assert.ok(!allExternal.ownedDataRoots.includes('/srv/docker/edock-erpnext'));
  assert.deepEqual(allExternal.preservedPaths.sort(), [`${qaRoot}/db`, `${qaRoot}/logs`, `${qaRoot}/sites`]);
});

test('不完整多容器项目禁止部分启停，但可按 EDock 标签受控清理且不匹配旧 -1 容器', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  const makeItem = (id: string, name: string, labels: Record<string, string>) => ({
    Id: id, Names: [`/${name}`], Image: 'mariadb:11.8', State: 'running', Status: 'Up', Labels: labels, Ports: [],
  });
  const partial = makeItem('qa-db', 'edock-erpnext-db', {
    'edock.managed': 'true', 'edock.stack': 'erpnext', 'edock.app': 'erpnext-db',
  });
  const legacy = makeItem('legacy-db', 'edock-erpnext-stack-db-1', {
    'com.docker.compose.project': 'edock-erpnext-stack',
  });
  assert.throws(() => docker.selectManagedContainers(app, [partial, legacy]), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'INCOMPLETE_STACK');
    return true;
  });
  const cleanup = docker.selectManagedContainers(app, [partial, legacy], true);
  assert.deepEqual(cleanup.map((item) => item.Id), ['qa-db']);
  assert.ok(!cleanup.some((item) => item.Names.some((name) => name.endsWith('-1'))));

  const complete = app.stack!.services.map((service) => makeItem(
    `qa-${service.id}`,
    `edock-erpnext-${service.id}`,
    { 'edock.managed': 'true', 'edock.stack': 'erpnext', 'edock.app': `erpnext-${service.id}` },
  ));
  assert.equal(docker.selectManagedContainers(app, complete).length, 11);
});

test('目录属主计划只接受应用默认专属目录，外部覆盖完全不处理', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'grafana')!;
  const hostPath = '/srv/docker/edock-grafana/data';
  const planned = docker.planOwnedDirectories(
    docker.collectOwnedDirectorySpecs(app.id, app.volumes, [hostPath]),
    '/srv/docker',
  );
  assert.deepEqual(planned, [{ target: hostPath, relative: 'edock-grafana/data', uid: 472, gid: 472 }]);

  for (const overrides of [{ data: '/srv/media/grafana' }, { '/var/lib/grafana': '/srv/media/grafana' }]) {
    const external = docker.collectOwnedDirectorySpecs(
      app.id,
      app.volumes,
      ['/srv/media/grafana'],
      overrides,
    );
    assert.deepEqual(external, []);
  }
  for (const spec of [
    { ownerId: app.id, path: '/srv/media/grafana', owner: { uid: 472, gid: 472 } },
    { ownerId: app.id, path: '/etc/grafana', owner: { uid: 472, gid: 472 } },
    { ownerId: app.id, path: '/srv/docker/edock-grafana', owner: { uid: 472, gid: 472 } },
    { ownerId: app.id, path: '/srv/docker/edock-other/data', owner: { uid: 472, gid: 472 } },
  ]) {
    assert.throws(() => docker.planOwnedDirectories([spec], '/srv/docker'), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'UNOWNED_DATA_PATH');
      return true;
    });
  }
  assert.throws(() => docker.planOwnedDirectories([], '/'), /系统目录/);
});

test('目录属主拒绝非法 UID/GID，并核对 Compose 服务级所有权', async () => {
  const { docker } = await modules();
  for (const owner of [
    { uid: -1, gid: 1000 }, { uid: 1.5, gid: 1000 }, { uid: 65536, gid: 1000 },
    { uid: 1000, gid: Number.NaN }, { uid: 1000, gid: 65536 },
  ]) {
    assert.throws(() => docker.planOwnedDirectories([{
      ownerId: 'n8n', path: '/srv/docker/edock-n8n/data', owner,
    }], '/srv/docker'), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'INVALID_DIRECTORY_OWNER');
      return true;
    });
  }
  const validStack = docker.planOwnedDirectories([{
    ownerId: 'wordpress-stack-web',
    path: '/srv/docker/edock-wordpress-stack-web/html',
    owner: { uid: 1000, gid: 1000 },
  }], '/srv/docker');
  assert.equal(validStack[0].relative, 'edock-wordpress-stack-web/html');
  assert.throws(() => docker.planOwnedDirectories([{
    ownerId: 'wordpress-stack-web',
    path: '/srv/docker/edock-wordpress-stack-db/db',
    owner: { uid: 1000, gid: 1000 },
  }], '/srv/docker'), /专属目录|所有权/);
});

test('ERPNext 官方多容器 Compose 可往返解析，保留初始化脚本与共享卷', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  const yaml = docker.generateCompose(app);
  assert.match(yaml, /container_name: edock-erpnext-frontend/);
  assert.match(yaml, /entrypoint: \["bash","-c"\]/);
  assert.match(yaml, /restart: "no"/);
  assert.match(yaml, /\/srv\/docker\/edock-erpnext\/sites:\/home\/frappe\/frappe-bench\/sites:rw/);
  assert.match(yaml, /FRAPPE_REDIS_CACHE: "redis:\/\/edock-erpnext-redis-cache:6379"/);
  assert.match(yaml, /BACKEND: "edock-erpnext-backend:8000"/);
  const options = compose.parseComposeInstall(app, yaml);
  assert.ok(options.volumes && Object.keys(options.volumes).length > 0);
});

test('孤儿验证回收只匹配备用随机 ID，不误伤正式应用', async () => {
  const { docker } = await modules();
  assert.equal(docker.isValidationResourceId('validate-993fb3bf17cd'), true);
  for (const id of ['edock', 'memos', 'validate-custom', 'validate-993fb3bf17c', 'validate-993fb3bf17cd-extra']) {
    assert.equal(docker.isValidationResourceId(id), false);
  }
});

test('多端口 Web 入口不受 Docker 返回顺序影响，首启探针语义明确', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'qbittorrent')!;
  const container = {
    Id: 'test', Names: ['/edock-qbittorrent'], Image: app.image, State: 'running', Status: 'Up', Labels: {},
    Ports: [
      { PrivatePort: 6881, PublicPort: 36882, Type: 'tcp' },
      { PrivatePort: 8087, PublicPort: 38087, Type: 'tcp' },
      { PrivatePort: 6881, PublicPort: 36882, Type: 'udp' },
    ],
  };
  assert.equal(app.webPort, 8087);
  assert.equal(docker.publishedWebPort(container, app.webPort), 38087);
  assert.deepEqual(docker.publishedMappingPorts(app.ports, container), [38087, 36882, 36882]);
  assert.equal(docker.publishedWebPort({ ...container, Ports: [container.Ports[0]] }, app.webPort), undefined);
  for (const id of ['qbittorrent', 'transmission', 'syncthing', 'plex', 'gitea-stack']) {
    const candidate = APP_CATALOG.find((item) => item.id === id)!;
    assert.ok(candidate.webPort, `${id} 必须显式指定 Web 入口`);
    const mappings = candidate.stack?.services.find((svc) => svc.id === candidate.stack!.webService)?.ports ?? candidate.ports;
    assert.ok(mappings.some((port) => port.container === candidate.webPort && (port.protocol ?? 'tcp') === 'tcp'));
  }
  assert.deepEqual(APP_CATALOG.find((item) => item.id === 'uptime-kuma')!.probe?.expectedStatus, [200, 302]);
  assert.equal(APP_CATALOG.find((item) => item.id === 'postgresql')!.serviceType, 'tcp');
});

test('镜像下载流中的 error 事件必须中止安装，正常完成仍可继续', async () => {
  const { docker } = await modules();
  await assert.rejects(docker.consumePullStream(Readable.from([]), undefined, (_stream, done, onProgress) => {
    onProgress({ error: 'no space left on device' });
    done(null);
  }), /no space left on device/);
  await docker.consumePullStream(Readable.from([]), undefined, (_stream, done, onProgress) => {
    onProgress({ status: 'Download complete', id: 'layer-qa' });
    done(null);
  });
});

test('ERPNext 一次性任务的实际重启策略与 Compose 预览一致', async () => {
  const { docker } = await modules();
  assert.equal(docker.restartPolicyName(true), 'no');
  assert.equal(docker.restartPolicyName(false), 'unless-stopped');
  assert.equal(docker.restartPolicyName(), 'unless-stopped');
});

test('受控 Compose 默认模板可往返并解析端口与白名单路径', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  const original = docker.generateCompose(app);
  assert.match(original, /network_mode: host/);
  const parsed = compose.parseComposeInstall(app, original
    .replace('/srv/docker/edock-jellyfin/config', '/srv/media/jellyfin-config'));
  assert.equal(parsed.volumes?.config, '/srv/media/jellyfin-config');
  const regenerated = docker.generateCompose(app, parsed);
  assert.match(regenerated, /network_mode: host/);
  assert.match(regenerated, /\/srv\/media\/jellyfin-config:\/config:rw/);
});

test('受控 Compose 拒绝特权、宿主网络、任意命令与 socket 提权', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  const original = docker.generateCompose(app);
  for (const edited of [
    original.replace('    restart: unless-stopped', '    restart: unless-stopped\n    privileged: true'),
    original.replace('    network_mode: host', '    network_mode: bridge'),
    original.replace('    restart: unless-stopped', '    restart: unless-stopped\n    command: ["sh", "-c", "id"]'),
    original.replace('      - /srv/docker/edock-jellyfin/config:/config:rw', '      - /var/run/docker.sock:/var/run/docker.sock:rw\n      - /srv/docker/edock-jellyfin/config:/config:rw'),
  ]) {
    assert.throws(() => compose.parseComposeInstall(app, edited), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'UNSAFE_COMPOSE');
      return true;
    });
  }
  // 普通 bridge 应用绝不能通过编辑 Compose 切换到 host 网络。
  const bridgeApp = APP_CATALOG.find((item) => item.id === 'nextcloud')!;
  const bridgeCompose = docker.generateCompose(bridgeApp);
  assert.throws(() => compose.parseComposeInstall(
    bridgeApp,
    bridgeCompose.replace('    restart: unless-stopped', '    restart: unless-stopped\n    network_mode: host'),
  ), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'UNSAFE_COMPOSE');
    return true;
  });
});

test('多容器 Compose 只允许修改 Web 主服务版本，不允许污染数据库 tag', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'wordpress-stack')!;
  const original = docker.generateCompose(app);
  assert.throws(() => compose.parseComposeInstall(app, original.replace('image: mariadb:11.4', 'image: mariadb:12.0')));
  const parsed = compose.parseComposeInstall(app, original.replace('image: wordpress:6.8-php8.3-apache', 'image: wordpress:6.9-php8.3-apache'));
  assert.equal(parsed.imageTag, '6.9-php8.3-apache');
  const regenerated = docker.generateCompose(app, parsed);
  assert.match(regenerated, /image: mariadb:11\.4/);
  assert.match(regenerated, /image: wordpress:6\.9-php8\.3-apache/);
});

test('Gitea SSH 克隆端口跟随受控端口映射且不能单独篡改', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'gitea-stack')!;
  const original = docker.generateCompose(app);
  assert.match(original, /SSH_PORT: "\{HOST_PORT:22\}"/);
  assert.match(original, /SSH_LISTEN_PORT: "22"/);
  assert.throws(() => compose.parseComposeInstall(app, original.replace('SSH_PORT: "{HOST_PORT:22}"', 'SSH_PORT: "22"')), /实际主机端口/);
  const parsed = compose.parseComposeInstall(app, original.replace('2223:22', '3223:22'));
  assert.equal(parsed.ports?.['server:1'], 3223);
  const service = app.stack!.services.find((svc) => svc.id === 'server')!;
  const resolved = docker.resolveHostPortEnv({ SSH_PORT: '{HOST_PORT:22}' }, service.ports, [3011, 3223]);
  assert.equal(resolved.SSH_PORT, '3223');
  assert.throws(() => docker.resolveHostPortEnv({ BAD: '{HOST_PORT:2222}' }, service.ports, [3011, 3223]), /未发布/);
});

test('HOST_URL 占位符解析为宿主地址+映射端口，供浏览器直连后端（如 open_notebook API_URL）', async () => {
  const { docker } = await modules();
  const service = APP_CATALOG.find((item) => item.id === 'gitea-stack')!.stack!.services.find((svc) => svc.id === 'server')!;
  const resolved = docker.resolveHostPortEnv(
    { API_URL: '{HOST_URL:5055}', SSH_PORT: '{HOST_PORT:22}' },
    [...service.ports, { host: 0, container: 5055, protocol: 'tcp' as const, label: 'API' }],
    [3011, 3223, 5055],
    '192.0.2.1',
  );
  assert.equal(resolved.API_URL, 'http://192.0.2.1:5055');
  assert.equal(resolved.SSH_PORT, '3223');
  assert.equal(docker.resolveHostPortEnv({ API_URL: '{HOST_URL:5055}' }, [{ host: 0, container: 5055, protocol: 'tcp', label: 'API' }], [5055]).API_URL, 'http://127.0.0.1:5055');
  assert.throws(() => docker.resolveHostPortEnv({ BAD: '{HOST_URL:9999}' }, service.ports, [3011, 3223]), /未发布/);
});

test('占位符允许出现在值中间或带后缀（searxng BASE_URL "{HOST_URL:8080}/"），不能残留字面量', async () => {
  const { docker } = await modules();
  const mappings = [{ host: 0, container: 8080, protocol: 'tcp' as const, label: 'Web' }];
  const resolved = docker.resolveHostPortEnv(
    { SEARXNG_BASE_URL: '{HOST_URL:8080}/', TRAILING_PORT: 'host:{HOST_PORT:8080}-end' },
    mappings,
    [3080],
    '192.0.2.1',
  );
  assert.equal(resolved.SEARXNG_BASE_URL, 'http://192.0.2.1:3080/');
  assert.equal(resolved.TRAILING_PORT, 'host:3080-end');
});

test('DeepSeek Harness 的 PUBLIC_URL 占位符按容器端口解析为可达宿主地址', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'deepseek-harness')!;
  assert.equal(app.env.PUBLIC_URL, '{HOST_URL:8080}', '占位符数字必须是容器端口 8080，不能写宿主端口 56789');
  const resolved = docker.resolveHostPortEnv(app.env, app.ports, [56789], '192.0.2.1');
  assert.equal(resolved.PUBLIC_URL, 'http://192.0.2.1:56789');
  assert.equal(resolved.AUTH_PASSWORD, '{SECRET:dsh_password}', '密钥占位符必须原样留给 buildEnv 处理');
});

test('livePublishedPorts 用 Docker 实际发布端口覆盖过期的记录 host 值（安装时端口改配）', async () => {
  const { docker } = await modules();
  const item = {
    Id: 'c1', Names: ['/edock-notediscovery'], Image: 'x', State: 'running', Status: 'Up',
    Labels: { 'edock.app': 'notediscovery' },
    Ports: [
      { IP: '0.0.0.0', PrivatePort: 8000, PublicPort: 8025, Type: 'tcp' },
      { IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 24000, Type: 'tcp' },
    ],
  } as never;
  const mappings = [
    { host: 24000, container: 8000, protocol: 'tcp' as const, label: 'Web 面板' },
    { host: 24001, container: 9999, protocol: 'tcp' as const, label: '未发布端口' },
  ];
  const live = docker.livePublishedPorts(mappings, item)!;
  // 记录说 24000，实际发布 8025 → 覆盖
  assert.equal(live[0].host, 8025);
  assert.equal(live[0].container, 8000);
  // 未发布的端口不出现在实时映射里
  assert.equal(live.length, 1);
  assert.equal(docker.livePublishedPorts(mappings, undefined), undefined);
});

test('自定义模板 env 清洗放行 HOST_PORT/HOST_URL 占位符（未知占位符仍清空）', async () => {
  const { template } = await modules();
  const base = APP_CATALOG.find((item) => item.id === 'open-webui')!;
  const raw = JSON.parse(JSON.stringify({ ...base, stack: undefined, dockerSocket: undefined, source: undefined }));
  raw.id = 'env-test';
  const ok = template.sanitizeTemplate({ ...raw, env: { API_URL: '{HOST_URL:5055}', SSH_PORT: '{HOST_PORT:22}', BAD: '{NOT_A_PLACEHOLDER}' } }, 'custom');
  assert.equal(ok.env.API_URL, '{HOST_URL:5055}');
  assert.equal(ok.env.SSH_PORT, '{HOST_PORT:22}');
  assert.equal(ok.env.BAD, '');
});

test('Compose 预览保留托管密钥占位符，并允许自定义非空值', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'open-webui')!;
  const original = docker.generateCompose(app);
  assert.match(original, /WEBUI_SECRET_KEY: "\{SECRET:webui\}"/);
  assert.equal(compose.parseComposeInstall(app, original).env?.['open-webui:WEBUI_SECRET_KEY'], '{SECRET:webui}');
  const custom = compose.parseComposeInstall(app, original.replace('WEBUI_SECRET_KEY: "{SECRET:webui}"', 'WEBUI_SECRET_KEY: "my-custom-secret-123"'));
  assert.equal(custom.env?.['open-webui:WEBUI_SECRET_KEY'], 'my-custom-secret-123');
  assert.equal(custom.secretValues?.['{SECRET:webui}'], 'my-custom-secret-123');
  assert.throws(() => compose.parseComposeInstall(app, original.replace('WEBUI_SECRET_KEY: "{SECRET:webui}"', 'WEBUI_SECRET_KEY: "   "')), /自定义密钥不能为空/);
});

test('LibreChat 十六进制托管密钥自定义值必须匹配位数格式', async () => {
  const { docker, compose } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'librechat')!;
  const original = docker.generateCompose(app);
  assert.match(original, /JWT_SECRET: "\{SECRET:librechat_jwt:hex\}"/);
  assert.match(original, /CREDS_IV: "\{SECRET:librechat_creds_iv:hex16\}"/);
  assert.equal(compose.parseComposeInstall(app, original).env?.['api:JWT_SECRET'], '{SECRET:librechat_jwt:hex}');
  assert.throws(
    () => compose.parseComposeInstall(app, original.replace('JWT_SECRET: "{SECRET:librechat_jwt:hex}"', 'JWT_SECRET: "attacker-controlled"')),
    /64 位十六进制/,
  );
  const hex64 = 'a'.repeat(64);
  const custom = compose.parseComposeInstall(app, original.replace('JWT_SECRET: "{SECRET:librechat_jwt:hex}"', `JWT_SECRET: "${hex64}"`));
  assert.equal(custom.secretValues?.['{SECRET:librechat_jwt:hex}'], hex64);
  assert.throws(
    () => compose.parseComposeInstall(app, original.replace('CREDS_IV: "{SECRET:librechat_creds_iv:hex16}"', 'CREDS_IV: "abcd"')),
    /32 位十六进制/,
  );
});

test('host 网络应用：无发布端口时回退模板端口，存量 bridge 容器仍用实际端口', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'home-assistant')!;
  assert.equal(app.networkMode, 'host');
  const hostContainer = {
    Id: 'ha-host', Names: ['/edock-home-assistant'], Image: app.image, State: 'running', Status: 'Up', Labels: {}, Ports: [],
  };
  assert.equal(docker.publishedTemplateWebPort(app, hostContainer, true), 8123);
  assert.deepEqual(docker.livePublishedPorts(app.ports, hostContainer, true), app.ports);
  // 模板改为 host 前的存量 bridge 容器有真实发布端口，展示必须以实际为准
  const legacy = { ...hostContainer, Ports: [{ PrivatePort: 8123, PublicPort: 9999, Type: 'tcp' }] };
  assert.equal(docker.publishedTemplateWebPort(app, legacy, false), 9999);
  assert.equal(docker.livePublishedPorts(app.ports, legacy, true)?.[0].host, 9999);
});

test('host 网络应用生成 network_mode: host 且无 ports 段', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'home-assistant')!;
  const text = docker.generateCompose(app);
  assert.match(text, /network_mode: host/);
  assert.doesNotMatch(text, /\n    ports:/);
});

test('自定义模板不能声明 host 网络（schema 剥离）', async () => {
  const { template } = await modules();
  const base = APP_CATALOG.find((item) => item.id === 'home-assistant')!;
  const raw = JSON.parse(JSON.stringify({ ...base, stack: undefined, dockerSocket: undefined, source: undefined }));
  raw.id = 'host-test';
  const ok = template.sanitizeTemplate({ ...raw, networkMode: 'host' }, 'custom');
  assert.equal(ok.networkMode, undefined);
});
