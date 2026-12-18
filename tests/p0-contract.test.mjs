// P0 多主机 / 选择器契约守卫：把「用户终审拍板的排版与交互硬约束」钉成可执行断言。
// 这里只做静态契约 + 纯函数校验；交互行为由 ai-agent / ai-target-dom / ai-ux 的功能测试覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from '../src/shared/markdown.js';
import { readAllCss } from './helpers/source-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const bundle = (rel, dir) => {
  const dirAbs = path.join(root, dir);
  const parts = [read(rel)];
  if (fs.existsSync(dirAbs)) {
    for (const f of fs.readdirSync(dirAbs).filter((x) => x.endsWith('.js')).sort()) {
      parts.push(fs.readFileSync(path.join(dirAbs, f), 'utf8'));
    }
  }
  return parts.join('\n');
};

const css = readAllCss(path.join(root, 'src/style.css'));
const indexHtml = read('src/index.html');
const agentRun = bundle('src/modules/ai-agent-run.js', 'src/modules/ai-agent-run');
const agent = read('src/modules/ai-agent.js');
const agentUi = bundle('src/modules/ai-agent-ui.js', 'src/modules/ai-agent-ui');
const ai = bundle('src/modules/ai.js', 'src/modules/ai');
const composer = bundle('src/modules/ai-composer.js', 'src/modules/ai-composer');
const linksBundle = bundle('src/modules/ai-links.js', 'src/modules/ai-links');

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

test('主机选择器 v2：单行连接语义、无快捷行/提示条/复选框（旧实现清零）', () => {
  for (const dead of ['.ai-pick-foot', '.ai-pick-done', '.ai-pick-sum', '.ai-pick-sw']) {
    assert.ok(!css.includes(dead), `样式表不得保留已废弃的 ${dead}`);
  }
  // 旧实现的 5 类元素必须连样式一起消失，不能只改隐藏
  for (const dead of ['.ai-pick-quick', '.ai-pick-tip', '.ai-pick-group-empty', '.ai-pick-chk', '.ai-pick-dir-chk', '.ai-chat-note']) {
    assert.ok(!css.includes(dead), `样式表不得保留已废弃的 ${dead}`);
  }
  for (const dead of ['ai-pick-quick', 'ai-pick-tip', 'ai-pick-group-empty', 'ai-pick-chk', 'ai-pick-dir-chk', 'ai-chat-note']) {
    assert.ok(!agentUi.includes(dead), `选择器模块不得再产出 ${dead}`);
  }
  assert.ok(!indexHtml.includes('ai-chat-note'), '底栏不再有「纯对话」说明元素');
  assert.match(agentUi, /ai-pick-search/, '存在搜索行');
  assert.match(agentUi, /ai-pick-selected-bar/, '存在条件已选胶囊条');
  assert.match(agentUi, /ai-pick-chip-re/, '断链胶囊带 ↻ 重连图标');
  assert.match(agentUi, /ai-pick-clear/, '胶囊条行尾有「清空」');
  assert.match(agentUi, /ai-pick-reconnect-all/, '存在断链主机时胶囊条给「全部重连」');
  assert.match(agentUi, /ai-pick-host-v2/, '主机行走 2 层极简行');
  assert.match(agentUi, /dir-toggle-all/, '目录行右侧是「全连 / 全断」');
  assert.match(agentUi, /ai-pick-badge prod/, 'prod 徽标');
  assert.ok(!/createSwitch/.test(agentUi), '选择器不再有滑动开关构建函数');
});

