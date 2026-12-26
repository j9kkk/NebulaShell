// v0.18.1 设置页「常规」分区拆分 + AI 默认执行模式配置的静态契约:
// 1) 左侧导航「常规」置顶于「终端」之前,承载应用外观与文件打开缓存目录;
// 2) 「终端」分区不再出现应用全局外观与缓存目录,只保留预览/配色/字体/字号/回滚/行内补全;
// 3) 「设置 → AI」新增默认执行模式下拉 + .nb-help-tip 悬停说明,保存 payload 带 defaultExecMode;
// 4) settings.js 常规分区独立保存(theme + openTempDir)与取消回滚;
// 5) ai-agent-run 的范围变动复位走 scopeChangeExecMode + 全局默认值。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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


const html = read('src/index.html');
// settings.js 已拆为薄门面 + settings/ 子模块:静态契约对门面与全部子模块源码合集生效。
const settings = [
  read('src/modules/settings.js'),
  ...fs.readdirSync(path.join(root, 'src/modules/settings'))
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => read(`src/modules/settings/${f}`)),
].join('\n');
const ai = bundle('src/modules/ai.js', 'src/modules/ai');
const agentRun = bundle('src/modules/ai-agent-run.js', 'src/modules/ai-agent-run');
const css = readAllCss(path.join(root, 'src/style.css'));

const settingsStart = html.indexOf('<div id="modal-settings"');
const settingsEnd = html.indexOf('<!-- 模型选择弹框', settingsStart);
const settingsMarkup = html.slice(settingsStart, settingsEnd);

function sectionMarkup(name) {
  const re = new RegExp(`<section id="settings-sec-${name}"[\\s\\S]*?<\\/section>`);
  const match = settingsMarkup.match(re);
  assert.ok(match, `找不到设置分区 #settings-sec-${name}`);
  return match[0];
}

