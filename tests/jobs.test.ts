import assert from 'node:assert/strict';
import test from 'node:test';
import { createJob, deleteJob, finishJob, getJob, getRunningJobForApp, listJobs } from '../server/jobs';

test('后台安装任务可列表恢复、按应用去重且完成后保留', () => {
  const job = createJob('background-app', 'Background App', [{ key: 'pull', label: '拉取镜像' }]);
  assert.equal(getRunningJobForApp('background-app')?.id, job.id);
  assert.ok(listJobs().some((item) => item.id === job.id));
  finishJob(job.id, 'success', { id: 'background-app', name: 'Background App', status: 'running', message: '安装成功' });
  assert.equal(getRunningJobForApp('background-app'), undefined);
  assert.equal(getJob(job.id)?.status, 'success');
  assert.ok(listJobs().some((item) => item.id === job.id && item.status === 'success'));
});

test('验证任务可保存报告并单独删除，运行中的任务不可删除', () => {
  const job = createJob('validate-demo', 'Demo · 入库验证', [
    { key: 'static', label: '模板安全检查' },
  ], 'validation');
  assert.equal(job.kind, 'validation');
  assert.equal(deleteJob(job.id), false);
  const report = {
    hash: 'a'.repeat(64),
    checkedAt: new Date().toISOString(),
    canSave: true,
    token: 'x'.repeat(32),
    staticChecks: ['通过'],
    ai: { status: 'passed' as const, summary: 'ok', findings: [] },
    runtime: { ok: true as const, probe: 'HTTP /', durationMs: 12 },
  };
  finishJob(job.id, 'success', undefined, undefined, {
    report,
    template: {
      id: 'demo', name: 'Demo', image: 'demo:1', ports: [{ host: 3009, container: 80 }],
      volumes: [], env: {}, custom: true,
      probe: { type: 'http', port: 80, path: '/', timeoutSeconds: 120 },
    },
  });
  assert.equal(getJob(job.id)?.validationResult?.report.canSave, true);
  assert.equal(deleteJob(job.id), true);
  assert.equal(getJob(job.id), undefined);
});
