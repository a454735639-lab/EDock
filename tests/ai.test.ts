import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { completionUrl, generateAppTemplate, repairAppTemplate, testAiConnection } from '../server/ai';
import { sanitizeTemplate } from '../server/template';
import type { AppTemplate, Settings } from '../shared/types';

function settings(baseUrl: string, apiKey = ''): Settings {
  return {
    mirror: 'none',
    customMirror: '',
    dataRoot: '/tmp/edock-test',
    allowedHostPaths: [],
    ai: { baseUrl, apiKey, model: 'test-model' },
    updatedAt: new Date(0).toISOString(),
  };
}

test('OpenAI 兼容地址拼接正确', () => {
  assert.equal(completionUrl('https://api.example.com'), 'https://api.example.com/v1/chat/completions');
  assert.equal(completionUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
  assert.equal(completionUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
});

test('AI 模板支持免 Key、response_format 降级、内容块和字符串端口', async () => {
  const requests: Array<{ authorization?: string; body: { response_format?: unknown } }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { response_format?: unknown };
      requests.push({ authorization: req.headers.authorization, body: parsed });
      if (requests.length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'response_format unsupported' }));
        return;
      }
      const template = {
        template: {
          id: 'memos', name: 'Memos', image: 'neosmemo/memos:stable',
          ports: [{ host: '5230', container: '5230' }],
          volumes: [{ path: 'data', mount: '/var/opt/memos' }],
          env: { MEMOS_PORT: 5230 }, docs: 'https://www.usememos.com/',
        },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(template)}\n\`\`\`` }] } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const template = await generateAppTemplate('添加 Memos', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.equal(template.id, 'memos');
    assert.equal(template.ports[0].host, 5230);
    assert.equal(template.env.MEMOS_PORT, '5230');
    assert.equal(template.source, 'ai');
    assert.equal(requests.length, 2);
    assert.ok(requests[0].body.response_format);
    assert.equal(requests[1].body.response_format, undefined);
    assert.equal(requests[0].authorization, undefined);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('AI 连接测试校验 Chat Completions 响应', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await testAiConnection(settings(`http://127.0.0.1:${address.port}`, 'secret'));
    assert.equal(result.ok, true);
    assert.equal(result.model, 'test-model');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

function repairFixture(): AppTemplate {
  return sanitizeTemplate({
    id: 'repair-demo', name: 'Repair Demo', image: 'nginx:1.26',
    ports: [{ host: 34880, container: 8080 }],
    probe: { type: 'http', port: 8080, path: '/', expectedStatus: [200] },
    volumes: [], env: {}, caps: ['CHOWN'], dockerSocket: true,
    network: 'edock-repair-demo', aliases: ['repair-demo-old'],
    docs: 'https://nginx.org/',
  }, 'custom', { allowDockerSocket: true });
}

async function withRepairResponse(
  response: Record<string, unknown>,
  run: (baseUrl: string, requests: string[], systemPrompts: string[]) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const systemPrompts: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      requests.push(parsed.messages.find((item) => item.role === 'user')?.content ?? '');
      systemPrompts.push(parsed.messages.find((item) => item.role === 'system')?.content ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, requests, systemPrompts);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('AI 修复使用真实错误与日志，身份和权限字段由服务端锁死', async () => {
  const original = repairFixture();
  const output = {
    ...original,
    id: 'changed-id', name: 'Changed Name', image: 'nginx:1.27-alpine',
    env: { REPAIR_TEST_MODE: 'ready', PASSWORD: 'plaintext' },
    caps: ['NET_ADMIN'], dockerSocket: false, networkMode: 'host', noCapDrop: true,
    network: 'edock-other', aliases: ['other'], command: 'sh -c evil', entrypoint: 'sh',
    stack: { network: 'edock-other', webService: 'web', services: [] },
  };
  await withRepairResponse({ summary: '镜像 tag 与启动环境已修正', template: output }, async (baseUrl, requests) => {
    const result = await repairAppTemplate(original, {
      attempt: 1, error: 'container exited', diagnostics: 'permission denied: READY flag missing', previousRepairs: [],
    }, settings(baseUrl));
    assert.equal(result.template.id, original.id);
    assert.equal(result.template.name, original.name);
    assert.equal(result.template.image, 'nginx:1.27-alpine');
    assert.deepEqual(result.template.caps, ['CHOWN']);
    assert.equal(result.template.dockerSocket, true);
    assert.equal(result.template.network, original.network);
    assert.deepEqual(result.template.aliases, original.aliases);
    assert.equal(result.template.stack, undefined);
    assert.equal(result.template.command, undefined);
    assert.equal(result.template.entrypoint, undefined);
    assert.equal(result.template.networkMode, undefined);
    assert.equal(result.template.noCapDrop, undefined);
    assert.equal(result.template.env.PASSWORD, '{RANDOM_PASSWORD}');
    assert.ok(result.changes.includes('image'));
    assert.ok(result.changes.includes('env.REPAIR_TEST_MODE'));
    assert.ok(requests[0].includes('permission denied: READY flag missing'));
  });
});

test('AI 修复没有有效变更时明确终止，不进行无意义重试', async () => {
  const original = repairFixture();
  await withRepairResponse({
    summary: '没有足够证据定位根因',
    template: { ...original, id: 'other', caps: ['NET_ADMIN'], networkMode: 'host', noCapDrop: true },
  }, async (baseUrl) => {
    await assert.rejects(
      repairAppTemplate(original, { attempt: 1, error: 'still failing', previousRepairs: [] }, settings(baseUrl)),
      (error: unknown) => (error as { code?: string }).code === 'AI_REPAIR_NO_CHANGE',
    );
  });
});

test('AI 修复不能把 5xx 伪造成健康状态', async () => {
  const original = repairFixture();
  await withRepairResponse({
    summary: '错误地放宽探针',
    template: { ...original, probe: { ...original.probe, expectedStatus: [200, 500] } },
  }, async (baseUrl) => {
    await assert.rejects(
      repairAppTemplate(original, { attempt: 1, error: 'HTTP 500', previousRepairs: [] }, settings(baseUrl)),
      (error: unknown) => (error as { code?: string }).code === 'AI_REPAIR_PROBE_BYPASS',
    );
  });
});

test('PUID/PGID 降权变量在 CapDrop ALL 下自动补齐 setuid 能力（关键词路径根因）', () => {
  const raw = {
    id: 'trackferry', name: 'Trackferry', image: 'madrays/trackferry:latest',
    ports: [{ host: 18561, container: 18561 }],
    env: { PUID: '1000', PGID: '1000', TZ: 'Asia/Shanghai' },
    docs: '#',
  };
  const first = sanitizeTemplate(raw, 'ai');
  assert.ok(first.caps);
  for (const cap of ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']) {
    assert.ok(first.caps.includes(cap), `应补 ${cap}`);
  }
  assert.ok(first.notes?.includes('已按 PUID/PGID 等降权变量放开'), '应给出确定性说明');
  // 二次清洗（入库前会再走一次）不得累加 caps/notes，否则 TEMPLATE_HASH_CHANGED。
  const second = sanitizeTemplate(first, 'custom');
  assert.deepEqual(second.caps, first.caps);
  assert.equal(second.notes, first.notes);
});

test('无降权变量时不补 cap；privileged/noCapDrop 模板也不补', () => {
  const base = {
    id: 'plain', name: 'Plain', image: 'example/plain:1',
    ports: [{ host: 3000, container: 3000 }],
    env: { TZ: 'Asia/Shanghai' }, docs: '#',
  };
  assert.equal(sanitizeTemplate(base, 'ai').caps, undefined);

  const withPrivileged = sanitizeTemplate({ ...base, env: { PUID: '1000' }, privileged: true }, 'ai', { allowPrivileged: true });
  assert.equal(withPrivileged.caps, undefined);
});

test('Compose 原文 cap_add 经白名单过滤后写入模板，AI 臆造的非法 cap 被丢弃', () => {
  const t = sanitizeTemplate({
    id: 'capapp', name: 'CapApp', image: 'example/capapp:1',
    ports: [{ host: 8080, container: 80 }],
    caps: ['NET_ADMIN', 'SYS_ADMIN', 'net_raw'], docs: '#',
  }, 'ai');
  assert.deepEqual(t.caps, ['NET_ADMIN', 'NET_RAW']);
  assert.ok(!t.caps.includes('SYS_ADMIN'));
});

test('AI 修复入口降权失败：user 被剥离，PUID/PGID 触发最小能力集且产生真实 env 变更', async () => {
  const original = sanitizeTemplate({
    id: 'trackferry', name: 'trackferry', image: 'madrays/trackferry:latest',
    ports: [{ host: 18561, container: 18561 }],
    probe: { type: 'http', port: 18561, path: '/', timeoutSeconds: 120, expectedStatus: [200, 301, 302, 401, 403] },
    volumes: [{ path: 'data', mount: '/data' }],
    env: { TZ: '{TZ}', TRACKFERRY_LISTEN: ':18561' },
    networkMode: 'host', docs: 'https://github.com/madrays/trackferry', notes: 'trackferry host 网络',
  }, 'custom', { allowHostNetwork: true });
  assert.equal(original.caps, undefined);

  const output = {
    ...original,
    user: '1000:1000',
    env: { ...original.env, PUID: '1000', PGID: '1000' },
    notes: `${original.notes}；已按 PUID/PGID 补充运行用户声明。`,
  };
  await withRepairResponse({ summary: '补 PUID/PGID 让服务端自动推导最小降权能力', template: output }, async (baseUrl, _requests, systemPrompts) => {
    const result = await repairAppTemplate(original, {
      attempt: 1,
      error: '容器在验证期间反复重启（最近退出码 1）',
      diagnostics: 'entrypoint: drop privileges setuid/setgid failed: operation not permitted',
      previousRepairs: [],
    }, settings(baseUrl));

    assert.ok(!('user' in result.template), 'user 不得进入修复后模板');
    assert.equal(result.template.env.PUID, '1000');
    assert.equal(result.template.env.PGID, '1000');
    assert.equal(result.template.networkMode, 'host');
    for (const cap of ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']) {
      assert.ok(result.template.caps?.includes(cap), `缺少自动推导能力 ${cap}`);
    }
    assert.ok(result.changes.includes('env.PUID') && result.changes.includes('env.PGID'), '必须真实改变 env 而非只改 notes');
    assert.ok(systemPrompts[0].includes('不支持 user') && systemPrompts[0].includes('"PUID": "1000"'), '修复提示词须明确禁用 user 并给出 PUID 正路');
  });
});

test('AI 单模板生成提示词要求自降权镜像声明 PUID/PGID，生成模板自动获得最小能力集', async () => {
  const systemPrompts: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      systemPrompts.push(parsed.messages.find((item) => item.role === 'system')?.content ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          template: {
            id: 'trackferry', name: 'trackferry', image: 'madrays/trackferry:latest',
            ports: [{ host: 28561, container: 18561 }],
            probe: { type: 'http', path: '/', timeoutSeconds: 120, expectedStatus: [200] },
            volumes: [{ path: 'data', mount: '/data' }],
            env: { TZ: '{TZ}', PUID: '1000', PGID: '1000' },
            docs: 'https://github.com/madrays/trackferry',
          },
        }) } }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const template = await generateAppTemplate('添加 madrays/trackferry', settings(`http://127.0.0.1:${address.port}/v1`));
    assert.ok(systemPrompts[0].includes('不支持 user') && systemPrompts[0].includes('"PUID": "1000"'), '单模板提示词须引导 PUID/PGID 且禁用 user');
    assert.equal(template.env.PUID, '1000');
    assert.ok(template.caps?.includes('SETUID') && template.caps?.includes('CHOWN'));
    assert.ok(!('user' in template));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
