import { JSDOM } from 'jsdom';

/**
 * 在加载任何 Radix 模块之前建立 DOM 环境。
 *
 * `@radix-ui/react-use-layout-effect` 在模块求值时检查 `globalThis.document`，没有就把
 * useLayoutEffect 换成空实现；因此测试文件必须把 `import './dom-setup.js'` 放在组件
 * 导入之前（见 dom-setup.ts）。
 */

type DomWindow = Window & typeof globalThis;

let activeDom: JSDOM | undefined;

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

export function setupDom(): void {
  if (activeDom !== undefined) return;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  activeDom = dom;
  const win = dom.window as unknown as DomWindow;

  win.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  const proto = win.HTMLElement.prototype;
  proto.scrollIntoView = () => undefined;
  proto.hasPointerCapture = () => false;
  proto.setPointerCapture = () => undefined;
  proto.releasePointerCapture = () => undefined;

  const define = (name: string, value: unknown): void => {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  define('window', win);
  define('document', win.document);
  define('navigator', win.navigator);
  define('HTMLElement', win.HTMLElement);
  define('Element', win.Element);
  define('Node', win.Node);
  define('NodeFilter', win.NodeFilter);
  define('DocumentFragment', win.DocumentFragment);
  define('Event', win.Event);
  define('KeyboardEvent', win.KeyboardEvent);
  define('MouseEvent', win.MouseEvent);
  define('PointerEvent', win.PointerEvent ?? win.MouseEvent);
  define('FocusEvent', win.FocusEvent);
  define('CustomEvent', win.CustomEvent);
  define('MutationObserver', win.MutationObserver);
  define('getComputedStyle', win.getComputedStyle.bind(win));
  define('requestAnimationFrame', win.requestAnimationFrame.bind(win));
  define('cancelAnimationFrame', win.cancelAnimationFrame.bind(win));
  define('IS_REACT_ACT_ENVIRONMENT', true);
}
