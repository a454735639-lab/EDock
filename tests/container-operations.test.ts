import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Docker from 'dockerode';
import { APP_CATALOG } from '../shared/catalog';
import type { AppResourceRecord, AppTemplate } from '../shared/types';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edock-container-operations-'));
process.env.EDOCK_DATA_DIR = dataDir;
process.env.EDOCK_PASSWORD = 'container-operations-password';
process.env.EDOCK_SESSION_SECRET = 'container-operations-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';
process.env.EDOCK_ALLOWED_HOST_PATHS = '/srv/docker,/srv/media';
process.env.EDOCK_DOCKER_SOCKET = path.join(dataDir, 'no-real-docker.sock');

interface MockItem {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
  Ports: Array<{ IP?: string; PrivatePort?: number; PublicPort?: number; Type?: string }>;
}

let items: MockItem[] = [];
let events: string[] = [];
let mounts: Record<string, Array<{ Type: string; Source: string }>> = {};
let cleanupOptions: Docker.ContainerCreateOptions[] = [];
let networkItems: Array<{ Id: string; Name: string }> = [];
let networkDisconnectError: { statusCode: number; message: string } | undefined;
let missingImageMarker: string | undefined;
let listContainersError: Error | undefined;
let onListContainers: (() => void) | undefined;

function makeItem(
  id: string,
  name: string,
  labels: Record<string, string> = {},
  ports: MockItem['Ports'] = [],
): MockItem {
  return { Id: id, Names: [`/${name}`], Image: 'test/image:latest', State: 'running', Status: 'Up', Labels: labels, Ports: ports };
}

function reset(nextItems: MockItem[]): void {
  items = nextItems;
  events = [];
  mounts = {};
  cleanupOptions = [];
  networkItems = [];
  networkDisconnectError = undefined;
  missingImageMarker = undefined;
  listContainersError = undefined;
  onListContainers = undefined;
}

// 所有 Docker 调用均在进程内替换；本测试不能也不会连接宿主机或 NAS daemon。
Docker.prototype.listContainers = (async () => {
  const hook = onListContainers;
  onListContainers = undefined;
  hook?.();
  if (listContainersError) throw listContainersError;
  return items as unknown as Docker.ContainerInfo[];
}) as typeof Docker.prototype.listContainers;
Docker.prototype.getContainer = ((id: string) => ({
  inspect: async () => {
    const item = items.find((candidate) => candidate.Id === id);
    const exitCode = item?.Status.match(/^Exited \((\d+)\)/)?.[1];
    return {
      Id: id,
      Mounts: mounts[id] ?? [],
      State: { Running: item?.State === 'running', ExitCode: exitCode === undefined ? undefined : Number(exitCode) },
    };
  },
  start: async () => { events.push(`start:${id}`); },
  stop: async () => { events.push(`stop:${id}`); },
  restart: async () => { events.push(`restart:${id}`); },
  remove: async () => { events.push(`remove:${id}`); },
  logs: async () => Buffer.from(`logs:${id}`),
}) as unknown as Docker.Container) as typeof Docker.prototype.getContainer;
Docker.prototype.listNetworks = (async () => networkItems as unknown as Docker.NetworkInfo[]) as typeof Docker.prototype.listNetworks;
Docker.prototype.getNetwork = ((name: string) => ({
  remove: async () => { events.push(`network-remove:${name}`); },
  inspect: async () => { throw new Error(`测试不允许复用或探测网络 ${name}`); },
  connect: async () => { events.push(`network-connect:${name}`); },
  disconnect: async () => {
    events.push(`network-disconnect:${name}`);
    if (networkDisconnectError) throw networkDisconnectError;
  },
}) as unknown as Docker.Network) as typeof Docker.prototype.getNetwork;
Docker.prototype.getImage = ((name: string) => ({
  inspect: async () => {
    if (missingImageMarker && name.includes(missingImageMarker)) throw new Error(`测试镜像未就绪 ${name}`);
    return { Id: `image:${name}` };
  },
}) as unknown as Docker.Image) as typeof Docker.prototype.getImage;
Docker.prototype.pull = ((ref: string, _options: unknown, callback: (error: Error | null) => void) => {
  events.push(`pull:${ref}`);
  callback(new Error(`测试拉取失败 ${ref}`));
}) as typeof Docker.prototype.pull;
Docker.prototype.createContainer = (async (options: Docker.ContainerCreateOptions) => {
  cleanupOptions.push(options);
  events.push('helper:create');
  return {
    start: async () => { events.push('helper:start'); },
    wait: async () => ({ StatusCode: 0 }),
    remove: async () => { events.push('helper:remove'); },
  } as unknown as Docker.Container;
}) as typeof Docker.prototype.createContainer;

