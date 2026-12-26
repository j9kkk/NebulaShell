import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { readAllCss } from '../../tests/helpers/source-bundle.mjs';
import {
  compressTimeline, eventsUpTo, advanceTime, formatTime, parseResize, shouldToggleOnSpace,
  SPACE_EXEMPT_SELECTOR, castFileName, castRenameOutcome, castDeleteClearsStage,
} from './cast-player.js';

const readSrc = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const readCastPlayerBundle = () => {
  const dir = new URL('./cast-player/', import.meta.url);
  const subs = readdirSync(dir).filter((n) => n.endsWith('.js')).sort();
  return [
    readSrc('./cast-player.js'),
    ...subs.map((n) => readSrc(`./cast-player/${n}`)),
  ].join('\n');
};

test('compressTimeline: idleTimeLimit 把大间隔夹到上限', () => {
  const events = [
    { t: 0, code: 'o', data: 'a' },
    { t: 1, code: 'o', data: 'b' },
    { t: 30, code: 'o', data: 'c' }, // 29s 空档被夹到 2s
    { t: 31, code: 'o', data: 'd' }, // 1s 正常
  ];
  const { items, duration } = compressTimeline(events, 2);
  assert.deepEqual(items.map((i) => i.at), [0, 1, 3, 4]);
  assert.equal(duration, 4);
  // rawAt 保留原始绝对时间，便于调试
  assert.deepEqual(items.map((i) => i.rawAt), [0, 1, 30, 31]);
});

test('compressTimeline: idleTimeLimit=0 关闭压缩，保留真实间隔', () => {
  const events = [
    { t: 0, code: 'o', data: 'a' },
    { t: 30, code: 'o', data: 'b' },
  ];
  const { items, duration } = compressTimeline(events, 0);
  assert.deepEqual(items.map((i) => i.at), [0, 30]);
  assert.equal(duration, 30);
});

test('compressTimeline: 首个事件归零，时间单调不减', () => {
  const events = [
    { t: 5, code: 'o', data: 'x' },
    { t: 6, code: 'o', data: 'y' },
  ];
  const { items } = compressTimeline(events, 2);
  assert.equal(items[0].at, 0);
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i].at >= items[i - 1].at);
  }
});

test('eventsUpTo: seek 到目标时间点应重放前 N 条事件', () => {
  const timeline = compressTimeline(
    [
      { t: 0, code: 'o', data: 'a' },
      { t: 1, code: 'o', data: 'b' },
      { t: 2, code: 'o', data: 'c' },
      { t: 3, code: 'o', data: 'd' },
    ],
    2,
  );
  assert.equal(eventsUpTo(timeline, 0), 1);
  assert.equal(eventsUpTo(timeline, 1.5), 2);
  assert.equal(eventsUpTo(timeline, 2), 3);
  assert.equal(eventsUpTo(timeline, 99), 4);
});

test('advanceTime: 按倍速推进并夹在 [0, duration]', () => {
  assert.equal(advanceTime(0, 1000, 1, 10), 1);
  assert.equal(advanceTime(0, 1000, 2, 10), 2);
  assert.equal(advanceTime(0, 1000, 0.5, 10), 0.5);
  assert.equal(advanceTime(9.8, 1000, 4, 10), 10); // 夹到上限
  assert.equal(advanceTime(0, -500, 1, 10), 0); // 夹到下限
});

test('advanceTime: 4x 下 dtMs 累计等于真实秒数的 4 倍', () => {
  let cur = 0;
  for (let i = 0; i < 10; i += 1) cur = advanceTime(cur, 100, 4, 1000);
  assert.equal(Number(cur.toFixed(3)), 4);
});

test('formatTime: m:ss 与 h:mm:ss', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3725), '1:02:05');
});

test('parseResize: 合法尺寸与非法输入', () => {
  assert.deepEqual(parseResize('120x40'), { cols: 120, rows: 40 });
  assert.equal(parseResize('bad'), null);
  assert.equal(parseResize(''), null);
});

