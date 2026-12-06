import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  builtinSubstitutionAllowed,
  generateAppCandidates,
  generateAppTemplate,
  honorRequestedImage,
  optimizeComposeTemplate,
  repairAppTemplate,
  requestedImage,
  stackFromComposeInventory,
  templateFromComposeInventory,
} from '../server/ai';
import { buildComposeInventory } from '../server/compose-import';
import { sanitizeTemplate } from '../server/template';
import { assertValidationGrant, issueValidationGrant } from '../server/validation';
import { runTemplateRepairLoop } from '../server/validation-loop';
import type { AppTemplate, Settings } from '../shared/types';

process.env.EDOCK_DATA_DIR = path.join(os.tmpdir(), 'edock-ai-intent-test');
process.env.EDOCK_PASSWORD = 'ai-intent-test-password';
process.env.EDOCK_SESSION_SECRET = 'ai-intent-test-session-secret';
process.env.EDOCK_HOST_DATA_ROOT = '/srv/docker';

const hostCompose = `services:
  1panel:
    image: moelin/1panel:v2
    network_mode: host
    expose:
      - "10086"
    volumes:
      - ./data:/opt
      - /var/run/docker.sock:/var/run/docker.sock
    environment:
      - TZ=Asia/Shanghai
`;

function settings(baseUrl: string): Settings {
  return {
    mirror: 'none', customMirror: '', dataRoot: '/tmp/edock-test', allowedHostPaths: [],
    ai: { baseUrl, apiKey: '', model: 'test-model' }, updatedAt: new Date(0).toISOString(),
  };
}

