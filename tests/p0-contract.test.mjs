// P0 多主机 / 选择器契约守卫：把「用户终审拍板的排版与交互硬约束」钉成可执行断言。
// 这里只做静态契约 + 纯函数校验；交互行为由 ai-agent / ai-target-dom / ai-ux 的功能测试覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from '../src/shared/markdown.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const css = read('src/style.css');
const indexHtml = read('src/index.html');
const agentRun = read('src/modules/ai-agent-run.js');
const agent = read('src/modules/ai-agent.js');
const agentUi = read('src/modules/ai-agent-ui.js');
const ai = read('src/modules/ai.js');
const composer = read('src/modules/ai-composer.js');

test('多机对比表：状态列（✓ 成功 / ⚠ 跳过）不折行', () => {
  const md = [
    '| 主机 | 状态 | 结果 |',
    '| --- | --- | --- |',
    '| web-prod-01 | ✓ 成功 | ok |',
    '| db-prod-02 | ⚠ 跳过 | 已取消 |',
  ].join('\n');
  const { html } = renderMarkdown(md);
  assert.match(html, /<th class="md-cell-status">状态<\/th>/, '列头命中「状态」也要打标');
  assert.match(html, /<td class="md-cell-status">✓ 成功<\/td>/);
  assert.match(html, /<td class="md-cell-status">⚠ 跳过<\/td>/);
  assert.ok(!/class="md-cell-status">web-prod-01/.test(html), '普通列不套 nowrap');
  assert.match(css, /td\.md-cell-status\s*\{[^}]*white-space:\s*nowrap/, 'CSS 必须给状态列 nowrap');
});

test('主机选择器 2 层极简：无底栏/完成钮/汇总条/滑动开关', () => {
  for (const dead of ['.ai-pick-foot', '.ai-pick-done', '.ai-pick-sum', '.ai-pick-sw']) {
    assert.ok(!css.includes(dead), `样式表不得保留已废弃的 ${dead}`);
  }
  assert.ok(!agentUi.includes('createSwitch'), '选择器不再有滑动开关构建函数');
  assert.match(agentUi, /ai-pick-search/, '存在搜索行');
  assert.match(agentUi, /ai-pick-quick/, '存在快捷行');
  assert.match(agentUi, /ai-pick-selected-bar/, '存在条件已选胶囊条');
  assert.match(agentUi, /ai-pick-host-v2/, '主机行走 2 层极简行');
  assert.match(agentUi, /ai-pick-chk/, '复用全局自定义复选框');
  assert.match(agentUi, /onSelectOnlyHost/, '悬停「仅选」/双击切单机');
  assert.match(agentUi, /ai-pick-badge prod/, 'prod 徽标');
});

