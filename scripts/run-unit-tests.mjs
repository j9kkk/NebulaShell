// 跨平台前端单元测试入口：避免 Windows npm shell 不展开 *.test.mjs 通配符导致 Node 20 失败。
// 覆盖目录与原 package.json 一致：tests/、src/modules/、src/shared/、e2e/ 下的一级 *.test.mjs，
// 并将调用方传入的过滤与 runner 参数（如 --test-name-pattern、--test-reporter 或显式文件路径）原样透传给 node --test。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const UNIT_TEST_DIRS = Object.freeze([
  'tests',
  'src/modules',
  'src/shared',
  'e2e',
]);

const VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
  '--test-rerun-failures',
  '--test-global-setup',
  '--import',
  '--loader',
  '--require',
  '-r',
  '--conditions',
  '-C',
]);

/// 枚举四个约定目录下所有一级 *.test.mjs（按字典序稳定排序，返回相对 rootDir 的 POSIX 路径）。
export function collectUnitTestFiles(rootDir = ROOT, dirs = UNIT_TEST_DIRS) {
  const files = [];
  for (const dir of dirs) {
    const absDir = path.join(rootDir, dir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    const matched = entries
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.test.mjs'))
      .map((entry) => `${dir}/${entry.name}`)
      .sort((a, b) => a.localeCompare(b, 'en'));
    files.push(...matched);
  }
  return files;
}

/// 判断用户传入参数中是否已显式指定位置参数（如单个测试文件路径）。
export function hasExplicitTestTargets(userArgs = []) {
  let afterDoubleDash = false;
  for (let i = 0; i < userArgs.length; i += 1) {
    const arg = userArgs[i];
    if (afterDoubleDash) return true;
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    return true;
  }
  return false;
}

/// 组装传给 `node` 子进程的完整参数列表。
export function buildNodeTestArgs(userArgs = [], { rootDir = ROOT, dirs = UNIT_TEST_DIRS } = {}) {
  const base = ['--experimental-vm-modules', '--test'];
  if (hasExplicitTestTargets(userArgs)) {
    return [...base, ...userArgs];
  }
  const files = collectUnitTestFiles(rootDir, dirs);
  return [...base, ...userArgs, ...files];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = buildNodeTestArgs(process.argv.slice(2));
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (res.error) {
    console.error(res.error);
    process.exit(1);
  }
  if (res.signal) {
    process.kill(process.pid, res.signal);
  }
  process.exit(res.status ?? 1);
}
