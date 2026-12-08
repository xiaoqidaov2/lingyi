import { z } from 'zod';
import { contentHashSchema, regionSchema, relPointSchema } from './common.js';
import { assertionSchema } from './workflow.js';

/**
 * GameProfile 契约（TRD §3.5、§6.4；PRD §8.1）。
 *
 * 游戏档案是设备探测、危险元素判定与兼容性预检的输入，属于本地不可变资产。
 * 档案内容（坐标、断言）是 G0 实测产物，本文件只固定结构与校验。
 *
 * 循环依赖说明：`ProbeTarget` 需要 `Assertion`，而 `workflow.ts` 的
 * `compatibility.gameProfileRef` 需要本文件的 `gameProfileRefSchema`。
 * 断言 schema 通过 `z.lazy` 延迟求值，使本文件在循环加载时不读取尚未初始化的导出。
 */

export const windowModeSchema = z.enum(['windowed', 'borderless']);
export type WindowMode = z.infer<typeof windowModeSchema>;

/** 客户区物理像素尺寸；坐标原点在设备层换算（§6.2、§6.5）。 */
export const referenceClientAreaSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

/** 可执行文件身份；`pathStem` 为不含路径的可执行文件名。 */
export const exeIdentitySchema = z.strictObject({
  pathStem: z.string().min(1),
  version: z.string().min(1).optional(),
});
export type ExeIdentity = z.infer<typeof exeIdentitySchema>;

/** 跨模块引用的档案身份；版本更新产生新引用，旧引用不被静默替换（§3.5）。 */
export const gameProfileRefSchema = z.strictObject({
  id: z.string().min(1),
  version: z.string().min(1),
  contentHash: contentHashSchema,
});
export type GameProfileRef = z.infer<typeof gameProfileRefSchema>;

export const dangerousElementCategorySchema = z.enum([
  'payment',
  'delete',
  'trade',
  'account',
  'other',
]);
export type DangerousElementCategory = z.infer<typeof dangerousElementCategorySchema>;

/** 参与护栏副作用升级的危险元素（§3.5、§4.4）。 */
export const dangerousElementSchema = z.strictObject({
  elementId: z.string().min(1),
  description: z.string().min(1),
  region: regionSchema.optional(),
  category: dangerousElementCategorySchema,
});
export type DangerousElement = z.infer<typeof dangerousElementSchema>;

export const probeRecoverySchema = z.strictObject({
  strategy: z.enum(['auto', 'restore_click']),
  restorePoint: relPointSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type ProbeRecovery = z.infer<typeof probeRecoverySchema>;

const assertionListSchema = z.array(z.lazy(() => assertionSchema));

/**
 * 安全、可观察、可逆的探测目标（§6.4、PRD §5.1）。
 *
 * `expectChange` 必须是状态变化断言；“只是静态元素存在”由探测链判定为无安全目标。
 * 结构校验不强制非空，语义校验（缺失/为空 → `unverified`）由设备探测流程负责。
 */
export const probeTargetSchema = z.strictObject({
  description: z.string().min(1),
  point: relPointSchema,
  expectChange: assertionListSchema,
  dangerousElementCheck: assertionListSchema,
  recover: probeRecoverySchema,
});
export type ProbeTarget = z.infer<typeof probeTargetSchema>;

/** 档案只作提示；探测以实测为准（§6.4、§6.9A）。 */
export const preferredInputModeSchema = z.enum([
  'post_message',
  'send_message_with_window_pos',
  'anchored_touch',
]);
export type PreferredInputMode = z.infer<typeof preferredInputModeSchema>;

export const gameInputPreferencesSchema = z.strictObject({
  allowForeground: z.boolean().optional(),
  preferredMode: preferredInputModeSchema.optional(),
});
export type GameInputPreferences = z.infer<typeof gameInputPreferencesSchema>;

export const screenshotSpaceSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type ScreenshotSpace = z.infer<typeof screenshotSpaceSchema>;

export const gameProfileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.string().min(1),
  contentHash: contentHashSchema,
  name: z.string().min(1),
  exeIdentity: exeIdentitySchema,
  windowClass: z.string().min(1).optional(),
  windowMode: z.array(windowModeSchema).min(1),
  referenceClientArea: referenceClientAreaSchema,
  dpi: z.number().positive(),
  locale: z.string().min(1),
  screenshotSpace: screenshotSpaceSchema.optional(),
  probeTargets: z.array(probeTargetSchema).optional(),
  dangerousElements: z.array(dangerousElementSchema).optional(),
  inputPreferences: gameInputPreferencesSchema.optional(),
  createdAt: z.iso.datetime(),
});
export type GameProfile = z.infer<typeof gameProfileSchema>;