async function modules() {
  const [docker, store, jobs] = await Promise.all([
    import('../server/docker'),
    import('../server/store'),
    import('../server/jobs'),
  ]);
  return { docker, store, jobs };
}

function errorCode(code: string): (error: unknown) => boolean {
  return (error) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
}

test('真实试跑只信任目录原始内置对象，克隆模板不继承命令探针权限', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'mealie')!;
  assert.equal(docker.isTrustedBuiltinRuntimeTemplate(app), true);
  assert.equal(docker.isTrustedBuiltinRuntimeTemplate({ ...app }), false);
  assert.equal(docker.isTrustedBuiltinRuntimeTemplate({ ...app, custom: true, source: 'custom' }), false);
  await assert.rejects(docker.validateAppRuntime({} as AppTemplate), errorCode('RUNTIME_VALIDATION_INVALID'));
});

test('NAS 旧别名容器可停止和重启，名称前缀相似的容器不会被操作', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  const legacy = makeItem('legacy-jellyfin', 'qnap-jellyfin', {}, [{ PrivatePort: 8096, PublicPort: 18906, Type: 'tcp' }]);
  const decoy = makeItem('decoy', 'qnap-jellyfin-old');
  reset([legacy, decoy]);

  await docker.operateApp(app, 'stop', 'nas.local');
  const restarted = await docker.operateApp(app, 'restart', 'nas.local');
  assert.deepEqual(events, ['stop:legacy-jellyfin', 'restart:legacy-jellyfin']);
  assert.equal(restarted.openUrl, 'http://nas.local:18906');
  assert.ok(!restarted.message.includes('探针'));
});

test('旧容器预览只能 containers-only，最新哈希不符或 purge 均在删除前拒绝', async () => {
  const { docker, store } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  reset([
    makeItem('legacy-jellyfin', 'qnap-jellyfin'),
    makeItem('decoy', 'qnap-jellyfin-old'),
  ]);
  mounts['legacy-jellyfin'] = [
    { Type: 'bind', Source: '/srv/media/movies' },
    { Type: 'bind', Source: '/var/run/docker.sock' },
  ];
  // 同名残留清单不能把 NAS 旧容器升级成可 purge 的 EDock 资源。
  store.saveAppResources({
    version: 1,
    appId: app.id,
    dataRoot: '/srv/docker',
    ownedDataRoots: ['/srv/docker/edock-jellyfin'],
    preservedPaths: [],
    containers: ['edock-jellyfin'],
    networks: ['stale-network'],
    createdAt: new Date(0).toISOString(),
  });

  const preview = await docker.getUninstallPreview(app);
  assert.deepEqual(preview.containers, ['qnap-jellyfin']);
  assert.equal(preview.canPurge, false);
  assert.deepEqual(preview.ownedDataRoots, []);
  assert.deepEqual(preview.networks, []);
  assert.deepEqual(preview.preservedPaths, ['/srv/media/movies']);

  await assert.rejects(docker.uninstallApp(app, 'containers', '0'.repeat(64)), errorCode('UNINSTALL_PREVIEW_STALE'));
  await assert.rejects(docker.uninstallApp(app, 'purge', preview.hash), errorCode('RESOURCE_OWNERSHIP_UNKNOWN'));
  assert.deepEqual(events, []);

  const result = await docker.uninstallApp(app, 'containers', preview.hash);
  assert.deepEqual(events, ['remove:legacy-jellyfin']);
  assert.equal(cleanupOptions.length, 0);
  assert.ok(store.getAppResources(app.id));
  assert.match(result.message, /数据目录、网络和密钥已保留/);
});

test('不完整 EDock 多容器禁止部分启停，但只清理精确匹配的残留容器', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'wordpress-stack')!;
  const db = makeItem('stack-db', 'edock-wordpress-stack-db', {
    'edock.stack': app.id,
    'edock.app': `${app.id}-db`,
  });
  const oldComposeWeb = makeItem('old-compose-web', 'edock-wordpress-stack-web-1', {
    'com.docker.compose.project': 'edock-wordpress-stack',
  });
  reset([db, oldComposeWeb]);

  assert.throws(() => docker.selectAppContainers(app, items), errorCode('INCOMPLETE_STACK'));
  const preview = await docker.getUninstallPreview(app);
  assert.deepEqual(preview.containers, ['edock-wordpress-stack-db']);
  await docker.uninstallApp(app, 'containers', preview.hash);
  assert.deepEqual(events, ['remove:stack-db']);
});

