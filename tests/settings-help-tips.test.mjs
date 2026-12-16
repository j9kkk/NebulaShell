// 设置页 6 分区常驻提示收口为全局 hover 提示(.nb-help-tip + #nb-tooltip)的静态门禁:
// 1) 6 个分区不再有常驻长段提示文字,所有说明收进带 data-help-tip/aria-label 的图标按钮;
// 2) 契约标记统一(button.nb-help-tip + .mi[data-icon=info]),全局浮层样式与初始化接线齐全;
// 3) 被移除的说明样式/旧结构不再回流。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAllCss } from './helpers/source-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('src/index.html');
const css = readAllCss(path.join(root, 'src/style.css'));
const core = read('src/modules/core/help-tips.js');
const entry = read('src/modules/entry.js');

const settingsStart = html.indexOf('<div id="modal-settings"');
const settingsEnd = html.indexOf('<!-- 模型选择弹框', settingsStart);
assert.ok(settingsStart > 0 && settingsEnd > settingsStart, '找不到 #modal-settings 区块');
const settingsMarkup = html.slice(settingsStart, settingsEnd);

function sectionMarkup(name) {
  const re = new RegExp(`<section id="settings-sec-${name}"[\\s\\S]*?<\\/section>`);
  const match = settingsMarkup.match(re);
  assert.ok(match, `找不到设置分区 #settings-sec-${name}`);
  return match[0];
}

function tipButtons(markup) {
  return [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .filter((m) => /\bclass="[^"]*\bnb-help-tip\b/.test(m[1]))
    .map((m) => ({ attrs: m[1], inner: m[2], html: m[0] }));
}

function attr(attrs, name) {
  return attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;
}

/// 去掉标签与属性后的纯文本(用于断言不再有常驻说明文字)
function textOnly(markup) {
  return markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

test('设置 6 个分区不存在常驻长段提示文字或旧的说明容器', () => {
  const text = textOnly(settingsMarkup);
  const removedPhrases = [
    '仅控制窗口与标题栏',
    '按当前主机历史与常用命令显示灰字提示',
    '外观与配色切换即时预览',
    '缓存目录是文件管理双击打开文件时临时副本的存放位置',
    '推荐安装 Nerd Font',
    '提示：云账号增删改即时生效',
    '配置云厂商 API 凭据',
    '连接主机时自动开始录制',
    '每行前加时间',
    '手动开始录制时',
    '可在回放器里暂停',
    '可直接阅读和搜索',
    '可用 cat / less -R 回放',
    '在回放器中查看录像目录内',
    '录制会把屏幕上显示的内容写进文件',
    '点「快捷键」一列开始录制',
    '支持 JSON / Base16 YAML',
  ];
  for (const phrase of removedPhrases) {
    assert.ok(!text.includes(phrase), `设置页仍残留常驻提示文字:「${phrase}」`);
  }
  for (const cls of ['small-note', 'term-inline-hint', 'term-font-tip', 'settings-cloud-intro', 'settings-cloud-desc', 'settings-sec-cloud-foot']) {
    assert.ok(!settingsMarkup.includes(cls), `设置页仍残留旧提示结构/类名:${cls}`);
  }
  // 提示内容必须仍在 data-help-tip 中可查,不是简单删除
  for (const phrase of ['仅控制窗口与标题栏', '回滚行数保存后重建缓冲区', '按当前主机历史与常用命令', '临时副本的存放位置', '绝不上传第三方', '密码等不显示在屏幕上的输入', '可在回放器里暂停', '冲突的键位不会被保存']) {
    assert.ok(settingsMarkup.includes(`data-help-tip="`) && settingsMarkup.includes(phrase), `收口后的提示文案丢失:「${phrase}」`);
  }
});

test('常规分区:应用外观/文件打开缓存目录各有一枚契约图标,且承载全局外观与缓存目录', () => {
  const sec = sectionMarkup('general');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 2, `常规分区 .nb-help-tip 数量应为 2,实际 ${tips.length}`);
  for (const expected of ['应用外观', '文件打开缓存目录']) {
    assert.match(
      sec,
      new RegExp(`(?:<span class="term-sec-label">|<label[^>]*>)${expected}<\\/(?:span|label)>\\s*<button type="button" class="nb-help-tip"`),
      `标签「${expected}」旁缺少 .nb-help-tip`,
    );
  }
  for (const id of ['term-appearance-slider', 'term-appearance-row', 'term-open-tempdir', 'btn-term-tempdir-pick', 'general-draft-status']) {
    assert.ok(sec.includes(`id="${id}"`), `常规分区缺少 #${id}`);
  }
});

