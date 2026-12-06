import assert from 'node:assert/strict';
import test from 'node:test';
import { runTemplateRepairLoop } from '../server/validation-loop';
import { assertValidationGrant, issueValidationGrant, templateHash } from '../server/validation';
import type { AppTemplate } from '../shared/types';

function fixture(): AppTemplate {
  return {
    id: 'loop-demo', name: 'Loop Demo', category: '自定义', icon: 'loop-demo',
    tagline: 'repair loop test', image: 'example/loop-demo:1',
    ports: [{ host: 34567, container: 8080 }], webPort: 8080,
    serviceType: 'web', probe: { type: 'http', port: 8080, path: '/', expectedStatus: [200] },
    volumes: [], env: {}, docs: '#', custom: true, source: 'custom',
  };
}

function failure(message: string, diagnostics = ''): Error {
  return Object.assign(new Error(message), { diagnostics });
}

test('首次失败后经一轮修复重试成功，最终模板与入库哈希一致', async () => {
  const initial = fixture();
  const validated: AppTemplate[] = [];
  const result = await runTemplateRepairLoop(
    initial,
    async (template) => {
      validated.push(template);
      if (template.env.READY !== 'yes') throw failure('missing READY', 'set READY=yes to start');
      return { ok: true as const, probe: 'HTTP /', durationMs: 12 };
    },
    async (template, request) => {
      assert.equal(request.diagnostics, 'set READY=yes to start');
      return {
        template: { ...template, env: { ...template.env, READY: 'yes' } },
        summary: '补齐启动环境变量', changes: ['env.READY'],
      };
    },
  );
  assert.equal(result.runtime.ok, true);
  assert.equal(validated.length, 2);
  assert.equal(result.repairs.length, 1);
  assert.equal(result.template.env.READY, 'yes');
  assert.notEqual(templateHash(result.template), templateHash(initial));
  const grant = issueValidationGrant(result.template);
  assert.equal(grant.hash, templateHash(result.template));
  assert.doesNotThrow(() => assertValidationGrant(result.template, grant.token));
});

test('最多执行两轮修复和三次真实试跑，保留最后一次真实错误', async () => {
  let validations = 0;
  const previousCounts: number[] = [];
  const result = await runTemplateRepairLoop(
    fixture(),
    async () => {
      validations += 1;
      throw failure(`runtime failure ${validations}`, `log ${validations}`);
    },
    async (template, request) => {
      previousCounts.push(request.previousRepairs.length);
      return {
        template: { ...template, env: { ATTEMPT: String(request.attempt) } },
        summary: `attempt ${request.attempt}`,
        changes: ['env.ATTEMPT'],
      };
    },
  );
  assert.equal(validations, 3);
  assert.deepEqual(previousCounts, [0, 1]);
  assert.equal(result.repairs.length, 2);
  assert.equal(result.runtime.ok, false);
  assert.equal(result.runtime.error, 'runtime failure 3');
  assert.match(result.repairStopReason ?? '', /2 次自动修复上限/);
});

test('AI 修复失败时立即停止，不用修复错误覆盖原始运行错误', async () => {
  let validations = 0;
  const result = await runTemplateRepairLoop(
    fixture(),
    async () => { validations += 1; throw failure('original runtime root cause'); },
    async () => { throw new Error('AI endpoint unavailable'); },
  );
  assert.equal(validations, 1);
  assert.equal(result.repairs.length, 0);
  assert.equal(result.runtime.error, 'original runtime root cause');
  assert.match(result.repairStopReason ?? '', /AI endpoint unavailable/);
});

test('多容器项目失败后不调用单容器 AI 修复器', async () => {
  const stack = fixture();
  stack.stack = {
    network: 'edock-loop-demo', webService: 'web',
    services: [{
      id: 'web', name: 'Web', image: stack.image, ports: stack.ports,
      volumes: [], env: {}, network: 'edock-loop-demo',
    }],
  };
  let repairCalls = 0;
  const result = await runTemplateRepairLoop(
    stack,
    async () => { throw failure('stack failed'); },
    async () => { repairCalls += 1; throw new Error('should not run'); },
  );
  assert.equal(repairCalls, 0);
  assert.equal(result.runtime.error, 'stack failed');
  assert.match(result.repairStopReason ?? '', /多容器项目暂不支持/);
});

test('循环编排层拒绝修复器放大权限，并且不执行第二次试跑', async () => {
  let validations = 0;
  const result = await runTemplateRepairLoop(
    fixture(),
    async () => { validations += 1; throw failure('permission failure'); },
    async (template) => ({
      template: { ...template, caps: ['NET_ADMIN'] },
      summary: 'unsafe change', changes: ['caps'],
    }),
  );
  assert.equal(validations, 1);
  assert.equal(result.repairs.length, 0);
  assert.equal(result.runtime.error, 'permission failure');
  assert.match(result.repairStopReason ?? '', /受保护字段 caps/);
});