test('完整 EDock 多容器停止和删除均按依赖逆序执行', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'wordpress-stack')!;
  const db = makeItem('stack-db', 'edock-wordpress-stack-db', {
    'edock.stack': app.id,
    'edock.app': `${app.id}-db`,
  });
  const web = makeItem('stack-web', 'edock-wordpress-stack-web', {
    'edock.stack': app.id,
    'edock.app': `${app.id}-web`,
  });
  reset([db, web]);

  await docker.operateApp(app, 'stop');
  assert.deepEqual(events, ['stop:stack-web', 'stop:stack-db']);
  const preview = await docker.getUninstallPreview(app);
  await docker.uninstallApp(app, 'containers', preview.hash);
  assert.deepEqual(events, [
    'stop:stack-web', 'stop:stack-db',
    'remove:stack-web', 'remove:stack-db',
  ]);
});

test('EDock purge 使用最新预览和资源快照，只清理 ownedDataRoots 与已登记网络', async () => {
  const { docker, store } = await modules();
  const base = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  const app: AppTemplate = { ...base, id: 'purge-demo', aliases: [], probe: undefined };
  const managed = makeItem('managed-purge', 'edock-purge-demo', {
    'edock.managed': 'true',
    'edock.app': app.id,
  });
  reset([managed]);
  mounts['managed-purge'] = [
    { Type: 'bind', Source: '/srv/docker/edock-purge-demo/config' },
    { Type: 'bind', Source: '/srv/media/movies' },
  ];
  const record: AppResourceRecord = {
    version: 1,
    appId: app.id,
    dataRoot: '/srv/docker',
    ownedDataRoots: ['/srv/docker/edock-purge-demo'],
    preservedPaths: ['/srv/media/movies'],
    containers: ['edock-purge-demo'],
    networks: ['edock-purge-demo-net'],
    createdAt: new Date(0).toISOString(),
  };
  store.saveAppResources(record);
  store.saveAppSecret(app.id, 'test-secret');

  const stalePreview = await docker.getUninstallPreview(app);
  store.saveAppResources({ ...record, ownedDataRoots: [] });
  await assert.rejects(docker.uninstallApp(app, 'purge', stalePreview.hash), errorCode('UNINSTALL_PREVIEW_STALE'));
  assert.deepEqual(events, []);
  store.saveAppResources(record);

  const preview = await docker.getUninstallPreview(app);
  assert.equal(preview.canPurge, true);
  assert.deepEqual(preview.ownedDataRoots, ['/srv/docker/edock-purge-demo']);
  assert.deepEqual(preview.preservedPaths, ['/srv/media/movies']);
  const result = await docker.uninstallApp(app, 'purge', preview.hash);

  assert.deepEqual(events, [
    'remove:managed-purge',
    'network-remove:edock-purge-demo-net',
    'helper:create', 'helper:start', 'helper:remove',
  ]);
  assert.equal(cleanupOptions.length, 1);
  assert.deepEqual(cleanupOptions[0].Cmd, ['rm', '-rf', '/edock-root/edock-purge-demo']);
  assert.deepEqual(cleanupOptions[0].HostConfig?.Binds, ['/srv/docker:/edock-root:rw']);
  assert.ok(!JSON.stringify(cleanupOptions).includes('/srv/media/movies'));
  assert.equal(store.getAppResources(app.id), undefined);
  assert.equal(store.getAppSecret(app.id), undefined);
  assert.match(result.message, /外部目录已保留/);
});

function erpnextItems(configuratorExitCode = 0): MockItem[] {
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  return app.stack!.services.map((service) => {
    const exitCode = service.id === 'configurator' ? configuratorExitCode : 0;
    return {
      ...makeItem(
        `erpnext-${service.id}`,
        `edock-erpnext-${service.id}`,
        {},
        service.id === 'frontend' ? [{ PrivatePort: 8080, PublicPort: 24380, Type: 'tcp' }] : [],
      ),
      State: service.oneShot ? 'exited' : 'running',
      Status: service.oneShot ? `Exited (${exitCode}) 1 second ago` : 'Up 1 hour',
    };
  });
}

