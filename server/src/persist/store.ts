/**
 * 极简 JSON 持久化：临时文件 + rename 原子替换。
 * 防抖写入，进程退出时强制 flush。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

const pending = new Map<string, { data: unknown; timer: NodeJS.Timeout | null }>();

function filePath(name: string): string {
  return path.join(config.dataDir, name);
}

export function queueWrite(name: string, data: unknown, debounceMs = 400): void {
  if (!config.persist) return;
  const prev = pending.get(name);
  if (prev?.timer) clearTimeout(prev.timer);
  const entry = { data, timer: null as NodeJS.Timeout | null };
  entry.timer = setTimeout(() => {
    void writeNow(name, entry.data);
    pending.delete(name);
  }, debounceMs);
  entry.timer.unref?.();
  pending.set(name, entry);
}

async function writeNow(name: string, data: unknown): Promise<void> {
  const target = filePath(name);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fs.rename(tmp, target);
  } catch (err) {
    console.error(`[persist] 写入 ${name} 失败`, err);
    try {
      await fs.unlink(tmp);
    } catch {
      /* ignore */
    }
  }
}

export async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath(name), 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function removeFile(name: string): Promise<void> {
  try {
    await fs.unlink(filePath(name));
  } catch {
    /* ignore */
  }
}

/** 进程退出前调用，把所有待写内容落盘。 */
export async function flushAll(): Promise<void> {
  const entries = [...pending.entries()];
  pending.clear();
  await Promise.all(
    entries.map(async ([name, e]) => {
      if (e.timer) clearTimeout(e.timer);
      await writeNow(name, e.data);
    }),
  );
}

export async function listFiles(sub: string): Promise<string[]> {
  try {
    return await fs.readdir(path.join(config.dataDir, sub));
  } catch {
    return [];
  }
}
