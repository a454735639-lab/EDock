import assert from 'node:assert/strict';
import test from 'node:test';
import { buildComposeInventory } from '../server/compose-import';

test('粘贴 Compose 可提取服务端口挂载与环境变量键', () => {
  const inventory = buildComposeInventory(`
services:
  app:
    image: example/app:1
    ports:
      - "3010:80"
    volumes:
      - ./data:/data:rw
    environment:
      TZ: Asia/Shanghai
      SECRET_KEY: secret
    depends_on:
      - db
  db:
    image: postgres:16
    privileged: true
`);
  assert.equal(inventory.services.length, 2);
  assert.deepEqual(inventory.services[0].ports, ['3010:80/tcp']);
  assert.deepEqual(inventory.services[0].volumes, ['./data:/data:rw']);
  assert.deepEqual(inventory.services[0].envKeys, ['TZ', 'SECRET_KEY']);
  assert.deepEqual(inventory.services[0].dependsOn, ['db']);
  assert.ok(inventory.warnings.some((item) => item.includes('整体导入')));
  assert.ok(inventory.warnings.some((item) => item.includes('privileged')));
});

test('粘贴 Compose 提取 cap_add（规范化大小写、去重、忽略非法值）', () => {
  const inventory = buildComposeInventory(`
services:
  app:
    image: madrays/trackferry:latest
    network_mode: host
    cap_add:
      - CHOWN
      - dac_override
      - SETUID
      - CHOWN
      - 123BAD
`);
  assert.deepEqual(inventory.services[0].caps, ['CHOWN', 'DAC_OVERRIDE', 'SETUID']);
});

test('无 cap_add 时 caps 为空数组', () => {
  const inventory = buildComposeInventory('services:\n  app:\n    image: example/app');
  assert.deepEqual(inventory.services[0].caps, []);
});

test('粘贴 Compose 拒绝空服务和危险 YAML', () => {
  assert.throws(() => buildComposeInventory('services: {}'), /services 不能为空/);
  assert.throws(() => buildComposeInventory('services:\n  app:\n    image: example/app\n    image: example/other'), /unique|duplicate|重复/i);
});