test('B-2：主机状态点严格按实时连接态映射，不再用 unreachable 猜测', () => {
  assert.match(agentUi, /if \(h\.connected\) return \{ cls: 'ai-pick-dot connected'/, 'connected → 绿点');
  assert.match(agentUi, /status === 'error' \|\| h\.unreachable/, 'error/unreachable → 红点');
  assert.ok(!/const isOff = !!h\.unreachable \|\| h\.status === 'error'/.test(agentUi), '旧猜测式判定已移除');
});

test('B-3：模式锁定点名具体主机，而非泛化「该主机」', () => {
  assert.match(agentUi, /modeLockedBy/, 'updateModePicker 消费 modeLockedBy');
  assert.match(agentUi, /锁定为仅手动确认/, '菜单里点名锁定来源');
  assert.match(agentRun, /lockedNames/, 'refreshAgentHostBar 汇总被锁主机');
});

test('B-1：批量勾选统一走 linkHosts / unlinkHost / clearThreadLinks', () => {
  assert.match(agentRun, /await linkHosts\(thread, toAdd\)/, '批量新增必须建链并占引用');
  assert.match(agentRun, /for \(const key of toRemove\) await unlinkHost\(thread, key\)/, '移除必须走 unlinkHost');
  assert.match(agentRun, /if \(!next\.length\) await clearThreadLinks\(thread\)/, '清空范围必须 clearThreadLinks');
  for (const fn of ['onToggleGroup', 'onSelectSearchResults', 'onToggleAll', 'onClearHosts']) {
    const body = new RegExp(`${fn}: async[\\s\\S]{0,600}?applyScopeSelection\\(t,`).test(agentRun);
    assert.ok(body, `${fn} 必须走 applyScopeSelection`);
  }
});

test('B-4：sudo 缓存以目标主机会话为键', () => {
  assert.match(agent, /ctx\.sessionIdForHost\?\.\(args\?\.host\)/, '优先按目标主机解析会话');
  assert.match(agentRun, /sessionIdForHost:/, 'runAgentSend 注入主机→会话解析');
  assert.ok(!/sudoCache\?\.get\(ctx\.sessionId\)/.test(agent), '不得再用 ctx.sessionId 做缓存键');
});

test('多主机：只读并发上限 5 / 批量确认卡 / prod 拆独立卡', () => {
  assert.match(agent, /READ_CONCURRENCY = 5/);
  assert.match(agent, /requestBatchConfirm\(/);
  assert.match(agent, /isProdTarget/, 'prod 主机识别');
  assert.match(agentUi, /requestBatchConfirm\(p\)/);
  assert.match(agentUi, /ai-batch-confirm/);
  assert.match(agentUi, /执行全部/, '批量卡主操作');
  assert.match(agentUi, /逐台确认/, '批量卡次操作');
  assert.ok(!composer.includes('batchMode'), '不得为批量模式留兼容层');
});

test('多主机：作用域条 / 合并不可达黄条 / @全部主机 / 空态 3 卡', () => {
  assert.match(agentRun, /ai-scope-bar/, '多机回合顶部作用域条');
  assert.match(agentRun, /unreachable-hosts/, '不可达主机合并为一条黄条');
  assert.ok(!/kind: 'unreachable-host'/.test(agentRun), '旧的逐台黄条已移除');
  assert.match(composer, /全部主机/, '@ 候选首行提供全部主机');
  assert.match(ai, /多机协同 · 已选/, '多机空态抬头');
  assert.match(ai, /横向对比负载与磁盘/);
});

test('抽屉：首台 +N 三色点 + 全主机搜索', () => {
  assert.ok(ai.includes('+${sc.length - 1}'), '多机行显示 首台 +N');
  assert.ok(ai.includes("'connected' : (joined > 0 ? 'warn' : 'idle')"), '三色状态点');
  assert.match(ai, /全主机搜索/, '搜索覆盖范围内任一主机');
  assert.match(css, /\.ai-drawer-host-tag \.dot\.warn \{ background: var\(--warn\); \}/);
});

test('极窄 260px：会话条计数/箭头让位，标题单行省略不撞 [＋]', () => {
  assert.match(css, /@container subbar \(max-width: 308px\)/);
  assert.match(css, /\.ai-thread-subbar \{ container-type: inline-size; container-name: subbar; \}/);
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,400}\.ai-scope-name \{ display: none; \}/);
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,400}\.ai-scope-short \{ display: inline; \}/);
  assert.match(indexHtml, /id="ai-scope-short"/, '触发钮提供紧凑摘要 span');
  assert.match(agentUi, /nameEl\.title = name/, '主机名窄宽截断时补原生 title 全名');
});

test('全局复选框：暗/亮同源，禁用态描边可辨识', () => {
  assert.match(css, /input\[type="checkbox"\] \{[^}]*appearance: none/, '关掉原生外观');
  assert.match(css, /input\[type="checkbox"\]:disabled \{[\s\S]{0,200}border-color: var\(--border-strong\)/, '禁用态描边用 --border-strong');
  assert.match(css, /input\[type="checkbox"\]:indeterminate \{/, '目录三态复用全局复选框');
  assert.match(css, /\.ai-batch-host-chip/, '批量审批主机芯片同样走全局复选框');
});

test('强制契约：顶栏零 AI 业务钮、抽屉头 2 钮、复选框无原生白块', () => {
  assert.ok(!indexHtml.includes('ai-thread-clear'), '顶栏垃圾桶按钮已移除');
  assert.ok(!indexHtml.includes('ai-drawer-new'), '抽屉重复新建已移除');
  assert.match(indexHtml, /id="ai-drawer-more"/, '抽屉头保留 ⋯ 管理入口');
  assert.match(indexHtml, /class="ai-thread-subbar"/, 'AI 页内 28px 会话条');
});
