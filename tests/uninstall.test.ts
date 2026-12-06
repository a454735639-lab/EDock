import assert from 'node:assert/strict';
import test from 'node:test';
import { uninstallPreviewHash } from '../server/uninstall';

const base = {
  appId: 'demo',
  appName: 'Demo',
  generatedAt: new Date(0).toISOString(),
  canPurge: true,
  hasOwnedData: true,
  containers: ['edock-demo'],
  networks: ['edock-demo'],
  ownedDataRoots: ['/srv/docker/edock-demo'],
  preservedPaths: ['/srv/media'],
  warnings: ['外部目录会保留'],
};

test('卸载预览哈希忽略生成时间，避免复查时必然过期', () => {
  const first = uninstallPreviewHash(base);
  const second = uninstallPreviewHash({ ...base, generatedAt: new Date().toISOString() });
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
});

test('卸载预览任何实际删除范围变化都会改变哈希', () => {
  const original = uninstallPreviewHash(base);
  assert.notEqual(original, uninstallPreviewHash({ ...base, ownedDataRoots: [] }));
  assert.notEqual(original, uninstallPreviewHash({ ...base, hasOwnedData: false }));
  assert.notEqual(original, uninstallPreviewHash({ ...base, containers: ['edock-demo', 'edock-demo-db'] }));
  assert.notEqual(original, uninstallPreviewHash({ ...base, warnings: [] }));
});