test('左侧导航新增「常规」分区并置顶于「终端」之前,六个分区顺序固定', () => {
  const nav = settingsMarkup.match(/<nav class="settings-nav"[\s\S]*?<\/nav>/)?.[0] || '';
  assert.ok(nav, '找不到设置左侧导航');
  const tabs = [...nav.matchAll(/data-section="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, ['general', 'terminal', 'ai', 'cloud', 'log', 'keys']);
  assert.match(nav, /id="settings-tab-general"[^>]*data-section="general"[^>]*aria-controls="settings-sec-general"[\s\S]*?<span>常规<\/span>/, '「常规」标签按钮缺失');
  assert.match(nav, /id="settings-tab-general"[\s\S]*?id="settings-tab-terminal"/, '「常规」必须排在「终端」之前');
  // 每个导航按钮都有对应分区且 data-section 对齐
  for (const sec of ['general', 'terminal', 'ai', 'cloud', 'log', 'keys']) {
    assert.ok(settingsMarkup.includes(`id="settings-sec-${sec}" class="settings-sec`), `缺少分区 #settings-sec-${sec}`);
    assert.ok(settingsMarkup.includes(`data-section="${sec}"`), `缺少 data-section="${sec}"`);
  }
  assert.match(settings, /export const SETTINGS_SECTIONS = \['general', 'terminal', 'ai', 'cloud', 'log', 'keys'\];/);
});

test('「常规」分区承载应用外观与文件打开缓存目录,「终端」分区不再出现这两项', () => {
  const general = sectionMarkup('general');
  const terminal = sectionMarkup('terminal');
  assert.match(general, /星云暗[\s\S]*?日蚀亮/, '常规分区缺少应用外观分段(星云暗 / 日蚀亮)');
  for (const id of ['term-appearance-row', 'term-appearance-slider', 'term-open-tempdir', 'btn-term-tempdir-pick', 'general-draft-status', 'btn-general-cancel', 'btn-general-save']) {
    assert.ok(general.includes(`id="${id}"`), `常规分区缺少 #${id}`);
  }
  assert.ok(!terminal.includes('id="term-appearance-slider"'), '终端分区不应再出现应用外观');
  assert.ok(!terminal.includes('id="term-appearance-row"'), '终端分区不应再出现应用外观行');
  assert.ok(!terminal.includes('id="term-open-tempdir"'), '终端分区不应再出现缓存目录');
  assert.ok(!/term-sec-label">应用外观|id="term-appearance-row"/.test(terminal), '终端分区不应再把应用外观作为独立设置项');
  // 终端分区保留预览 / 配色 / 字体 / 字号 / 回滚 / 行内补全
  for (const id of ['term-preview-wrap', 'term-preview-screen', 'term-preset-grid', 'term-font-preset', 'term-fontsize', 'term-scrollback', 'term-inlinesuggest', 'term-draft-status']) {
    assert.ok(terminal.includes(`id="${id}"`), `终端分区缺少 #${id}`);
  }
  // 终端分区表单根节点里不再有缓存目录的 dir-field
  assert.ok(!/id="btn-term-tempdir-pick"/.test(terminal), '终端分区不应残留缓存目录选择按钮');
});

test('AI 分区新增默认执行模式下拉与悬停说明(三档边界 + 单机 aiAccess = manual 覆写)', () => {
  const aiSec = sectionMarkup('ai');
  assert.match(aiSec, /<label for="ai-default-exec-mode">默认执行模式<\/label>\s*<button type="button" class="nb-help-tip" data-help-tip="([^"]+)" aria-label="默认执行模式说明">/, '默认执行模式标签旁缺少 .nb-help-tip');
  const tip = aiSec.match(/<label for="ai-default-exec-mode">默认执行模式<\/label>\s*<button type="button" class="nb-help-tip" data-help-tip="([^"]+)"/)?.[1] || '';
  for (const phrase of ['手动确认', '每条命令执行前都要你确认', '自动执行', '普通命令直接执行', '高危、外联、覆盖已有文件', '完全托管', '不再逐条确认', 'aiAccess = manual', '强制手动']) {
    assert.ok(tip.includes(phrase), `默认执行模式提示缺少:「${phrase}」`);
  }
  assert.match(aiSec, /<select id="ai-default-exec-mode">\s*<option value="manual">手动确认<\/option>\s*<option value="auto" selected>自动执行<\/option>\s*<option value="full">完全托管<\/option>\s*<\/select>/, '默认执行模式下拉选项/默认值不符合契约');
});

test('settings.js:「常规」分区独立保存 theme + openTempDir,取消走统一回滚', () => {
  assert.match(settings, /function fillGeneralSettings\(\) \{[\s\S]*?const tempdir = \$\('#term-open-tempdir'\);[\s\S]*?tempdir\.value = \(state\.settings && state\.settings\.openTempDir\) \|\| def \|\| '';[\s\S]*?markGeneralDirty\(false\);/, 'fillGeneralSettings 必须回填缓存的已保存路径');
  assert.match(settings, /function markGeneralDirty\(dirty = true\) \{[\s\S]*?\$\('#general-draft-status'\)/, '缺少常规分区脏标记提示');
  assert.match(settings, /export async function saveGeneralSettings\(\) \{[\s\S]*?terminal: \{[\s\S]*?theme: termDraft\.theme,[\s\S]*?\}[\s\S]*?openTempDir: \$\('#term-open-tempdir'\)\.value\.trim\(\),[\s\S]*?const saved = await api\('settings:save', patch\);\s*state\.settings = mergeSettingsPreservingSnippets\(state\.settings, saved\);[\s\S]*?dismissSettings\(\);[\s\S]*?applyTheme\([\s\S]*?toast\('常规设置已保存', 'success'\);/, 'saveGeneralSettings 必须保存 theme + openTempDir 并关闭窗口');
  assert.match(settings, /fillGeneralSettings\(\);\s*fillTermSettings\(\);/, 'openSettings 首次打开必须回填常规分区');
  assert.match(settings, /\$\('#btn-general-cancel'\)\.addEventListener\('click', dismissSettings\);/, '常规取消必须走 dismissSettings 统一回滚');
  assert.match(settings, /\$\('#btn-general-save'\)\.addEventListener\('click', saveGeneralSettings\);/, '常规保存按钮未接线');
  assert.match(settings, /\$\('#term-open-tempdir'\)\.addEventListener\('input', \(\) => markGeneralDirty\(true\)\);/, '修改缓存目录必须标记未保存');
  // 应用外观切换走草稿预览 + 常规脏标记,不污染终端分区的脏提示
  assert.match(settings, /termDraft\.theme = btn\.dataset\.value;\s*applyDraft\(\{ mark: false \}\);\s*markGeneralDirty\(true\);/, '外观分段点击必须只标记常规分区脏');
  // 取消/关闭回滚仍保留:revertUnsavedTheme 重置草稿 + 重放已保存主题 + 清两处脏提示
  assert.match(settings, /export function revertUnsavedTheme\(\) \{\s*resetTermDraft\(\);\s*applyTheme\(termDraft\.theme\);[\s\S]*?markTermDirty\(false\);\s*markGeneralDirty\(false\);/, 'revertUnsavedTheme 必须同时清除常规脏提示');
  assert.match(settings, /export function dismissSettings\(\) \{\s*revertUnsavedTheme\(\);\s*closeAiSettings\(\);\s*closeCloudForm\(\);/, 'dismissSettings 顺序必须保留');
  // 终端分区保存不再接管缓存目录(已迁到常规分区)
  const termSave = settings.match(/export async function saveTermSettings\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(termSave, '找不到 saveTermSettings');
  assert.ok(!termSave.includes('openTempDir'), '终端分区保存不应再写 openTempDir');
  assert.match(termSave, /theme: termDraft\.theme/, '终端保存仍与外观实时预览共用同一份主题草稿');
});

test('常规分区两行共用同一个 .form-grid(标签列同宽、右列左边缘对齐)', () => {
  const general = sectionMarkup('general');
  assert.equal((general.match(/class="form-grid"/g) || []).length, 1, '常规分区只能有一个 .form-grid(两行同网格才对齐)');
  const gridStart = general.indexOf('<div class="form-grid"');
  const appearanceAt = general.indexOf('id="term-appearance-row"');
  const sliderAt = general.indexOf('id="term-appearance-slider"');
  const tempdirAt = general.indexOf('id="term-open-tempdir"');
  assert.ok(gridStart >= 0 && appearanceAt > gridStart && sliderAt > appearanceAt && tempdirAt > sliderAt,
    '应用外观行与缓存目录行必须同处该 .form-grid 内');
  assert.doesNotMatch(general, /<div class="term-appearance-row"/, '应用外观不得再作为独立行包在网格外');
  const appearanceRule = css.match(/\.term-appearance-row\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(!/display:\s*flex/.test(appearanceRule), '应用外观行不得独立 flex 分列');
  assert.ok(!/\.term-appearance-row \.label-with-tip/.test(css), '应用外观标签列不得单独写死列宽');
  assert.match(css, /\.form-grid\s*\{[^}]*grid-template-columns:\s*minmax\(110px, max-content\) minmax\(0, 1fr\)/, '.form-grid 标签列统一由网格决定');
});

test('ai.js / ai-agent-run.js:默认执行模式全链路落盘、新建/清空继承、范围变动按全局默认降级', () => {
  assert.match(ai, /execMode: defaultExecModeOf\(state\.settings\),/, 'createAiThread 必须继承 settings.ai.defaultExecMode');
  assert.match(ai, /thread\.execMode = defaultExecModeOf\(state\.settings\);/, 'clearCurrentAiThread 必须恢复默认执行模式');
  assert.match(ai, /const execModeSel = \$\('#ai-default-exec-mode'\);\s*if \(execModeSel\) execModeSel\.value = defaultExecModeOf\(state\.settings\);/, 'openAiSettings 必须回填已保存的默认执行模式');
  assert.match(ai, /defaultExecMode: normalizeExecMode\(\$\('#ai-default-exec-mode'\)\?\.value\),/, 'saveAiSettings 必须提交归一后的 defaultExecMode');
  assert.match(agentRun, /thread\.execMode = scopeChangeExecMode\(thread\.execMode, defaultExecModeOf\(state\.settings\)\);/, 'applyScopeSelection 范围变动降级必须读全局默认');
  assert.match(agentRun, /function resetScopeGuards\(thread\) \{[\s\S]*?thread\.execMode = scopeChangeExecMode\(thread\.execMode, defaultExecModeOf\(state\.settings\)\);[\s\S]*?scheduleThreadPersist\(thread\);/, 'resetScopeGuards 同样按全局默认降级');
  assert.match(agentRun, /setThreadScope\(thread, threadScope\(thread, state\.hosts\), state\.hosts, defaultExecModeOf\(state\.settings\)\);/, 'setThreadScope 调用需传全局默认执行模式');
  // 批量移出不可达主机(remove-scope-all)走同一条安全不变量：清授权/污点、full 按全局默认降级并落盘
  assert.match(
    agentRun,
    /action: 'remove-scope-all'[\s\S]{0,900}?thread\.hostName = [^;]+;\s*\/\/[^\n]*\n\s*resetScopeGuards\(thread\);/,
    'remove-scope-all 批量移出不可达主机必须调用 resetScopeGuards(thread)',
  );
  // 完全托管确认弹窗与帮助浮层不得再承诺「退回手动确认」，须与实际降级语义一致
  const ui = bundle('src/modules/ai-agent-ui.js', 'src/modules/ai-agent-ui');
  for (const [name, src] of [['ai-agent-run.js', agentRun], ['ai-agent-ui.js', ui]]) {
    assert.ok(!src.includes('退回手动确认'), `${name} 不得再写死「退回手动确认」`);
  }
  assert.match(agentRun, /调整主机范围后会自动降级（默认降为自动执行；全局默认设为手动确认时降为手动确认）/, '托管确认弹窗需说明按全局默认降级');
  assert.match(ui, /换主机或换链接方式会自动降级（默认降为自动执行；全局默认设为手动确认时降为手动确认）/, '托管帮助浮层需说明按全局默认降级');
});

test('常规分区轻注/外观样式保持全局规则,不新增组件级焦点环或圆角变体', () => {
  assert.match(css, /\.term-preview-note\s*\{[^}]*font-size:\s*var\(--fs-xs\);[^}]*\}/, '预览轻注应使用全局 --fs-xs');
  assert.doesNotMatch(css, /#settings-sec-general[^{]*\{[^}]*(outline|border-radius)\s*:/, '常规分区不应新增组件级 outline/圆角变体');
  const helpTip = read('src/shared/icons.js');
  assert.ok(helpTip.includes('settings:'), '导航「常规」使用的 settings 图标必须已注册');
});
