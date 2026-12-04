/**
 * 一键清理运行时数据。
 *
 * 只删运行时产物（导入的路线、设置、录制），保留 examples/ 示例 CSV 与源码。
 * 正在运行的服务会把这些文件当作快照读取，因此建议先停服务再清理。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');

const TARGETS = [
  path.join(dataDir, 'routes'),
  path.join(dataDir, 'recordings'),
];

async function rm(p) {
  try {
    await fs.rm(p, { recursive: true, force: true });
    return true;
  } catch (err) {
    console.error(`  ✗ ${p} — ${err.message}`);
    return false;
  }
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  console.log(`MockGPS 数据清理${dry ? '（预演，不会真删）' : ''}`);
  console.log(`数据目录：${dataDir}\n`);

  let removed = 0;

  for (const dir of TARGETS) {
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch {
      console.log(`  · ${path.relative(root, dir)} — 不存在，跳过`);
      continue;
    }
    if (entries.length === 0) {
      console.log(`  · ${path.relative(root, dir)} — 已是空的`);
      continue;
    }
    for (const name of entries) {
      const p = path.join(dir, name);
      console.log(`  ${dry ? '·' : '✓'} 删除 ${path.relative(root, p)}`);
      if (!dry) {
        if (!(await rm(p))) continue;
      }
      removed++;
    }
  }

  const stateFile = path.join(dataDir, 'state.json');
  try {
    await fs.access(stateFile);
    console.log(`  ${dry ? '·' : '✓'} 删除 ${path.relative(root, stateFile)}`);
    if (!dry) await rm(stateFile);
    removed++;
  } catch {
    console.log('  · state.json — 不存在，跳过');
  }

  const centerFile = path.join(dataDir, 'center.json');
  try {
    await fs.access(centerFile);
    console.log(`  ${dry ? '·' : '✓'} 删除 ${path.relative(root, centerFile)}`);
    if (!dry) await rm(centerFile);
    removed++;
  } catch {
    // 默认中心点属于用户配置，存在才删
  }

  console.log(
    `\n完成：${removed} 项${dry ? '（预演）' : '已删除'}。examples/ 示例 CSV 与源码未受影响。`,
  );
  if (removed > 0 && !dry) console.log('提示：若服务正在运行，请重启（或它会在下次写入时重建目录）。');
}

main().catch((err) => {
  console.error('清理失败：', err);
  process.exit(1);
});