function managedPersistentStackItems(app: AppTemplate): MockItem[] {
  return app.stack!.services.filter((service) => !service.oneShot).map((service) => makeItem(
    `${app.id}-${service.id}`,
    `edock-${app.id}-${service.id}`,
    { 'edock.managed': 'true', 'edock.stack': app.id, 'edock.app': `${app.id}-${service.id}` },
  ));
}

function stackResourceRecord(
  app: AppTemplate,
  stackStatus?: 'installing' | 'complete',
  completed = false,
): AppResourceRecord {
  return {
    version: 1,
    appId: app.id,
    dataRoot: '/srv/docker',
    ownedDataRoots: [],
    preservedPaths: [],
    containers: app.stack!.services.map((service) => `edock-${app.id}-${service.id}`),
    networks: [],
    createdAt: new Date(0).toISOString(),
    ...(stackStatus ? { stackStatus } : {}),
    ...(completed ? {
      oneShotCompletions: Object.fromEntries(app.stack!.services.filter((service) => service.oneShot)
        .map((service) => [service.id, { exitCode: 0 as const, finishedAt: new Date(0).toISOString() }])),
    } : {}),
  };
}

test('ERPNext 已有项目重启会等待一次性任务退出码 0，并在目录中标记已完成', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  reset(erpnextItems());

  const result = await docker.operateApp(app, 'restart', 'nas.local');
  assert.ok(events.includes('start:erpnext-configurator'));
  assert.ok(events.includes('start:erpnext-create-site'));
  assert.ok(!events.includes('restart:erpnext-configurator'));
  assert.ok(!events.includes('restart:erpnext-create-site'));
  assert.ok(events.includes('restart:erpnext-backend'));
  assert.match(result.message, /一次性初始化任务退出码均为 0/);
  assert.equal(result.openUrl, 'http://nas.local:24380');

  const catalog = await docker.getCatalog('nas.local');
  const listed = catalog.find((item) => item.id === 'erpnext')!;
  assert.equal(listed.status, 'running');
  assert.equal(listed.installed, true);
  const configurator = listed.stackServices?.find((item) => item.id === 'configurator');
  const createSite = listed.stackServices?.find((item) => item.id === 'create-site');
  assert.equal(configurator?.exitCode, 0);
  assert.equal(createSite?.exitCode, 0);
  assert.equal(configurator?.oneShotStatus, 'succeeded');
  assert.equal(createSite?.oneShotStatus, 'succeeded');
});

test('ERPNext 一次性任务非零退出会中止后续建站，目录不会误报健康', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  reset(erpnextItems(1));

  await assert.rejects(docker.operateApp(app, 'restart'), errorCode('ONE_SHOT_FAILED'));
  assert.ok(events.includes('start:erpnext-configurator'));
  assert.ok(!events.includes('start:erpnext-create-site'));
  assert.ok(!events.includes('restart:erpnext-backend'));

  const catalog = await docker.getCatalog();
  const listed = catalog.find((item) => item.id === 'erpnext')!;
  assert.equal(listed.status, 'exited');
  assert.equal(listed.installed, true);
  assert.equal(listed.stackServices?.find((item) => item.id === 'configurator')?.exitCode, 1);
  assert.equal(listed.stackServices?.find((item) => item.id === 'configurator')?.oneShotStatus, 'failed');
});

test('ERPNext 与 Dify 的一次性容器回收后只凭持久化成功记录显示已完成', async () => {
  const { docker, store } = await modules();
  for (const id of ['erpnext', 'dify']) {
    const app = APP_CATALOG.find((item) => item.id === id)!;
    reset(managedPersistentStackItems(app));
    store.saveAppResources(stackResourceRecord(app, 'complete', true));
    try {
      const listed = (await docker.getCatalog()).find((item) => item.id === id)!;
      assert.equal(listed.installed, true, id);
      assert.equal(listed.managed, true, id);
      assert.equal(listed.status, 'running', id);
      assert.equal(listed.stackWarning, undefined, id);
      for (const service of app.stack!.services.filter((item) => item.oneShot)) {
        const status = listed.stackServices?.find((item) => item.id === service.id);
        assert.equal(status?.installed, false);
        assert.equal(status?.oneShotStatus, 'recycled');
      }
      assert.equal(docker.selectAppContainers(app, items).length, managedPersistentStackItems(app).length);
      const preview = await docker.getUninstallPreview(app);
      assert.ok(!preview.warnings.some((warning) => warning.includes('项目不完整')));
      assert.ok(preview.warnings.some((warning) => warning.includes('容器已回收')));
    } finally {
      store.clearAppResources(app.id);
      reset([]);
    }
  }
});

