import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import type { RunEventBatch } from '../contracts/ipc.js';
import { createRouter } from './ipc/router.js';
import { DemoGuiService } from './services/demo-service.js';
import type { EventSink } from './services/gui-service.js';

/**
 * Electron 主进程（TRD §7.1）：安全默认值 + 白名单 IPC + 只加载本地页面。
 *
 * - `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`
 * - `will-navigate` 与 `setWindowOpenHandler` 一律拒绝外部导航与新窗口
 * - 单实例锁：第二次启动聚焦已有窗口
 *
 * 首版窗口尺寸按设计规范 §1.4：1440×900，最小 1200×760（三栏 + 中栏最小 560）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
/** `dist/src/main/main.js` → 仓库根；打包后 asar 内的相对结构保持一致。 */
const repoRoot = path.resolve(here, '..', '..', '..');
const rendererDir = path.join(repoRoot, 'dist', 'renderer');
const preloadPath = path.join(repoRoot, 'dist', 'preload', 'main', 'preload.cjs');

export type MainWindowOptions = {
  /** 测试注入：跳过 app 生命周期，只构造窗口与服务。 */
  rendererDir?: string;
  preloadPath?: string;
};

function createWindow(options: MainWindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1200,
    minHeight: 760,
    show: false,
    backgroundColor: '#F6F7F9',
    title: '灵弈 LingYi',
    webPreferences: {
      preload: options.preloadPath ?? preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  const allowedRoot = path.resolve(options.rendererDir ?? rendererDir);
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  const indexFile = path.join(allowedRoot, 'index.html');
  void win.loadFile(indexFile);
  return win;
}

export function attachRouter(win: BrowserWindow): void {
  const sink: EventSink = {
    runEvent(batch: RunEventBatch) {
      win.webContents.send('lingyi:run:event', batch);
    },
    capabilityEvent(event) {
      win.webContents.send('lingyi:capability:event', event);
    },
  };
  const service = new DemoGuiService(sink);
  createRouter({
    service,
    register: (channel, handler) => {
      ipcMain.handle(channel, (_event, raw: unknown) => handler(raw));
    },
  });
}

function installSessionGuards(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function main(): void {
  const lock = app.requestSingleInstanceLock();
  if (!lock) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win === undefined) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  void app.whenReady().then(() => {
    installSessionGuards();
    const win = createWindow();
    attachRouter(win);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        const next = createWindow();
        attachRouter(next);
      }
    });
  });
}

// 测试通过 `--demo` 之外的参数不启动；直接运行时进入正常生命周期。
if (process.env.LINGYI_GUI_NO_BOOT !== '1') {
  main();
}

export { createWindow, rendererDir, repoRoot };
