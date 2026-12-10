import { create } from 'zustand';
import { type AppAction, reduceAppState } from './app-reducer.js';
import { type GuiAppState, initialAppState } from './gui-reducer.js';

/**
 * 渲染进程唯一的应用状态容器（PRD §14 / TRD §7.8）。
 *
 * store 只持有 GUI 归并结果，跨窗口事实仍来自 IPC；不复制主进程数据成第二事实源。
 * `dispatch` 的语义与 React `useReducer` 的 dispatch 相同：把动作交给纯 reducer，
 * 返回兄弟对象时原样保留引用。
 */
export type GuiStoreState = {
  app: GuiAppState;
  dispatch: (action: AppAction) => void;
};

export const useGuiStore = create<GuiStoreState>()((set) => ({
  app: initialAppState(),
  dispatch: (action) =>
    set((state) => {
      const app = reduceAppState(state.app, action);
      return app === state.app ? state : { ...state, app };
    }),
}));
