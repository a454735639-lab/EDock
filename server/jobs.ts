import crypto from 'node:crypto';
import type { InstallJob, JobStep } from '../shared/types';

const jobs = new Map<string, InstallJob>();
const MAX_LOGS = 400;
const MAX_JOBS = 80;
const FINISHED_RETENTION_MS = 24 * 60 * 60 * 1000;

/** 只清理已完成任务；正在拉取的大镜像不受时间限制。 */
function pruneJobs(): void {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status !== 'running' && job.finishedAt && now - Date.parse(job.finishedAt) > FINISHED_RETENTION_MS) {
      jobs.delete(job.id);
    }
  }
  if (jobs.size <= MAX_JOBS) return;
  const removable = [...jobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  while (jobs.size > MAX_JOBS && removable.length) jobs.delete(removable.shift()!.id);
}

export function createJob(
  appId: string,
  appName: string,
  steps: Array<{ key: string; label: string }>,
  kind: InstallJob['kind'] = 'install',
): InstallJob {
  pruneJobs();
  const id = crypto.randomBytes(9).toString('base64url');
  const job: InstallJob = {
    id,
    appId,
    appName,
    status: 'running',
    kind,
    steps: steps.map((step) => ({ ...step, status: 'pending' })),
    logs: [`[${new Date().toISOString()}] 任务已创建：${appName}`],
    startedAt: new Date().toISOString(),
  };
  jobs.set(id, job);
  return job;
}

export function getJob(id: string): InstallJob | undefined {
  return jobs.get(id);
}

export function getRunningJobForApp(appId: string): InstallJob | undefined {
  return [...jobs.values()].find((job) => job.appId === appId && job.status === 'running');
}

export function deleteJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.status === 'running') return false;
  return jobs.delete(id);
}

export function listJobs(): InstallJob[] {
  pruneJobs();
  return [...jobs.values()].sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (a.status !== 'running' && b.status === 'running') return 1;
    return Date.parse(b.startedAt) - Date.parse(a.startedAt);
  });
}

export function setStep(id: string, key: string, status: JobStep['status'], message?: string): void {
  const job = jobs.get(id);
  const step = job?.steps.find((item) => item.key === key);
  if (!step) return;
  step.status = status;
  if (message) step.message = message.slice(0, 300);
}

export function appendLog(id: string, line: string): void {
  const job = jobs.get(id);
  if (!job) return;
  job.logs.push(`[${new Date().toISOString()}] ${line.replace(/\r/g, '').slice(0, 500)}`);
  if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
}

export function finishJob(
  id: string,
  status: 'success' | 'error',
  result?: InstallJob['result'],
  error?: string,
  validationResult?: InstallJob['validationResult'],
): void {
  const job = jobs.get(id);
  if (!job) return;
  job.status = status;
  if (validationResult) job.validationResult = validationResult;
  if (status === 'error') {
    const running = job.steps.find((step) => step.status === 'running');
    if (running) {
      running.status = 'error';
      running.message = error?.slice(0, 300);
    }
  }
  job.result = result;
  job.error = error?.slice(0, 500);
  job.finishedAt = new Date().toISOString();
  const label = job.kind === 'validation' ? '验证' : '安装';
  appendLog(id, status === 'success' ? `${label}完成` : `${label}失败：${error ?? '未知错误'}`);
}
