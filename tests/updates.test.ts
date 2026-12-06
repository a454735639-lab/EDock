import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareVersions,
  listImageTags,
  normalizeImageTags,
  selectLatestTag,
  splitImageForHub,
  splitImageRegistry,
  versionSourceImage,
} from '../server/updates';
import type { AppTemplate } from '../shared/types';

function template(patch: Partial<AppTemplate> = {}): AppTemplate {
  return {
    id: 'version-test',
    name: '版本测试',
    category: '自定义',
    icon: 'box',
    tagline: '版本查询测试',
    image: 'jellyfin/jellyfin',
    ports: [],
    volumes: [],
    env: {},
    docs: 'https://example.com',
    ...patch,
  };
}

test('版本比较：数字感知、v 前缀与多段兼容', () => {
  assert.ok(compareVersions('1.10.0', '1.9.5') > 0);
  assert.ok(compareVersions('2.0', '1.99.99') > 0);
  assert.ok(compareVersions('v1.2.3', '1.2.3') === 0);
  assert.ok(compareVersions('1.2', '1.2-beta') > 0);
  assert.ok(compareVersions('20240101', '20231231') > 0);
});

test('最新 tag 选择：排除 latest/架构后缀/非版本形态', () => {
  const tags = ['latest', '1.4.2-amd64', 'arm64v8-1.4.2', 'sha-abc123', '1.5.0', 'v0.9.1', '1.4.2'];
  const latest = selectLatestTag(tags, '1.4.2');
  assert.equal(latest, '1.5.0');
  // 没有 1.4.2 以外候选时返回 undefined
  assert.equal(selectLatestTag(['latest', '1.4.2'], '1.4.2'), undefined);
});

test('镜像拆分：registry 域名剥离与官方库前缀', () => {
  assert.deepEqual(splitImageForHub('linuxserver/qbittorrent:4.6.0'), { repo: 'linuxserver/qbittorrent', tag: '4.6.0' });
  assert.deepEqual(splitImageForHub('qbittorrent'), { repo: 'library/qbittorrent', tag: 'latest' });
  assert.deepEqual(splitImageForHub('docker.sparkcr.cn/surrealdb/surrealdb:v2'), { repo: 'surrealdb/surrealdb', tag: 'v2' });
  assert.deepEqual(splitImageForHub('nginx@sha256:abcdef'), { repo: 'library/nginx', tag: 'latest' });
});

test('版本查询拆分：保留公共仓库，Docker Hub 官方镜像补 library', () => {
  assert.deepEqual(splitImageRegistry('nginx'), { registry: 'docker.io', repo: 'library/nginx', tag: 'latest' });
  assert.deepEqual(splitImageRegistry('GHCR.IO/acme/web:v1.2.3'), { registry: 'ghcr.io', repo: 'acme/web', tag: 'v1.2.3' });
  assert.deepEqual(splitImageRegistry('registry.example.com:5443/team/web:stable'), {
    registry: 'registry.example.com:5443', repo: 'team/web', tag: 'stable',
  });
});

test('版本来源：单容器尊重默认 tag，多容器只选择 Web 主服务', () => {
  assert.equal(versionSourceImage(template({ image: 'nginx', tag: '1.27-alpine' })), 'nginx:1.27-alpine');
  const stack = template({
    image: 'example/project',
    tag: 'latest',
    stack: {
      network: 'project-net',
      webService: 'web',
      services: [
        { id: 'db', name: '数据库', image: 'postgres', tag: '17-alpine', ports: [], volumes: [], env: {} },
        { id: 'web', name: 'Web', image: 'ghcr.io/acme/web', tag: 'v2.4.0', ports: [], volumes: [], env: {} },
      ],
    },
  });
  assert.equal(versionSourceImage(stack), 'ghcr.io/acme/web:v2.4.0');
  assert.throws(
    () => versionSourceImage(template({ stack: { network: 'broken', webService: 'missing', services: [] } })),
    /缺少 Web 主服务/,
  );
});