test('终端分区:终端字体/回滚行数/行内补全标签旁各有一枚契约图标,不再承载应用外观与缓存目录', () => {
  const sec = sectionMarkup('terminal');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 3, `终端分区 .nb-help-tip 数量应为 3,实际 ${tips.length}`);
  for (const expected of ['终端字体', '回滚行数', '行内补全']) {
    assert.match(
      sec,
      new RegExp(`(?:<span class="term-sec-label">|<label[^>]*>)${expected}<\\/(?:span|label)>\\s*<button type="button" class="nb-help-tip"`),
      `标签「${expected}」旁缺少 .nb-help-tip`,
    );
  }
  for (const moved of ['term-appearance-slider', 'term-open-tempdir']) {
    assert.ok(!sec.includes(`id="${moved}"`), `终端分区不应再包含 #${moved}`);
  }
  // 预览块底部轻注:明确是 ANSI 16 色示例,避免单色 bash 与彩色预览的预期差
  assert.ok(sec.includes('ANSI 16 色示例（提示符着色取决于远端 Shell 配置）'), '终端预览缺少 ANSI 16 色示例轻注');
  // 导入抽屉不再有重复格式行
  assert.ok(!/term-import-bar[\s\S]*?term-inline-hint/.test(sec), '导入抽屉仍保留重复格式行');
});

test('AI 分区保留空态与动态状态,默认执行模式带一枚契约提示图标', () => {
  const sec = sectionMarkup('ai');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 1, 'AI 分区应只有默认执行模式 1 枚提示图标');
  assert.match(sec, /<label[^>]*>默认执行模式<\/label>\s*<button type="button" class="nb-help-tip"/, '默认执行模式标签旁缺少 .nb-help-tip');
  const tipText = attr(tips[0].attrs, 'data-help-tip') || '';
  for (const phrase of ['手动确认', '自动执行', '完全托管', 'aiAccess = manual', '强制手动']) {
    assert.ok(tipText.includes(phrase), `默认执行模式提示缺少文案:${phrase}`);
  }
  assert.match(sec, /<select id="ai-default-exec-mode">[\s\S]*?value="manual"[\s\S]*?value="auto"[\s\S]*?value="full"[\s\S]*?<\/select>/, '缺少三档默认执行模式下拉');
  assert.ok(sec.includes('id="ai-key-status"'), 'AI 分区缺少动态密钥状态位');
  assert.ok(!sec.includes('small-note'), 'AI 分区不应残留 small-note 常驻说明');
});

test('云账号分区仅保留工具栏计数旁单个提示图标(空态由 cloud.js 动态保留)', () => {
  const sec = sectionMarkup('cloud');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 1, `云账号分区应只有 1 枚 .nb-help-tip,实际 ${tips.length}`);
  const toolbar = sec.match(/<div class="settings-cloud-toolbar">[\s\S]*?<\/div>\s*<div id="cloud-accounts"/);
  assert.ok(toolbar, '找不到云账号工具栏结构');
  assert.ok(toolbar[0].includes('id="settings-cloud-count"'), '工具栏缺少计数');
  assert.ok(toolbar[0].includes('class="nb-help-tip"'), '工具栏计数旁缺少提示图标');
  const tipText = attr(tips[0].attrs, 'data-help-tip') || '';
  for (const phrase of ['配置云厂商 API 凭据', '绝不上传第三方', '云账号增删改即时生效']) {
    assert.ok(tipText.includes(phrase), `云账号合并提示缺少文案:${phrase}`);
  }
});

