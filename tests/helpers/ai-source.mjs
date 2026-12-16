// 读取拆分后的 AI 前端源码快照：门面 ai.js + src/modules/ai/*.js 全部子模块。
// 拆分前测试直接对单文件做源码级契约断言（正则匹配函数体/常量），拆分后改为聚合读取，
// 保证断言仍覆盖真实实现（函数原文逐字保留，只是分布在域子模块里）。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..', '..');

export function readAiSourceSync(root = REPO_ROOT) {
  const dir = join(root, 'src', 'modules', 'ai');
  const parts = [readFileSync(join(root, 'src', 'modules', 'ai.js'), 'utf8')];
  const files = readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  for (const f of files) parts.push(readFileSync(join(dir, f), 'utf8'));
  return parts.join('\n// ---- split boundary ----\n');
}