test('版本候选：默认与 latest 置顶，过滤非法值并去重限长', () => {
  assert.deepEqual(
    normalizeImageTags([' 1.3.0 ', 'latest', '1.3.0', 'bad/tag', '../unsafe', 'v2'], '1.2.0'),
    ['1.2.0', 'latest', '1.3.0', 'v2'],
  );
  const tags = normalizeImageTags(Array.from({ length: 100 }, (_, index) => `v${index}`), 'default');
  assert.equal(tags.length, 80);
  assert.deepEqual(tags.slice(0, 3), ['default', 'latest', 'v0']);
});

test('在线版本：Docker Hub 返回标签时保留默认并加入候选', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    assert.ok(url.startsWith('https://hub.docker.com/v2/repositories/jellyfin/jellyfin/tags?'));
    return Promise.resolve(Response.json({ results: [{ name: '10.12.0' }, { name: 'latest' }, { name: 'bad/tag' }] }));
  };
  try {
    const result = await listImageTags(template({ tag: '10.11.0' }));
    assert.equal(result.source, 'docker-hub');
    assert.equal(result.image, 'jellyfin/jellyfin:10.11.0');
    assert.deepEqual(result.tags, ['10.11.0', 'latest', '10.12.0']);
    assert.equal(result.error, undefined);
    assert.equal(requested.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('在线版本：Hub 与镜像源均失败时失败关闭并保留手动回退', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Promise.resolve(new Response('unavailable', { status: 503 }));
  };
  try {
    const result = await listImageTags(template({ tag: '10.11.0' }));
    assert.equal(result.source, 'fallback');
    assert.deepEqual(result.tags, ['10.11.0', 'latest']);
    assert.match(result.error ?? '', /在线版本查询失败/);
    assert.match(result.error ?? '', /手动输入/);
    assert.equal(requested.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('在线版本：Registry Bearer 匿名挑战只用于当次查询', async () => {
  const originalFetch = globalThis.fetch;
  const endpoint = 'https://ghcr.io/v2/acme/web/tags/list?n=100';
  const calls: Array<{ url: string; authorization: string | null }> = [];
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get('authorization');
    calls.push({ url, authorization });
    if (url === endpoint && authorization === 'Bearer anonymous-test-token') {
      return Promise.resolve(Response.json({ tags: ['v2.4.1', 'latest'] }));
    }
    if (url === endpoint) {
      return Promise.resolve(new Response('challenge', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.example.com/token",service="ghcr.io"' },
      }));
    }
    if (url.startsWith('https://auth.example.com/token?')) {
      const tokenUrl = new URL(url);
      assert.equal(tokenUrl.searchParams.get('scope'), 'repository:acme/web:pull');
      assert.equal(tokenUrl.searchParams.get('service'), 'ghcr.io');
      return Promise.resolve(Response.json({ access_token: 'anonymous-test-token' }));
    }
    return Promise.reject(new Error(`意外请求：${url}`));
  };
  try {
    const result = await listImageTags(template({ image: 'ghcr.io/acme/web', tag: 'v2.4.0' }));
    assert.equal(result.source, 'registry');
    assert.deepEqual(result.tags, ['v2.4.0', 'latest', 'v2.4.1']);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.authorization, null);
    assert.equal(calls[1]?.authorization, null);
    assert.equal(calls[2]?.authorization, 'Bearer anonymous-test-token');
    assert.ok(!JSON.stringify(result).includes('anonymous-test-token'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('在线版本：本机与内网 IP 仓库不发起任何网络请求', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.reject(new Error('不应访问内网仓库'));
  };
  try {
    for (const image of ['192.168.31.10:5000/team/web:1.0.0', 'registry.internal/team/web:2.0.0', 'localhost:5000/team/web:3.0.0']) {
      const result = await listImageTags(template({ image }));
      assert.equal(result.source, 'fallback');
      assert.match(result.error ?? '', /手动输入版本/);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
