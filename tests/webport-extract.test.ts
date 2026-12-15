import assert from 'node:assert/strict';
import test from 'node:test';
import { extractWebPortCandidates } from '../server/research';

test('从 http(s) URL 提取 Web 端口（原有行为不破坏）', () => {
  const ports = extractWebPortCandidates([
    '访问地址 http://192.0.2.1:18561 打开面板',
    '文档见 https://nas.example.com:8443/#/login',
  ].join('\n'));
  assert.deepEqual(ports, [18561, 8443]);
});

test('排除环回/内部地址端口', () => {
  const ports = extractWebPortCandidates([
    'http://127.0.0.1:9000',
    'http://localhost:3001',
    'http://host.docker.internal:5000',
  ].join('\n'));
  assert.deepEqual(ports, []);
});

test('从 host 网络 compose 的裸端口 env 提取（trackferry 根因）', () => {
  const compose = `services:
  trackferry:
    image: madrays/trackferry:latest
    network_mode: host
    environment:
      TZ: Asia/Shanghai
      TRACKFERRY_LISTEN: ":18561"
      TRACKFERRY_TV_LISTEN: ":18562"
      PUID: "1000"
      PGID: "1000"
`;
  const ports = extractWebPortCandidates(compose);
  assert.ok(ports.includes(18561), '应提取 TRACKFERRY_LISTEN 的 18561');
  assert.ok(ports.includes(18562), '应提取 TRACKFERRY_TV_LISTEN 的 18562');
  assert.ok(!ports.includes(1000), 'PUID/PGID 不得被误判为端口');
});

test('裸端口支持多种写法：裸数字 / 0.0.0.0 / 星号 / 等号赋值', () => {
  const ports = extractWebPortCandidates([
    'PORT: 8080',
    'LISTEN_ADDR: 0.0.0.0:9090',
    'WEB_PORT: "*:7070"',
    'PANEL_PORT=:6060',
  ].join('\n'));
  assert.ok(ports.includes(8080));
  assert.ok(ports.includes(9090));
  assert.ok(ports.includes(7070));
  assert.ok(ports.includes(6060));
});

test('URL 与裸端口去重合并', () => {
  const ports = extractWebPortCandidates([
    'TRACKFERRY_LISTEN: ":18561"',
    '打开 http://192.0.2.1:18561',
  ].join('\n'));
  assert.deepEqual(ports, [18561]);
});