async function withAiResponse(
  response: unknown,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      assert.ok(body.includes('system'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('Compose 硬证据保留 1Panel V2 + host，无 ports 时由 expose/Web 证据确定监听端口', () => {
  const inventory = buildComposeInventory(hostCompose);
  assert.equal(inventory.services[0].networkMode, 'host');
  assert.ok(!inventory.warnings.some((item) => item.includes('改为桥接')));
  const template = templateFromComposeInventory(inventory, { webPorts: [10086] });
  assert.ok(template);
  assert.equal(template.image, 'moelin/1panel:v2');
  assert.equal(template.imagePinned, true);
  assert.equal(template.networkMode, 'host');
  assert.deepEqual(template.ports, [{ host: 10086, container: 10086, protocol: 'tcp', label: 'Web 面板' }]);
  assert.equal(template.webPort, 10086);
  assert.equal(template.dockerSocket, true);
});

test('AI 试图把显式 host Compose 改为 V1/bridge 时，确定性转换仍保留 V2/host', async () => {
  await withAiResponse({
    template: {
      id: 'panel-v1', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
      ports: [{ host: 10086, container: 10086 }], volumes: [], env: {},
    },
    notes: ['擅自降级并改为桥接'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(hostCompose, '', settings(baseUrl));
    assert.equal(result.template.image, 'moelin/1panel:v2');
    assert.equal(result.template.imagePinned, true);
    assert.equal(result.template.networkMode, 'host');
    assert.equal(result.template.ports[0].host, 10086);
    assert.ok(result.notes.some((item) => item.includes('host')));
    assert.ok(!result.notes.some((item) => item.includes('实际端口映射')));
  });
});

test('关键词候选全链路不再用 1Panel 内置 V1/bridge 事实覆盖显式 V2 + 官方 host 证据', async () => {
  const originalFetch = globalThis.fetch;
  const readme = `# 1Panel\n访问 http://NAS-IP:10086/entrance\n\`\`\`yaml\n${hostCompose}\`\`\``;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    if (url === 'https://hub.docker.com/v2/repositories/moelin/1panel/tags/v2') {
      return Promise.resolve(Response.json({ description: '1Panel community image', full_description: readme }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  try {
    await withAiResponse([{
      id: 'panel-v2', summary: '用户指定 V2', confidence: 'high',
      template: {
        id: 'panel-v2', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
        ports: [{ host: 10086, container: 10086 }],
        volumes: [{ path: 'data', mount: '/opt' }], env: {},
      },
    }], async (baseUrl) => {
      const candidates = await generateAppCandidates('moelin/1panel:v2', settings(baseUrl));
      assert.ok(candidates.length > 0);
      for (const candidate of candidates) {
        assert.equal(candidate.template.image, 'moelin/1panel:v2');
        assert.equal(candidate.template.imagePinned, true);
        assert.equal(candidate.template.networkMode, 'host');
        assert.ok(!candidate.template.notes?.includes('v1.10.29-lts'));
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('验证清洗、一次性凭证、保存重读和 Compose 全链路保持 V2/host', async () => {
  const evidence = templateFromComposeInventory(buildComposeInventory(hostCompose), { webPorts: [10086] })!;
  const submitted = sanitizeTemplate(evidence, 'custom', { allowDockerSocket: true, allowHostNetwork: true });
  assert.equal(submitted.image, 'moelin/1panel:v2');
  assert.equal(submitted.networkMode, 'host');

  const validation = await import('../server/validation');
  const grant = validation.issueValidationGrant(submitted);
  assert.doesNotThrow(() => validation.assertValidationGrant(submitted, grant.token));
  assert.throws(
    () => validation.assertValidationGrant({ ...submitted, image: 'moelin/1panel:v1.10.29-lts' }, grant.token),
    (error: unknown) => (error as { code?: string }).code === 'TEMPLATE_HASH_CHANGED',
  );

  const store = await import('../server/store');
  store.saveCustomApp(submitted);
  const reloaded = store.getCustomApps().find((item) => item.id === submitted.id);
  assert.ok(reloaded);
  assert.equal(reloaded.image, 'moelin/1panel:v2');
  assert.equal(reloaded.imagePinned, true);
  assert.equal(reloaded.networkMode, 'host');

  const docker = await import('../server/docker');
  const document = parse(docker.generateCompose(reloaded)) as {
    services: Record<string, { image: string; network_mode?: string; ports?: unknown }>;
  };
  const service = document.services[reloaded.id];
  assert.equal(service.image, 'moelin/1panel:v2');
  assert.equal(service.network_mode, 'host');
  assert.equal(service.ports, undefined, 'host Compose 不能生成 ports 映射段');
});

test('AI 自报 host 默认仍被剥离；用户明确提交时才由受控入口放行', () => {
  const raw = {
    id: 'host-intent', name: 'Host Intent', image: 'nginx:1.27-alpine',
    ports: [{ host: 38080, container: 80 }], volumes: [], env: {}, networkMode: 'host',
  };
  assert.equal(sanitizeTemplate(raw, 'ai').networkMode, undefined);
  const explicit = sanitizeTemplate(raw, 'custom', { allowHostNetwork: true });
  assert.equal(explicit.networkMode, 'host');
  assert.deepEqual(explicit.ports.map((item) => [item.host, item.container]), [[80, 80]]);
  assert.match(explicit.notes ?? '', /host/);
});

test('自动修复不能把锁定的 V2/host 偷换为 V1/bridge，原始运行错误必须保留', async () => {
  const original = templateFromComposeInventory(buildComposeInventory(hostCompose), { webPorts: [10086] })!;
  await withAiResponse({
    summary: '试图通过降级伪造修复', template: {
      ...original, image: 'moelin/1panel:v1.10.29-lts', networkMode: undefined,
      ports: [{ host: 24086, container: 10086 }], env: { READY: 'yes' },
    },
  }, async (baseUrl) => {
    await assert.rejects(
      repairAppTemplate(original, { attempt: 1, error: 'V2 SSH lock failure', previousRepairs: [] }, settings(baseUrl)),
      (error: unknown) => (error as { code?: string }).code === 'AI_REPAIR_IMAGE_LOCKED',
    );
  });

  let validations = 0;
  const loop = await runTemplateRepairLoop(
    original,
    async () => { validations += 1; throw new Error('V2 SSH lock failure'); },
    async (template) => ({
      template: { ...template, image: 'moelin/1panel:v1.10.29-lts', networkMode: undefined },
      summary: '非法降级', changes: ['image', 'networkMode'],
    }),
  );
  assert.equal(validations, 1);
  assert.equal(loop.template.image, 'moelin/1panel:v2');
  assert.equal(loop.template.networkMode, 'host');
  assert.equal(loop.runtime.ok, false);
  assert.equal(loop.runtime.error, 'V2 SSH lock failure');
});

test('自动修复可调整环境变量，但必须恢复原 host 与镜像锁元数据', async () => {
  const original = templateFromComposeInventory(buildComposeInventory(hostCompose), { webPorts: [10086] })!;
  await withAiResponse({
    summary: '只补环境变量', template: {
      ...original, networkMode: undefined, imagePinned: undefined,
      env: { ...original.env, READY: 'yes' },
    },
  }, async (baseUrl) => {
    const repaired = await repairAppTemplate(
      original,
      { attempt: 1, error: 'missing READY', previousRepairs: [] },
      settings(baseUrl),
    );
    assert.equal(repaired.template.image, 'moelin/1panel:v2');
    assert.equal(repaired.template.imagePinned, true);
    assert.equal(repaired.template.networkMode, 'host');
    assert.equal(repaired.template.env.READY, 'yes');
  });
});

test('多服务 Compose 含 host 时明确拒绝，不静默改成 bridge 栈', () => {
  const inventory = buildComposeInventory(`services:
  web:
    image: example/web:1
    network_mode: host
    ports: ["3000:3000"]
  db:
    image: example/db:1
    ports: ["5432:5432"]
`);
  assert.throws(
    () => templateFromComposeInventory(inventory, { webPorts: [3000] }),
    (error: unknown) => (error as { code?: string }).code === 'COMPOSE_IMPORT_HOST_STACK_UNSUPPORTED',
  );
  assert.throws(
    () => stackFromComposeInventory(inventory, { webPorts: [3000] }),
    (error: unknown) => (error as { code?: string }).code === 'COMPOSE_IMPORT_HOST_STACK_UNSUPPORTED',
  );
});

test('旧版直接生成入口也尊重显式镜像版本，不留下未加锁的旁路', async () => {
  await withAiResponse({
    id: 'panel-direct', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
    ports: [{ host: 10086, container: 10086 }], volumes: [], env: {},
  }, async (baseUrl) => {
    const template = await generateAppTemplate('moelin/1panel:v2', settings(baseUrl));
    assert.equal(template.image, 'moelin/1panel:v2');
    assert.equal(template.imagePinned, true);
    assert.ok(!template.notes?.includes('v1.10.29-lts'));
  });
});

test('其它已知部署应用的显式 tag 同样贯穿候选与验证清洗，不是 1Panel 特判', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  const cases = [
    {
      query: 'fnsys/dockhand:v9.8.7', id: 'dockhand-explicit', name: 'Dockhand',
      fallbackImage: 'fnsys/dockhand:latest', host: 24000, container: 3000,
    },
    {
      query: 'ghcr.io/gamosoft/notediscovery:v9.8.7', id: 'notediscovery-explicit', name: 'NoteDiscovery',
      fallbackImage: 'ghcr.io/gamosoft/notediscovery:latest', host: 8025, container: 8000,
    },
  ];
  try {
    for (const item of cases) {
      await withAiResponse([{
        id: item.id, summary: '显式版本测试', confidence: 'high',
        template: {
          id: item.id, name: item.name, image: item.fallbackImage,
          ports: [{ host: item.host, container: item.container }], volumes: [], env: {},
        },
      }], async (baseUrl) => {
        const candidates = await generateAppCandidates(item.query, settings(baseUrl));
        assert.ok(candidates.length > 0);
        for (const candidate of candidates) {
          assert.equal(candidate.template.image, item.query);
          assert.equal(candidate.template.imagePinned, true);
          const submitted = sanitizeTemplate(candidate.template, 'custom', {
            allowDockerSocket: true,
            allowHostNetwork: true,
          });
          assert.equal(submitted.image, item.query);
          assert.equal(submitted.imagePinned, true);
        }
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('外网检索不可得时，显式 v2 候选仍按官方部署拓扑保留 host，不回退为 bridge 端口映射', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('127.0.0.1')) return originalFetch(input, init);
    // 模拟 NAS 容器访问 Docker Hub / GitHub 全部失败的真实情况。
    return Promise.reject(new Error('fetch failed'));
  };
  try {
    await withAiResponse([{
      id: 'panel-v2-offline', summary: '公开检索失败，以下基于模型知识', confidence: 'low',
      template: {
        id: '1panel', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
        ports: [{ host: 10086, container: 10086 }], volumes: [], env: {},
        probe: { type: 'tcp', path: '', port: 10086, timeoutSeconds: 120, expectedStatus: [200] },
      },
    }], async (baseUrl) => {
      const candidates = await generateAppCandidates('moelin/1panel:v2', settings(baseUrl));
      const pinned = candidates.filter((item) => item.template.image === 'moelin/1panel:v2');
      assert.ok(pinned.length > 0, '显式 v2 候选不能因 AI 回退质量问题而全部丢失');
      for (const candidate of pinned) {
        assert.equal(candidate.template.imagePinned, true);
        assert.equal(candidate.template.networkMode, 'host', '官方 host 拓扑不能因外网缺失丢失');
        assert.equal(candidate.template.probe?.path, '/entrance');
      }
      assert.ok(pinned.every((item) => (item.template.notes ?? '').includes('host')));
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('未显式指定 tag 时，默认候选仍为已验证的 V1 bridge 方案，官方拓扑不越权', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('127.0.0.1')) return originalFetch(input, init);
    return Promise.reject(new Error('fetch failed'));
  };
  try {
    await withAiResponse([{
      id: 'panel-default', summary: '默认查询', confidence: 'low',
      template: {
        id: '1panel', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
        ports: [{ host: 10086, container: 10086 }], volumes: [], env: {},
      },
    }], async (baseUrl) => {
      const candidates = await generateAppCandidates('1panel', settings(baseUrl));
      const defaulted = candidates.filter((item) => item.template.image === 'moelin/1panel:v1.10.29-lts');
      assert.ok(defaulted.length > 0);
      for (const candidate of defaulted) {
        assert.equal(candidate.template.networkMode, undefined, '默认方案保持 bridge，host 仅服务显式意图');
        assert.notEqual(candidate.template.imagePinned, true);
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('官方 host Compose 用 env PORT 声明端口（无 ports/expose）时，AI 结果不可用也由确定性证据兜底成功', async () => {
  const officialCompose = `services:
  1panel:
    image: moelin/1panel:v2
    container_name: 1panel-v2
    restart: always
    network_mode: host
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /opt:/opt
    environment:
      - TZ=Asia/Shanghai
      - PORT=10086
`;
  await withAiResponse({
    template: {
      id: '1panel', name: '1Panel', image: 'moelin/1panel:v2', networkMode: 'host', webPort: 10086,
      volumes: [{ path: 'data', mount: '/opt' }], env: { TZ: 'Asia/Shanghai' },
      probe: { type: 'http', port: 10086, path: '/entrance', timeoutSeconds: 120, expectedStatus: [200] },
    },
    notes: ['host 网络，无端口映射'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(officialCompose, '', settings(baseUrl));
    assert.equal(result.template.image, 'moelin/1panel:v2');
    assert.equal(result.template.imagePinned, true);
    assert.equal(result.template.networkMode, 'host');
    assert.equal(result.template.ports[0].container, 10086, '监听端口必须来自 Compose env PORT');
    assert.ok(!result.template.notes?.includes('改为桥接'));
  });
});

test('host Compose 完全无端口证据且 AI 模板缺 ports 时，报出带字段明细的错误而非"参数校验失败"', async () => {
  const bareCompose = `services:
  worker:
    image: example/worker:1
    network_mode: host
    volumes:
      - ./data:/data
`;
  await withAiResponse({
    template: {
      id: 'worker', name: 'Worker', image: 'example/worker:1',
      volumes: [{ path: 'data', mount: '/data' }], env: {},
    },
    notes: [],
  }, async (baseUrl) => {
    await assert.rejects(
      optimizeComposeTemplate(bareCompose, '', settings(baseUrl)),
      (error: unknown) => (error as { code?: string }).code === 'AI_TEMPLATE_INVALID'
        && /ports/.test((error as { message?: string }).message ?? ''),
    );
  });
});

test('docker run 命令与 Compose 同等对待：--network host 为硬证据，AI 只润色不推翻', async () => {
  const runCommand = `docker run -d \\
  --name netdata \\
  --network host \\
  --pid host \\
  --restart unless-stopped \\
  -v netdataconfig:/etc/netdata \\
  -v netdatalib:/var/lib/netdata \\
  -v /proc:/host/proc:ro \\
  -v /sys:/host/sys:ro \\
  netdata/netdata`;
  await withAiResponse({
    template: {
      id: 'netdata', name: 'Netdata', image: 'netdata/netdata',
      ports: [{ host: 19999, container: 19999 }], volumes: [], env: {},
    },
    notes: ['实时性能监控面板'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'netdata/netdata');
    assert.equal(result.template.networkMode, 'host', 'CLI 的 --network host 必须保留');
    assert.equal(result.template.ports[0].container, 19999);
    assert.ok(result.notes.some((item) => item.includes('--pid host')), '受限能力差异必须如实告知');
  });
});

test('docker run 显式 tag 进入版本锁：有证据时 AI 换镜像被自动纠正，无证据时由 CLI 原文重建', async () => {
  const runCommand = 'docker run -d --name panel -p 10086:10086 moelin/1panel:v2';
  // 有端口证据：AI 擅自换成 V1 会被确定性证据纠正回 V2。
  await withAiResponse({
    template: {
      id: 'panel', name: '1Panel', image: 'moelin/1panel:v1.10.29-lts',
      ports: [{ host: 10086, container: 10086 }], volumes: [], env: {},
    },
    notes: ['试图换成 V1'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'moelin/1panel:v2');
    assert.equal(result.template.imagePinned, true, 'CLI 显式 tag 必须锁定');
  });
  // 无端口证据且无已知部署事实：AI 换镜像触发拒绝后，由 CLI 原文 + AI 端口提示确定性重建，意图不受影响。
  const hostRunCommand = 'docker run -d --name worker --network host example/worker:1';
  await withAiResponse({
    template: {
      id: 'worker', name: 'Worker', image: 'example/other:9',
      ports: [{ host: 3000, container: 3000 }], volumes: [], env: {},
    },
    notes: ['试图换镜像'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(hostRunCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'example/worker:1', '镜像必须回到 CLI 原文');
    assert.equal(result.template.imagePinned, true);
    assert.equal(result.template.networkMode, 'host');
    assert.ok(result.notes.some((item) => item.includes('未通过校验')));
  });
});

test('docker run 端口映射应用走 bridge 证据链，AI 结果不可用时回落确定性转换', async () => {
  const runCommand = 'docker run -d --name dozzle -p 8080:8080 -v /var/run/docker.sock:/var/run/docker.sock amir20/dozzle:latest';
  await withAiResponse({
    template: { id: 'dozzle', name: 'Dozzle', volumes: [], env: {} },
    notes: [],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'amir20/dozzle:latest');
    assert.equal(result.template.networkMode, undefined);
    assert.equal(result.template.ports[0].container, 8080, '容器端口来自 CLI 的 -p 映射');
    assert.ok(Number.isInteger(result.template.ports[0].host), '宿主端口由冲突启发式确定（8080 属常见冲突端口会被重映射，与 Compose 路径一致）');
    assert.ok(result.notes.some((item) => item.includes('未通过校验')));
  });
});

test('CLI host 命令且 AI 结果缺 ports 时，用 AI 端口提示从原文重建确定性模板', async () => {
  const runCommand = `docker run -d \\
  --name netdata \\
  --network host \\
  -v netdataconfig:/etc/netdata \\
  -v /proc:/host/proc:ro \\
  netdata/netdata`;
  await withAiResponse({
    template: {
      id: 'netdata', name: 'Netdata', image: 'netdata/netdata', webPort: 19999,
      volumes: [{ bad: 'shape' }], env: {},
    },
    notes: ['host 网络监控面板'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'netdata/netdata', '镜像必须来自 CLI 原文而非 AI');
    assert.equal(result.template.networkMode, 'host');
    assert.equal(result.template.ports[0].container, 19999, '监听端口来自 AI 提示值');
    assert.ok(result.template.volumes.length >= 2, '挂载结构来自 CLI 原文确定性重建');
    assert.ok(result.notes.some((item) => item.includes('未通过校验')));
  });
});

test('docker run --privileged 与 --device 按部署原文保留，AI 不能新增也不能删除', async () => {
  const runCommand = `docker run -d \\
  --name jellyfin \\
  --privileged \\
  --device /dev/dri:/dev/dri \\
  --device /dev/ttyUSB0 \\
  -p 8096:8096 \\
  -v ./config:/config \\
  jellyfin/jellyfin:latest`;
  // AI 试图删掉 privileged 与 devices：证据链必须原样恢复。
  await withAiResponse({
    template: {
      id: 'jellyfin', name: 'Jellyfin', image: 'jellyfin/jellyfin:latest',
      ports: [{ host: 8096, container: 8096 }], volumes: [], env: {},
      notes: '试图移除 privileged 与设备',
    },
    notes: ['试图移除 privileged 与设备'],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.image, 'jellyfin/jellyfin:latest');
    assert.equal(result.template.privileged, true, '--privileged 是部署原文硬证据，AI 不能删除');
    assert.deepEqual(result.template.devices, ['/dev/dri:/dev/dri:rwm', '/dev/ttyUSB0:/dev/ttyUSB0:rwm']);
  });
});

test('privileged 模板默认清洗剥离、受控入口放行；生成 Compose 不再叠加 cap_drop/security_opt', async () => {
  const raw = {
    id: 'test-priv', name: 'PrivApp', image: 'example/app:1',
    ports: [{ host: 8080, container: 8080 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: {},
    devices: ['/dev/dri:/dev/dri:rwm'],
    privileged: true,
  };
  // 默认清洗（AI 自报路径）：剥离。
  const stripped = sanitizeTemplate(raw, 'ai');
  assert.equal(stripped.privileged, undefined);
  assert.equal(stripped.devices, undefined);
  // 用户明确提交的受控入口：放行。
  const allowed = sanitizeTemplate(raw, 'custom', { allowDevices: true, allowPrivileged: true });
  assert.equal(allowed.privileged, true);
  assert.deepEqual(allowed.devices, ['/dev/dri:/dev/dri:rwm']);
  // Compose 生成：privileged 与 cap_drop/security_opt 互斥。
  const docker = await import('../server/docker');
  const compose = parse(docker.generateCompose(allowed)) as {
    services: Record<string, { privileged?: boolean; devices?: string[]; cap_drop?: string[]; security_opt?: string[] }>;
  };
  const service = compose.services['edock-test-priv'] ?? Object.values(compose.services)[0];
  assert.equal(service.privileged, true);
  assert.deepEqual(service.devices, ['/dev/dri:/dev/dri:rwm']);
  assert.equal(service.cap_drop, undefined, 'privileged 与 cap_drop 在 Docker 层互斥');
  assert.equal(service.security_opt, undefined);
});

test('docker run --device 但无 privileged 时，正常保留设备且 cap_drop 仍在', async () => {
  const runCommand = 'docker run -d --name gpu-app --device /dev/dri:/dev/dri -p 3000:3000 example/gpu:2';
  await withAiResponse({
    template: {
      id: 'gpu-app', name: 'GPU', image: 'example/gpu:2',
      ports: [{ host: 3000, container: 3000 }], volumes: [], env: {},
    },
    notes: [],
  }, async (baseUrl) => {
    const result = await optimizeComposeTemplate(runCommand, '', settings(baseUrl));
    assert.equal(result.template.privileged, undefined);
    assert.deepEqual(result.template.devices, ['/dev/dri:/dev/dri:rwm']);
    assert.equal(result.template.imagePinned, true);
    const dockerMod = await import('../server/docker');
    const compose = parse(dockerMod.generateCompose(result.template)) as {
      services: Record<string, { devices?: string[]; cap_drop?: string[] }>;
    };
    const service = Object.values(compose.services)[0];
    assert.deepEqual(service.devices, ['/dev/dri:/dev/dri:rwm']);
    assert.deepEqual(service.cap_drop, ['ALL'], '未 privileged 时安全基线不变');
  });
});

test('无部署原文证据时 AI 自报 privileged/devices 被剥离，修复也不能恢复', async () => {
  const raw = {
    id: 'ai-priv', name: 'AI Priv', image: 'example/app:1',
    ports: [{ host: 8080, container: 8080 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: {},
    devices: ['/dev/dri:/dev/dri:rwm'],
    privileged: true,
  };
  const stripped = sanitizeTemplate(raw, 'ai');
  assert.equal(stripped.privileged, undefined);
  assert.equal(stripped.devices, undefined);
  const template = sanitizeTemplate({
    id: 'ai-priv', name: 'AI Priv', image: 'example/app:1',
    ports: [{ host: 8080, container: 8080 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: {},
  }, 'custom', { allowDevices: true, allowPrivileged: true });
  assert.equal(template.privileged, undefined, '原文没有 privileged 时受控入口也不该凭空产生');
});

test('sanitize 幂等：host+privileged+devices 模板重复清洗结果一致（入库二次清洗不改变哈希）', () => {
  const raw = {
    id: 'idem-check', name: 'IdemApp', image: 'example/app:1',
    ports: [{ host: 8080, container: 8080 }],
    volumes: [{ path: 'data', mount: '/data' }],
    env: {},
    networkMode: 'host' as const,
    devices: ['/dev/dri:/dev/dri:rwm', '/dev/ttyUSB0:/dev/ttyUSB0'],
    privileged: true as const,
    notes: '用户自定义说明',
    imagePinned: true,
  };
  const options = { allowDockerSocket: true, allowHostNetwork: true, allowDevices: true, allowPrivileged: true };
  const first = sanitizeTemplate(raw, 'custom', options);
  // 验证路径：safe 会被 routes 加上 category: '自定义' 后再次进入流程；模拟入库时的第二次清洗。
  const second = sanitizeTemplate({ ...first, category: '自定义' }, 'custom', options);
  assert.deepEqual(second, first, '第二次清洗必须与第一次完全一致，否则凭证哈希校验失败');
  // 第三次也应稳定（防回归）。
  const third = sanitizeTemplate(second, 'custom', options);
  assert.deepEqual(third, first);
  // 说明只追加一次，且保留了用户原始说明。
  assert.match(first.notes ?? '', /^用户自定义说明；/);
  assert.equal((first.notes?.match(/host 网络已保留/g) ?? []).length, 1);
  assert.equal((first.notes?.match(/privileged 模式已按部署原文保留/g) ?? []).length, 1);
  assert.equal((first.notes?.match(/宿主设备透传已按部署原文保留/g) ?? []).length, 1);
});

test('凭证往返：验证时签发的哈希在入库二次清洗后仍能通过校验（TEMPLATE_HASH_CHANGED 不再误报）', () => {
  const raw = {
    id: 'grant-roundtrip', name: 'GrantApp', image: 'netdata/netdata:latest',
    ports: [{ host: 19999, container: 19999 }],
    volumes: [{ path: 'netdata-config', mount: '/etc/netdata' }],
    env: {},
    networkMode: 'host' as const,
    devices: ['/dev/dri:/dev/dri:rwm'],
    privileged: true as const,
    imagePinned: true,
  };
  const options = { allowDockerSocket: true, allowHostNetwork: true, allowDevices: true, allowPrivileged: true };
  // 验证入口：第一次清洗并签发一次性凭证。
  const validated = sanitizeTemplate(raw, 'custom', options);
  const grant = issueValidationGrant(validated);
  // 入库入口：对客户端回传的同一模板再做一次清洗，必须通过哈希校验。
  const resubmitted = sanitizeTemplate(validated, 'custom', options);
  assert.doesNotThrow(() => assertValidationGrant(resubmitted, grant.token));
});

test('用户显式提交 Docker socket 挂载：受控入口转为 dockerSocket 能力，普通数据目录剥离 socket', () => {
  const options = { allowDockerSocket: true };
  // 标准写法：mount 指向 socket。
  const standard = sanitizeTemplate({
    id: 'sock-app', name: 'SockApp', image: 'portainer/portainer-ce:latest',
    ports: [{ host: 9443, container: 9443 }],
    volumes: [
      { path: 'data', mount: '/data' },
      { path: 'sock', mount: '/var/run/docker.sock' },
    ],
    env: {},
  }, 'custom', options);
  assert.equal(standard.dockerSocket, true, '用户显式提交的 socket 挂载应转为受控能力');
  assert.equal(standard.volumes.some((volume) => volume.mount.includes('docker.sock')), false, 'socket 不能作为普通数据目录挂载');
  assert.deepEqual(standard.volumes.map((volume) => volume.mount), ['/data']);

  // 编辑模式畸形写法：把完整挂载字符串填进数据目录 path 字段，不应抛 schema 错误。
  const malformed = sanitizeTemplate({
    id: 'sock-app2', name: 'SockApp2', image: 'portainer/portainer-ce:latest',
    ports: [{ host: 9443, container: 9443 }],
    volumes: [
      { path: '/var/run/docker.sock:/var/run/docker.sock', mount: '/var/run/docker.sock' },
    ],
    env: {},
  }, 'custom', options);
  assert.equal(malformed.dockerSocket, true);
  assert.equal(malformed.volumes.length, 0);

  // AI 源无受控授权：能力不授予，socket 挂载仍被剥离（AI 不能借 volume 走后门）。
  const aiStripped = sanitizeTemplate({
    id: 'sock-ai', name: 'SockAI', image: 'example/agent:1',
    ports: [{ host: 3000, container: 3000 }],
    volumes: [{ path: 'sock', mount: '/var/run/docker.sock' }],
    env: {},
  }, 'ai');
  assert.equal(aiStripped.dockerSocket, undefined);
  assert.equal(aiStripped.volumes.length, 0);

  // 幂等：转换结果再次清洗不变化。
  const again = sanitizeTemplate(standard, 'custom', options);
  assert.deepEqual(again, standard);
});

// 确保此文件的测试不会把夹具误认为已真实运行成功。
void (null as AppTemplate | null);

test('带命名空间但无 tag 的查询是显式仓库选择：候选不得被内置官方镜像顶替', () => {
  // r107 回归：用户输入 6053537/portainer，候选却被换成内置 portainer/portainer-ce:2.33.0。
  const wanted = requestedImage('6053537/portainer');
  assert.ok(wanted);
  assert.equal(wanted.namespaced, true, 'owner/name 应识别为命名空间显式选择');
  assert.equal(wanted.explicit, false, '未带 tag 不算显式版本');
  assert.equal(wanted.full, '6053537/portainer:latest');

  // 内置官方镜像仓库不同 → 不能顶替。
  const officialBuiltin = { image: 'portainer/portainer-ce:2.33.0' };
  assert.equal(builtinSubstitutionAllowed(officialBuiltin, wanted), false, '不同仓库的内置模板不得顶替用户指定仓库');
  assert.equal(builtinSubstitutionAllowed(officialBuiltin, requestedImage('portainer')), true, '单词项目名查询仍可用内置模板');
  assert.equal(builtinSubstitutionAllowed({ image: 'moelin/1panel:latest' }, requestedImage('moelin/1panel:v2')), false, '显式 tag 不同不得顶替');
  assert.equal(builtinSubstitutionAllowed({ image: 'moelin/1panel:latest' }, requestedImage('moelin/1panel')), true, '同仓库无 tag 可走已验证默认方案');
});

test('命名空间仓库锁：honorRequestedImage 未指定 tag 时锁仓库与证据版本，不改写官方 tag', () => {
  // 候选被校准成官方镜像（仓库不同）→ 不动，交给候选过滤剔除。
  const official = { image: 'portainer/portainer-ce:2.33.0', notes: undefined as string | undefined, imagePinned: undefined as boolean | undefined };
  assert.equal(honorRequestedImage(official, '6053537/portainer').image, 'portainer/portainer-ce:2.33.0');

  // 候选保留了用户仓库且版本来自官方资料（beta）→ 原样保留并锁定，不得改写成 latest。
  const evidence = { image: '6053537/portainer:beta', notes: '' as string | undefined, imagePinned: undefined as boolean | undefined };
  const locked = honorRequestedImage(evidence, '6053537/portainer');
  assert.equal(locked.image, '6053537/portainer:beta');
  assert.equal(locked.imagePinned, true);
  assert.ok(locked.notes?.includes('6053537/portainer:beta'));

  // latest 同样只加锁不改写。
  const already = { image: '6053537/portainer:latest', notes: undefined as string | undefined, imagePinned: undefined as boolean | undefined };
  const pinned = honorRequestedImage(already, '6053537/portainer');
  assert.equal(pinned.image, '6053537/portainer:latest');
  assert.equal(pinned.imagePinned, true);

  // 单词查询不触发仓库锁。
  const plain = { image: 'nginx:1.27', notes: undefined as string | undefined, imagePinned: undefined as boolean | undefined };
  assert.equal(honorRequestedImage(plain, 'nginx').image, 'nginx:1.27');
  assert.notEqual(honorRequestedImage(plain, 'nginx').imagePinned, true);
});

test('内置 ID 冲突确定性让位：portainer → portainer-custom，不再要求用户改名', async () => {
  const { resolveBuiltinIdConflict } = await import('../server/routes');
  // 内置模板卸载后 ID 仍属内置目录（编译进程序，卸载不释放），自定义应用撞上时自动让位。
  const colliding = resolveBuiltinIdConflict({
    id: 'portainer', name: 'Portainer 自定义', image: '6053537/portainer:latest',
    ports: [{ host: 24910, container: 9000 }], volumes: [], env: {},
  } as AppTemplate);
  assert.equal(colliding.template.id, 'portainer-custom');
  assert.deepEqual(colliding.adjusted, { from: 'portainer', to: 'portainer-custom' });

  // 无冲突的 ID 原样返回，不产生调整信息。
  const untouched = resolveBuiltinIdConflict({
    id: 'my-dashboard', name: 'My Dashboard', image: 'example/app:1',
    ports: [{ host: 3000, container: 80 }], volumes: [], env: {},
  } as AppTemplate);
  assert.equal(untouched.template.id, 'my-dashboard');
  assert.equal(untouched.adjusted, undefined);

  // 幂等：让位后的 ID 再次解析不变化。
  const again = resolveBuiltinIdConflict(colliding.template);
  assert.equal(again.template.id, 'portainer-custom');
  assert.equal(again.adjusted, undefined);
});

test('ID 让位贯穿凭证链：清洗 + 让位后签发凭证，入库再清洗 + 再让位仍通过哈希校验', async () => {
  const { resolveBuiltinIdConflict } = await import('../server/routes');
  const options = { allowDockerSocket: true, allowHostNetwork: true, allowDevices: true, allowPrivileged: true };
  // 模拟 /apps/validate：清洗 → 让位 → 验证通过后签发凭证。
  const validated = resolveBuiltinIdConflict(sanitizeTemplate({
    id: 'portainer', name: 'Portainer 自定义', image: '6053537/portainer:latest',
    ports: [{ host: 24910, container: 9000 }], volumes: [{ path: 'data', mount: '/data' }], env: {},
  }, 'custom', options)).template;
  const grant = issueValidationGrant(validated);
  // 模拟 /apps/custom：客户端回传同一模板，服务端再做一次清洗 + 让位，必须通过哈希校验。
  const resubmitted = resolveBuiltinIdConflict(sanitizeTemplate(validated, 'custom', options)).template;
  assert.doesNotThrow(() => assertValidationGrant(resubmitted, grant.token));
});
