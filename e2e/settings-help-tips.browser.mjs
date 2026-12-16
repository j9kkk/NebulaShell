// 真实浏览器回归:设置弹窗 6 分区常驻说明收口为全局 hover 提示(.nb-help-tip + #nb-tooltip)
//
// 对象是**真实构建产物**(dist/ 的 app.js + style.css + index.html),只把 window.nebula
// 换成假后端;渲染、CSS、事件绑定全是生产代码。
//
// 断言:
// 0) 6 个分区静态 DOM 无常驻说明文字/旧提示类,提示图标数量与标签位置正确(常规2/终端3/AI1/云1/录制5/快捷键1);
//    AI 保留动态 #ai-key-status,云账号保留空态引导;
// 1) 每枚图标默认 muted、无边框透明底、14px info 图标、cursor:help;hover 亮显 --text 并弹出 #nb-tooltip;
//    浮层 fixed 挂 body、z-index 走 --z-tooltip(高于模态与 sticky 预览)、pointer-events:none、
//    复用 --titlebar-bg / --border-hover / --radius-xs / --shadow-pop,长文案多行换行(max-width 280px);
// 2) 全部 13 枚图标逐个真实 hover:浮层正文与 data-help-tip 一致、四边始终落在视口内(含 8px 边距),
//    移开鼠标即收起;
// 3) 键盘:Shift+Tab 聚焦到提示图标时弹出说明并走全局 focus-visible 焦点环(2px solid / -2px),
//    Tab 离开即收起;
// 4) 滚动:终端分区滚到底部时最后一枚提示仍完整可见、不被 .settings-sec 或 sticky 预览/底栏裁切;
//    键盘聚焦同一触发器滚动时浮层跟随重算,滚出裁剪容器后自动收起;
// 4b) 1440×960:聚焦被 .settings-sec 裁剪的容器外图标不弹浮层/不留僵尸浮层;滚动后触发器被
//    容器顶边或 sticky 预览遮挡时浮层自动收起,不悬空在弹窗外/预览画面上;
// 5) 边缘:800×600 视口下左侧(应用外观)与右侧(快捷键工具栏)提示自动夹在视口内不溢出;
// 6) 快捷键表格弹性占满剩余高度(底栏无死白,短视口无溢出);
// 7) 6 分区暗/亮双主题稳定态截图(SHOT_DIR)+ 控制台零报错。
//
// 前置:npm run build:web
// 用法:node e2e/settings-help-tips.browser.mjs          (SHOT_DIR=... 可指定截图目录)
//      NB_THEME=light node e2e/settings-help-tips.browser.mjs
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

