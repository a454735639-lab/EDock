import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { completeManualTemplate, optimizeComposeTemplate, explainValidationFailure } from '../server/ai';
import type { Settings } from '../shared/types';

function settings(baseUrl: string): Settings {
  return {
    mirror: 'none',
    customMirror: '',
    dataRoot: '/tmp/edock-test',
    allowedHostPaths: [],
    ai: { baseUrl, apiKey: '', model: 'test-model' },
    updatedAt: new Date(0).toISOString(),
  };
}

function chat(content: string): string {
  return JSON.stringify({ choices: [{ message: { content } }] });
}

async function mockAiServer(handler: (messages: Array<{ role: string; content: string }>) => string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(handler(parsed.messages));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('手动 JSON：AI 补全残缺字段，用户显式镜像/端口锁定', async () => {
  const mock = await mockAiServer(() => chat(JSON.stringify({
    template: {
      id: 'my-memos', name: 'AI 补全的名字', category: '自定义', icon: 'memos',
      tagline: 'AI 标签', description: 'AI 描述',
      image: 'ai-changed/wrong:latest', // AI 试图改镜像
      ports: [{ host: 99999, container: 9999 }], // AI 试图改端口
      volumes: [{ path: 'ai-data', mount: '/ai/data' }],
      env: { AI_ONLY: '1' },
      serviceType: 'web', probe: { type: 'http', path: '/', expectedStatus: [200] },
      docs: 'https://example.com',
    },
    notes: ['补了名称和说明'],
  })));
  try {
    // 用户原始输入：只写镜像和端口，缺 id/name/probe 等 —— 这是真实用户会贴的残缺 JSON
    const raw = '{"name":"My App","image":"neosmemo/memos:stable","ports":[{"host":5230,"container":5230}],"volumes":[{"path":"data","mount":"/var/opt/memos"}],"env":{}}';
    const result = await completeManualTemplate(raw, settings(mock.url));
    assert.equal(result.template.image, 'neosmemo/memos:stable', '用户显式镜像不能被 AI 改');
    assert.equal(result.template.imagePinned, true);
    assert.equal(result.template.ports[0].host, 5230, '用户显式端口不能被 AI 改');
    assert.equal(result.template.ports[0].container, 5230);
    assert.equal(result.template.volumes[0].path, 'data', '用户显式挂载不能被 AI 改');
    assert.deepEqual(result.template.volumes[0].mount, '/var/opt/memos');
    assert.equal(result.template.id, 'my-memos', 'AI 补全的 id 生效');
    assert.ok(result.notes.some((note) => note.includes('补全')), 'notes 告知用户补全');
    assert.equal(result.syntaxFixed, false);
  } finally {
    await mock.close();
  }
});

test('手动 JSON：语法错误时 AI 修复并补全，syntaxFixed 标记为真', async () => {
  const mock = await mockAiServer(() => chat(JSON.stringify({
    template: {
      id: 'broken-fixed', name: '修复后的应用', image: 'nginx:1.26',
      ports: [{ host: 34881, container: 80 }], volumes: [], env: {},
      serviceType: 'web', probe: { type: 'http', path: '/', expectedStatus: [200] },
      docs: 'https://example.com',
    },
    notes: ['修正了尾逗号'],
  })));
  try {
    // 真实用户贴的带尾逗号的坏 JSON
    const raw = '{ name: "test", image: "nginx:1.26", ports: [{host: 34881, container: 80}], }';
    const result = await completeManualTemplate(raw, settings(mock.url));
    assert.equal(result.syntaxFixed, true);
    assert.equal(result.template.image, 'nginx:1.26');
    assert.ok(result.notes.some((note) => note.includes('修复')), 'notes 告知用户已修复语法');
  } finally {
    await mock.close();
  }
});

test('粘贴 Compose：缩进语法错误时 AI 修复后仍走严格解析', async () => {
  const fixedYaml = [
    'services:',
    '  app:',
    '    image: lscr.io/linuxserver/transmission:latest',
    '    ports:',
    '      - "9091:9091/tcp"',
    '    volumes:',
    '      - ./data:/config:rw',
    '    environment:',
    '      PUID: "1000"',
  ].join('\n');
  const mock = await mockAiServer((messages) => {
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    // 第一个 AI 调用是修 YAML（纯文本），后续是模板转换（JSON）
    if (system.includes('YAML 语法修复助手')) return chat(fixedYaml);
    return chat(JSON.stringify({
      template: {
        id: 'transmission', name: 'Transmission', image: 'lscr.io/linuxserver/transmission:latest',
        ports: [{ host: 9091, container: 9091, protocol: 'tcp' }],
        volumes: [{ path: 'data', mount: '/config' }], env: { PUID: '1000' },
        serviceType: 'web', probe: { type: 'http', path: '/', expectedStatus: [200] },
        docs: 'https://example.com',
      },
      notes: [],
    }));
  });
  try {
    // 用户粘贴的原始坏 Compose：缩进错乱（Tab + 少空格），严格解析必失败
    const bad = 'services:\n\tapp:\n   image: lscr.io/linuxserver/transmission:latest\n  ports:\n   - "9091:9091/tcp"';
    const result = await optimizeComposeTemplate(bad, '', settings(mock.url));
    assert.equal(result.template.image, 'lscr.io/linuxserver/transmission:latest', '镜像来自修复后的原文');
    assert.ok(
      result.notes.some((note) => note.includes('语法错误') || note.includes('修正')),
      'notes 告知用户已修复语法：' + JSON.stringify(result.notes),
    );
  } finally {
    await mock.close();
  }
});

test('验证失败解释：返回 AI 的人话建议；AI 不可用时静默返回 undefined', async () => {
  const mock = await mockAiServer(() => chat(JSON.stringify({
    explanation: '镜像架构与本机不匹配，容器启动后立即退出。',
    nextSteps: ['换用支持 amd64 的镜像 tag', '确认镜像名拼写'],
  })));
  try {
    const result = await explainValidationFailure(
      { id: 'demo', name: 'Demo', image: 'x/y:bad', ports: [], volumes: [], env: {} } as never,
      { ok: false, probe: 'exec 未通过', error: 'exec format error' },
      { status: 'unavailable', summary: '', findings: [] },
      settings(mock.url),
    );
    assert.equal(result?.explanation, '镜像架构与本机不匹配，容器启动后立即退出。');
    assert.equal(result?.nextSteps.length, 2);
  } finally {
    await mock.close();
  }
  // 未配置 AI 时必须静默返回 undefined，不抛错
  const noAi = await explainValidationFailure(
    { id: 'demo', name: 'Demo', image: 'x/y:bad', ports: [], volumes: [], env: {} } as never,
    { ok: false, probe: 'exec 未通过', error: 'exec format error' },
    { status: 'unavailable', summary: '', findings: [] },
    settings(''),
  );
  assert.equal(noAi, undefined);
});
