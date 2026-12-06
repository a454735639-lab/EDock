import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { APP_CATALOG } from '../shared/catalog';
import { defaultVolumeValues, volumeEditorGroups, volumeOptionOverrides } from '../shared/volumes';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edock-volume-editor-'));
process.env.EDOCK_DATA_DIR = dataDir;
process.env.EDOCK_PASSWORD = 'volume-editor-password';
process.env.EDOCK_SESSION_SECRET = 'volume-editor-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';
process.env.EDOCK_ALLOWED_HOST_PATHS = '/srv/docker,/srv/shared';
process.env.EDOCK_DOCKER_SOCKET = path.join(dataDir, 'no-real-docker.sock');

test('100 款内置模板的每一个真实挂载都进入编辑模型，stack 不再误读顶层空 volumes', () => {
  assert.equal(APP_CATALOG.length, 100);
  for (const app of APP_CATALOG) {
    const groups = volumeEditorGroups(app);
    const expected = app.stack
      ? app.stack.services.flatMap((service) => service.volumes.map((volume) => ({ service, volume })))
      : app.volumes.map((volume) => ({ service: undefined, volume }));
    const actual = groups.flatMap((group) => group.targets);
    assert.equal(actual.length, expected.length, `${app.id} 的真实挂载数量丢失`);
    for (const target of actual) {
      assert.equal(target.optionKey, app.stack ? `${target.serviceId}:${target.volume.path}` : target.volume.path);
      assert.ok(target.volume.mount.startsWith('/'), `${app.id}/${target.serviceId} 缺少容器挂载点`);
    }
    assert.deepEqual(defaultVolumeValues(groups), Object.fromEntries(groups.map((group) => [group.key, group.path])));
  }
});

test('ERPNext 18 条服务挂载合并为 4 个真实目录，共享 sites 修改会扇出到全部 8 个服务', () => {
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  const groups = volumeEditorGroups(app);
  assert.equal(groups.flatMap((group) => group.targets).length, 18);
  assert.equal(groups.length, 4);
  const sites = groups.find((group) => group.shared === 'erpnext' && group.path === 'sites')!;
  assert.equal(sites.targets.length, 8);
  const values = { ...defaultVolumeValues(groups), [sites.key]: '/srv/shared/erpnext-sites' };
  const overrides = volumeOptionOverrides(groups, values);
  const expectedKeys = sites.targets.map((target) => `${target.serviceId}:sites`).sort();
  assert.deepEqual(Object.keys(overrides).sort(), expectedKeys);
  assert.ok(Object.values(overrides).every((value) => value === '/srv/shared/erpnext-sites'));
  assert.equal(overrides['db:db'], undefined, '未修改的数据库目录不能产生覆盖');
  assert.equal(overrides['backend:logs'], undefined, 'sites 修改不能误改 logs');
});

test('Joplin 与 Umami 的服务级路径不再显示为无需持久化', () => {
  for (const id of ['joplin', 'umami']) {
    const app = APP_CATALOG.find((item) => item.id === id)!;
    assert.equal(app.volumes.length, 0);
    const groups = volumeEditorGroups(app);
    assert.equal(groups.length, 1, id);
    assert.equal(groups[0].targets.length, 1, id);
    assert.ok(groups[0].targets[0].optionKey.startsWith(`${groups[0].targets[0].serviceId}:`));
  }
});

test('共享目录修改经 Compose 生成和安全解析后仍保持全部服务级语义', async () => {
  const [{ generateCompose }, { parseComposeInstall }] = await Promise.all([
    import('../server/docker'),
    import('../server/compose'),
  ]);
  const app = APP_CATALOG.find((item) => item.id === 'erpnext')!;
  const groups = volumeEditorGroups(app);
  const sites = groups.find((group) => group.path === 'sites' && group.shared === 'erpnext')!;
  const volumes = volumeOptionOverrides(groups, {
    ...defaultVolumeValues(groups),
    [sites.key]: '/srv/shared/erpnext-sites',
  });
  const yaml = generateCompose(app, { volumes });
  const binding = '/srv/shared/erpnext-sites:/home/frappe/frappe-bench/sites:rw';
  assert.equal(yaml.split(binding).length - 1, 8);
  const parsed = parseComposeInstall(app, yaml);
  for (const target of sites.targets) {
    assert.equal(parsed.volumes?.[target.optionKey], '/srv/shared/erpnext-sites');
  }
});