test('SPACE_EXEMPT_SELECTOR: 空格豁免集合含录像列表项与可交互控件', () => {
  // 列表项(.cast-item / role=option)必须在豁免集合内,否则空格打开录像后
  // 事件冒泡到弹窗会立刻切播放态(评审 P0 抢跑缺陷)。
  assert.ok(SPACE_EXEMPT_SELECTOR.includes('.cast-item'));
  assert.ok(SPACE_EXEMPT_SELECTOR.includes('[role="option"]'));
  for (const s of ['input', 'select', 'textarea', 'button', '.btn']) {
    assert.ok(SPACE_EXEMPT_SELECTOR.includes(s), `应豁免 ${s}`);
  }
});

test('shouldToggleOnSpace: 仅当焦点不在可交互元素/列表项时才接管播放', () => {
  // 焦点在裸区域(如弹窗容器/终端) → 空格接管为播放/暂停
  const bare = { closest: () => null };
  assert.equal(shouldToggleOnSpace('Space', bare), true);
  // 焦点在录像列表项 → 空格应留给列表项(不接管,防抢跑)
  const li = { closest: (sel) => (sel.includes('.cast-item') ? li : null) };
  assert.equal(shouldToggleOnSpace('Space', li), false);
  // 焦点在按钮/输入框 → 不接管
  const btn = { closest: (sel) => (sel.includes('button') ? btn : null) };
  assert.equal(shouldToggleOnSpace('Space', btn), false);
  // 非空格键永不接管
  assert.equal(shouldToggleOnSpace('Enter', bare), false);
  // 没有 closest(target 为空)时安全回退为接管
  assert.equal(shouldToggleOnSpace('Space', null), true);
});

// —— 录像文件重命名与删除(#5) ——

test('castFileName: 清掉目录成分与非法字符、自动补齐 .cast', () => {
  assert.equal(castFileName('demo'), 'demo.cast');
  assert.equal(castFileName('demo.cast'), 'demo.cast');
  assert.equal(castFileName('demo.CAST'), 'demo.cast');
  assert.equal(castFileName('  前端的会话  '), '前端的会话.cast');
  // 路径成分被剥掉:只认最后一段,避免把目录带进新文件名
  assert.equal(castFileName('../../etc/passwd'), 'passwd.cast');
  assert.equal(castFileName('/var/log/web-1.cast'), 'web-1.cast');
  // Windows 非法字符与控制符折成 `-`(注意 `\` 也算路径分隔,取最后一段)
  assert.equal(castFileName('a/b\\c:d*e?f"g<h>i|j'), 'c-d-e-f-g-h-i-j.cast');
  assert.equal(castFileName('a:b*c?d"e'), 'a-b-c-d-e.cast');
  assert.equal(castFileName('a\u0000b'), 'a-b.cast');
  // 连续空白折成一个空格
  assert.equal(castFileName('a    b'), 'a b.cast');
  // 非法字符换成的 `-` 不在首尾留残渣,也不进扩展名
  assert.equal(castFileName('回放 *'), '回放.cast');
  assert.equal(castFileName('<机密>'), '机密.cast');
  assert.equal(castFileName('a*'), 'a.cast');
  // 清洗后为空 → ''(表单拦下,不发请求)
  assert.equal(castFileName(''), '');
  assert.equal(castFileName('   '), '');
  assert.equal(castFileName('.cast'), '');
  assert.equal(castFileName('..'), '');
  assert.equal(castFileName('///'), '');
});

test('castRenameOutcome: 选中项恒为新路径,当前播放路径只在自己被改名时迁移', () => {
  // 正在看 A 且改了 A → 当前路径跟到新路径,不重载(进度保留)
  assert.deepEqual(castRenameOutcome('/l/a.cast', '/l/a.cast', '/l/b.cast'),
    { watched: true, currentPath: '/l/b.cast', selectedPath: '/l/b.cast' });
  // 正在看 A 但改的是 B → 播放中的 A 原地不动,只把改名后的 B 点亮
  assert.deepEqual(castRenameOutcome('/l/a.cast', '/l/b.cast', '/l/c.cast'),
    { watched: false, currentPath: '/l/a.cast', selectedPath: '/l/c.cast' });
  // 空舞台改名 B → 不载入任何录像,但列表仍要选中改名后的 B(R2 打回的第一处)
  assert.deepEqual(castRenameOutcome('', '/l/b.cast', '/l/c.cast'),
    { watched: false, currentPath: '', selectedPath: '/l/c.cast' });
});