test('旧版 ERPNext 在长期服务完整时可识别已回收任务，但绝不伪造成功记录', async () => {
  const { docker, store } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  reset(managedPersistentStackItems(app));
  store.saveAppResources(stackResourceRecord(app));
  try {
    const listed = (await docker.getCatalog()).find((item) => item.id === 'erpnext')!;
    assert.equal(listed.installed, true);
    assert.equal(listed.managed, true);
    assert.equal(listed.status, 'running');
    assert.match(listed.stackWarning ?? '', /未保存退出结果/);
    for (const serviceId of ['configurator', 'create-site']) {
      const status = listed.stackServices?.find((item) => item.id === serviceId);
      assert.equal(status?.oneShotStatus, 'unrecorded');
      assert.equal(status?.exitCode, undefined);
    }
    assert.equal(docker.selectAppContainers(app, items).length, 9);
  } finally {
    store.clearAppResources(app.id);
    reset([]);
  }
});

test('无清单或新版安装中断时，缺失的一次性任务仍属于不完整项目并阻止部分启停', async () => {
  const { docker, store } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  for (const record of [undefined, stackResourceRecord(app, 'installing')]) {
    reset(managedPersistentStackItems(app));
    if (record) store.saveAppResources(record);
    try {
      const listed = (await docker.getCatalog()).find((item) => item.id === 'erpnext')!;
      assert.equal(listed.installed, false);
      assert.equal(listed.status, 'exited');
      assert.equal(listed.stackServices?.find((item) => item.id === 'configurator')?.oneShotStatus, 'missing');
      assert.throws(() => docker.selectAppContainers(app, items), errorCode('INCOMPLETE_STACK'));
    } finally {
      store.clearAppResources(app.id);
      reset([]);
    }
  }
});

test('即使有一次性成功记录，缺少长期服务也不能聚合成已安装或可部分启停', async () => {
  const { docker, store } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  reset(managedPersistentStackItems(app).filter((item) => !item.Names.includes('/edock-erpnext-frontend')));
  store.saveAppResources(stackResourceRecord(app, 'complete', true));
  try {
    const listed = (await docker.getCatalog()).find((item) => item.id === 'erpnext')!;
    assert.equal(listed.installed, false);
    assert.equal(listed.status, 'exited');
    assert.throws(() => docker.selectAppContainers(app, items), errorCode('INCOMPLETE_STACK'));
  } finally {
    store.clearAppResources(app.id);
    reset([]);
  }
});

test('旧版 EDock 容器数据在专属根内时可安全重建资源清单', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'nginx-proxy-manager')!;
  const record = docker.reconstructResourceRecord(app, [
    { Type: 'bind', Source: '/srv/docker/edock-nginx-proxy-manager/data' },
    { Type: 'bind', Source: '/srv/docker/edock-nginx-proxy-manager/letsencrypt' },
  ], 1);
  assert.ok(record);
  assert.equal(record.appId, 'nginx-proxy-manager');
  assert.deepEqual(record.ownedDataRoots, ['/srv/docker/edock-nginx-proxy-manager']);
  assert.deepEqual(record.networks, []);
  assert.deepEqual(record.preservedPaths, []);
});

test('容器含根外挂载时拒绝重建，退回仅移除容器', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'open-webui')!;
  const record = docker.reconstructResourceRecord(app, [
    { Type: 'bind', Source: '/srv/docker/edock-open-webui/data' },
    { Type: 'bind', Source: '/srv/media/shared' },
  ], 1);
  assert.equal(record, undefined);
});

test('容器没有专属根挂载时拒绝重建', async () => {
  const { docker } = await modules();
  const app = APP_CATALOG.find((item) => item.id === 'open-webui')!;
  assert.equal(docker.reconstructResourceRecord(app, [], 1), undefined);
  assert.equal(docker.reconstructResourceRecord(app, [
    { Type: 'bind', Source: '/srv/docker/edock-open-webui/data' },
  ], 0), undefined);
});

