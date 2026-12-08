/** 主进程对渲染进程暴露的能力（TRD §7.2 首版通道清单）。 */
import type {
  CandidateView,
  CapabilityEvent,
  CapabilitySnapshot,
  GoalAcceptance,
  GoalSubmitRequest,
  InvokeChannelName,
  InvokeRequestOf,
  InvokeResponseOf,
  RunEventBatch,
  SessionView,
  StopReceipt,
} from '../../contracts/ipc.js';

/**
 * 每个方法对应一个 invoke 通道的载荷；路由层负责信封与 Zod 校验，服务层只管语义。
 * 首版只接线三张卡片与三栏所需通道；未接线语义的通道返回明确的失败信封，不伪造数据。
 */
export type GuiService = {
  listSessions(): InvokeResponseOf<'lingyi:session:list'>;
  openSession(payload: InvokeRequestOf<'lingyi:session:open'>): SessionView;
  submitGoal(payload: GoalSubmitRequest): GoalAcceptance;
  subscribeRun(
    payload: InvokeRequestOf<'lingyi:run:subscribe'>,
  ): InvokeResponseOf<'lingyi:run:subscribe'>;
  runSnapshot(
    payload: InvokeRequestOf<'lingyi:run:snapshot'>,
  ): InvokeResponseOf<'lingyi:run:snapshot'>;
  correctRun(
    payload: InvokeRequestOf<'lingyi:run:correct'>,
  ): InvokeResponseOf<'lingyi:run:correct'>;
  stopRun(payload: InvokeRequestOf<'lingyi:run:stop'>): StopReceipt;
  interruptStep(
    payload: InvokeRequestOf<'lingyi:run:interruptStep'>,
  ): InvokeResponseOf<'lingyi:run:interruptStep'>;
  pauseRun(payload: InvokeRequestOf<'lingyi:run:pause'>): null;
  resumeRun(payload: InvokeRequestOf<'lingyi:run:resume'>): InvokeResponseOf<'lingyi:run:resume'>;
  getCandidate(payload: InvokeRequestOf<'lingyi:candidate:get'>): CandidateView;
  editCandidate(payload: InvokeRequestOf<'lingyi:candidate:edit'>): { candidateId: string };
  publishCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:publish'>,
  ): InvokeResponseOf<'lingyi:candidate:publish'>;
  rejectCandidate(payload: InvokeRequestOf<'lingyi:candidate:reject'>): null;
  respondAuthorization(
    payload: InvokeRequestOf<'lingyi:auth:respond'>,
  ): InvokeResponseOf<'lingyi:auth:respond'>;
  getCapability(payload: InvokeRequestOf<'lingyi:capability:get'>): CapabilitySnapshot;
  listWindows(
    payload: InvokeRequestOf<'lingyi:capability:listWindows'>,
  ): InvokeResponseOf<'lingyi:capability:listWindows'>;
  bindWindow(payload: InvokeRequestOf<'lingyi:capability:bind'>): { jobId: string };
  reprobe(payload: InvokeRequestOf<'lingyi:capability:reprobe'>): { jobId: string };
  getBudget(payload: InvokeRequestOf<'lingyi:budget:get'>): InvokeResponseOf<'lingyi:budget:get'>;
  listSchedules(
    payload: InvokeRequestOf<'lingyi:schedule:list'>,
  ): InvokeResponseOf<'lingyi:schedule:list'>;
  todayActivity(
    payload: InvokeRequestOf<'lingyi:activity:today'>,
  ): InvokeResponseOf<'lingyi:activity:today'>;
};

/** 事件推送出口：主进程 → 渲染进程，只走两个白名单事件通道。 */
export type EventSink = {
  runEvent(batch: RunEventBatch): void;
  capabilityEvent(event: CapabilityEvent): void;
};

/** 通道 → 服务方法名。类型检查保证每个白名单通道都有落点。 */
export const CHANNEL_METHOD: Readonly<Record<InvokeChannelName, keyof GuiService>> = {
  'lingyi:session:list': 'listSessions',
  'lingyi:session:open': 'openSession',
  'lingyi:goal:submit': 'submitGoal',
  'lingyi:run:subscribe': 'subscribeRun',
  'lingyi:run:snapshot': 'runSnapshot',
  'lingyi:run:correct': 'correctRun',
  'lingyi:run:stop': 'stopRun',
  'lingyi:run:interruptStep': 'interruptStep',
  'lingyi:run:pause': 'pauseRun',
  'lingyi:run:resume': 'resumeRun',
  'lingyi:candidate:get': 'getCandidate',
  'lingyi:candidate:edit': 'editCandidate',
  'lingyi:candidate:publish': 'publishCandidate',
  'lingyi:candidate:reject': 'rejectCandidate',
  'lingyi:auth:respond': 'respondAuthorization',
  'lingyi:capability:get': 'getCapability',
  'lingyi:capability:listWindows': 'listWindows',
  'lingyi:capability:bind': 'bindWindow',
  'lingyi:capability:reprobe': 'reprobe',
  'lingyi:budget:get': 'getBudget',
  'lingyi:schedule:list': 'listSchedules',
  'lingyi:activity:today': 'todayActivity',
};