test('castDeleteClearsStage: 删掉正在看的那份才回空舞台', () => {
  assert.equal(castDeleteClearsStage('/l/a.cast', '/l/a.cast'), true);
  assert.equal(castDeleteClearsStage('/l/a.cast', '/l/b.cast'), false);
  // 没载入时删除任何文件都不该触发清台
  assert.equal(castDeleteClearsStage('', '/l/a.cast'), false);
  assert.equal(castDeleteClearsStage('/l/a.cast', ''), false);
});

test('#5 回放弹窗已回归放本职:录制按钮与其死代码全部下线', () => {
  const html = readSrc('../index.html');
  assert.ok(!html.includes('btn-cast-record'), 'index.html 不得再有「录制当前会话」按钮');
  assert.ok(!html.includes('录制当前会话'), '按钮文案也要一并消失');
  const player = readCastPlayerBundle();
  for (const dead of ['btn-cast-record', 'recordBridge', 'setCastRecordBridge', 'updateRecordBtn', 'onRecordClick']) {
    assert.ok(!player.includes(dead), `cast-player.js 不得残留 ${dead}`);
  }
  const entry = readSrc('./entry.js');
  assert.ok(!entry.includes('setCastRecordBridge'), 'entry.js 不再注入录制桥接');
  const terminal = readSrc('./terminal.js');
  assert.ok(!terminal.includes('recordTarget'), 'terminal.js 不再给回放弹窗提供目标描述');
});

test('#5 录像列表:右键走统一 #ctx-menu,静默态不摆操作按钮', () => {
  const entry = readSrc('./entry/context-menus.js');
  assert.ok(entry.includes("closest?.('#cast-list .cast-item')"), 'entry.js 全局 contextmenu 必须注册 .cast-item 分支');
  assert.ok(entry.includes('openCastItemMenu'), '分支要复用 cast-player 导出的菜单构造');
  const player = readCastPlayerBundle();
  for (const label of ['重命名', '在文件夹中显示', '删除']) {
    assert.ok(player.includes(`'${label}'`), `菜单必须提供「${label}」`);
  }
  assert.ok(player.includes("askPrompt("), '重命名走 askPrompt');
  assert.ok(player.includes("askConfirm("), '删除走 askConfirm 二次确认');
  assert.ok(player.includes("revealLocalPath"), '「在文件夹中显示」复用 revealLocalPath');
  // 静默态 0 点教学按钮:⋯ 默认 opacity:0,hover/focus-within 才浮现
  const css = readAllCss(new URL('../style.css', import.meta.url));
  assert.match(css, /\.cast-item-more \{[^}]*opacity: 0;/, '⋯ 必须在静默态不可见');
  assert.match(css, /\.cast-item:hover \.cast-item-more,[\s\S]{0,80}\.cast-item:focus-within \.cast-item-more/, '⋯ 由 hover/focus-within 唤出');
  assert.ok(!css.includes('.cast-record-btn'), '录制按钮的专属样式一并删除');
});

test('#5 后端命令:renameCast/deleteCast 已注册且带路径穿越与录制中护栏', () => {
  const cmds = readSrc('../../src-tauri/src/commands/logs.rs');
  assert.ok(cmds.includes('"sessionLog:renameCast"'));
  assert.ok(cmds.includes('"sessionLog:deleteCast"'));
  assert.ok(cmds.includes('该录像正在录制中，请先停止录制'));
  assert.ok(cmds.includes('cast_in_log_dir'));
  const log = readSrc('../../src-tauri/src/session_log/cast.rs');
  assert.ok(log.includes('pub fn sanitize_cast_name'));
  assert.ok(log.includes('pub fn cast_in_log_dir'));
  assert.ok(log.includes('pub fn rename_cast'));
  assert.ok(log.includes('pub fn delete_cast'));
  assert.ok(log.includes('只能操作录像目录内的文件'), '目录穿越必须被拦下');
  assert.ok(log.includes('同名录像已存在'), '重名必须拒绝覆盖');
});