test('多容器在镜像拉取失败前已登记全部服务目录，验证清理不会丢失归属', async () => {
  const { docker, store } = await modules();
  const base = APP_CATALOG.find((item) => item.id === 'mealie')!;
  const app: AppTemplate = { ...base, id: 'pull-plan-demo', aliases: [] };
  reset([]);
  missingImageMarker = 'mealie-recipes/mealie:';
  try {
    await assert.rejects(
      docker.installApp(app, undefined, { validation: true }),
      errorCode('PULL_FAILED'),
    );
    const record = store.getAppResources(app.id);
    assert.ok(record, '目录准备和镜像拉取之前必须写入资源清单');
    assert.deepEqual(record.ownedDataRoots.sort(), [
      '/srv/docker/edock-pull-plan-demo-db',
      '/srv/docker/edock-pull-plan-demo-web',
    ]);
    assert.ok(events.some((event) => event.startsWith('pull:') && event.includes('mealie-recipes/mealie:')));
  } finally {
    store.clearAppResources(app.id);
    reset([]);
  }
});

test('QNAP 未连接端点的 500 响应不阻断空验证网络回收，其它 500 不被吞掉', async () => {
  const { docker } = await modules();
  const validationId = 'validate-f02621004698';
  const networkName = `edock-${validationId}`;
  reset([makeItem('validation-stack-service', `edock-${validationId}-open-notebook`, {
    'edock.app': `${validationId}-open-notebook`,
    'edock.stack': validationId,
  })]);
  networkItems = [{ Id: 'stale-validation-network', Name: networkName }];
  networkDisconnectError = Object.assign(new Error(
    `(HTTP code 500) server error - container edb5478a1590 is not connected to network ${networkName}`,
  ), { statusCode: 500 });

  await docker.cleanupOrphanedValidations();
  assert.deepEqual(events, [
    'remove:validation-stack-service',
    `network-disconnect:${networkName}`,
    `network-remove:${networkName}`,
    'helper:create', 'helper:start', 'helper:remove',
  ]);

  reset([]);
  networkItems = [{ Id: 'stale-validation-network', Name: networkName }];
  networkDisconnectError = Object.assign(new Error('(HTTP code 500) server error - daemon unavailable'), { statusCode: 500 });
  await docker.cleanupOrphanedValidations();
  assert.deepEqual(events, [`network-disconnect:${networkName}`]);
});

test('无容器和网络时仍按验证清单回收服务目录，并清除清单与密钥', async () => {
  const { docker, store } = await modules();
  const validationId = 'validate-06aaa70cc407';
  const dataRoot = '/srv/docker';
  const ownedDataRoots = [
    `${dataRoot}/edock-${validationId}-open-notebook`,
    `${dataRoot}/edock-${validationId}-surrealdb`,
  ];
  reset([]);
  store.saveAppResources({
    version: 1,
    appId: validationId,
    dataRoot,
    ownedDataRoots,
    preservedPaths: [],
    containers: [`edock-${validationId}-open-notebook`, `edock-${validationId}-surrealdb`],
    networks: [],
    createdAt: new Date(0).toISOString(),
  });
  store.saveAppSecret(validationId, 'validation-secret');
  store.saveAppSecretStore(validationId, { DB_PASSWORD: 'validation-secret' });

  await docker.cleanupOrphanedValidations();
  assert.deepEqual(events, [
    'helper:create', 'helper:start', 'helper:remove',
    'helper:create', 'helper:start', 'helper:remove',
  ]);
  assert.deepEqual(cleanupOptions.map((options) => options.Cmd), [
    ['rm', '-rf', `/edock-root/edock-${validationId}-open-notebook`],
    ['rm', '-rf', `/edock-root/edock-${validationId}-surrealdb`],
  ]);
  assert.equal(store.getAppResources(validationId), undefined);
  assert.equal(store.getAppSecret(validationId), undefined);
  assert.deepEqual(store.getAppSecretStore(validationId), {});
});

function customTemplate(id: string): AppTemplate {
  const base = APP_CATALOG.find((item) => item.id === 'jellyfin')!;
  return {
    ...base,
    id,
    name: `自定义删除测试 ${id}`,
    category: '自定义',
    custom: true,
    source: 'custom',
    stack: undefined,
    aliases: [],
    probe: undefined,
    hasSecret: false,
  };
}

