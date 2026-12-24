import type { InstallJob } from './types';

/**
 * 只有真实安装任务完成才弹全局安装结果提示并执行安装后刷新。
 * 入库验证任务的结果由验证弹窗（validationResult.report）自行展示；
 * 验证任务的 job.result 恒为空，若误入安装完成逻辑会被当成「安装失败」弹错提示。
 */
export function shouldNotifyInstallCompletion(job: Pick<InstallJob, 'kind'>): boolean {
  return job.kind !== 'validation';
}

/**
 * 任务中心展示用的成功状态：入库验证即使真实试跑失败，job.status 仍为 success
 * （失败原因放在 validationResult.report），需以 report.canSave 为真实结论。
 */
export function isJobDisplaySuccess(
  job: Pick<InstallJob, 'status' | 'kind' | 'validationResult'>,
): boolean {
  if (job.status !== 'success') return false;
  if (job.kind === 'validation') return job.validationResult?.report.canSave === true;
  return true;
}
