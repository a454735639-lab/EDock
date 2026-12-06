import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  hasTraversal,
  isAbsoluteHostPath,
  isDangerousHostPath,
  isPathInside,
  normalizeHostPath,
  normalizeRelativePath,
} from '../server/hostpath';

test('宿主机路径规范化支持 Linux 与 Windows 写法', () => {
  assert.equal(normalizeHostPath('/share//Container/./edock/'), '/share/Container/edock');
  assert.equal(normalizeHostPath('C:\\Docker\\edock'), 'C:/Docker/edock');
  assert.equal(isAbsoluteHostPath('/volume1/docker'), true);
  assert.equal(isAbsoluteHostPath('C:/Docker'), true);
  assert.equal(isAbsoluteHostPath('data/config'), false);
  assert.equal(hasTraversal('/srv/../etc'), true);
});

test('路径包含关系不误判相邻目录', () => {
  assert.equal(isPathInside('/share/Container/edock-litedock/data', '/share/Container'), true);
  assert.equal(isPathInside('/share/Container2/data', '/share/Container'), false);
  assert.equal(isPathInside('C:/Docker/edock/config', 'C:/docker'), true);
  assert.equal(isPathInside('C:/Docker', 'C:/docker'), true);
  assert.equal(isPathInside('/share/Container', '/share/Container'), true);
});

test('禁止把系统目录当作可写数据目录', () => {
  assert.equal(isDangerousHostPath('/'), true);
  assert.equal(isDangerousHostPath('/etc'), true);
  assert.equal(isDangerousHostPath('/usr/local'), true);
  assert.equal(isDangerousHostPath('C:/Windows'), true);
  assert.equal(isDangerousHostPath('/share/Container'), false);
});

test('相对目录拒绝绝对路径与回溯', () => {
  assert.equal(normalizeRelativePath('data/config'), 'data/config');
  assert.equal(normalizeRelativePath('/etc'), '');
  assert.equal(normalizeRelativePath('../etc'), '');
  assert.equal(normalizeRelativePath('C:\\data'), '');
});

test('默认数据目录决定相对挂载的宿主机路径', async () => {
  process.env.EDOCK_DATA_DIR = path.join(os.tmpdir(), 'edock-path-test');
  process.env.EDOCK_PASSWORD = 'path-test-password';
  process.env.EDOCK_SESSION_SECRET = 'path-test-session-secret';
  process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';
  process.env.EDOCK_ALLOWED_HOST_PATHS = '/srv/docker,/srv/media';
  const paths = await import('../server/paths');

  assert.equal(paths.getDataRoot(), '/srv/docker');
  assert.equal(
    paths.validateDataRoot('/srv/other'),
    '/srv/other',
  );
  assert.throws(() => paths.validateDataRoot('/etc'), /系统根目录/);
  assert.equal(
    paths.resolveVolumePath(
      { id: 'litedock', name: 'LiteDock' } as never,
      { path: 'config', mount: '/config' },
    ),
    '/srv/docker/edock-litedock/config',
  );
  assert.equal(
    paths.resolveVolumePath(
      { id: 'jellyfin', name: 'Jellyfin' } as never,
      { path: 'media', mount: '/media' },
      '/srv/media/movies',
    ),
    '/srv/media/movies',
  );
  assert.throws(
    () => paths.resolveVolumePath(
      { id: 'jellyfin', name: 'Jellyfin' } as never,
      { path: 'media', mount: '/media' },
      '/etc',
    ),
    /允许范围|不合法/,
  );
});
