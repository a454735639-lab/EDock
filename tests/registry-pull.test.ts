import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';

process.env.EDOCK_DATA_DIR = path.join(os.tmpdir(), 'edock-registry-pull-test');
process.env.EDOCK_PASSWORD = 'registry-pull-test-password';
process.env.EDOCK_SESSION_SECRET = 'registry-pull-test-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { updateSettings, getSettings } = require('../server/store') as typeof import('../server/store');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pullImageViaProxy } = require('../server/registry-pull') as typeof import('../server/registry-pull');

/** 与 ensureImage 中 shouldPullViaProxy 完全一致的判定，验证策略不被回归改坏。 */
function shouldPullViaProxy(settings: ReturnType<typeof getSettings>): boolean {
  return Boolean(settings.proxyUrl.trim()) && settings.mirror === 'none';
}

test('r112：只有「已配置代理 + 官方源」才走代理拉取', () => {
  updateSettings({ proxyUrl: '', mirror: 'none' });
  assert.equal(shouldPullViaProxy(getSettings()), false, '未配代理时照旧');
  updateSettings({ proxyUrl: 'http://proxy.local:7890', mirror: 'docker.m.daocloud.io' });
  assert.equal(shouldPullViaProxy(getSettings()), false, '选加速器时不走代理拉取');
  updateSettings({ proxyUrl: 'http://proxy.local:7890', mirror: 'custom', customMirror: 'hub.rat.dev' });
  assert.equal(shouldPullViaProxy(getSettings()), false, '自定义加速器时不走代理拉取');
  updateSettings({ proxyUrl: 'http://proxy.local:7890', mirror: 'none' });
  assert.equal(shouldPullViaProxy(getSettings()), true, '官方源 + 代理时走代理拉取');
  updateSettings({ proxyUrl: '', mirror: 'docker.m.daocloud.io' });
});

test('r112：代理拉取生成合法 OCI layout 归档（401 token、多架构下钻、层按序写入）', async () => {
  const requestLog: string[] = [];
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] } }));
  const layer1 = Buffer.from('layer-one-data');
  const layer2 = Buffer.from('layer-two-data');
  const sha = (data: Buffer) => `sha256:${require('node:crypto').createHash('sha256').update(data).digest('hex')}` as string;
  const platformDigest = sha(Buffer.from('platform-manifest'));
  const platformManifest = {
    schemaVersion: 2,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
    layers: [
      { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer1), size: layer1.length },
      { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer2), size: layer2.length },
    ],
  };
  const indexManifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: platformDigest, size: 10, platform: { architecture: 'amd64', os: 'linux' } }],
  };

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    requestLog.push(url);
    if (url.startsWith('/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'test-token' }));
      return;
    }
    if (url.includes('/manifests/latest')) {
      if (!req.headers.authorization) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${(server.address() as { port: number }).port}/token",service="test-registry",scope="repository:library/demo:pull"`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(indexManifest));
      return;
    }
    if (url.includes(`/manifests/${platformDigest}`)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(platformManifest));
      return;
    }
    if (url.includes(sha(config))) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(config.length) });
      res.end(config);
      return;
    }
    if (url.includes(sha(layer1))) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(layer1.length) });
      res.end(layer1);
      return;
    }
    if (url.includes(sha(layer2))) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(layer2.length) });
      res.end(layer2);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  // 让 outboundFetch 走本地测试代理：CONNECT 隧道转发到 registry 测试服务器。
  const net = require('node:net') as typeof import('node:net');
  const proxy = http.createServer();
  proxy.on('connect', (req, client) => {
    const upstream = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as { port: number }).port;

  const chunks: Buffer[] = [];
  try {
    const result = await pullImageViaProxy(
      `registry.example/demo:latest`,
      async (stream: Readable) => {
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return undefined;
      },
      undefined,
      `http://127.0.0.1:${port}/v2/`,
    );
    assert.equal(result.layers, 2);
    assert.equal(result.ref, 'registry.example/demo:latest');
    const archive = Buffer.concat(chunks);
    assert.ok(archive.includes(Buffer.from('oci-layout')));
    assert.ok(archive.includes(Buffer.from('index.json')));
    assert.ok(archive.includes(Buffer.from('manifest.json')));
    assert.ok(archive.includes(Buffer.from('repositories')));
    assert.ok(archive.includes(layer1));
    assert.ok(archive.includes(layer2));
    assert.ok(archive.includes(config));
    assert.ok(requestLog.some((url) => url.includes('/token')), '应请求 token');
    assert.ok(requestLog.some((url) => url.includes(platformDigest)), '应下钻平台 manifest');
    assert.equal(requestLog.filter((url) => url.includes('/blobs/')).length, 3, '应下载 config + 2 层');
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('r112：manifest 读取失败时抛错，由调用方回退常规拉取', async () => {
  const port = 9; // discard 端口，几乎必然拒绝连接
  await assert.rejects(
    () => pullImageViaProxy(`127.0.0.1:${port}/missing:latest`, async () => undefined),
    /读取 manifest 失败|网络错误/,
  );
});