test('自定义删除拒绝内置 ID 和不存在的模板', async () => {
  const { docker } = await modules();
  reset([]);
  await assert.rejects(docker.deleteCustomAppSafely('jellyfin'), errorCode('BUILTIN_APP_DELETE_FORBIDDEN'));
  await assert.rejects(docker.deleteCustomAppSafely('custom-not-found'), errorCode('NOT_FOUND'));
});

test('自定义删除发现精确匹配容器时失败关闭，模板仍保留', async () => {
  const { docker, store } = await modules();
  const app = customTemplate('custom-delete-installed');
  store.saveCustomApp(app);
  reset([makeItem('custom-installed', 'edock-custom-delete-installed', { 'edock.app': app.id })]);
  try {
    await assert.rejects(docker.deleteCustomAppSafely(app.id), errorCode('CUSTOM_APP_INSTALLED'));
    assert.ok(store.getCustomApps().some((item) => item.id === app.id));
  } finally {
    store.removeCustomApp(app.id);
    reset([]);
  }
});

test('自定义删除在资源清单或独立密钥残留时均拒绝，清空后可正常删除', async () => {
  const { docker, store } = await modules();
  const app = customTemplate('custom-delete-resources');
  store.saveCustomApp(app);
  reset([]);
  try {
    store.saveAppResources({
      version: 1,
      appId: app.id,
      dataRoot: '/srv/docker',
      ownedDataRoots: [],
      preservedPaths: [],
      containers: [],
      networks: [],
      createdAt: new Date(0).toISOString(),
    });
    await assert.rejects(docker.deleteCustomAppSafely(app.id), errorCode('CUSTOM_APP_RESOURCES_REMAIN'));

    store.clearAppResources(app.id);
    store.saveAppSecretStore(app.id, { TOKEN: 'secret-only-remnant' });
    await assert.rejects(docker.deleteCustomAppSafely(app.id), errorCode('CUSTOM_APP_RESOURCES_REMAIN'));
    assert.ok(store.getCustomApps().some((item) => item.id === app.id));

    store.clearAppSecrets(app.id);
    await docker.deleteCustomAppSafely(app.id);
    assert.ok(!store.getCustomApps().some((item) => item.id === app.id));
  } finally {
    store.clearAppResources(app.id);
    store.clearAppSecrets(app.id);
    store.removeCustomApp(app.id);
    reset([]);
  }
});

test('自定义删除阻止已有运行任务，并堵住 Docker 查询期间新任务的竞态', async () => {
  const { docker, store, jobs } = await modules();
  const first = customTemplate('custom-delete-busy');
  store.saveCustomApp(first);
  reset([]);
  const existing = jobs.createJob(first.id, first.name, [{ key: 'install', label: '安装' }]);
  try {
    await assert.rejects(docker.deleteCustomAppSafely(first.id), errorCode('CUSTOM_APP_BUSY'));
  } finally {
    jobs.finishJob(existing.id, 'error', undefined, '测试结束');
    jobs.deleteJob(existing.id);
    store.removeCustomApp(first.id);
  }

  const raced = customTemplate('custom-delete-race');
  store.saveCustomApp(raced);
  let racedJobId = '';
  onListContainers = () => {
    racedJobId = jobs.createJob(raced.id, raced.name, [{ key: 'install', label: '安装' }]).id;
  };
  try {
    // 第一次任务检查通过，Docker 查询期间才创建任务；删除前第二次检查必须拦住。
    await assert.rejects(docker.deleteCustomAppSafely(raced.id), errorCode('CUSTOM_APP_BUSY'));
    assert.ok(store.getCustomApps().some((item) => item.id === raced.id));
  } finally {
    if (racedJobId) {
      jobs.finishJob(racedJobId, 'error', undefined, '测试结束');
      jobs.deleteJob(racedJobId);
    }
    store.removeCustomApp(raced.id);
    reset([]);
  }
});

test('自定义删除遇到 Docker 查询失败时不把未知状态当成未安装', async () => {
  const { docker, store } = await modules();
  const app = customTemplate('custom-delete-docker-error');
  store.saveCustomApp(app);
  reset([]);
  listContainersError = new Error('daemon unavailable for deletion test');
  try {
    await assert.rejects(docker.deleteCustomAppSafely(app.id), /daemon unavailable for deletion test/);
    assert.ok(store.getCustomApps().some((item) => item.id === app.id));
  } finally {
    store.removeCustomApp(app.id);
    reset([]);
  }
});