test('会话录制分区:开关长文案/格式括号解释/回放说明/底部注记全部收进标签旁提示图标', () => {
  const sec = sectionMarkup('log');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 5, `会话录制分区 .nb-help-tip 数量应为 5,实际 ${tips.length}`);
  for (const expected of ['自动录制', '录制格式', '时间戳', '已有内容', '会话回放']) {
    assert.match(
      sec,
      new RegExp(`<label[^>]*>${expected}<\\/label>\\s*<button type="button" class="nb-help-tip"`),
      `标签「${expected}」旁缺少 .nb-help-tip`,
    );
  }
  // 三个开关不再带 switch-label 长文案
  assert.ok(!sec.includes('switch-label'), '会话录制开关仍残留右侧长文案');
  // 单选项精简文案
  const radioSpans = [...sec.matchAll(/<label class="form-radio"[\s\S]*?<span>([^<]+)<\/span><\/label>/g)].map((m) => m[1]);
  assert.deepEqual(radioSpans, ['Asciicast 录像 (.cast)', '纯文本 (.log)', '原始终端流 (.raw)']);
});

test('快捷键分区:底部录制说明收进搜索栏右侧提示图标', () => {
  const sec = sectionMarkup('keys');
  const tips = tipButtons(sec);
  assert.equal(tips.length, 1, `快捷键分区应有 1 枚 .nb-help-tip,实际 ${tips.length}`);
  const toolbar = sec.match(/<div class="keys-toolbar">[\s\S]*?<\/div>/);
  assert.ok(toolbar, '找不到快捷键工具栏');
  assert.ok(toolbar[0].includes('id="keys-search"') && toolbar[0].includes('class="nb-help-tip"'),
    '快捷键提示图标应位于搜索栏工具栏内');
  assert.ok(toolbar[0].indexOf('id="keys-search"') < toolbar[0].indexOf('nb-help-tip'), '提示图标应在搜索栏右侧');
});

test('全站提示触发器标记符合共享契约', () => {
  const tips = tipButtons(settingsMarkup);
  assert.equal(tips.length, 13, `设置页 .nb-help-tip 总数应为 2+3+1+1+5+1=13,实际 ${tips.length}`);
  for (const tip of tips) {
    assert.equal(attr(tip.attrs, 'type'), 'button', '提示触发器必须是 type="button"');
    assert.match(tip.attrs, /\bclass="nb-help-tip"/, '提示触发器 class 必须是 nb-help-tip');
    assert.ok((attr(tip.attrs, 'data-help-tip') || '').length >= 8, '缺少 data-help-tip 提示正文');
    assert.ok((attr(tip.attrs, 'aria-label') || '').length >= 2, '缺少 aria-label');
    assert.ok(tip.inner.includes('<span class="mi" data-icon="info"></span>'), '提示触发器必须包含 info 图标占位');
  }
});

