import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.EDOCK_DATA_DIR = path.join(os.tmpdir(), 'edock-proxy-test');
process.env.EDOCK_PASSWORD = 'proxy-test-password';
process.env.EDOCK_SESSION_SECRET = 'proxy-test-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';

// 静态 import 会被提升到顶部，因此用 require 延后加载依赖 config 的服务端模块。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { maskProxyUrl, normalizeProxyUrl } = require('../server/store') as typeof import('../server/store');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { describeProxyError, outboundFetch, shouldBypassProxy, testProxy } = require('../server/outbound') as typeof import('../server/outbound');


test('r110：代理地址校验只接受 http(s) + host:port', () => {
  assert.equal(normalizeProxyUrl(''), '');
  assert.equal(normalizeProxyUrl(undefined), null);
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890/');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), null);
  assert.equal(normalizeProxyUrl('http://127.0.0.1'), null);
  assert.equal(normalizeProxyUrl('http://127.0.0.1:0'), null);
  assert.equal(normalizeProxyUrl('http://127.0.0.1:abc'), null);
  assert.equal(normalizeProxyUrl('http://user:pass@proxy.local:3128'), 'http://user:pass@proxy.local:3128/');
});

test('r110：展示代理地址时隐藏凭据', () => {
  assert.equal(maskProxyUrl('http://user:pass@proxy.local:3128'), 'http://user:******@proxy.local:3128/');
  assert.equal(maskProxyUrl('http://proxy.local:3128'), 'http://proxy.local:3128/');
  assert.equal(maskProxyUrl(''), '');
});

test('r110：本机和内网地址绕过代理', () => {
  for (const url of [
    'http://localhost:11434/v1/chat',
    'http://127.0.0.1:23100/api',
    'http://10.20.30.40:5000/v2/',
    'http://10.0.0.1:7890',
    'http://172.20.1.5:8080',
    'http://nas.local:5000',
  ]) assert.equal(shouldBypassProxy(url), true, url);
  for (const url of ['https://registry-1.docker.io/v2/', 'https://api.github.com/repos', 'https://api.deepseek.com/v1']) {
    assert.equal(shouldBypassProxy(url), false, url);
  }
});

test('r110：公网请求确实经代理发出；内网目标即使配置了代理也直连', async () => {
  let proxyHits = 0;
  let directHits = 0;
  const target = http.createServer((req, res) => {
    directHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(req.url === '/local' ? 'direct' : 'via-proxy');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetAddress = target.address();
  assert.ok(targetAddress && typeof targetAddress === 'object');
  // undici 的 ProxyAgent 对 http 目标也发 CONNECT，这里实现一个最小 CONNECT 隧道代理。
  const proxy = http.createServer();
  proxy.on('connect', (req, clientSocket) => {
    proxyHits += 1;
    const upstream = net.connect(targetAddress.port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress === 'object');
  try {
    // 用 example.invalid 这类不存在的公网域名：只有走代理隧道才能拿到 200。
    const viaProxy = await outboundFetch('http://example.invalid/probe', {
      proxyOverride: `http://127.0.0.1:${proxyAddress.port}`,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(await viaProxy.text(), 'via-proxy');
    assert.equal(proxyHits, 1);

    const viaDirect = await outboundFetch(`http://127.0.0.1:${targetAddress.port}/local`, {
      proxyOverride: `http://127.0.0.1:${proxyAddress.port}`,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(await viaDirect.text(), 'direct');
    assert.equal(directHits, 2);
    assert.equal(proxyHits, 1, '内网地址不得送进代理');
  } finally {
    await Promise.all([
      new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve())),
      new Promise<void>((resolve, reject) => target.close((error) => error ? reject(error) : resolve())),
    ]);
  }
});

test('r110：无效代理地址在测试阶段就被拒绝，不会发起请求', async () => {
  const result = await testProxy('socks5://127.0.0.1:1080');
  assert.equal(result.ok, false);
  assert.equal(result.latencyMs, 0);
  assert.match(result.error ?? '', /代理地址无效/);
});

test('r111：展开 fetch 的 cause 链，提示真正的连接错误', () => {
  const inner = new Error('connect ECONNREFUSED 10.20.30.40:7890');
  const outer = Object.assign(new TypeError('fetch failed'), { cause: inner });
  assert.match(describeProxyError(outer), /连接被拒绝.*ECONNREFUSED 10\.20\.30\.40:7890/);
  const timeout = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect timeout on 8000 ms'), { name: 'ConnectTimeoutError' }),
  });
  assert.match(describeProxyError(timeout), /连接超时/);
  const auth = Object.assign(new TypeError('fetch failed'), { cause: new Error('Proxy Authentication Required 407') });
  assert.match(describeProxyError(auth), /代理认证失败/);
});

test('r113：代理网络故障时应用内请求直连兜底，探测接口仍如实报错', async () => {
  // 0x7f000001 等价于 127.0.0.1，但不被 shouldBypassProxy 判为内网，可模拟公网目标。
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('direct-fallback');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address === 'object');
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadAddress = probe.address();
  assert.ok(deadAddress && typeof deadAddress === 'object');
  const deadPort = deadAddress.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const deadProxy = `http://127.0.0.1:${deadPort}`;
  const url = `http://0x7f000001:${address.port}/fallback`;
  try {
    const ok = await outboundFetch(url, {
      proxyOverride: deadProxy,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(await ok.text(), 'direct-fallback');

    // 探测接口关闭兜底：代理不通就必须如实失败，不能因直连成功而误报代理可用。
    const probeResult = await testProxy(deadProxy);
    assert.equal(probeResult.ok, false);
    assert.match(probeResult.error ?? '', /连接被拒绝|ECONNREFUSED/);
  } finally {
    await new Promise<void>((resolve, reject) => target.close((error) => error ? reject(error) : resolve()));
  }
});

test('r111：代理端口无人监听时返回可诊断错误，不再只显示 fetch failed', async () => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  const freePort = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const result = await testProxy(`http://127.0.0.1:${freePort}`);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /连接被拒绝|ECONNREFUSED/);
  assert.doesNotMatch(result.error ?? '', /^fetch failed$/);
});
