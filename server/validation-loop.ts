import type { AppTemplate, TemplateRepairRecord, TemplateValidationReport } from '../shared/types';

export const MAX_TEMPLATE_REPAIR_ATTEMPTS = 2;

interface RuntimeSuccess {
  ok: true;
  durationMs: number;
  probe: string;
}

interface RepairRequest {
  attempt: number;
  error: string;
  diagnostics?: string;
  previousRepairs: TemplateRepairRecord[];
}

interface RepairResult {
  template: AppTemplate;
  summary: string;
  changes: string[];
}

interface RepairLoopHooks {
  progress?: (message: string) => void;
  log?: (message: string) => void;
}

export interface RepairLoopResult {
  template: AppTemplate;
  runtime: TemplateValidationReport['runtime'];
  repairs: TemplateRepairRecord[];
  repairStopReason?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 第二道边界：即使未来替换修复器，也不能借自动修复改变应用身份或放大权限。 */
function assertRepairBoundary(before: AppTemplate, after: AppTemplate): void {
  const lockedFields: Array<keyof AppTemplate> = [
    'id', 'name', 'caps', 'dockerSocket', 'networkMode', 'imagePinned', 'noCapDrop',
    'devices', 'privileged', 'network', 'aliases', 'command', 'entrypoint',
  ];
  for (const field of lockedFields) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      throw new Error(`修复结果试图修改受保护字段 ${String(field)}`);
    }
  }
  if (before.imagePinned && before.image !== after.image) {
    throw new Error(`修复结果试图更换用户显式锁定的镜像 ${before.image}`);
  }
  if (after.stack) throw new Error('单容器修复不能新增多容器结构');
}

/**
 * 真实试跑失败后最多修复两次，即最多三次真实运行。
 * 每一次修复都由调用方重新执行安全校验；这里只编排流程并保留最后的真实错误。
 */
export async function runTemplateRepairLoop(
  initial: AppTemplate,
  validate: (template: AppTemplate) => Promise<RuntimeSuccess>,
  repair: (template: AppTemplate, request: RepairRequest) => Promise<RepairResult>,
  hooks: RepairLoopHooks = {},
): Promise<RepairLoopResult> {
  let current = initial;
  let durationMs = 0;
  const repairs: TemplateRepairRecord[] = [];

  for (let runtimeAttempt = 0; ; runtimeAttempt += 1) {
    const probe = current.probe?.type.toUpperCase() ?? 'HTTP';
    hooks.progress?.(runtimeAttempt === 0
      ? '正在拉取镜像并执行真实探针'
      : `正在使用第 ${runtimeAttempt} 轮修复模板重新试跑`);
    const started = Date.now();
    try {
      const result = await validate(current);
      durationMs += result.durationMs;
      hooks.log?.(`真实试跑通过：${result.probe}${runtimeAttempt ? `（经过 ${runtimeAttempt} 轮自动修复）` : ''}`);
      return {
        template: current,
        runtime: { ok: true, probe: result.probe, durationMs },
        repairs,
      };
    } catch (error) {
      durationMs += Date.now() - started;
      const failure = errorMessage(error);
      const diagnostics = error && typeof error === 'object'
        ? String((error as Error & { diagnostics?: unknown }).diagnostics ?? '').slice(0, 12000) || undefined
        : undefined;
      hooks.log?.(`第 ${runtimeAttempt + 1} 次真实试跑失败：${failure}`);
      const failedRuntime = {
        ok: false,
        probe,
        durationMs,
        error: failure,
      } satisfies TemplateValidationReport['runtime'];

      if (current.stack) {
        return {
          template: current,
          runtime: failedRuntime,
          repairs,
          repairStopReason: '多容器项目暂不支持 AI 自动修复，已保留本次真实错误。',
        };
      }
      if (repairs.length >= MAX_TEMPLATE_REPAIR_ATTEMPTS) {
        return {
          template: current,
          runtime: failedRuntime,
          repairs,
          repairStopReason: `已达到 ${MAX_TEMPLATE_REPAIR_ATTEMPTS} 次自动修复上限，请根据最后一次真实错误手动调整。`,
        };
      }

      const attempt = repairs.length + 1;
      hooks.progress?.(`第 ${attempt} 轮：AI 正在根据真实错误与容器日志修复模板`);
      try {
        const fixed = await repair(current, {
          attempt,
          error: failure,
          diagnostics,
          previousRepairs: repairs.map((item) => ({ ...item, changes: [...item.changes] })),
        });
        assertRepairBoundary(current, fixed.template);
        const record: TemplateRepairRecord = {
          attempt,
          error: failure.slice(0, 600),
          summary: fixed.summary.slice(0, 400),
          changes: [...fixed.changes].slice(0, 60),
        };
        repairs.push(record);
        current = fixed.template;
        hooks.log?.(`第 ${attempt} 轮 AI 修复：${record.summary}；变更：${record.changes.join('、')}`);
      } catch (repairError) {
        const reason = errorMessage(repairError);
        hooks.log?.(`自动修复停止：${reason}；保留真实试跑错误，不签发入库凭证`);
        return {
          template: current,
          runtime: failedRuntime,
          repairs,
          repairStopReason: `自动修复未完成：${reason.slice(0, 400)}`,
        };
      }
    }
  }
}
