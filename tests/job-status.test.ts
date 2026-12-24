import assert from 'node:assert/strict';
import test from 'node:test';
import { isJobDisplaySuccess, shouldNotifyInstallCompletion } from '../shared/job-status';
import type { InstallJob, TemplateValidationReport } from '../shared/types';

function jobFixture(overrides: Partial<InstallJob>): InstallJob {
  return {
    id: 'job-1',
    appId: 'demo',
    appName: 'Demo',
    status: 'running',
    kind: 'install',
    steps: [],
    logs: [],
    startedAt: '2026-12-24T08:00:00.000Z',
    ...overrides,
  };
}

test('入库验证任务不触发全局安装结果提示，安装任务正常触发', () => {
  assert.equal(shouldNotifyInstallCompletion({ kind: 'install' }), true);
  assert.equal(shouldNotifyInstallCompletion({ kind: 'validation' }), false);
});

test('验证通过（canSave=true）显示验证成功，即使 job.result 为空', () => {
  const job = jobFixture({
    kind: 'validation',
    status: 'success',
    validationResult: {
      report: { canSave: true } as TemplateValidationReport,
      template: {} as never,
    },
  });
  assert.equal(isJobDisplaySuccess(job), true);
});

test('真实试跑失败但 job.status=success 的验证任务必须显示失败', () => {
  const job = jobFixture({
    kind: 'validation',
    status: 'success',
    validationResult: {
      report: { canSave: false } as TemplateValidationReport,
      template: {} as never,
    },
  });
  assert.equal(isJobDisplaySuccess(job), false);
  // 兼容旧实例异常返回（无 validationResult）：不伪装成验证成功
  assert.equal(isJobDisplaySuccess(jobFixture({ kind: 'validation', status: 'success' })), false);
});

test('安装任务与失败状态按 job.status 判断', () => {
  assert.equal(isJobDisplaySuccess(jobFixture({ kind: 'install', status: 'success' })), true);
  assert.equal(isJobDisplaySuccess(jobFixture({ kind: 'install', status: 'error' })), false);
  assert.equal(isJobDisplaySuccess(jobFixture({ kind: 'validation', status: 'error' })), false);
  assert.equal(isJobDisplaySuccess(jobFixture({ kind: 'validation', status: 'running' })), false);
});