/// 假后端:只返回设置默认值/空主机/空云账号;其余通道沿用 null(与 terminal-theme 测试一致)。
function mockSource(theme) {
  return `(function () {
  const defaults = {
    terminal: { fontSize: 13, theme: ${JSON.stringify(theme)}, scrollback: 2000, inlineSuggest: true,
                palette: 'follow', fontFamily: '', customThemes: [] },
    openTempDir: '',
    ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://fake.example/v1', model: 'gpt-5', models: [], defaultExecMode: 'auto' },
    sessionLog: { auto: false, dir: '', format: 'cast', timestamps: true, includeScreen: true },
    keybindings: {},
  };
  window.nebula = {
    platform: 'linux',
    testMode: true,
    invoke: async (channel) => {
      if (channel === 'settings:get') return { ok: true, data: JSON.parse(JSON.stringify(defaults)) };
      if (channel === 'cloud:accounts') return { ok: true, data: { accounts: [] } };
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

const SECTIONS = ['general', 'terminal', 'ai', 'cloud', 'log', 'keys'];
const EXPECT_TIPS = { general: 2, terminal: 3, ai: 1, cloud: 1, log: 5, keys: 1 };
const MARGIN = 8;

async function main() {
  if (!fs.existsSync(path.join(dist, 'index.html')) || !fs.existsSync(path.join(dist, 'app.js'))) {
    console.error('缺少 dist/ 构建产物:先跑 `npm run build:web`');
    process.exit(1);
  }
  const pw = await resolvePlaywright();
  const chrome = await resolveChromium();
  if (!pw || !pw.chromium) { console.log(`${SKIP} SKIP playwright 不可用`); process.exit(2); }
  if (!chrome) { console.log(`${SKIP} SKIP 本地 chromium 不可用`); process.exit(2); }

  const work = await mkdtemp(path.join(os.tmpdir(), 'nb-help-tips-'));
  const site = path.join(work, 'site');
  const theme = process.env.NB_THEME === 'light' ? 'light' : 'nebula';
  await buildSite(site, theme);
  const server = await serve(site);
  const url = `http://127.0.0.1:${server.address().port}/index.html`;

  const browser = await pw.chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 980, height: 720 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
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

  const openSection = async (section) => {
    await page.evaluate((s) => window.__nbTest.openSettings(s), section);
    await page.waitForSelector(`#settings-sec-${section}:not(.hidden)`, { timeout: 5000 });
    if (section === 'cloud') {
      await page.waitForFunction(() => {
        const c = document.querySelector('#settings-cloud-count');
        const box = document.querySelector('#cloud-accounts');
        return c && /0/.test(c.textContent || '') && box && !!box.querySelector('.small-note');
      }, null, { timeout: 5000 });
    }
    await page.waitForTimeout(120);
  };

  const resetScroll = async (section) => {
    await page.evaluate((s) => {
      const sec = document.querySelector(`#settings-sec-${s}`);
      if (sec) sec.scrollTop = 0;
      const wrap = document.querySelector('#settings-sec-keys .keys-wrap');
      if (wrap) wrap.scrollTop = 0;
    }, section);
    await page.waitForTimeout(60);
  };

  const sectionSnapshot = (section) => page.evaluate((s) => {
    const sec = document.querySelector(`#settings-sec-${s}`);
    const probe = (prop) => {
      const el = document.createElement('span');
      el.style.color = `var(${prop})`;
      document.body.appendChild(el);
      const color = getComputedStyle(el).color;
      el.remove();
      return color;
    };
    const tips = [...sec.querySelectorAll('.nb-help-tip')].map((t) => {
      const cs = getComputedStyle(t);
      const svg = t.querySelector('.mi svg');
      const iconRect = svg ? svg.getBoundingClientRect() : null;
      return {
        tag: t.tagName,
        type: t.getAttribute('type'),
        text: t.dataset.helpTip || '',
        aria: t.getAttribute('aria-label') || '',
        color: cs.color,
        borderWidth: cs.borderTopWidth,
        background: cs.backgroundColor,
        cursor: cs.cursor,
        width: t.getBoundingClientRect().width,
        height: t.getBoundingClientRect().height,
        iconW: iconRect ? iconRect.width : 0,
        iconH: iconRect ? iconRect.height : 0,
        visible: t.getBoundingClientRect().width > 0 && t.getBoundingClientRect().height > 0,
      };
    });
    // 云账号空态说明是动态保留项(位于 #cloud-accounts 内),其余 small-note 均不应存在
    const smallNotes = [...sec.querySelectorAll('.small-note')]
      .filter((el) => !el.closest('#cloud-accounts'))
      .map((el) => el.textContent.trim());
    return {
      tips,
      smallNotes,
      mutedColor: probe('--muted'),
      aiStatus: !!sec.querySelector('#ai-key-status'),
      cloudEmpty: sec.querySelector('#cloud-accounts .small-note')?.textContent || '',
      countText: sec.querySelector('#settings-cloud-count')?.textContent || '',
      radioTexts: [...sec.querySelectorAll('.setlog-radios .form-radio > span')].map((el) => el.textContent.trim()),
      switchLabels: sec.querySelectorAll('.switch-label').length,
      scrollHeight: sec.scrollHeight,
      clientHeight: sec.clientHeight,
    };
  }, section);

  const measureTooltip = () => page.evaluate(() => {
    const tip = document.querySelector('#nb-tooltip');
    if (!tip) return null;
    const cs = getComputedStyle(tip);
    const r = tip.getBoundingClientRect();
    const probe = (prop) => {
      const el = document.createElement('span');
      el.style.color = `var(${prop})`;
      document.body.appendChild(el);
      const color = getComputedStyle(el).color;
      el.remove();
      return color;
    };
    const activeEl = document.activeElement;
    const trigger = document.querySelector('.nb-help-tip:hover')
      || (activeEl && activeEl.classList && activeEl.classList.contains('nb-help-tip') ? activeEl : null);
    const tr = trigger ? trigger.getBoundingClientRect() : null;
    const preview = document.querySelector('#term-preview-wrap');
    const modal = document.querySelector('#modal-settings');
    return {
      text: tip.textContent,
      show: tip.classList.contains('show'),
      parentBody: tip.parentElement === document.body,
      position: cs.position,
      zIndex: Number(cs.zIndex || 0),
      pointerEvents: cs.pointerEvents,
      whiteSpace: cs.whiteSpace,
      maxWidth: cs.maxWidth,
      bg: cs.backgroundColor,
      borderColor: cs.borderTopColor,
      color: cs.color,
      radius: cs.borderTopLeftRadius,
      shadow: cs.boxShadow,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      triggerRect: tr ? { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom } : null,
      triggerColor: trigger ? getComputedStyle(trigger).color : '',
      vw: window.innerWidth,
      vh: window.innerHeight,
      expectedBg: probe('--titlebar-bg'),
      expectedBorder: probe('--border-hover'),
      expectedColor: probe('--text'),
      previewZ: Number(preview ? getComputedStyle(preview).zIndex : 0) || 0,
      modalZ: Number(modal ? getComputedStyle(modal).zIndex : 0) || 0,
      scrollTop: document.querySelector('#settings-sec-terminal')?.scrollTop ?? 0,
    };
  });

  const inViewport = (m) => m && m.rect.left >= MARGIN - 0.5 && m.rect.top >= MARGIN - 0.5
    && m.rect.right <= m.vw - MARGIN + 0.5 && m.rect.bottom <= m.vh - MARGIN + 0.5
    && m.rect.width > 0 && m.rect.height > 0;

  const hoverTip = async (section, index) => {
    const loc = page.locator(`#settings-sec-${section} .nb-help-tip`).nth(index);
    await loc.scrollIntoViewIfNeeded({ timeout: 4000 });
    await loc.hover({ timeout: 4000 });
    await page.waitForSelector('#nb-tooltip.show', { timeout: 3000 });
    await page.waitForTimeout(60);
    return loc;
  };

  const hideTip = async () => {
    await page.mouse.move(3, 3);
    await page.waitForFunction(() => !document.querySelector('#nb-tooltip')?.classList.contains('show'), null, { timeout: 2500 });
  };

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__nbTest, null, { timeout: 8000 });
  await page.evaluate(() => window.__nbTest.openSettings('general'));
  await page.waitForSelector('#settings-sec-general:not(.hidden)', { timeout: 8000 });
  await page.waitForTimeout(150);

  // ---- 0/1. 6 分区 DOM 契约 + 逐个 hover ----
  for (const section of SECTIONS) {
    await openSection(section);
    await resetScroll(section);
    const s = await sectionSnapshot(section);
    if (section === 'general') {
      // 常规分区两行同处一个 .form-grid:标签列与右列控件左边缘必须严格对齐(resting 态,不依赖 hover)
      const g = await page.evaluate(() => {
        const q = (sel) => document.querySelector(sel);
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { l: Math.round(r.left * 100) / 100, r: Math.round(r.right * 100) / 100, t: Math.round(r.top * 100) / 100 };
        };
        const rowA = q('#settings-sec-general #term-appearance-row');
        const ctrl = q('#settings-sec-general .term-appearance-ctrl');
        const slider = q('#settings-sec-general #term-appearance-slider');
        const dirField = q('#settings-sec-general .dir-field');
        const rowB = dirField ? dirField.previousElementSibling : null;
        const grid = q('#settings-sec-general .form-grid');
        return {
          oneGrid: !!grid && rowA?.parentElement === grid && dirField?.parentElement === grid
            && rowB?.parentElement === grid && ctrl?.parentElement === grid,
          rows: document.querySelectorAll('#settings-sec-general .form-grid').length,
          a: box(rowA), b: box(rowB), slider: box(slider), dirField: box(dirField),
        };
      });
      const dLabel = g.a && g.b ? Math.abs(g.a.l - g.b.l) : 999;
      const dRight = g.slider && g.dirField ? Math.abs(g.slider.l - g.dirField.l) : 999;
      check('general: 两行共用 .form-grid,标签列与右列左边缘对齐(≤0.5px)',
        g.oneGrid && g.rows === 1 && dLabel <= 0.5 && dRight <= 0.5,
        JSON.stringify({ oneGrid: g.oneGrid, rows: g.rows, dLabel, dRight, sliderL: g.slider?.l, dirL: g.dirField?.l }));
    }
    check(`${section}: 提示图标数量=${EXPECT_TIPS[section]}`, s.tips.length === EXPECT_TIPS[section],
      `actual=${s.tips.length}`);
    check(`${section}: 无常驻 small-note 说明文字`, s.smallNotes.length === 0, s.smallNotes.join(' | ').slice(0, 80));
    if (section === 'ai') {
      check('ai: 保留动态 #ai-key-status + 默认执行模式单枚提示图标', s.aiStatus && s.tips.length === 1);
    }
    if (section === 'cloud') {
      check('cloud: 计数旁单图标 + 空态引导保留', s.tips.length === 1 && s.countText.includes('共 0 个账号') && s.cloudEmpty.includes('尚未添加云账号'),
        `${s.countText} / ${s.cloudEmpty.slice(0, 24)}`);
    }
    if (section === 'log') {
      check('log: 单选项精简为 .cast/.log/.raw 三项',
        JSON.stringify(s.radioTexts) === JSON.stringify(['Asciicast 录像 (.cast)', '纯文本 (.log)', '原始终端流 (.raw)']),
        JSON.stringify(s.radioTexts));
      check('log: 开关不再带 switch-label 长文案', s.switchLabels === 0, `switchLabels=${s.switchLabels}`);
    }
    for (let i = 0; i < s.tips.length; i++) {
      const t = s.tips[i];
      check(`${section}#${i}: 触发器契约(button/14px info/muted/无边框透明底/cursor:help)`,
        t.tag === 'BUTTON' && t.type === 'button' && t.text.length >= 8 && t.aria.length >= 2
        && t.visible && Math.abs(t.iconW - 14) <= 0.6 && Math.abs(t.iconH - 14) <= 0.6
        && Math.abs(t.width - 18) <= 1 && t.color === s.mutedColor
        && t.borderWidth === '0px' && t.background === 'rgba(0, 0, 0, 0)' && t.cursor === 'help',
        JSON.stringify({ w: t.width, icon: t.iconW, color: t.color, border: t.borderWidth, bg: t.background }));
    }
    for (let i = 0; i < s.tips.length; i++) {
      const expected = s.tips[i].text;
      await hoverTip(section, i);
      const m = await measureTooltip();
      const okBase = m && m.show && m.text === expected
        && m.parentBody && m.position === 'fixed' && m.pointerEvents === 'none'
        && m.zIndex > m.modalZ && m.zIndex > m.previewZ
        && m.bg === m.expectedBg && m.borderColor === m.expectedBorder && m.color === m.expectedColor
        && m.triggerColor === m.expectedColor
        && m.radius === '4px' && m.shadow && m.shadow !== 'none'
        && m.whiteSpace === 'normal' && /280px/.test(m.maxWidth)
        && inViewport(m);
      check(`${section}#${i}: hover 浮层可见/正文一致/走全局 token/视口内`,
        okBase,
        m ? JSON.stringify({ text: m.text.slice(0, 14), z: m.zIndex, modalZ: m.modalZ, rect: m.rect, bg: m.bg === m.expectedBg, border: m.borderColor === m.expectedBorder, color: m.color === m.expectedColor, inView: inViewport(m) }) : 'no tooltip');
      if (expected.length > 60) {
        check(`${section}#${i}: 长文案多行换行且宽度 ≤280px`,
          m && m.rect.width <= 280.5 && m.rect.height >= 30,
          m ? `w=${m.rect.width} h=${m.rect.height}` : '');
      }
      await hideTip();
    }
    // 常规分区额外留一张 resting 态(无 hover、无浮层)截图,核对两行对齐与视觉
    if (section === 'general') await snap('section-general-resting');
    // 分区稳定态截图(有提示图标时悬停第一枚)
    await resetScroll(section);
    if (s.tips.length) {
      await hoverTip(section, 0);
      await page.waitForTimeout(80);
      await snap(`section-${section}`);
      await hideTip();
    } else {
      await snap(`section-${section}`);
    }
  }

  // ---- 2. 键盘聚焦:Shift+Tab 进提示图标,焦点环走全局规则 ----
  await openSection('terminal');
  await resetScroll('terminal');
  await page.locator('#term-scrollback').focus();
  await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(120);
  const kb = await page.evaluate(() => {
    const a = document.activeElement;
    const cs = getComputedStyle(a);
    const tip = document.querySelector('#nb-tooltip');
    const probe = document.createElement('span');
    probe.style.color = 'var(--text)';
    document.body.appendChild(probe);
    const textColor = getComputedStyle(probe).color;
    probe.remove();
    return {
      isTip: !!a && a.classList && a.classList.contains('nb-help-tip'),
      text: tip ? tip.textContent : '',
      show: !!tip && tip.classList.contains('show'),
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      outlineOffset: cs.outlineOffset,
      color: cs.color,
      textColor,
    };
  });
  check('键盘 Shift+Tab 聚焦提示图标:弹出说明且走全局 focus-visible 环(2px/-2px)',
    kb.isTip && kb.show && kb.text.includes('回滚行数') && kb.outlineStyle === 'solid'
    && kb.outlineWidth === '2px' && kb.outlineOffset === '-2px' && kb.color === kb.textColor,
    JSON.stringify(kb));
  await page.keyboard.press('Tab');
  await page.waitForTimeout(120);
  const kbOut = await page.evaluate(() => ({
    activeId: document.activeElement?.id || '',
    show: document.querySelector('#nb-tooltip')?.classList.contains('show'),
  }));
  check('Tab 离开提示图标后浮层收起', kbOut.activeId === 'term-scrollback' && !kbOut.show, JSON.stringify(kbOut));

  // ---- 3. 滚动容器底部 + 滚动跟随/出视口收起 ----
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    sec.scrollTop = sec.scrollHeight;
  });
  await page.waitForTimeout(160);
  const lastIdx = EXPECT_TIPS.terminal - 1;
  await hoverTip('terminal', lastIdx);
  const bottomTip = await measureTooltip();
  const lastText = (await sectionSnapshot('terminal')).tips[lastIdx].text;
  check('终端分区滚到底部:最后一枚提示浮层完整可见、不被 .settings-sec/sticky 预览裁切',
    bottomTip && bottomTip.show && bottomTip.text === lastText && inViewport(bottomTip)
    && bottomTip.parentBody && bottomTip.position === 'fixed'
    && bottomTip.zIndex > bottomTip.previewZ && bottomTip.zIndex > bottomTip.modalZ,
    bottomTip ? JSON.stringify({ rect: bottomTip.rect, trigger: bottomTip.triggerRect, z: bottomTip.zIndex, previewZ: bottomTip.previewZ }) : 'no tooltip');
  // 同一触发器键盘聚焦:滚动时浮层跟随重算,滚出裁剪容器后自动收起
  await hideTip();
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const tips = sec.querySelectorAll('.nb-help-tip');
    sec.scrollTop = sec.scrollHeight;
    tips[1].focus({ preventScroll: true }); // 中间一枚「回滚行数」:滚回 30px 后仍在可视区(末枚会落到 sticky 底栏下)
  });
  await page.waitForSelector('#nb-tooltip.show', { timeout: 3000 });
  await page.waitForTimeout(80);
  const beforeScroll = await measureTooltip();
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    sec.scrollTop = Math.max(0, sec.scrollTop - 30);
  });
  await page.waitForTimeout(140);
  const afterScroll = await measureTooltip();
  const nearTrigger = afterScroll && afterScroll.triggerRect && (
    Math.abs(afterScroll.rect.top - (afterScroll.triggerRect.bottom + 6)) <= 2
    || Math.abs(afterScroll.rect.bottom - (afterScroll.triggerRect.top - 6)) <= 2
  );
  const moved = beforeScroll && afterScroll && beforeScroll.triggerRect && afterScroll.triggerRect
    && Math.abs(beforeScroll.triggerRect.top - afterScroll.triggerRect.top) > 10;
  check('键盘聚焦提示图标时滚动容器:浮层跟随同一触发器重算且仍在视口内',
    afterScroll && afterScroll.show && inViewport(afterScroll) && nearTrigger && moved,
    afterScroll ? JSON.stringify({ rect: afterScroll.rect, trigger: afterScroll.triggerRect, moved }) : 'no tooltip');
  // 继续滚回顶部:该触发器滚出裁剪容器后浮层自动收起,不留孤儿浮层
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    sec.scrollTop = 0;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });
  await page.waitForTimeout(160);
  const afterOut = await page.evaluate(() => ({
    show: document.querySelector('#nb-tooltip')?.classList.contains('show'),
    visibility: getComputedStyle(document.querySelector('#nb-tooltip')).visibility,
  }));
  check('触发图标滚出裁剪容器后浮层自动收起', !afterOut.show && afterOut.visibility === 'hidden', JSON.stringify(afterOut));

  // ---- 3b. 1440×960:容器外聚焦无僵尸浮层 + 裁剪/粘性预览遮挡自动收起 ----
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.waitForTimeout(160);
  await openSection('terminal');
  await resetScroll('terminal');
  const offscreenInfo = await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const tips = sec.querySelectorAll('.nb-help-tip');
    const last = tips[tips.length - 1];
    const sr = sec.getBoundingClientRect();
    const r = last.getBoundingClientRect();
    last.focus({ preventScroll: true });
    return {
      clipped: r.top >= sr.bottom - 0.5 || r.bottom <= sr.top + 0.5,
      triggerTop: Math.round(r.top), secBottom: Math.round(sr.bottom),
    };
  });
  await page.waitForTimeout(120);
  const offscreenRes = await page.evaluate(() => {
    const tip = document.querySelector('#nb-tooltip');
    return {
      active: !!document.activeElement && document.activeElement.classList.contains('nb-help-tip'),
      show: tip.classList.contains('show'),
      visibility: getComputedStyle(tip).visibility,
    };
  });
  check('1440×960 聚焦被容器裁剪的提示图标:不弹浮层、不留僵尸浮层',
    offscreenInfo.clipped && offscreenRes.active && !offscreenRes.show && offscreenRes.visibility === 'hidden',
    JSON.stringify({ ...offscreenInfo, ...offscreenRes }));
  // 无僵尸:blur 离屏触发器后不得残留浮层(僵尸态 active=null 时 focusout 无法收起);
  // 再聚焦可见图标能正常弹出、blur 即收起
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.mouse.move(3, 3);
  await page.waitForTimeout(100);
  const zombieAfterDismiss = await page.evaluate(() => ({
    show: document.querySelector('#nb-tooltip').classList.contains('show'),
  }));
  await page.evaluate(() => {
    const tip = document.querySelector('#settings-sec-terminal .nb-help-tip');
    tip.scrollIntoView({ block: 'center' });
    tip.focus({ preventScroll: true });
  });
  await page.waitForTimeout(150);
  const reviveShow = await page.evaluate(() => document.querySelector('#nb-tooltip').classList.contains('show'));
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.waitForTimeout(100);
  const reviveHide = await page.evaluate(() => document.querySelector('#nb-tooltip').classList.contains('show'));
  check('离屏聚焦后状态机干净:blur 无残留、可见图标可正常弹出、blur 即收起',
    !zombieAfterDismiss.show && reviveShow && !reviveHide,
    JSON.stringify({ zombieAfterDismiss, reviveShow, reviveHide }));

  // 聚焦「终端字体」提示图标后把分区滚到 sticky 预览/容器顶边遮挡处:浮层必须收起,不得盖在预览画面上
  await resetScroll('terminal');
  await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const tip = sec.querySelector('.nb-help-tip');
    tip.scrollIntoView({ block: 'center' });
  });
  await page.evaluate(() => {
    document.querySelector('#settings-sec-terminal .nb-help-tip').focus({ preventScroll: true });
  });
  await page.waitForSelector('#nb-tooltip.show', { timeout: 3000 });
  await page.evaluate(() => {
    document.querySelector('#settings-sec-terminal').scrollTop = 0; // 滚回顶部:该图标落到 sticky 底栏下方被遮挡
  });
  await page.waitForTimeout(160);
  const occluded = await page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-terminal');
    const tipBtn = sec.querySelector('.nb-help-tip');
    const tip = document.querySelector('#nb-tooltip');
    const r = tipBtn.getBoundingClientRect();
    const sr = sec.getBoundingClientRect();
    const preview = document.querySelector('#term-preview-wrap').getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const covered = !(hit === tipBtn || tipBtn.contains(hit));
    const clipped = r.top < sr.top - 0.5 || r.bottom > sr.bottom + 0.5;
    return {
      show: tip.classList.contains('show'),
      visibility: getComputedStyle(tip).visibility,
      covered, clipped,
      trigger: { top: Math.round(r.top), bottom: Math.round(r.bottom) },
      preview: { top: Math.round(preview.top), bottom: Math.round(preview.bottom) },
      scrollTop: sec.scrollTop,
    };
  });
  check('1440×960 滚动后被 sticky 底栏/粘性预览遮挡的触发器:浮层自动收起且不悬空在弹窗外',
    (occluded.covered || occluded.clipped) && !occluded.show && occluded.visibility === 'hidden',
    JSON.stringify(occluded));
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });

  // ---- 4. 视口边缘避让:左/右夹紧 ----
  await page.setViewportSize({ width: 800, height: 600 });
  await page.waitForTimeout(160);
  await openSection('terminal');
  await resetScroll('terminal');
  await hoverTip('terminal', 0); // 终端字体(长文案,靠左)
  const leftEdge = await measureTooltip();
  check('800×600 终端字体提示完整落在视口内(不溢出/不裁切)',
    leftEdge && inViewport(leftEdge),
    leftEdge ? JSON.stringify({ left: leftEdge.rect.left, right: leftEdge.rect.right, vw: leftEdge.vw }) : 'no tooltip');
  await snap('edge-left-terminal');
  await hideTip();

  // 左边缘夹紧:在视口最左(2px)挂一枚同契约全局提示触发器,验证浮层左缘被夹到 8px 内边距
  await page.evaluate(() => {
    const probe = document.createElement('button');
    probe.id = '__edge-left-probe';
    probe.type = 'button';
    probe.className = 'nb-help-tip';
    probe.dataset.helpTip = '左边缘避让测试提示';
    probe.setAttribute('aria-label', '左边缘避让测试');
    probe.innerHTML = '<span class="mi" data-icon="info"></span>';
    probe.style.cssText = 'position:fixed;left:2px;top:120px;z-index:750;';
    document.body.appendChild(probe);
  });
  await page.locator('#__edge-left-probe').hover({ timeout: 4000 });
  await page.waitForSelector('#nb-tooltip.show', { timeout: 3000 });
  await page.waitForTimeout(60);
  const leftClamp = await measureTooltip();
  check('左边缘避让:靠视口最左的触发器浮层夹到 8px 内边距',
    leftClamp && inViewport(leftClamp) && leftClamp.rect.left >= MARGIN - 0.5 && leftClamp.rect.left <= MARGIN + 1.5,
    leftClamp ? JSON.stringify({ left: leftClamp.rect.left, right: leftClamp.rect.right, vw: leftClamp.vw }) : 'no tooltip');
  await snap('edge-left-clamp');
  await hideTip();
  await page.evaluate(() => document.getElementById('__edge-left-probe')?.remove());

  await openSection('keys');
  await hoverTip('keys', 0); // 快捷键工具栏右侧
  const rightEdge = await measureTooltip();
  check('800×600 右侧边缘:浮层夹在视口内(右 ≤vw-8px,不溢出)',
    rightEdge && inViewport(rightEdge) && rightEdge.rect.right <= rightEdge.vw - MARGIN + 0.5 && rightEdge.rect.right >= rightEdge.vw - MARGIN - 1.5,
    rightEdge ? JSON.stringify({ left: rightEdge.rect.left, right: rightEdge.rect.right, vw: rightEdge.vw }) : 'no tooltip');
  await snap('edge-right-keys');
  await hideTip();

  const measureKeysLayout = () => page.evaluate(() => {
    const sec = document.querySelector('#settings-sec-keys');
    const wrap = sec.querySelector('.keys-wrap');
    const actions = sec.querySelector('.modal-actions');
    const table = sec.querySelector('.keys-table');
    const wr = wrap.getBoundingClientRect();
    const ar = actions.getBoundingClientRect();
    const sr = sec.getBoundingClientRect();
    return {
      gap: Math.round((ar.top - wr.bottom) * 10) / 10,
      wrapH: Math.round(wr.height * 10) / 10,
      wrapClientH: wrap.clientHeight,
      wrapScrollH: wrap.scrollHeight,
      tableScrollH: table.scrollHeight,
      secOverflow: sec.scrollHeight - sec.clientHeight,
      actionsBottom: Math.round(ar.bottom), secBottom: Math.round(sr.bottom),
      secH: Math.round(sr.height),
    };
  });
  // 800×600 短视口:表格弹性收缩、内部滚动,分区不溢出、底栏贴底无死白
  const keysShort = await measureKeysLayout();
  check('800×600 快捷键分区:表格弹性收缩占满剩余高度、分区无溢出',
    keysShort.gap >= -0.5 && keysShort.gap <= 2 && keysShort.wrapH >= 100
    && keysShort.wrapScrollH > keysShort.wrapClientH && keysShort.secOverflow <= 1
    && keysShort.actionsBottom <= keysShort.secBottom + 1,
    JSON.stringify(keysShort));

  // 回默认视口并确认浮层仍只有单实例
  await page.setViewportSize({ width: 980, height: 720 });
  await page.waitForTimeout(120);
  const instances = await page.evaluate(() => document.querySelectorAll('#nb-tooltip').length);
  check('全局单实例 #nb-tooltip', instances === 1, `count=${instances}`);

  // ---- 4b. 快捷键表格弹性占满移除说明后释放的垂直空间(不再写死 420px 上限) ----
  await openSection('keys');
  await resetScroll('keys');
  const keysLayout = await measureKeysLayout();
  check('980×720 快捷键表格弹性占满剩余高度:底栏无死白、表格内部滚动、分区不溢出',
    keysLayout.gap >= -0.5 && keysLayout.gap <= 2 && keysLayout.wrapH > 420
    && keysLayout.wrapScrollH > keysLayout.wrapClientH && keysLayout.secOverflow <= 1
    && keysLayout.actionsBottom <= keysLayout.secBottom + 1,
    JSON.stringify(keysLayout));

  // ---- 5. 控制台干净 ----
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
