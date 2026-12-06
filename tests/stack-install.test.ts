import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Docker from 'dockerode';
import { APP_CATALOG } from '../shared/catalog';
import type { AppTemplate } from '../shared/types';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edock-stack-install-'));
process.env.EDOCK_DATA_DIR = dataDir;
process.env.EDOCK_PASSWORD = 'stack-install-password';
process.env.EDOCK_SESSION_SECRET = 'stack-install-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';
process.env.EDOCK_DOCKER_SOCKET = path.join(dataDir, 'no-real-docker.sock');
process.env.HOSTNAME = '';

let events: string[] = [];
let failCreateName = '';
let oneShotExitCodes: Record<string, number> = {};

function reset(): void {
  events = [];
  failCreateName = '';
  oneShotExitCodes = {};
}

// 本文件只验证安装编排与资源记录落盘，所有 Docker 调用均在进程内替换。
Docker.prototype.listContainers = (async () => []) as typeof Docker.prototype.listContainers;
Docker.prototype.getContainer = ((id: string) => ({
  inspect: async () => ({ Id: id }),
}) as unknown as Docker.Container) as typeof Docker.prototype.getContainer;
Docker.prototype.getImage = ((name: string) => ({
  inspect: async () => ({ Id: `image:${name}` }),
}) as unknown as Docker.Image) as typeof Docker.prototype.getImage;
Docker.prototype.getNetwork = ((name: string) => ({
  inspect: async () => { throw new Error(`测试网络尚未创建：${name}`); },
}) as unknown as Docker.Network) as typeof Docker.prototype.getNetwork;
Docker.prototype.createNetwork = (async (options: Docker.NetworkCreateOptions) => {
  events.push(`network:${options.Name}`);
  return { id: `network:${options.Name}` };
}) as typeof Docker.prototype.createNetwork;
Docker.prototype.createContainer = (async (options: Docker.ContainerCreateOptions) => {
  const name = String(options.name ?? '');
  events.push(`create:${name}`);
  if (name === failCreateName) throw new Error(`计划中的创建失败：${name}`);
  const oneShot = options.HostConfig?.RestartPolicy?.Name === 'no';
  return {
    start: async () => { events.push(`start:${name}`); },
    inspect: async () => ({
      Id: `container:${name}`,
      State: oneShot
        ? { Status: 'exited', Running: false, ExitCode: oneShotExitCodes[name] ?? 0 }
        : { Status: 'running', Running: true, ExitCode: 0 },
    }),
    remove: async () => { events.push(`remove:${name}`); },
    logs: async () => Buffer.from(`logs:${name}`),
  } as unknown as Docker.Container;
}) as typeof Docker.prototype.createContainer;

async function modules() {
  const [docker, store] = await Promise.all([
    import('../server/docker'),
    import('../server/store'),
  ]);
  return { docker, store };
}

function stackApp(id: string): AppTemplate {
  const base = APP_CATALOG.find((item) => item.id === 'mealie')!;
  const service = (serviceId: string, oneShot = false) => ({
    id: serviceId,
    name: serviceId,
    image: `test/${serviceId}`,
    tag: 'latest',
    env: {},
    ports: [],
    volumes: [],
    probe: undefined,
    ...(oneShot ? { oneShot: true } : {}),
  });
  return {
    ...base,
    id,
    aliases: [],
    ports: [],
    volumes: [],
    probe: undefined,
    stack: {
      network: `edock-${id}`,
      webService: 'web',
      services: [service('init-a', true), service('init-b', true), service('web')],
    },
  };
}

test('新安装真实等待每个一次性任务退出码 0，并在整栈完成后持久化全部完成证据', async () => {
  const { docker, store } = await modules();
  const app = stackApp('stack-install-success');
  reset();
  try {
    const result = await docker.installApp(app);
    assert.equal(result.status, 'running');
    const record = store.getAppResources(app.id);
    assert.equal(record?.stackStatus, 'complete');
    assert.deepEqual(Object.keys(record?.oneShotCompletions ?? {}).sort(), ['init-a', 'init-b']);
    for (const serviceId of ['init-a', 'init-b']) {
      assert.equal(record?.oneShotCompletions?.[serviceId]?.exitCode, 0);
      assert.ok(!Number.isNaN(Date.parse(record?.oneShotCompletions?.[serviceId]?.finishedAt ?? '')));
    }
    assert.ok(events.indexOf('start:edock-stack-install-success-init-a') < events.indexOf('create:edock-stack-install-success-init-b'));
    assert.ok(events.indexOf('start:edock-stack-install-success-init-b') < events.indexOf('create:edock-stack-install-success-web'));
  } finally {
    store.clearAppResources(app.id);
    reset();
  }
});

test('后续服务创建失败时仍保留此前真实成功的一次性任务记录，但整栈保持 installing', async () => {
  const { docker, store } = await modules();
  const app = stackApp('stack-install-interrupted');
  reset();
  failCreateName = 'edock-stack-install-interrupted-web';
  try {
    await assert.rejects(docker.installApp(app), /计划中的创建失败/);
    const record = store.getAppResources(app.id);
    assert.equal(record?.stackStatus, 'installing');
    assert.deepEqual(Object.keys(record?.oneShotCompletions ?? {}).sort(), ['init-a', 'init-b']);
    assert.equal(record?.oneShotCompletions?.web, undefined);
  } finally {
    store.clearAppResources(app.id);
    reset();
  }
});

test('新安装的一次性任务非零退出时立即中止，不写成功证据也不启动后续服务', async () => {
  const { docker, store } = await modules();
  const app = stackApp('stack-install-one-shot-failed');
  reset();
  oneShotExitCodes['edock-stack-install-one-shot-failed-init-a'] = 7;
  try {
    await assert.rejects(docker.installApp(app), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'ONE_SHOT_FAILED');
      assert.match((error as Error).message, /退出码 7/);
      return true;
    });
    assert.ok(!events.includes('create:edock-stack-install-one-shot-failed-init-b'));
    assert.ok(!events.includes('create:edock-stack-install-one-shot-failed-web'));
    const record = store.getAppResources(app.id);
    assert.equal(record?.stackStatus, 'installing');
    assert.deepEqual(record?.oneShotCompletions ?? {}, {});
  } finally {
    store.clearAppResources(app.id);
    reset();
  }
});
