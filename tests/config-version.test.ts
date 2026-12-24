import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(__dirname, '..');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string;

function loadConfigVersion(edockVersion?: string, hideEdockPackageJson = false): string {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edock-ver-test-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      EDOCK_PASSWORD: 'edock-test-password-123',
      EDOCK_SESSION_SECRET: 'edock-test-session-secret-123',
      EDOCK_DATA_DIR: dataDir,
      EDOCK_HOST_DATA_ROOT: '/srv/docker',
    };
    delete env.EDOCK_VERSION;
    if (edockVersion !== undefined) env.EDOCK_VERSION = edockVersion;

    const patchFs = hideEdockPackageJson
      ? `
import fs from 'node:fs';
const origRead = fs.readFileSync.bind(fs);
fs.readFileSync = function(p, ...rest) {
  const out = origRead(p, ...rest);
  if (String(p).endsWith('package.json')) {
    try {
      const pkg = JSON.parse(typeof out === 'string' ? out : out.toString('utf8'));
      if (pkg && pkg.name === 'edock') {
        const replaced = JSON.stringify({ ...pkg, name: 'edock-hidden-for-test' });
        return typeof out === 'string' ? replaced : Buffer.from(replaced);
      }
    } catch (_) {}
  }
  return out;
};
`
      : '';

    const script = `${patchFs}
import('./server/config.ts').then((m) => {
  process.stdout.write(JSON.stringify({ version: m.config.version }));
}).catch((err) => { console.error(err); process.exit(1); });
`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(r.status, 0, `subprocess failed: ${r.stderr}`);
    return JSON.parse(r.stdout.trim()).version as string;
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('未设置 EDOCK_VERSION 时从镜像内 package.json 读取版本', () => {
  assert.equal(loadConfigVersion(undefined), pkgVersion);
});

test('显式 EDOCK_VERSION 优先（内部 -rN 热修不受影响）', () => {
  assert.equal(loadConfigVersion('1.6.0-r139'), '1.6.0-r139');
  assert.equal(loadConfigVersion('  2.0.0  '), '2.0.0');
});

test('EDOCK_VERSION 为空串或纯空格时回退到 package.json 版本', () => {
  assert.equal(loadConfigVersion(''), pkgVersion);
  assert.equal(loadConfigVersion('   '), pkgVersion);
});

test('EDOCK_VERSION 与 package.json 均不可用时兜底 1.6.0', () => {
  assert.equal(loadConfigVersion(undefined, true), '1.6.0');
  assert.equal(loadConfigVersion('', true), '1.6.0');
});