test('#nb-tooltip 全局浮层样式与 .nb-help-tip 全局规则契约', () => {
  const tooltipBlock = css.match(/#nb-tooltip\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(tooltipBlock, '缺少 #nb-tooltip 规则');
  assert.match(tooltipBlock, /position:\s*fixed/, '#nb-tooltip 必须 fixed 脱离滚动容器裁切');
  assert.match(tooltipBlock, /z-index:\s*var\(--z-tooltip\)/, '#nb-tooltip 必须走 --z-tooltip');
  assert.match(tooltipBlock, /pointer-events:\s*none/, '#nb-tooltip 必须 pointer-events:none');
  assert.match(tooltipBlock, /max-width:\s*min\(280px,/, '#nb-tooltip 必须支持多行换行且上限 280px');
  for (const token of ['--titlebar-bg', '--border-hover', '--radius-xs', '--shadow-pop']) {
    assert.ok(tooltipBlock.includes(`var(${token})`), `#nb-tooltip 未复用左轨 tooltip token ${token}`);
  }
  const tipRule = css.match(/\.nb-help-tip\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(tipRule, '缺少 .nb-help-tip 全局规则');
  assert.match(tipRule, /border:\s*0/, '.nb-help-tip 必须无边框');
  assert.match(tipRule, /background:\s*transparent/, '.nb-help-tip 必须透明底');
  assert.match(tipRule, /color:\s*var\(--muted\)/, '.nb-help-tip 默认 --muted');
  assert.match(css, /\.nb-help-tip:hover, \.nb-help-tip:focus-visible\s*\{\s*color:\s*var\(--text\);/, '.nb-help-tip hover/focus 必须亮显 --text');
  assert.match(css, /\.nb-help-tip \.mi, \.nb-help-tip \.mi svg\s*\{\s*width:\s*14px;\s*height:\s*14px;/, '提示图标尺寸必须为 14px');
  assert.match(css, /\.label-with-tip\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;/, '缺少标签+提示图标行内布局');
  // 应用外观与缓存目录共用同一个 .form-grid:不再有独立行的 flex 分列或写死 104px 标签列宽
  assert.doesNotMatch(css, /\.term-appearance-row\s*\{[^}]*display:\s*flex/, '应用外观行不得再独立 flex 分列(会与缓存目录行错位)');
  assert.doesNotMatch(css, /\.term-appearance-row \.label-with-tip\s*\{[^}]*min-width/, '应用外观标签列不得再单独写死列宽');
  assert.match(css, /\.term-appearance-ctrl\s*\{[^}]*display:\s*flex/, '应用外观控件单元格保留 flex 布局');
  // 被移除的旧提示样式不得回流
  for (const dead of ['.settings-cloud-intro', '.settings-cloud-desc', '.settings-sec-cloud-foot', '.term-inline-hint', '.term-font-tip']) {
    assert.ok(!css.includes(dead), `已移除的常驻说明样式仍在:${dead}`);
  }
  // 快捷键表格弹性占满剩余高度,不得写死 max-height 留出底栏死白
  const keysWrapRule = css.match(/\.keys-wrap\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(keysWrapRule, '缺少 .keys-wrap 规则');
  assert.match(keysWrapRule, /flex:\s*1\s+1\s+auto/, '.keys-wrap 必须 flex 弹性占满剩余高度');
  assert.match(keysWrapRule, /min-height:\s*0/, '.keys-wrap 必须 min-height:0 以在短视口收缩');
  assert.match(keysWrapRule, /overflow:\s*auto/, '.keys-wrap 必须内部滚动');
  assert.ok(!/max-height\s*:\s*420px/.test(keysWrapRule), '.keys-wrap 不得保留写死的 max-height:420px');
});

test('bindHelpTips 全局单实例初始化并在启动时接入', () => {
  assert.match(core, /export function bindHelpTips\(\)\s*\{/, 'core.js 缺少 export function bindHelpTips');
  assert.match(core, /if \(bindHelpTips\._bound\) return;/, 'bindHelpTips 必须防重复绑定');
  assert.match(core, /tip\.id = 'nb-tooltip'/, 'bindHelpTips 必须创建全局单实例 #nb-tooltip');
  assert.match(core, /document\.body\.appendChild\(tip\)/, '#nb-tooltip 必须挂到 body 以脱离滚动容器');
  assert.match(core, /getBoundingClientRect\(\)/, 'bindHelpTips 必须按触发元素 rect 定位');
  assert.match(core, /classList\.add\('show'\)/, 'bindHelpTips 必须切换浮层 show 态');
  // place() 必须返回可见性布尔值,show() 仅在可见时才亮浮层,防止离屏触发留下僵尸浮层
  assert.match(core, /if \(!place\(trigger\)\) return;/, 'show() 必须在 place() 判定不可见时直接返回');
  assert.match(core, /const place = \(trigger\) => \{[\s\S]*?return true;[\s\S]*?\};/, 'place() 必须返回布尔值');
  assert.match(core, /triggerVisible\(trigger, rect, vw, vh\)/, 'place() 必须校验裁剪祖先与遮挡');
  assert.match(core, /document\.elementFromPoint\(/, 'triggerVisible 必须做 elementFromPoint 遮挡校验');
  for (const evt of ['pointerover', 'pointerout', 'focusin', 'focusout', 'scroll']) {
    assert.ok(core.includes(`'${evt}'`), `bindHelpTips 缺少 ${evt} 处理`);
  }
  assert.match(entry, /import\s*\{[^}]*\bbindHelpTips\b[^}]*\}\s*from\s*'\.\/core\.js'/, 'entry.js 未导入 bindHelpTips');
  assert.match(entry, /^\s*bindHelpTips\(\);/m, 'entry.js 启动时未调用 bindHelpTips()');
});