test('B-2：主机行 7 态严格由 AI 连接池驱动（不再用 unreachable 猜测）', () => {
  assert.match(agentUi, /row\.dataset\.linkState = state/, '状态落在 data-link-state 上供 CSS 分态');
  assert.match(agentUi, /'ai-pick-dot connected'/, 'connected → 绿点');
  assert.match(agentUi, /'ai-pick-dot err'/, 'error / disconnected → 红点');
  // connecting / disconnecting 必须是 12px 旋转环（点看起来像「已就绪但颜色不对」）
  assert.match(agentUi, /ai-spinner ai-pick-spin/, 'connecting / disconnecting 走旋转环');
  assert.match(css, /\.ai-pick-spin \{ flex: none; width: 12px; height: 12px; \}/, '旋转环 12px');
  assert.match(css, /\[data-link-state="connecting"\] \.ai-pick-spin[\s\S]{0,200}border-top-color: var\(--warn\)/, '连接中琥珀环');
  assert.match(css, /\[data-link-state="connecting"\] \{[\s\S]{0,160}background: color-mix\(in srgb, var\(--warn\) 8%/, '连接中整行淡琥珀底');
  assert.match(css, /\[data-link-state="disconnecting"\] \.ai-pick-spin[\s\S]{0,200}border-top-color: var\(--text\)/, '断开中高对比中性环');
  assert.match(agentUi, /ai-pick-retry/, 'error / disconnected 行尾给「重连」');
  assert.match(agentUi, /ai-pick-row-x/, 'disconnected 行尾给「×」移出范围');
  assert.match(agentUi, /ai-pick-latency/, '稳定连接显示延迟读数');
  assert.match(agentUi, /latencyTier/, '延迟色阶复用统一档位');
  assert.ok(!/linkState\s*=\s*[^;]*unreachable/.test(agentUi), '行状态不得由 unreachable 推导');
  // 悬停主动作只在 idle / connected 两态出现（CSS 里其余状态 display:none）
  assert.match(css, /\[data-link-state="connecting"\] \.ai-pick-row-act[\s\S]{0,800}display: none !important/,
    'connecting/error/disconnecting/deny 的悬停按钮必须彻底隐藏');
  // 结构上更彻底：这些状态根本不渲染按钮，行也不再是复选框
  assert.match(agentUi, /\(state === 'idle' \|\| state === 'connected'\) \? btn\(/, '只有 idle/connected 才建悬停动作按钮');
  assert.ok(!/setAttribute\('role',\s*'checkbox'\)/.test(agentUi), '主机行不再有复选框语义');
  assert.match(agentUi, /row\.setAttribute\('role',\s*'button'\)/, '主机行是连接语义按钮');
  // 单击语义：connected 必须能断开；disconnected 只能重连，不能误删范围
  assert.match(agentUi, /state === 'disconnected' \|\| state === 'error'\) targetHandlers\.onReconnectHost/,
    '断链/失败行单击 = 重连');
  assert.match(agentUi, /if \(inScope\) targetHandlers\.onDisconnectHost\?\.\(h\.hostId\);\s*else targetHandlers\.onConnectHost\?\.\(h\.hostId\)/,
    'connected 行单击：在本轮范围内才显式断开，不在范围则加入本轮范围');
  assert.match(agentUi, /else targetHandlers\.onConnectHost\?\.\(h\.hostId\)/,
    'idle 行单击 = 连接（onConnectHost）');
  assert.match(agentUi, /if \(connectedInScope\) targetHandlers\.onDisconnectHost\?\.\(h\.hostId\);\s*else targetHandlers\.onConnectHost/,
    '悬停动作按钮：连接/断开各自显式路由（全局已连但不在范围时仍走连接）');
  assert.ok(!/onToggleHost/.test(agentUi), '选择器不再走语义混杂的 onToggleHost（连接绝不误删范围）');
  // 历史对话恢复：scope 内有主机但连接池为空 → 展示态归一化为 disconnected（三处同源）
  assert.match(agentRun, /scopedDisplayLinks/, '底栏与选择器读同一份展示态归一化结果');
  assert.match(agentRun, /inScope && link\.status === 'idle'\) \? 'disconnected' : link\.status/,
    'getTargetMenuData 将范围内 idle 归一化为 disconnected');
});

test('B-3：断链保范围 / 重连入范围 / 延迟接线 / 弹框等宽（防回流）', () => {
  const links = linksBundle;
  const entry = read('src/modules/entry/ipc-listeners.js');
  const html = read('src/index.html');
  const css = readAllCss(path.join(root, 'src/style.css'));
  // 断链只在池里标状态，绝不写 thread.scope
  assert.ok(!/pruneDroppedScope/.test(links), '强制踢出范围的旧逻辑已删除');
  assert.match(links, /status === 'disconnecting'\) \{[\s\S]{0,120}continue;/, '自己发起的断开不再闪红灯');
  assert.match(links, /entry\.status = wasConnected \? 'disconnected' : 'error'/, '掉线保留范围；建连中失败记 error');
  assert.match(links, /entry\.error = reason \|\| entry\.error/, 'ssh:status 的 error 文案必须落地');
  // 单飞：每主机一个在途 connectOp，普通/强制/自动恢复共享；owners 用真实对话身份。
  assert.match(links, /entry\.owners\.add\(claim\.ownerId\)/, 'owners 用真实对话身份集合登记');
  assert.match(links, /currentOp && !currentOp\.settled && currentOp\.accepting[\s\S]{0,80}return currentOp\.promise/,
    '普通/强制/自动恢复共享每主机在途操作');
  assert.match(links, /claim\.revoked/, 'pending 持有可撤销意图');
  assert.match(links, /epochOf\(claim\.threadRef\) === claim\.epoch/, 'link 意图带范围代次校验');
  // 延迟：首枚读数必须重绘；按需探测带 3s 节流
  assert.ok(!/entry\.justConnectedUntil === 0/.test(links), '重绘条件不再被「刚连上」窗口吞掉');
  assert.match(links, /PROBE_MIN_INTERVAL_MS = 3000/, '按需探测 3s 节流');
  assert.match(links, /export function probeConnectedLinks/, '批量按需探测出口');
  // 接线：ssh:latency 推送 + 弹框打开即探测
  assert.match(entry, /ssh:latency[\s\S]{0,200}setLinkLatency/, 'ssh:latency 必须落到连接池');
  assert.match(agentUi, /targetHandlers\.onProbeLatency\?\.\(\)/, '打开弹框触发按需探测');
  assert.match(agentRun, /onProbeLatency: \(\) => probeConnectedLinks\(\)/, 'onProbeLatency 真正调用批量探测');
  // 自动恢复（reviveLink）绝不补写已移除主机；显式选主机入口（linkHost）才允许入范围
  assert.match(links, /code: 'out_of_scope'[\s\S]{0,120}主机不在当前会话允许范围/,
    'reviveLink 对范围外主机直接拒绝，不重新添加');
  assert.ok(!/if \(force && !inScope\)/.test(links), '旧的「强制重连顺带入范围」分支已删除');
  assert.match(agentRun, /makeReconnect\(\{[\s\S]{0,400}linkHost\(t, hostKey\)/,
    '显式选主机入口仍可入范围（只有 UI 明确点击才走 linkHost）');
  assert.match(agentRun, /makeReconnect\(\{[\s\S]{0,1200}reviveLink\(t, hostKey, \{ force: true \}\)/,
    '原位重连只有一条 reviveLink(force) 路径（不再重写范围分流）');
  assert.match(agentRun, /onReconnectHost: async \(hostKey\) => \{[\s\S]{0,200}reconnectOne\(t, hostKey\)/,
    'onReconnectHost 复用 reconnectOne');
  assert.match(agentRun, /onReconnectAllHosts: async[\s\S]{0,900}?Promise\.all\([\s\S]{0,200}?reviveLink\(t, key, \{ force: true \}\)/,
    '「全部重连」并行 reviveLink，不改 scope');
  // 底栏：单机状态字独立成 span（名字可截、状态字不可截）+ <1ms 格式化
  assert.match(agentUi, /if \(singleLink\.status === 'disconnected'\) \{ latText = '已断开';/, '底栏断链文案');
  assert.match(agentUi, /fmtLinkLatency\(singleLink\.latencyMs\)/, '底栏单机延迟读数');
  assert.match(agentUi, /const latEl = \$\('#ai-scope-lat'\)/, '底栏状态字独立节点（不与主机名拼成一串）');
  assert.match(html, /id="ai-scope-lat"/, 'index.html 提供 #ai-scope-lat');
  assert.match(css, /\.ai-scope-lat \{ flex: none;/, '状态字 flex:none：宽度紧张时截主机名而不是截它');
  assert.match(agentUi, /if \(n < 1\) return '<1ms'/, '<1ms 不再显示 0ms');
  assert.match(agentUi, /chip\.title = chipState/, '胶囊补 title（截断时能看全名与读数）');
  // 弹框宽度：与 .ai-composer 等宽，不再写死 320
  assert.ok(!/SCOPE_MENU_MAX_W/.test(agentUi), '320px 硬上限已删除');
  assert.ok(!/width: min\(320px/.test(css), '样式不再写死 320px');
  assert.match(agentUi, /Math\.min\(Math\.max\(SCOPE_MENU_MIN_W, Math\.round\(rect\.width\)\)/, '宽度取输入区实际宽度');
});

test('B-0：AI 连接态只有一个事实源（ai-links 连接池），范围/目标模块不读 state.sessions', () => {
  const links = linksBundle;
  const targetState = read('src/shared/ai-target-state.js');
  const scope = read('src/shared/ai-scope.js');
  for (const [name, src] of [['ai-links.js', links], ['ai-target-state.js', targetState], ['ai-scope.js', scope]]) {
    assert.ok(!/state\.sessions/.test(src), `${name} 不得读取终端会话表判断 AI 连接态`);
  }
  assert.ok(!/liveSessionForHost|markLinkSessionClosed/.test(links), '终端会话复用分支已删除');
  assert.match(links, /HEADLESS_PREFIX = 'ailink-'/, 'AI 通道一律用独立 ailink- 会话');
  assert.match(links, /entry\.pending/, '单飞去重：同主机并发建连共用同一个 pending Promise');
  assert.match(links, /refs/, '引用计数归零才真正断开');
  assert.ok(!/headless:\s*false/.test(links), '不得再有复用终端会话的分支');
  // 主机库不再被 AI 连接态污染
  assert.ok(!/\bhost\.connectState\s*=/.test(agentRun), '不再向 state.hosts 写 connectState');
  assert.ok(!/\bhost\.unreachable\s*=/.test(agentRun), '不再向 state.hosts 写 unreachable');
  assert.ok(!/\bhost\.statusError\s*=/.test(agentRun), '不再向 state.hosts 写 statusError');
  // 对话淘汰要回收链接引用
  assert.match(ai, /clearThreadLinks\(victim\)/, '淘汰旧对话必须回收 ailink 连接');
});

test('B-1：批量勾选统一走 linkHosts / unlinkHost / clearThreadLinks', () => {
  assert.match(agentRun, /await linkHosts\(thread, toAdd\)/, '批量新增必须建链并占 owner');
  assert.match(agentRun, /for \(const key of toRemove\) \{[\s\S]{0,120}await unlinkHost\(thread, key\)/, '移除必须走 unlinkHost（并校验范围代次）');
  assert.match(agentRun, /if \(!next\.length\) await clearThreadLinks\(thread\)/, '清空范围必须 clearThreadLinks');
  for (const fn of ['onSelectSearchResults', 'onToggleAll', 'onClearHosts', 'onDirAction']) {
    const body = new RegExp(`${fn}: async[\\s\\S]{0,700}?applyScopeSelection\\(`).test(agentRun);
    assert.ok(body, `${fn} 必须走 applyScopeSelection`);
  }
  // 单台勾选是「建链 / 摘引用」而不是批量路径：连接走 connectOne，移除走 unlinkHost
  assert.match(agentRun, /onDisconnectHost: async[\s\S]{0,700}?await unlinkHost\(t, hostKey\)/, '单台移除走 unlinkHost');
  assert.match(agentRun, /onConnectHost: async[\s\S]{0,700}?return connectOne\(t, hostKey\)/, '单台新增走 connectOne → linkHost');
  assert.match(agentRun, /onConnectHost: async[\s\S]{0,500}?if \(cur\.includes\(hostKey\)\) return reconnectOne\(t, hostKey\)/,
    '已在范围内的主机走 onConnectHost 也只重连，绝不 unlink');
  assert.ok(!/onToggleHost/.test(agentRun), 'onToggleHost 已拆分为 onConnectHost / onDisconnectHost');
});

test('B-5：窄档底栏恒右对齐 / 连接中呼吸点 / 胶囊条单行行尾「清空」（防回流）', () => {
  // P0 回归：380 档隐藏 spacer 后，右侧控件组失去 grow，360 空态与 260 多机时整组左漂、
  // 发送钮右侧留大片空白。右对齐必须由永不隐藏的 #ai-context-trigger 的 auto 外边距承担。
  assert.match(
    css,
    /@container composer \(max-width: 380px\)[\s\S]*?\.ai-composer-tools \.spacer \{ display: none; \}\s*\.ai-context-trigger \{ margin-left: auto; \}/,
    '窄档 spacer 隐藏后必须给右侧组首元素 auto 外边距，否则发送钮左漂',
  );
  // SPEC §4.1：连接中状态点与胶囊点同源呼吸
  assert.match(css, /\.ai-scope-trigger\[data-tone="connecting"\] \.ai-scope-status::before \{ animation: ai-breathe/,
    '底栏 connecting 状态点必须有脉冲动画（不是静态黄点）');
  assert.match(css, /\.ai-pick-chip-dot\[data-tone="connecting"\] \{[^}]*animation: ai-breathe/, '胶囊点同样呼吸（两者同源）');
  // 260px 弹框：胶囊自己换行，清空固定在首行行尾
  assert.match(agentUi, /const chips = el\('div', 'ai-pick-chips'\)/, '胶囊包进 .ai-pick-chips');
  assert.match(agentUi, /bar\.append\(chips, clear\)/, '清空与胶囊同处一行');
  assert.match(agentUi, /bar\.append\(chips, reconnectAll, clear\)/, '「全部重连」排在「清空」左侧');
  assert.match(agentUi, /ai-pick-reconnect-all/, '「全部重连」按钮');
  assert.match(css, /\.ai-pick-reconnect-all \{/, '「全部重连」样式');
  assert.match(agentUi, /clear\.dataset\.scopeAction = 'clear'/, '清空钮带 data-scope-action="clear"');
  assert.match(css, /\.ai-pick-chips \{ flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap;/, '胶囊容器承担换行');
  assert.match(css, /\.ai-pick-selected-bar \{[^}]*flex-wrap: nowrap; align-items: flex-start;/, '胶囊条本身不换行');
});

test('B-6：单点连接/断开/重连入范围同样复位授权、full 档降级与落盘（安全不变量）', () => {
  assert.match(
    agentRun,
    /function resetScopeGuards\(thread\) \{[\s\S]{0,200}?clearTargetGrants\(thread\);[\s\S]{0,140}?thread\.execMode = scopeChangeExecMode\(thread\.execMode, defaultExecModeOf\(state\.settings\)\);[\s\S]{0,80}?thread\.sendBlocked = null;[\s\S]{0,80}?scheduleThreadPersist\(thread\);/,
    '复位必须包含清授权 / full 档降级 / 清阻塞 / 落盘四件事',
  );
  assert.match(agentRun, /if \(!res\.reused\) resetScopeGuards\(t\);/, '单台新增（非 reused）复位');
  assert.match(agentRun, /await unlinkHost\(t, hostKey\);\s*resetScopeGuards\(t\);/, '单台移除复位');
  assert.match(agentRun, /if \(res\?\.added\) resetScopeGuards\(t\);/, '重连只有真正新入范围才复位（范围内断链重连保留用户档位）');
  assert.match(agentRun, /await unlinkHost\(thread, key\)\.catch\(\(\) => \{\}\);\s*\/\/[^\n]*\n\s*resetScopeGuards\(thread\);/,
    '对话流「移出范围」同样复位');
  assert.match(agentRun, /action: 'remove-scope-all'[\s\S]{0,900}?resetScopeGuards\(thread\);/,
    '对话流批量「移出范围」同样复位');
});

test('B-3：模式锁定点名具体主机，而非泛化「该主机」', () => {
  assert.match(agentUi, /modeLockedBy/, 'updateModePicker 消费 modeLockedBy');
  assert.match(agentUi, /锁定为仅手动确认/, '菜单里点名锁定来源');
  assert.match(agentRun, /lockedNames/, 'refreshAgentHostBar 汇总被锁主机');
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
  assert.match(agentRun, /ai-turn-scope|setTurnScope/, '多机作用域并入回合头第 2 行');
  assert.ok(!/ai-scope-bar/.test(agentRun), '旧版独立作用域声明条已移除');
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

test('极窄 260px：会话条 ▾/计数保留、标题单行省略不撞 [＋]、模型 ▾ 不隐藏', () => {
  assert.match(css, /@container subbar \(max-width: 308px\)/);
  assert.match(css, /\.ai-thread-subbar \{ container-type: inline-size; container-name: subbar; \}/);
  // 260px 也要留住「有几个会话 / 能不能展开」的唯一线索
  assert.ok(!/@container subbar[\s\S]{0,200}\.ai-thread-count-badge \{ display: none/.test(css),
    '极窄档不得隐藏会话计数');
  assert.ok(!/@container subbar[\s\S]{0,200}\.ai-subbar-caret \{ display: none/.test(css),
    '极窄档不得隐藏 ▾');
  assert.ok(!/\.ai-model-trigger \.ai-model-caret \{ display: none; \}/.test(css),
    '模型下拉 ▾ 任何档位都不隐藏');
  assert.ok(!/@container composer \(max-width: 262px\)[\s\S]{0,900}\.ai-scope-tag \{ display: inline-flex/.test(css),
    'SPEC §2.1：prod 徽标 <=380 让位（260 档不得又抢回宽度）');
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,400}\.ai-scope-name \{ display: none; \}/);
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,900}\.ai-scope-short \{ display: inline; max-width: 78px; min-width: 34px; \}/);
  assert.match(indexHtml, /id="ai-scope-short"/, '触发钮提供紧凑摘要 span');
  assert.match(agentUi, /nameEl\.title = name/, '主机名窄宽截断时补原生 title 全名');
  // 360 档（容器 336）的宽度预算：范围钮按内容宽度显示（空态不被拉成整条），
  // 保留 server 图标；宽度不够时只让主机名 ellipsis，状态字（28ms / 已断开）不动。
  assert.ok(!/@container composer \(max-width: 380px\)[\s\S]{0,1200}\.ai-scope-icon \{ display: none; \}/.test(css),
    '360 档保留范围钮前置 server 图标（与原型一致）');
  assert.match(css, /@container composer \(max-width: 380px\)[\s\S]{0,2600}\.ai-scope-trigger \{ padding: 0 4px; flex: 0 1 auto; min-width: 0; gap: 3px; \}/,
    '360 档范围钮按内容宽度显示（不 flex-grow，空态不被拉满整行）');
  assert.match(css, /@container composer \(max-width: 380px\)[\s\S]{0,2600}\.ai-scope-name \{ flex: 0 1 auto; max-width: 96px; \}/,
    '360 档宽度紧张时由主机名先缩（ellipsis），状态字不让位');
  assert.match(css, /\n\.ai-scope-trigger \{[\s\S]{0,600}overflow: hidden;/,
    '触发钮裁在自己的盒子里：状态文字绝不画到右侧模式钮上');
  assert.match(css, /@container composer \(max-width: 380px\)[\s\S]{0,2600}\.ai-model-trigger \{ min-width: 74px; flex: 0 1 auto; padding: 0 3px; gap: 2px; \}/,
    '360 档模型钮按内容宽度保底 74px（完整 Claude 4 + ▾）');
  assert.match(css, /@container composer \(max-width: 380px\)[\s\S]{0,2600}\.ai-mode-name \{ display: none; \}/,
    '360 档模式钮降为短档位名（手动/自动/托管）');
  assert.match(css, /@container composer \(max-width: 380px\)[\s\S]{0,2600}\.ai-mode-short \{ display: inline; \}/,
    '360 档模式钮仍显示短档位名，不是纯图标');
  assert.match(agentUi, /执行模式：/, '模式钮档位名落进 title（图标档也读得到当前档位）');
  // 底栏状态点只画点、永不写字：单机「已断开」只能由 #ai-scope-lat 输出一次，
  // 否则 360 档两串文字把触发钮撑爆、压到右侧模式钮上（第 2 轮评审 P0-1）。
  assert.match(agentUi, /status\.textContent = '';/, '#ai-scope-status 只画圆点，不写状态字');
  assert.ok(!/status\.textContent = [^;]*已断开/.test(agentUi), '「已断开」不得由状态点二次输出');
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,300}\.ai-scope-lat \{ display: none; \}/,
    '260 档状态字退到圆点色 + title，不再挤主机名');
  // 260px 底栏：模式钮降为纯图标（title 保留档位名），模型「Claude 4」必须完整可见。
  assert.ok(!/#ai-model-name \{ display: none/.test(css), '任何档位都不得隐藏模型名（260 档保留 Claude 4 全文）');
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,900}\.ai-mode-trigger \{[\s\S]{0,200}width: 24px; height: 24px;/,
    '260 档模式钮降为 24px 纯图标');
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,900}\.ai-mode-trigger \.ai-mode-icon \{ display: inline-flex; \}/,
    '260 档纯图标模式必须把 lock 图标显示回来');
  assert.match(css, /@container composer \(max-width: 262px\)[\s\S]{0,1200}\.ai-model-trigger \{ flex: 0 1 auto; min-width: 74px;/,
    '260 档模型钮保底 74px，Claude 4 ▾ 不截断');
  // 260px 主机行：隐藏 IP · user（含 deny 行），但延迟读数与断链状态必须留着
  assert.match(css, /@container scope-menu \(max-width: 280px\)[\s\S]{0,1200}\.ai-pick-host-v2\.deny \.ai-pick-host-meta \{ display: none; \}/,
    '260px deny 行也隐藏 IP · user（原型里该行右侧为空）');
  assert.match(css, /@container scope-menu \(max-width: 280px\)[\s\S]{0,1400}\[data-link-state="disconnected"\] \.ai-pick-host-meta/,
    '260px 断链行状态字不参与收缩（先截主机名）');
  assert.match(css, /\.ai-pick-host-v2\.is-on\[data-link-state="disconnected"\] \.ai-pick-host-name \{ color: var\(--text\); \}/,
    '断链行主机名用可读 --text，红色只留给状态字与「重连」');
  assert.ok(!/@container scope-menu[\s\S]{0,900}\.ai-pick-latency \{ display: none/.test(css),
    '260px 不得隐藏延迟读数');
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
