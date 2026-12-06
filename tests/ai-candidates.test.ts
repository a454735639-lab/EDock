#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { generateAppCandidates, optimizeComposeTemplate } from '../server/ai';
import { researchDeployment } from '../server/research';
import type { Settings } from '../shared/types';

const settings = (baseUrl: string): Settings => ({
  mirror: 'none',
  customMirror: '',
  dataRoot: '/tmp/edock-test',
  allowedHostPaths: [],
  ai: { baseUrl, apiKey: '', model: 'test-model' },
  updatedAt: new Date(0).toISOString(),
});

test('关键词模式返回多个规范化候选，模型不可用时回退内置应用', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      assert.ok(body.includes('system'));
      const candidates = [
        {
          id: 'memos',
          summary: '官方镜像与端口明确',
          confidence: 'high',
          template: {
            id: 'memos-candidate',
            name: 'Memos',
            image: 'neosmemo/memos:stable',
            ports: [{ host: '35310', container: '5230' }],
            volumes: [{ path: 'data', mount: '/var/opt/memos' }],
            env: { TOKEN: '{RANDOM_PASSWORD}' },
          },
        },
        {
          id: 'memos-alt',
          summary: '轻量替代方案',
          confidence: 'low',
          template: {
            id: 'memos-alt',
            name: 'Memos Alt',
            image: 'example/memos:1',
            ports: [{ host: 35311, container: 80 }],
            volumes: [],
            env: {},
          },
        },
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidates) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const candidates = await generateAppCandidates('memos', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].template.image, 'neosmemo/memos:stable');
    assert.equal(candidates[0].template.ports[0].host, 35310);
    assert.equal(candidates[0].confidence, 'high');
    assert.equal(candidates[0].template.source, 'ai');
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('候选接口兼容 candidates 包装且不会用 json_object 强迫数组变形', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  let requestBody: { response_format?: unknown } = {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requestBody = JSON.parse(body);
      const candidate = {
        id: 'memos', summary: '官方方案', confidence: 'high',
        template: {
          id: 'memos-candidate', name: 'Memos', image: 'neosmemo/memos:stable',
          ports: [{ host: 35310, container: 5230 }], volumes: [], env: {},
        },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ candidates: [candidate] }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await generateAppCandidates('memos', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(result.length, 1);
    assert.equal(result[0].template.image, 'neosmemo/memos:stable');
    assert.equal(requestBody.response_format, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('候选接口偶发返回残缺 JSON 时自动重试一次', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  let attempts = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      attempts += 1;
      const candidates = [{
        id: 'memos', summary: '重试后返回官方方案', confidence: 'high',
        template: {
          id: 'memos-candidate', name: 'Memos', image: 'neosmemo/memos:stable',
          ports: [{ host: 35310, container: 5230 }], volumes: [], env: {},
        },
      }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: {
        content: attempts === 1 ? '[{"id":"memos"' : JSON.stringify(candidates),
      } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await generateAppCandidates('memos', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(attempts, 2);
    assert.equal(result.length, 1);
    assert.equal(result[0].template.image, 'neosmemo/memos:stable');
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('候选精简方案保留官方端口子集，完整方案不错漏 TCP/UDP', async () => {
  const originalFetch = globalThis.fetch;
  const readme = `# LitePan\n打开 http://NAS-IP:5211\n\`\`\`yaml\nservices:\n  litepan:\n    image: ponphil/litepan:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/tcp"\n      - "42069:42069/udp"\n    volumes:\n      - ./data:/app/data\n    environment:\n      - TZ=Asia/Shanghai\n\`\`\``;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const base = { name: 'LitePan', image: 'ponphil/litepan:beta', volumes: [], env: {} };
      const candidates = [
        {
          id: 'litepan-full', summary: '完整官方方案', confidence: 'high',
          template: {
            ...base, id: 'litepan-full',
            ports: [
              { host: 5211, container: 5211 },
              { host: 42069, container: 42069, protocol: 'tcp' },
            ],
          },
        },
        {
          id: 'litepan-min', summary: '精简 Web 方案，不映射 Magnet 端口', confidence: 'medium',
          template: {
            ...base, id: 'litepan-min',
            ports: [
              { host: 5211, container: 5211 },
              { host: 42069, container: 42069, protocol: 'tcp' },
              { host: 42069, container: 42069, protocol: 'udp' },
              { host: 9999, container: 9999 },
            ],
          },
        },
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidates) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).toLowerCase();
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    if (url.includes('raw.githubusercontent.com')) return Promise.resolve(new Response('blocked', { status: 404 }));
    if (url.endsWith('/repos/ponphil/litepan/readme')) {
      return Promise.resolve(Response.json({ encoding: 'base64', content: Buffer.from(readme).toString('base64') }));
    }
    if (url.endsWith('/repos/ponphil/litepan')) {
      return Promise.resolve(Response.json({ full_name: 'Ponphil/LitePan', html_url: 'https://github.com/Ponphil/LitePan', default_branch: 'main' }));
    }
    if (url.includes('/search/repositories')) return Promise.resolve(Response.json({ items: [] }));
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await generateAppCandidates('ponphil/litepan', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(result.length, 2);
    assert.equal(result[0].template.ports.length, 3);
    assert.ok(result[0].template.ports.some((port) => port.container === 42069 && port.protocol === 'udp'));
    assert.deepEqual(result[1].template.ports.map((port) => [port.container, port.protocol ?? 'tcp']), [[5211, 'tcp']]);
    assert.equal(result[1].template.webPort, 5211);
    assert.equal(result[1].template.probe?.port, 5211);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('模型只给仅 Web 候选时自动补完整官方方案并保留明确语义', async () => {
  const originalFetch = globalThis.fetch;
  // 夹具使用不在内置目录中的虚构仓库（panflow），避免与已内置的 litepan 触发内置候选短路。
  const readme = `# PanFlow\n打开 http://NAS-IP:5211\n\`\`\`yaml\nservices:\n  panflow:\n    image: ponphil/panflow:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/tcp"\n      - "42069:42069/udp"\n    volumes:\n      - ./data:/app/data\n\`\`\``;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const candidates = [{
        id: 'panflow-web', summary: '仅 Web 管理，不映射 Magnet 42069 端口', confidence: 'medium',
        template: {
          id: 'panflow', name: 'PanFlow Web', image: 'ponphil/panflow:beta',
          ports: [{ host: 5211, container: 5211 }, { host: 42069, container: 42069, protocol: 'udp' }],
          volumes: [], env: {},
        },
      }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidates) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).toLowerCase();
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    if (url.includes('raw.githubusercontent.com')) return Promise.resolve(new Response('blocked', { status: 404 }));
    if (url.endsWith('/repos/ponphil/panflow/readme')) {
      return Promise.resolve(Response.json({ encoding: 'base64', content: Buffer.from(readme).toString('base64') }));
    }
    if (url.endsWith('/repos/ponphil/panflow')) {
      return Promise.resolve(Response.json({ full_name: 'Ponphil/PanFlow', html_url: 'https://github.com/Ponphil/PanFlow', default_branch: 'main' }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await generateAppCandidates('ponphil/panflow', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(result.length, 2);
    assert.equal(result[0].template.id, 'panflow-full');
    assert.equal(result[0].template.ports.length, 3);
    assert.equal(result[1].template.id, 'panflow');
    assert.deepEqual(result[1].template.ports.map((port) => [port.container, port.protocol ?? 'tcp']), [[5211, 'tcp']]);
    assert.match(result[1].summary, /仅 Web 入口方案/);
    assert.ok(!result[1].summary.includes('Magnet'));
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('Compose 优化保留超过 4000 字符的原始上下文', async () => {
  const marker = 'COMPOSE_END_MARKER_8f27c';
  const compose = `services:\n  app:\n    image: example/app:1\n    ports:\n      - "3000:80"\n# ${'x'.repeat(5000)}\n# ${marker}\n`;
  let prompt = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      prompt = parsed.messages.find((item) => item.role === 'user')?.content ?? '';
      const template = {
        template: {
          id: 'example-app', name: 'Example', image: 'example/app:1',
          ports: [{ host: 3000, container: 80 }], volumes: [], env: {},
        },
        notes: [],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(template) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await optimizeComposeTemplate(compose, '', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(result.template.image, 'example/app:1');
    assert.ok(prompt.includes(marker), '模型收到的 Compose 末尾标记不能被截断');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('Compose 转换以原始 YAML 校准 AI 写错的 Web 与 UDP 协议', async () => {
  const compose = `services:\n  litepan:\n    image: ponphil/litepan:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/tcp"\n      - "42069:42069/udp"\n    volumes:\n      - ./data:/app/data\n    environment:\n      - TZ=Asia/Shanghai\n`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        template: {
          id: 'litepan', name: 'LitePan', image: 'ponphil/litepan:beta',
          ports: [{ host: 25211, container: 5211 }, { host: 42869, container: 42069 }],
          serviceType: 'tcp', probe: { type: 'tcp', path: '' }, volumes: [], env: {},
        },
        notes: ['仅保留官方 Web 入口 5211，映射到主机 24000 避开 25211 冲突。', '42069 TCP/UDP 端口未在模板中开放。', '若确需 42069 端口服务，可手动追加该端口映射。'],
      }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await optimizeComposeTemplate(compose, '', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(result.template.webPort, 5211);
    assert.equal(result.template.serviceType, 'web');
    assert.equal(result.template.probe?.type, 'http');
    assert.equal(result.template.ports.find((port) => port.container === 42069 && port.protocol === 'udp')?.container, 42069);
    assert.ok(result.notes.some((note) => note.includes('校准')));
    assert.ok(result.notes.some((note) => note.includes('42069:42069/udp')));
    assert.ok(!result.notes.slice(1).some((note) => /端口|TCP|UDP|入口|映射|\d{2,5}/i.test(note)));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('多服务 Compose 整体转为多容器项目模板（不拆散依赖）', async () => {
  const compose = [
    'services:',
    '  db:',
    '    image: example/db:2',
    '    ports:',
    '      - "5432:5432"',
    '    environment:',
    '      - POSTGRES_PASSWORD=secret123',
    '  web:',
    '    image: example/web:1',
    '    ports:',
    '      - "3000:80"',
    '    depends_on:',
    '      - db',
    '    environment:',
    '      - DATABASE_URL=postgres://db:5432/app',
    '      - TZ=Asia/Shanghai',
  ].join('\n');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        name: '示例应用套装',
        tagline: 'Web 与数据库一体部署',
        description: 'web 提供站点入口，db 提供数据库。',
        webService: 'web',
        notes: ['数据库密码安装后请重新设置。'],
      }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await optimizeComposeTemplate(compose, '', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.ok(result.template.stack, '多服务 Compose 必须产出 stack 模板');
    assert.equal(result.template.stack.webService, 'web');
    assert.equal(result.template.stack.services.length, 2);
    const web = result.template.stack.services.find((svc) => svc.id === 'web')!;
    const db = result.template.stack.services.find((svc) => svc.id === 'db')!;
    assert.ok(web.dependsOn?.includes('db'));
    assert.equal(db.env.POSTGRES_PASSWORD, '{RANDOM_PASSWORD}');
    assert.equal(web.env.DATABASE_URL, 'postgres://db:5432/app');
    // AI 建议的正式名称被采纳
    assert.equal(result.template.name, '示例应用套装');
    // 顶层端口 = Web 服务端口
    assert.ok(result.template.ports.every((port) => web.ports.some((item) => item.container === port.container)));
    assert.ok(result.notes.some((note) => note.includes('一起安装')));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('整栈转换：localhost 内部地址不参与 Web 端口候选（UI+API 分离型应用）', async () => {
  const compose = [
    'services:',
    '  open_notebook:',
    '    image: lfnovo/open_notebook:v1-latest',
    '    ports:',
    '      - "8502:8502"',
    '      - "5055:5055"',
    '    environment:',
    '      - API_URL=http://localhost:5055',
    '  surrealdb:',
    '    image: surrealdb/surrealdb:v2',
    '    command: start --user root --pass password',
    '    depends_on: []',
  ].join('\n');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        name: 'Open Notebook',
        tagline: 'AI 笔记本',
        description: 'UI 8502 + API 5055。',
        webService: 'open_notebook',
        notes: [],
      }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await optimizeComposeTemplate(compose, '', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.ok(result.template.stack);
    // API_URL 里的 localhost:5055 不应被误当 Web 端口；webPort 回退到 Compose 第一个端口 8502
    assert.equal(result.template.webPort, 8502);
    const uiPort = result.template.stack.services[0].ports.find((port) => port.container === 8502);
    assert.ok(uiPort);
    assert.equal(uiPort.label, 'Web 面板');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('raw README 不可达时通过 GitHub API 回退并保留 Compose 与 Web 端口证据', async () => {
  const originalFetch = globalThis.fetch;
  const readme = `# LitePan\n打开 http://NAS-IP:5211\n\`\`\`yaml\nservices:\n  litepan:\n    image: ponphil/litepan:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/udp"\n\`\`\``;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input).toLowerCase();
    if (url.includes('raw.githubusercontent.com')) return Promise.resolve(new Response('blocked', { status: 404 }));
    if (url.endsWith('/repos/ponphil/litepan/readme')) {
      return Promise.resolve(Response.json({ encoding: 'base64', content: Buffer.from(readme).toString('base64') }));
    }
    if (url.endsWith('/repos/ponphil/litepan')) {
      return Promise.resolve(Response.json({ full_name: 'Ponphil/LitePan', html_url: 'https://github.com/Ponphil/LitePan', default_branch: 'main' }));
    }
    if (url.includes('/search/repositories')) return Promise.resolve(Response.json({ items: [] }));
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await researchDeployment('ponphil/litepan');
    assert.equal(result.composeSnippets.length, 1);
    assert.ok(result.composeSnippets[0].includes('42069/udp'));
    assert.deepEqual(result.webPorts, [5211]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('公开检索遇到单次网络故障会重试，不会把整轮证据错误清空', async () => {
  const originalFetch = globalThis.fetch;
  const readme = `# LitePan\n打开 http://NAS-IP:5211\n\`\`\`yaml\nservices:\n  litepan:\n    image: ponphil/litepan:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/tcp"\n      - "42069:42069/udp"\n\`\`\``;
  let exactSearchAttempts = 0;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input).toLowerCase();
    if (url.startsWith('https://hub.docker.com/')) return Promise.resolve(new Response('unavailable', { status: 404 }));
    if (url.includes('api.github.com/search/repositories') && url.includes('in%3aname')) {
      exactSearchAttempts += 1;
      if (exactSearchAttempts === 1) return Promise.reject(new Error('temporary network failure'));
      return Promise.resolve(Response.json({ items: [{ full_name: 'Ponphil/LitePan' }] }));
    }
    if (url.includes('api.github.com/search/repositories')) return Promise.resolve(Response.json({ items: [] }));
    if (url.endsWith('/repos/ponphil/litepan')) {
      return Promise.resolve(Response.json({ full_name: 'Ponphil/LitePan', html_url: 'https://github.com/Ponphil/LitePan', default_branch: 'main' }));
    }
    if (url.includes('raw.githubusercontent.com')) return Promise.resolve(new Response('blocked', { status: 404 }));
    if (url.endsWith('/repos/ponphil/litepan/readme')) {
      return Promise.resolve(Response.json({ encoding: 'base64', content: Buffer.from(readme).toString('base64') }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await researchDeployment('litepan');
    assert.equal(exactSearchAttempts, 2);
    assert.ok(result.sources.some((source) => source.title === 'GitHub · Ponphil/LitePan'));
    assert.equal(result.composeSnippets.length, 1);
    assert.ok(result.composeSnippets[0].includes('42069/udp'));
    assert.deepEqual(result.webPorts, [5211]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GitHub 项目检索不可用时使用 Docker Hub 搜索与完整 README 证据', async () => {
  const originalFetch = globalThis.fetch;
  const readme = `# LitePan\n打开 http://NAS-IP:5211\n\`\`\`yaml\nservices:\n  litepan:\n    image: ponphil/litepan:beta\n    ports:\n      - "5211:5211"\n      - "42069:42069/tcp"\n      - "42069:42069/udp"\n    volumes:\n      - ./data:/app/data\n\`\`\``;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input).toLowerCase();
    if (url.startsWith('https://hub.docker.com/v2/search/repositories/')) {
      return Promise.resolve(Response.json({ results: [{ repo_name: 'ponphil/litepan' }] }));
    }
    if (url === 'https://hub.docker.com/v2/repositories/ponphil/litepan') {
      return Promise.resolve(Response.json({ description: 'LitePan 官方镜像', full_description: readme }));
    }
    return Promise.reject(new Error('GitHub and AI offline in this test'));
  };
  try {
    const result = await generateAppCandidates('litepan', settings('http://127.0.0.1:9/v1'));
    assert.equal(result.length, 1);
    assert.equal(result[0].template.image, 'ponphil/litepan:beta');
    assert.equal(result[0].template.webPort, 5211);
    assert.ok(result[0].template.ports.some((port) => port.container === 42069 && port.protocol === 'udp'));
    assert.ok(result[0].sources.some((source) => source.title === 'Docker Hub · ponphil/litepan'));
    assert.match(result[0].summary, /AI 本轮未完成/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('没有 Compose 证据时仍拒绝无关项目与精确镜像的替代镜像', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const candidates = [
        { id: 'mtbots', template: { id: 'mtbots', name: 'MTBots', image: 'mbai/mtbots:latest', ports: [{ host: 34561, container: 80 }], volumes: [], env: {} } },
        { id: 'litepan', template: { id: 'litepan', name: 'LitePan', image: 'ponphil/litepan:beta', ports: [{ host: 25211, container: 5211 }], volumes: [], env: {} } },
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidates) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    for (const query of ['litepan', 'ponphil/litepan']) {
      const result = await generateAppCandidates(query, settings(`http://127.0.0.1:${address.port}/v1`));
      assert.equal(result.length, 1);
      assert.equal(result[0].template.image, 'ponphil/litepan:beta');
    }
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('显式镜像 tag 不会被内置校准版本覆盖', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const candidates = [{
        id: 'panel-v2',
        template: {
          id: 'panel-v2', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
          ports: [{ host: 10086, container: 10086 }],
          volumes: [{ path: 'data', mount: '/opt' }], env: { TZ: 'Asia/Shanghai' },
        },
      }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidates) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await generateAppCandidates('moelin/1panel:v2', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.ok(result.length >= 1);
    assert.ok(result.every((item) => item.template.image === 'moelin/1panel:v2'));
    assert.ok(result.some((item) => item.template.notes?.includes('moelin/1panel:v2')));
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('namespaced 查询 + 外网阻断 + AI 失败：部署事实库仍产出用户仓库的兜底候选（r108 portainer）', async () => {
  const originalFetch = globalThis.fetch;
  // 外网全部阻断（Docker Hub / GitHub 均不可达），只有本地 AI 服务器可达且持续失败。
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('offline test'));
  };
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'ai down' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const candidates = await generateAppCandidates('6053537/portainer', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.ok(candidates.length >= 1, '部署事实兜底必须产出候选');
    const first = candidates[0].template;
    // 兜底候选必须用用户指定的仓库，不得换回内置官方镜像。
    assert.equal(first.image, '6053537/portainer:latest');
    assert.equal(first.imagePinned, true);
    // 部署事实按 Portainer 官方方案校准：9000 Web 入口 + 受控 Docker socket。
    assert.equal(first.webPort, 9000);
    assert.equal(first.dockerSocket, true);
    assert.ok(first.ports.some((port) => port.container === 9000 && port.host === 9000));
    assert.ok(first.volumes.some((volume) => volume.mount === '/data'));
    // 不标注 builtinAppId（镜像仓库与内置不同，前端不得提示“已内置可直接使用”）。
    assert.equal(candidates[0].builtinAppId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('r109：Docker Hub 被阻断时走镜像加速器 registry API 兜底，确认存在并读取 OCI labels', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input);
    // hub.docker.com 网页 API 与 GitHub 全部阻断，模拟 NAS 外网被墙场景。
    if (url.includes('hub.docker.com') || url.includes('api.github.com') || url.includes('raw.githubusercontent.com')) {
      return Promise.resolve(new Response('blocked', { status: 404 }));
    }
    // 加速器 registry API 可达：多架构 index → amd64 manifest → config labels。
    const amd64Digest = 'sha256:' + 'b'.repeat(64);
    const configDigest = 'sha256:' + 'c'.repeat(64);
    if (url.endsWith('/v2/6053537/portainer/manifests/latest')) {
      return Promise.resolve(Response.json({
        mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
        manifests: [
          { digest: 'sha256:' + 'a'.repeat(64), platform: { architecture: 'arm64', os: 'linux' } },
          { digest: amd64Digest, platform: { architecture: 'amd64', os: 'linux' } },
        ],
      }));
    }
    if (url.endsWith(`/v2/6053537/portainer/manifests/${amd64Digest}`)) {
      return Promise.resolve(Response.json({
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        config: { digest: configDigest },
      }));
    }
    if (url.endsWith(`/v2/6053537/portainer/blobs/${configDigest}`)) {
      return Promise.resolve(Response.json({ config: { labels: { 'org.opencontainers.image.description': '用户自维护的 Portainer 分支' } } }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await researchDeployment('6053537/portainer', 'docker.m.daocloud.io');
    const mirror = result.sources.find((source) => source.title === '镜像加速器 · 6053537/portainer:latest');
    assert.ok(mirror, '加速器兜底来源必须存在');
    assert.ok(mirror.excerpt.includes('已通过镜像加速器 registry API 确认镜像 6053537/portainer:latest 存在'));
    assert.ok(mirror.excerpt.includes('用户自维护的 Portainer 分支'));
    assert.ok(result.summary.includes('镜像加速器'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('r109：加速器 registry 返回 404 时给出确定性的“镜像不存在”结论', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('hub.docker.com') || url.includes('api.github.com') || url.includes('raw.githubusercontent.com')) {
      return Promise.resolve(new Response('blocked', { status: 404 }));
    }
    if (url.endsWith('/v2/6053537/portainer/manifests/latest')) {
      return Promise.resolve(new Response('object not found', { status: 404 }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    const result = await researchDeployment('6053537/portainer', 'docker.m.daocloud.io');
    assert.equal(result.sources.length, 0);
    assert.ok(result.summary.includes('不存在'), result.summary);
    assert.ok(result.summary.includes('6053537/portainer:latest'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
