import { z } from 'zod';
import { contentHashSchema } from './common.js';
import { envFingerprintSchema } from './device.js';

/**
 * 验收报告契约（TRD §3.13）与 G4 试点报告契约（TRD §8.5）。
 *
 * 报告是生成物（`artifacts/` 不入库），但结构是契约：验收脚本在写盘前用这里的
 * schema 自校验，`scripts/check/accept-reports.mjs` 在 CI 里再读一遍。
 *
 * `verdict` 只能由用例结果推出（§3.13）：任一用例 `fail` 或 `skip` → `fail`。
 * 需要豁免时必须单独记录批准人、原因与失效门，不能把 `skip` 当豁免。
 */

export const acceptanceGateSchema = z.enum(['G0', 'G1', 'G2', 'G3', 'G4']);

export const reportCaseStatusSchema = z.enum(['pass', 'fail', 'skip']);

export const reportVerdictSchema = z.enum(['pass', 'fail']);

/** 单条验收用例；`evidence` 是仓库相对的证据路径。 */
export const reportCaseSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  status: reportCaseStatusSchema,
  detail: z.string().optional(),
  evidence: z.string().min(1).optional(),
});

export type AcceptanceGate = z.infer<typeof acceptanceGateSchema>;
export type ReportCaseStatus = z.infer<typeof reportCaseStatusSchema>;
export type ReportVerdict = z.infer<typeof reportVerdictSchema>;
export type ReportCase = z.infer<typeof reportCaseSchema>;

/** §3.13：`pass` 仅当每条用例都是 `pass`；`skip` 不算通过。 */
export function verdictOf(cases: readonly Pick<ReportCase, 'status'>[]): ReportVerdict {
  return cases.every((entry) => entry.status === 'pass') ? 'pass' : 'fail';
}

type ReportTiming = Pick<AcceptanceReport, 'startedAt' | 'endedAt'>;

function refineReportTiming(report: ReportTiming, ctx: z.RefinementCtx): void {
  if (Number.isNaN(Date.parse(report.startedAt)) || Number.isNaN(Date.parse(report.endedAt)))
    return;
  if (Date.parse(report.endedAt) < Date.parse(report.startedAt)) {
    ctx.addIssue({
      code: 'custom',
      path: ['endedAt'],
      message: 'endedAt must not precede startedAt',
    });
  }
}

function refineReportCases(
  report: Pick<AcceptanceReport, 'cases' | 'verdict'>,
  ctx: z.RefinementCtx,
) {
  const ids = new Set<string>();
  for (const [index, entry] of report.cases.entries()) {
    if (ids.has(entry.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['cases', index, 'id'],
        message: `duplicate case id: ${entry.id}`,
      });
    }
    ids.add(entry.id);
  }
  const expected = verdictOf(report.cases);
  if (report.verdict !== expected) {
    ctx.addIssue({
      code: 'custom',
      path: ['verdict'],
      message: `verdict ${report.verdict} contradicts cases (${expected} from ${report.cases.length} case(s))`,
    });
  }
}

export const acceptanceReportSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    gate: acceptanceGateSchema,
    commit: z.string().min(1),
    lockfileSha256: contentHashSchema,
    nodeVersion: z.string().min(1),
    os: z.string().min(1),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime(),
    cases: z.array(reportCaseSchema),
    verdict: reportVerdictSchema,
  })
  .superRefine((report, ctx) => {
    refineReportTiming(report, ctx);
    refineReportCases(report, ctx);
  });

export type AcceptanceReport = z.infer<typeof acceptanceReportSchema>;

/* ------------------------------------------------------------------ G4 pilot */

/**
 * TRD §8.5 的 PilotReport 指标组。`scripts/accept/pilot.mjs` 目前只实测
 * 打包/真机/合规三类检查；需要 PRD §12.1 全量指标的试点轮次再补这些字段，
 * 不实测就不写，禁止用推断值占位。
 */

const countSchema = z.number().int().nonnegative();

export const pilotReferenceTaskSchema = z.strictObject({
  gameId: z.string().min(1),
  gameVersion: z.string().min(1),
  taskId: z.string().min(1),
  environment: envFingerprintSchema,
});

export const pilotRerunSchema = z.strictObject({
  runs: countSchema,
  sessions: countSchema,
  passed: countSchema,
  modelCalls: countSchema,
});

export const pilotGenerationSchema = z.strictObject({
  completed: z.boolean(),
  elapsedMinutes: z.number().nonnegative(),
});

export const pilotRepairSchema = z.strictObject({
  injectedFaults: countSchema,
  fixedWithinTwoPatches: countSchema,
});

export const pilotCrashSchema = z.strictObject({
  runs: countSchema,
  crashes: countSchema,
});

export const pilotResourcesSchema = z.strictObject({
  idleRssMb: z.number().nonnegative(),
});

export const pilotCompressionSchema = z.strictObject({
  questions: countSchema,
  correct: countSchema,
});

export const pilotAuditSchema = z.strictObject({
  unconfirmedPublishes: countSchema,
  traceableSkillCandidates: countSchema,
  totalSkillCandidates: countSchema,
});

export type PilotReferenceTask = z.infer<typeof pilotReferenceTaskSchema>;
export type PilotRerun = z.infer<typeof pilotRerunSchema>;
export type PilotGeneration = z.infer<typeof pilotGenerationSchema>;
export type PilotRepair = z.infer<typeof pilotRepairSchema>;
export type PilotCrash = z.infer<typeof pilotCrashSchema>;
export type PilotResources = z.infer<typeof pilotResourcesSchema>;
export type PilotCompression = z.infer<typeof pilotCompressionSchema>;
export type PilotAudit = z.infer<typeof pilotAuditSchema>;

/**
 * G4 报告写到 `artifacts/accept/g4/report.json`、`artifacts/pilot/report.json`
 * 与 `artifacts/accept/g4/pilot-report.json`（同一份字节）。三类检查是
 * `cases`，`artifacts` 列出原始证据文件；`product`/`installer` 是本次被验的产物。
 */
export const pilotReportSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    gate: z.literal('G4'),
    commit: z.string().min(1),
    lockfileSha256: contentHashSchema,
    nodeVersion: z.string().min(1),
    os: z.string().min(1),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime(),
    product: z.string().min(1),
    installer: z.string().min(1).nullable(),
    artifacts: z.array(z.string().min(1)).optional(),
    cases: z.array(reportCaseSchema).min(1),
    verdict: reportVerdictSchema,
    referenceTask: pilotReferenceTaskSchema.optional(),
    rerun: pilotRerunSchema.optional(),
    generation: pilotGenerationSchema.optional(),
    repair: pilotRepairSchema.optional(),
    crash: pilotCrashSchema.optional(),
    resources: pilotResourcesSchema.optional(),
    compression: pilotCompressionSchema.optional(),
    audit: pilotAuditSchema.optional(),
  })
  .superRefine((report, ctx) => {
    refineReportTiming(report, ctx);
    refineReportCases(report, ctx);
  });

export type PilotReport = z.infer<typeof pilotReportSchema>;
