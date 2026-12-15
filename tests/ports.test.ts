import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPortsFree,
  collectUsedPorts,
  detectPortConflicts,
  isReservedPort,
  parseProcNetListeners,
  resolvePorts,
} from '../server/ports';

test('已停止容器不占用端口', () => {
  const uses = collectUsedPorts([
    { State: 'running', Names: ['/a'], Ports: [{ PublicPort: 8080, Type: 'tcp' }] },
    { State: 'exited', Names: ['/b'], Ports: [{ PublicPort: 8080, Type: 'tcp' }] },
  ]);
  assert.equal(uses.length, 1);
  assert.equal(uses[0].container, 'a');
});

test('TCP 与 UDP 同端口互不冲突', () => {
  const used = collectUsedPorts([
    { State: 'running', Names: ['/peer'], Ports: [{ PublicPort: 6882, Type: 'tcp' }, { PublicPort: 6882, Type: 'udp' }] },
  ]);
  // 同应用内 TCP/UDP 共用 6882 是合法模板
  assert.doesNotThrow(() => assertPortsFree(
    [{ host: 6882, container: 6881, protocol: 'tcp' }, { host: 6882, container: 6881, protocol: 'udp' }],
    [6882, 6882],
    [],
  ));
  // 对端仅 TCP 占用 6882 时，本应用 TCP 冲突、UDP 可用
  const tcpOnly = collectUsedPorts([{ State: 'running', Names: ['/peer'], Ports: [{ PublicPort: 6882, Type: 'tcp' }] }]);
  assert.throws(() => assertPortsFree([{ host: 6882, container: 6881, protocol: 'tcp' }], [6882], tcpOnly), /peer/);
  assert.doesNotThrow(() => assertPortsFree([{ host: 6882, container: 6881, protocol: 'udp' }], [6882], tcpOnly));
});

test('真实端口冲突时给出占用容器名', () => {
  const used = collectUsedPorts([{ State: 'running', Names: ['/qnap-adguard'], Ports: [{ PublicPort: 3000, Type: 'tcp' }] }]);
  assert.throws(
    () => assertPortsFree([{ host: 3000, container: 3000 }], [3000], used),
    /qnap-adguard/,
  );
  assert.doesNotThrow(() => assertPortsFree([{ host: 3000, container: 3000 }], [3000], []));
});

test('Compose 校验阶段端口提醒只读返回冲突，不抛异常且与硬校验同源', () => {
  const used = [
    { port: 3000, protocol: 'tcp' as const, container: 'qnap-adguard', source: 'container' as const },
    { port: 80, protocol: 'tcp' as const, container: '宿主机系统服务', source: 'host' as const },
  ];
  const mappings = [{ host: 3000, container: 3000, protocol: 'tcp' as const }, { host: 8080, container: 80, protocol: 'tcp' as const }];
  const warnings = detectPortConflicts(mappings, [3000, 8080], used);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /3000/);
  assert.match(warnings[0], /qnap-adguard/);
  // 空闲端口不产生提醒；宿主机占用同样能提示
  assert.deepEqual(detectPortConflicts(mappings, [3001, 8080], used), []);
  assert.match(detectPortConflicts([{ host: 80, container: 80, protocol: 'tcp' }], [80], used)[0], /宿主机系统服务/);
  // 与硬校验一致：同一提醒场景 assertPortsFree 确实抛错
  assert.throws(() => assertPortsFree(mappings, [3000, 8080], used));
});

test('端口覆盖解析', () => {
  const mappings = [{ host: 8087, container: 8080 }, { host: 6882, container: 6881, protocol: 'tcp' as const }, { host: 6882, container: 6881, protocol: 'udp' as const }];
  assert.deepEqual(resolvePorts(mappings, {}), [8087, 6882, 6882]);
  assert.deepEqual(resolvePorts(mappings, { ports: { '0': 9090 } }), [9090, 6882, 6882]);
  assert.deepEqual(resolvePorts(mappings, { port: 9999 }), [9999, 6882, 6882]);
  assert.throws(() => resolvePorts(mappings, { ports: { '0': 70000 } }));
});

test('解析 /proc/net/tcp 只保留 LISTEN 状态端口（十六进制转十进制 + IPv4/IPv6 去重）', () => {
  // 模拟真实 /proc/net/tcp + tcp6 输出：0x1F90=8080, 0x0050=80, 0x0016=22, 0x0BB9=3001
  const text = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
    '   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1',
    '   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12346 1',
    '   2: 0100007F:2710 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 12347 1',
    '   3: 00000000:1F90 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 12348 1',
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
    '   0: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12349 1',
  ].join('\n');
  assert.deepEqual(parseProcNetListeners(text), [80, 443, 8080]);
});

test('空文本 / 无监听行解析为空列表', () => {
  assert.deepEqual(parseProcNetListeners(''), []);
  assert.deepEqual(parseProcNetListeners('  sl  local_address rem_address   st\n   0: 00000000:0050 00000000:0000 01 x'), []);
});

test('宿主机系统服务占用阻断安装，错误信息不显示容器名', () => {
  const used = [
    { port: 80, protocol: 'tcp' as const, container: '宿主机系统服务', source: 'host' as const },
    { port: 8080, protocol: 'tcp' as const, container: 'peer-app', source: 'container' as const },
  ];
  assert.throws(
    () => assertPortsFree([{ host: 80, container: 80 }], [80], used),
    /已被宿主机系统服务占用/,
  );
  assert.doesNotThrow(() => assertPortsFree([{ host: 445, container: 445 }], [445], used));
});

test('保留端口判定：1-1023 为 true', () => {
  assert.equal(isReservedPort(80), true);
  assert.equal(isReservedPort(443), true);
  assert.equal(isReservedPort(1023), true);
  assert.equal(isReservedPort(1024), false);
  assert.equal(isReservedPort(23100), false);
});
