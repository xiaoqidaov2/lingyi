import { DemoGuiService } from './demo-service.js';
import type { EventSink, GuiService } from './gui-service.js';
import { RealGuiService } from './real-service.js';

/**
 * GUI 服务选择（Issue #27）：`--demo` 是演示数据的唯一入口。
 *
 * 拆成独立文件是为了让测试只引服务层、不引 Electron。主进程在任何窗口创建前
 * 调用一次，所有窗口共享同一个服务实例（避免双份设备与运行锁）。
 */
export function createGuiService(options: {
  demo: boolean;
  sink: EventSink;
  dataRoot: string;
  /** Native folder picker; only the real service uses it. */
  chooseWorkspace?: () => Promise<string | undefined>;
}): GuiService {
  if (options.demo) return new DemoGuiService(options.sink);
  return new RealGuiService({
    sink: options.sink,
    dataRoot: options.dataRoot,
    ...(options.chooseWorkspace === undefined ? {} : { chooseWorkspace: options.chooseWorkspace }),
  });
}
