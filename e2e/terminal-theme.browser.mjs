// 真实浏览器回归:终端主题系统(设置页「终端」分区)
//
// 对象是**真实构建产物**(dist/ 的 app.js + style.css + index.html),只把 window.nebula
// 换成假后端;渲染、CSS、事件绑定全是生产代码。
//
// 断言:
// 0) 初始几何:首次打开终端分区 scrollTop===0,应用外观分段与预设首行完整可见,
//    底栏与分区底零缝不透明,内容高度按 SPEC D-01 = min(580px, 100dvh-150px);
// 1) 顶部实时预览块常驻吸附(position: sticky),滚到底部仍在可视区;
// 2) 应用外观与终端配色解耦:切「日蚀亮」只动 data-theme 与预览配色,切 Dracula 预设
//    只动终端配色、data-theme 不变;对比度胶囊随配色实时重算且与真实色值一致;
// 3) 16 色编辑器:复制当前预设为自定义 → 20 个取色格(4 核心 + 16 色),改背景色/前景色
//    预览即时跟着变,对比度跌破 4.5:1 只给温和提醒不阻断;重命名与删除生效;
//    HEX 框逐字键入 #123456 不截断不失焦(3 位短码留到 change 归一并联动 cursorAccent),
//    收起编辑器不重置当前自定义主题;主题名按纯文本渲染(HTML 名不生成真实节点);
// 4) 导入导出:四种样例都能解析,坏文本给错误提示不炸;导出 JSON 可解析且 21 键齐全;
// 5) 字体:选 Nerd Font 预设后预览字体族随之改变;
// 6) 保存/取消:保存把 palette/fontFamily/customThemes 交给 settings:save 并即时应用;
//    Esc 回滚未保存草稿(外观与配色都回到已保存值),不留半套主题。
//
// 前置:npm run build:web
// 用法:node e2e/terminal-theme.browser.mjs          (SHOT_DIR=... 可指定截图目录)
//      NB_THEME=light node e2e/terminal-theme.browser.mjs
// 依赖:playwright + 本地 chromium;缺依赖时打印 SKIP 并以退出码 2 结束(不算通过)。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const PASS = '\x1b[32m✔\x1b[0m';
const FAIL = '\x1b[31m✗\x1b[0m';
const SKIP = '\x1b[33m…\x1b[0m';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? PASS : FAIL} ${name}${detail ? ' — ' + detail : ''}`);
};

async function resolvePlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push(path.join(root, 'node_modules/playwright/index.mjs'));
  candidates.push(path.join(root, 'node_modules/playwright-core/index.mjs'));
  const npx = path.join(os.homedir(), '.npm/_npx');
  if (fs.existsSync(npx)) {
    for (const dir of await readdir(npx)) {
      candidates.push(path.join(npx, dir, 'node_modules/playwright/index.mjs'));
      candidates.push(path.join(npx, dir, 'node_modules/playwright-core/index.mjs'));
    }
  }
  for (const file of candidates) {
    if (!file || !fs.existsSync(file)) continue;
    try {
      return await import(pathToFileURL(file).href);
    } catch { /* 下一个候选 */ }
  }
  return null;
}

async function resolveChromium() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  if (!fs.existsSync(cache)) return null;
  const dirs = (await readdir(cache)).filter((d) => d.startsWith('chromium-')).sort().reverse();
  for (const dir of dirs) {
    for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux/headless_shell', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const file = path.join(cache, dir, rel);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

/// 假后端:settings:get/save 落到 localStorage,便于验证「保存后重开设置页」的持久化。
function mockSource(theme) {
  return `(function () {
  const STORE_KEY = '__nb_term_settings__';
  const read = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; } };
  const defaults = {
    terminal: { fontSize: 13, theme: ${JSON.stringify(theme)}, scrollback: 2000, inlineSuggest: true,
                palette: 'follow', fontFamily: '', customThemes: [] },
    openTempDir: '',
    ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://fake.example/v1', model: 'gpt-5', models: [] },
  };
  let settings = read() || defaults;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const calls = [];
  window.__NB_CALLS__ = calls;
  window.nebula = {
    platform: 'linux',
    testMode: true,
    invoke: async (channel, payload) => {
      calls.push({ channel, payload: payload === undefined ? null : clone(payload) });
      if (channel === 'settings:get') return { ok: true, data: clone(settings) };
      if (channel === 'settings:save') {
        const p = payload || {};
        settings = { ...settings, ...clone(p), terminal: { ...settings.terminal, ...(p.terminal || {}) } };
        try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch {}
        return { ok: true, data: clone(settings) };
      }
      if (channel === 'hosts:list') return { ok: true, data: [] };
      return { ok: true, data: null };
    },
    on: () => () => {},
    setAppearance: async () => {},
  };
})();
`;
}

async function buildSite(dir, theme) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dist, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    await copyFile(path.join(dist, entry.name), path.join(dir, entry.name));
  }
  const html = await readFile(path.join(dist, 'index.html'), 'utf8');
  const marker = '<script src="./nebula-shim.js"></script>';
  if (!html.includes(marker)) throw new Error('dist/index.html 里找不到 nebula-shim 脚本标签,构建产物结构与预期不符');
  await writeFile(path.join(dir, 'index.html'), html.replace(marker, `<script src="./mock.js"></script>\n  ${marker}`));
  await writeFile(path.join(dir, 'mock.js'), mockSource(theme));
}

function serve(dir) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = decodeURIComponent((req.url || '/').split('?')[0]);
      if (url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
      const file = path.join(dir, rel);
      if (!file.startsWith(dir)) { res.writeHead(403); res.end('forbidden'); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/// 一次采样:预览块几何 + 配色 + 胶囊 + 分段控件状态
const SNAP = () => {
  const wrap = document.querySelector('#term-preview-wrap');
  const screen = document.querySelector('#term-preview-screen');
  const badge = document.querySelector('#term-contrast-badge');
  const name = document.querySelector('#term-preview-name');
  const cs = wrap ? getComputedStyle(wrap) : null;
  const scs = screen ? getComputedStyle(screen) : null;
  const rect = wrap ? wrap.getBoundingClientRect() : null;
  const sec = document.querySelector('#settings-sec-terminal');
  const secRect = sec ? sec.getBoundingClientRect() : null;
  return {
    exists: !!wrap,
    position: cs ? cs.position : '',
    top: cs ? cs.top : '',
    rect: rect ? { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width } : null,
    secRect: secRect ? { top: secRect.top, bottom: secRect.bottom } : null,
    screenBg: scs ? scs.backgroundColor : '',
    screenColor: scs ? scs.color : '',
    screenFont: scs ? scs.fontFamily : '',
    badge: badge ? badge.textContent : '',
    badgeLevel: badge ? badge.dataset.level : '',
    name: name ? name.textContent.trim() : '',
    appearance: document.querySelector('#term-appearance-slider')?.dataset.value || '',
    docTheme: document.documentElement.dataset.theme || '',
    activePalette: document.querySelector('#term-preset-grid .term-preset-card.active')?.dataset.paletteId
      || document.querySelector('#term-custom-grid .term-custom-card.active')?.dataset.customId
      || (document.querySelector('#term-preset-follow.active') ? 'follow' : ''),
  };
};

async function main() {
  if (!fs.existsSync(path.join(dist, 'index.html')) || !fs.existsSync(path.join(dist, 'app.js'))) {
    console.error('缺少 dist/ 构建产物:先跑 `npm run build:web`');
    process.exit(1);
  }
  const pw = await resolvePlaywright();
  const chrome = await resolveChromium();
  if (!pw || !pw.chromium) { console.log(`${SKIP} SKIP playwright 不可用`); process.exit(2); }
  if (!chrome) { console.log(`${SKIP} SKIP 本地 chromium 不可用`); process.exit(2); }

  const work = await mkdtemp(path.join(os.tmpdir(), 'nb-term-theme-'));
  const site = path.join(work, 'site');
  const theme = process.env.NB_THEME === 'light' ? 'light' : 'nebula';
  await buildSite(site, theme);
  const server = await serve(site);
  const url = `http://127.0.0.1:${server.address().port}/index.html`;

  const browser = await pw.chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

  const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : path.join(work, 'shots');
  await mkdir(shotDir, { recursive: true });
  const snap = async (name) => {
    const file = path.join(shotDir, `${name}-${theme}.png`);
    await page.screenshot({ path: file });
    console.log(`   [shot] ${file}`);
    return file;
  };

  const openSettings = async () => {
    await page.waitForFunction(() => !!window.__nbTest, null, { timeout: 8000 });
    await page.evaluate(() => window.__nbTest.openSettings('terminal'));
    await page.waitForSelector('#settings-sec-terminal:not(.hidden)', { timeout: 8000 });
    // 等一次预览渲染完成(胶囊有文本才算就绪)
    await page.waitForFunction(() => {
      const b = document.querySelector('#term-contrast-badge');
      return b && /对比度/.test(b.textContent || '');
    }, null, { timeout: 8000 });
    await page.waitForTimeout(120);
  };

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await openSettings();

  // ---- 0. 初始几何:不滚偏、外观与预设首行可见、底栏无缝、高度按 D-01 ----
  const initialGeom = await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const appearance = document.querySelector('#term-appearance-row');
    const firstPreset = document.querySelector('#term-preset-grid .term-preset-card');
    const actions = document.querySelector('#settings-sec-terminal > .modal-actions');
    const body = document.querySelector('.settings-body');
    const secRect = sec.getBoundingClientRect();
    const within = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.top >= secRect.top - 0.5 && r.bottom <= secRect.bottom + 0.5 && r.height > 0;
    };
    const actRect = actions.getBoundingClientRect();
    const acs = getComputedStyle(actions);
    return {
      scrollTop: sec.scrollTop,
      appearanceVisible: within(appearance),
      firstPresetVisible: within(firstPreset),
      barGap: Math.abs(actRect.bottom - secRect.bottom),
      barBg: acs.backgroundColor,
      bodyHeight: Math.round(body.getBoundingClientRect().height),
      expectedHeight: Math.round(Math.min(580, window.innerHeight - 150)),
    };
  });
  check('打开终端设置初始滚动位置为 0', initialGeom.scrollTop === 0, `scrollTop=${initialGeom.scrollTop}`);
  check('应用外观分段与预设首行完整可见', initialGeom.appearanceVisible && initialGeom.firstPresetVisible, JSON.stringify(initialGeom));
  check('底栏与分区底零缝且背景不透明', initialGeom.barGap <= 0.5 && !/rgba\(0, 0, 0, 0\)|transparent/.test(initialGeom.barBg), `gap=${initialGeom.barGap} bg=${initialGeom.barBg}`);
  check('内容区高度按 D-01 放宽到 min(580px, 100dvh-150px)', Math.abs(initialGeom.bodyHeight - initialGeom.expectedHeight) <= 1, `height=${initialGeom.bodyHeight} expected=${initialGeom.expectedHeight}`);

  // ---- 1. 预览块常驻 + 内容齐备 ----
  let s = await page.evaluate(SNAP);
  check('预览块存在', s.exists);
  check('预览块 position: sticky', s.position === 'sticky', `position=${s.position} top=${s.top}`);
  const rows = await page.evaluate(() => {
    const need = ['tp-user', 'tp-path', 'tp-git', 'tp-dim', 'tp-dir', 'tp-exec', 'tp-warn', 'tp-err', 'tp-sel', 'tp-ghost'];
    return need.filter((c) => !document.querySelector('#term-preview-screen .' + c));
  });
  check('预览含提示符/目录/可执行/警告错误/选区/行内补全', rows.length === 0, rows.length ? '缺: ' + rows.join(',') : '');
  const cursorVisible = await page.evaluate(() => {
    const c = document.querySelector('#term-preview-screen .tp-cursor');
    if (!c) return false;
    const r = c.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  check('预览含可见光标块', cursorVisible);
  const ratioOk = await page.evaluate(() => {
    const badge = document.querySelector('#term-contrast-badge').textContent || '';
    const m = badge.match(/([\d.]+):1/);
    if (!m) return { ok: false, why: '胶囊里没有比值: ' + badge };
    const screen = getComputedStyle(document.querySelector('#term-preview-screen'));
    const parse = (c) => c.match(/\d+/g).slice(0, 3).map(Number);
    const lum = (rgb) => {
      const [r, g, b] = rgb.map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const a = lum(parse(screen.backgroundColor));
    const b2 = lum(parse(screen.color));
    const real = (Math.max(a, b2) + 0.05) / (Math.min(a, b2) + 0.05);
    return { ok: Math.abs(real - Number(m[1])) <= 0.15, why: `胶囊 ${m[1]} vs 实测 ${real.toFixed(2)}` };
  });
  check('对比度胶囊与真实色值一致', ratioOk.ok, ratioOk.why);
  check('胶囊等级 ok(默认跟随外观 ≥7:1)', s.badgeLevel === 'ok', `level=${s.badgeLevel} text=${s.badge}`);
  await snap('01-settings-terminal');

  // ---- 2. 外观 / 终端配色解耦 ----
  const beforeAppearance = s;
  // 双向验证:切到与当前不同的那一套外观(nebula / light 各跑一次都要成立)
  const altAppearance = beforeAppearance.appearance === 'light' ? 'nebula' : 'light';
  await page.locator(`#term-appearance-slider .segmented-item[data-value="${altAppearance}"]`).click();
  await page.waitForTimeout(160);
  s = await page.evaluate(SNAP);
  check(`切外观(${altAppearance})后 data-theme 跟随`, s.docTheme === altAppearance, `data-theme=${s.docTheme}`);
  check('切外观后预览底色随之改变', s.screenBg !== beforeAppearance.screenBg, `${beforeAppearance.screenBg} → ${s.screenBg}`);
  check('切外观不影响所选预设(仍是 follow)', s.activePalette === 'follow', `active=${s.activePalette}`);

  await page.locator('#term-preset-grid .term-preset-card[data-palette-id="dracula"]').click();
  await page.waitForTimeout(160);
  s = await page.evaluate(SNAP);
  check('选 Dracula 预设后预览底色变成 #282a36', s.screenBg === 'rgb(40, 42, 54)', `bg=${s.screenBg}`);
  check('选预设不改应用外观', s.docTheme === altAppearance && s.appearance === altAppearance, `data-theme=${s.docTheme}`);
  check('预览标题显示预设名', /Dracula/i.test(s.name), `name=${s.name}`);
  await snap('02-dracula-preset');

  // 滚到底:预览块吸附不滚走
  const stickyOk = await page.evaluate(async () => {
    // 分区自己就是滚动容器(.settings-sec overflow-y: auto)
    const scroller = document.querySelector('#settings-sec-terminal');
    const wrap = document.querySelector('#term-preview-wrap');
    const before = wrap.getBoundingClientRect();
    if (!scroller) return { ok: false, why: '找不到设置页滚动容器' };
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((r) => setTimeout(r, 260));
    const after = wrap.getBoundingClientRect();
    const secTop = document.querySelector('#settings-sec-terminal').getBoundingClientRect().top;
    return {
      ok: after.bottom > 0 && after.top <= secTop + 8 && Math.abs(after.top - before.top) < 40,
      why: `before.top=${before.top.toFixed(1)} after.top=${after.top.toFixed(1)} secTop=${secTop.toFixed(1)} scrollTop=${scroller.scrollTop}`,
    };
  });
  check('滚到底部预览块仍吸附在顶部', stickyOk.ok, stickyOk.why);
  await page.evaluate(() => {
    const scroller = document.querySelector('#settings-sec-terminal');
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForTimeout(120);

  // ---- 3. 16 色编辑器 + 自定义主题 ----
  await page.locator('#btn-palette-clone').click();
  await page.waitForSelector('#term-theme-editor:not(.hidden)', { timeout: 5000 });
  const cells = await page.evaluate(() => ({
    cells: document.querySelectorAll('#term-theme-editor .term-color-cell').length,
    core: document.querySelectorAll('#term-color-core-grid .term-color-cell').length,
    std: document.querySelectorAll('#term-color-std-grid .term-color-cell').length,
    bright: document.querySelectorAll('#term-color-bright-grid .term-color-cell').length,
    hex: document.querySelectorAll('#term-theme-editor .term-hex-input').length,
  }));
  check('编辑器有 4 核心 + 16 ANSI 取色格', cells.core === 4 && cells.std === 8 && cells.bright === 8, JSON.stringify(cells));
  check('每格都有 Hex 输入', cells.hex === cells.cells && cells.hex >= 20, `hex=${cells.hex} cells=${cells.cells}`);

  // 选区(带 alpha)在输入框里必须是紧凑 HEX8,且不能被裁掉
  const selCell = await page.evaluate(() => {
    const input = document.querySelector('#term-color-core-grid .term-hex-input[data-hex-key="selectionBackground"]');
    if (!input) return { ok: false, why: '找不到选区输入框' };
    return {
      ok: /^#[0-9a-f]{8}$/.test(input.value) && input.scrollWidth <= input.clientWidth + 1,
      why: `value=${input.value} scrollWidth=${input.scrollWidth} clientWidth=${input.clientWidth}`,
    };
  });
  check('选区色值以 HEX8 展示且输入框不溢出', selCell.ok, selCell.why);

  // 背景格回显当前预设色值(#282a36)
  const bgHex = await page.evaluate(() => document.querySelector('#term-color-core-grid .term-hex-input[data-hex-key="background"]')?.value || '');
  check('背景格回显当前预设色值(#282a36)', bgHex.toLowerCase() === '#282a36', `value=${bgHex}`);

  // 收起编辑器只关面板,当前自定义主题保持激活(不能回落 follow)
  const cloneId = await page.evaluate(() => document.querySelector('#term-custom-grid .term-custom-card.active')?.dataset.customId || '');
  await page.locator('#btn-editor-close').click();
  await page.waitForTimeout(160);
  const closedEditor = await page.evaluate(() => ({
    hidden: document.querySelector('#term-theme-editor').classList.contains('hidden'),
    active: document.querySelector('#term-custom-grid .term-custom-card.active')?.dataset.customId || '',
  }));
  check('收起编辑器不重置配色', closedEditor.hidden && !!cloneId && closedEditor.active === cloneId, JSON.stringify(closedEditor));
  await page.locator(`#term-custom-grid [data-edit-custom="${cloneId}"]`).click();
  await page.waitForSelector('#term-theme-editor:not(.hidden)', { timeout: 5000 });

  // 逐字键入 HEX:不能被中途重建 DOM 截断,也不能失焦;改背景要联动光标强调色
  const bgHexInput = page.locator('#term-color-core-grid .term-hex-input[data-hex-key="background"]');
  await bgHexInput.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('#123456', { delay: 25 });
  await page.waitForTimeout(200);
  const typedHex = await page.evaluate(() => {
    const input = document.querySelector('#term-color-core-grid .term-hex-input[data-hex-key="background"]');
    const picker = document.querySelector('#term-color-core-grid .color-picker[data-color-key="background"]');
    const screen = document.querySelector('#term-preview-screen');
    return {
      value: input.value,
      focused: document.activeElement === input,
      // 光标强调色没有独立取色格,以预览块上的 --tp-cursor-accent 为准
      accent: getComputedStyle(screen).getPropertyValue('--tp-cursor-accent').trim(),
      picker: picker ? picker.value : '',
      bg: getComputedStyle(screen).backgroundColor,
    };
  });
  check('HEX 逐字键入完整保留且不失焦', typedHex.value.toLowerCase() === '#123456' && typedHex.focused, `value=${typedHex.value} focused=${typedHex.focused}`);
  check('改背景色预览即时跟随(#123456)', typedHex.bg === 'rgb(18, 52, 86)', `bg=${typedHex.bg}`);
  check('改背景同步光标强调色与取色器', typedHex.accent.toLowerCase() === '#123456' && typedHex.picker.toLowerCase() === '#123456', `accent=${typedHex.accent} picker=${typedHex.picker}`);
  // 3 位短码不在键入期乱改值,失焦(change)时归一为 6 位
  await bgHexInput.fill('#0a0');
  await bgHexInput.blur();
  await page.waitForTimeout(160);
  check('3 位短码在失焦后归一为 6 位', (await bgHexInput.inputValue()).toLowerCase() === '#00aa00');
  await snap('03b-color-editor');
  // 再补一张滚到 ANSI 格区的证据图:编辑器展开后内容超过一屏,底部 8-15 亮色格在折叠线下方
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const std = document.querySelector('#term-color-std-grid');
    sec.scrollTop = Math.max(0, std.offsetTop - 140);
  });
  await page.waitForTimeout(180);
  await snap('03c-editor-ansi');
  await page.evaluate(() => {
    document.querySelector('#settings-sec-terminal').scrollTop = 0;
  });
  await page.waitForTimeout(120);

  // 改背景色:预览即时跟随
  await page.fill('#term-color-core-grid .term-hex-input[data-hex-key="background"]', '#0b1020');
  await page.waitForTimeout(200);
  s = await page.evaluate(SNAP);
  check('改背景色预览即时跟随', s.screenBg === 'rgb(11, 16, 32)', `bg=${s.screenBg}`);

  // 对比度跌破 4.5:1:温和提醒,不阻断
  await page.fill('#term-color-core-grid .term-hex-input[data-hex-key="foreground"]', '#121826');
  await page.waitForTimeout(220);
  const warn = await page.evaluate(() => {
    const badge = document.querySelector('#term-contrast-badge');
    const warnEl = document.querySelector('#term-editor-contrast-warn');
    const visible = warnEl ? !warnEl.classList.contains('hidden') : false;
    return { level: badge.dataset.level, text: badge.textContent, visible, warnText: warnEl ? warnEl.textContent.trim() : '' };
  });
  check('低对比度时胶囊降级为 warn', warn.level === 'warn', `level=${warn.level} text=${warn.text}`);
  check('低对比度只给温和提醒(编辑器仍可用)', warn.visible && /4\.5/.test(warn.warnText), warn.warnText);
  const stillEditable = await page.evaluate(() => {
    const input = document.querySelector('#term-color-core-grid .term-hex-input[data-hex-key="background"]');
    return !!input && !input.disabled && !input.readOnly;
  });
  check('低对比度不阻断编辑', stillEditable);

  // 「自动调高对比」:只推前景,把比值拉到 ≥4.5:1 后提醒自动收起
  await page.locator('#btn-fix-contrast').click();
  await page.waitForTimeout(220);
  const fixed = await page.evaluate(() => {
    const badge = document.querySelector('#term-contrast-badge');
    const warnEl = document.querySelector('#term-editor-contrast-warn');
    const m = (badge.textContent || '').match(/([\d.]+):1/);
    return {
      ratio: m ? Number(m[1]) : 0,
      warnHidden: warnEl.classList.contains('hidden'),
      bg: document.querySelector('#term-color-core-grid .term-hex-input[data-hex-key="background"]').value,
    };
  });
  check('自动调高对比后比值 ≥4.5:1 且提醒收起', fixed.ratio >= 4.5 && fixed.warnHidden, `ratio=${fixed.ratio} warnHidden=${fixed.warnHidden}`);
  check('自动调高对比只动前景不动背景', fixed.bg === '#0b1020', `bg=${fixed.bg}`);

  // 重命名
  await page.fill('#term-custom-name', '夜航测试');
  await page.waitForTimeout(200);
  const named = await page.evaluate(() => {
    const card = document.querySelector('#term-custom-grid .term-custom-card');
    return { count: document.querySelectorAll('#term-custom-grid .term-custom-card').length, text: card ? card.textContent : '' };
  });
  check('自定义主题出现在列表且可重命名', named.count === 1 && named.text.includes('夜航测试'), named.text.slice(0, 40));

  // 主题名按纯文本渲染:HTML 样式的名字不能生成真实 DOM 节点
  await page.fill('#term-custom-name', '<img src=x onerror=0>');
  await page.waitForTimeout(160);
  const injected = await page.evaluate(() => ({
    imgs: document.querySelectorAll('#term-custom-grid img').length,
    text: (document.querySelector('#term-custom-grid .term-custom-card')?.textContent || '').trim(),
  }));
  check('自定义主题名不注入 HTML(无真实节点且原样显示)', injected.imgs === 0 && injected.text.includes('<img'), `imgs=${injected.imgs} text=${injected.text.slice(0, 40)}`);
  await page.fill('#term-custom-name', '夜航测试');
  await page.waitForTimeout(120);

  // 新建:空白主题 + 直接进编辑器;删除:mini 按钮清掉它(不动已命名的自定义主题)
  await page.locator('#btn-palette-new').click();
  await page.waitForTimeout(240);
  const created = await page.evaluate(() => ({
    count: document.querySelectorAll('#term-custom-grid .term-custom-card').length,
    editorOpen: !document.querySelector('#term-theme-editor').classList.contains('hidden'),
    name: document.querySelector('#term-custom-name')?.value || '',
  }));
  check('新建主题进列表并打开编辑器', created.count === 2 && created.editorOpen && created.name.length > 0, JSON.stringify(created));
  const deleted = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#term-custom-grid .term-custom-card')];
    const target = cards[cards.length - 1];
    const id = target.dataset.customId;
    target.querySelector('[data-del-custom]').click();
    return { left: document.querySelectorAll('#term-custom-grid .term-custom-card').length, gone: id, names: [...document.querySelectorAll('#term-custom-grid .term-custom-card')].map((c) => c.textContent.trim().slice(0, 12)) };
  });
  await page.waitForTimeout(200);
  check('删除自定义主题生效且保留其余主题', deleted.left === 1 && deleted.names.some((n) => n.includes('夜航测试')), JSON.stringify(deleted));
  await snap('03-editor-custom');

  // ---- 4. 导入导出 ----
  await page.locator('#btn-palette-import').click();
  await page.waitForSelector('#term-import-drawer:not(.hidden)', { timeout: 5000 });
  const samples = ['json', 'base16', 'alacritty', 'itermcolors'];
  const importResults = [];
  for (const key of samples) {
    await page.locator(`#term-import-drawer .term-sample-btn[data-sample="${key}"]`).click();
    await page.waitForTimeout(160);
    const st = await page.evaluate(() => {
      const el = document.querySelector('#term-import-status');
      const bar = document.querySelector('#term-import-preview');
      const chips = document.querySelectorAll('#term-import-chips .term-import-chip').length;
      return { text: el ? el.textContent.trim() : '', level: bar && bar.classList.contains('is-error') ? 'err' : 'ok', chips };
    });
    importResults.push({ key, ...st });
  }
  if (process.env.NB_DUMP) {
    console.log('   [dump] ' + (await page.evaluate(() => document.querySelector('#term-import-preview')?.outerHTML || '')));
  }
  check('四种格式样例都能识别', importResults.every((r) => r.level !== 'err' && r.text.length > 0), JSON.stringify(importResults.map((r) => `${r.key}:${r.text.slice(0, 12)}`)));
  check('识别后给出配色摘要色块', importResults.every((r) => r.chips >= 6), importResults.map((r) => r.chips).join(','));
  check('状态条写明格式与对比度', importResults.every((r) => /已识别/.test(r.text) && /对比度/.test(r.text)), importResults[0].text);
  await snap('04-import-drawer');

  // 坏文本:报错但不炸
  await page.fill('#term-import-input', '{"nope": 1}');
  await page.waitForTimeout(200);
  const bad = await page.evaluate(() => {
    const el = document.querySelector('#term-import-status');
    const bar = document.querySelector('#term-import-preview');
    return { level: bar && bar.classList.contains('is-error') ? 'err' : 'ok', text: el.textContent.trim() };
  });
  check('无法识别的文本给出错误提示', bad.level === 'err' && bad.text.length > 0, bad.text);
  // 换回 itermcolors 并应用
  await page.locator('#term-import-drawer .term-sample-btn[data-sample="itermcolors"]').click();
  await page.waitForTimeout(160);
  const beforeApply = await page.evaluate(() => document.querySelectorAll('#term-custom-grid .term-custom-card').length);
  await page.locator('#btn-import-apply').click();
  await page.waitForTimeout(240);
  const afterApply = await page.evaluate(() => ({
    count: document.querySelectorAll('#term-custom-grid .term-custom-card').length,
    editorOpen: !document.querySelector('#term-theme-editor').classList.contains('hidden'),
  }));
  check('应用导入后新增自定义主题并打开编辑器', afterApply.count === beforeApply + 1 && afterApply.editorOpen, JSON.stringify(afterApply));

  // 导出
  await page.locator('#btn-editor-export').click();
  await page.waitForSelector('#term-export-drawer:not(.hidden)', { timeout: 5000 });
  const exported = await page.evaluate(() => {
    const out = document.querySelector('#term-export-output');
    return { text: out ? out.value : '', file: document.querySelector('#term-export-title')?.textContent || '' };
  });
  let parsed = null;
  try { parsed = JSON.parse(exported.text); } catch { /* 下面断言会失败并打印原因 */ }
  check('导出的 JSON 可解析', !!parsed, parsed ? '' : exported.text.slice(0, 80));
  check('导出内容含 21 键配色与名称', !!parsed && parsed.colors && Object.keys(parsed.colors).length === 21 && !!parsed.name, parsed ? `${parsed.name} / ${Object.keys(parsed.colors || {}).length} 键` : '');
  check('导出抽屉标题写明导出格式', /JSON/.test(exported.file), exported.file);
  await page.locator('#btn-export-close').click();
  await page.waitForTimeout(160);

  // ---- 5. 字体 ----
  await page.locator('#term-font-preset').selectOption({ label: 'JetBrains Mono / Nerd Font' });
  await page.waitForTimeout(220);
  s = await page.evaluate(SNAP);
  check('选 Nerd Font 预设后预览字体族跟随', /JetBrainsMono/i.test(s.screenFont), s.screenFont);
  const fontApplied = await page.evaluate(() => document.querySelector('#term-font-preset')?.value || '');
  check('字体下拉选中 Nerd Font 字体栈', /JetBrainsMono/i.test(fontApplied), fontApplied);

  // 关掉行内补全:预览里的灰字提示同步隐藏,并标记草稿有未保存更改
  const inlineState = await page.evaluate(() => {
    const box = document.querySelector('#term-inlinesuggest');
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    const ghost = document.querySelector('#term-preview-screen .tp-ghost');
    return {
      ghostHidden: !!ghost && getComputedStyle(ghost).display === 'none',
      hint: document.querySelector('#term-draft-status')?.textContent || '',
    };
  });
  check('关掉行内补全后预览灰字提示随之隐藏', inlineState.ghostHidden && inlineState.hint === '有未保存的更改', JSON.stringify(inlineState));
  await page.evaluate(() => {
    const box = document.querySelector('#term-inlinesuggest');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(120);

  // ---- 6. 保存 ----
  await page.locator('#btn-term-save').click();
  await page.waitForTimeout(400);
  const saved = await page.evaluate(() => {
    const call = (window.__NB_CALLS__ || []).filter((c) => c.channel === 'settings:save').pop();
    return call ? call.payload : null;
  });
  check('保存提交了 palette/fontFamily/customThemes', !!saved && !!saved.terminal
    && typeof saved.terminal.palette === 'string'
    && typeof saved.terminal.fontFamily === 'string'
    && Array.isArray(saved.terminal.customThemes), saved ? JSON.stringify({ palette: saved.terminal.palette, font: saved.terminal.fontFamily.slice(0, 24), custom: saved.terminal.customThemes.length }) : 'no call');
  const closed = await page.evaluate(() => document.getElementById('modal-settings').classList.contains('hidden'));
  check('保存后设置窗关闭', closed);
  const savedAppearance = await page.evaluate(() => document.documentElement.dataset.theme);
  check('保存后应用外观即时生效', savedAppearance === altAppearance, `data-theme=${savedAppearance} 期望=${altAppearance}`);

  // 重开:持久化后的选择要回来
  await openSettings();
  const reopened = await page.evaluate(SNAP);
  const savedName = saved && saved.terminal.customThemes.find((t) => t.id === saved.terminal.palette)?.name;
  check(
    '重开设置页保留已保存的配色',
    reopened.activePalette === saved.terminal.palette && (!savedName || reopened.name.includes(savedName)),
    `name=${reopened.name} active=${reopened.activePalette} saved=${saved.terminal.palette}`,
  );
  check('重开设置页保留已保存的自定义主题', await page.evaluate(() => document.querySelectorAll('#term-custom-grid .term-custom-card').length) >= 1);

  // ---- 7. Esc 回滚未保存草稿 ----
  await page.locator('#term-preset-grid .term-preset-card[data-palette-id="gruvbox-dark"]').click();
  await page.waitForTimeout(180);
  const draft = await page.evaluate(SNAP);
  check('草稿态已切到 Gruvbox Dark', /Gruvbox/i.test(draft.name), `name=${draft.name}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(360);
  const afterEsc = await page.evaluate(() => ({
    closed: document.getElementById('modal-settings').classList.contains('hidden'),
    theme: document.documentElement.dataset.theme,
  }));
  check('Esc 关闭设置窗', afterEsc.closed);
  check('Esc 后应用外观回到已保存值', afterEsc.theme === altAppearance, `data-theme=${afterEsc.theme} 期望=${altAppearance}`);
  await openSettings();
  const afterReopen = await page.evaluate(SNAP);
  check('Esc 后重开设置页没有留下未保存草稿', !/Gruvbox/i.test(afterReopen.name), `name=${afterReopen.name}`);

  // ---- 8. 控制台干净 ----
  const realErrors = pageErrors.filter((e) => !/favicon|net::ERR_FILE/.test(e));
  check('无页面/控制台报错', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  await browser.close();
  server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length === 0 ? PASS : FAIL} ${results.length - failed.length}/${results.length} 项通过 (theme=${theme})`);
  if (failed.length) {
    for (const f of failed) console.log(`   ${FAIL} ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
