import { readFile } from 'node:fs/promises';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import {
  type SchedulesFile,
  type StoredSchedule,
  schedulesFileSchema,
} from '../../contracts/ipc.js';
import { isErrnoCode, writeFileAtomic } from '../../core/trace/fs-utils.js';

/**
 * 本地定时任务持久化（TRD §9.7、LY-13）。
 *
 * 文件是唯一真相：GUI 启动、服务重建后都以它为准。写入走「临时文件 + fsync +
 * rename」，崩溃只会留下旧文件或新文件；读取失败不猜默认值，也不覆盖原文件，
 * 避免把用户任务悄悄清空。形状与运行时校验在 `contracts/ipc.ts`。
 */

export class ScheduleStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly filePath: string) {}

  /** 缺省文件返回空列表；损坏或高版本直接拒绝，保留原文件供人工排查。 */
  async load(): Promise<StoredSchedule[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw new LingyiError(ERROR.CONTRACT_VALIDATION_FAILED, '定时任务记录无法读取', {
        cause: error,
      });
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new LingyiError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        '定时任务记录不是合法 JSON；为避免覆盖，已停止加载',
        { cause },
      );
    }

    const parsed = schedulesFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new LingyiError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `定时任务记录不合法：${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return [...parsed.data.schedules];
  }

  /** 串行写入，保证并发创建/取消时后写者看到前写者的结果。 */
  async save(schedules: readonly StoredSchedule[], updatedAt: string): Promise<void> {
    const payload: SchedulesFile = {
      schemaVersion: 1,
      updatedAt,
      schedules: [...schedules],
    };
    const file = this.filePath;
    this.writeChain = this.writeChain.then(() =>
      writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`),
    );
    await this.writeChain;
  }
}
