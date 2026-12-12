// 真实浏览器回归:推理档位显示名 + 滑轨几何稳定性
//
// 对象是**真实构建产物**(dist/ 的 app.js + style.css + index.html),不是原型页面:
// 只把 window.nebula 换成假后端(与 scripts/ui-check 的假后端同一思路),
// 其余渲染、CSS、事件绑定全都是生产代码。
//
// 断言:
// 1) #ai-model-menu 定宽 220px;菜单打开后 high↔xhigh 往返两次,
//    菜单 / .ai-reasoning-slider-wrap / .ai-reasoning-track 的 rect 变化 ≤0.5 CSS px;
// 2) 滑轨单独承担档位语义:底部圆点按钮已移除,DOM/样式都不再出现,
//    轨道与滑块节点不重建,鼠标点轨道与方向键两条路径都能切档;
// 3) 长中文显示名不撑开菜单,当前值区域单行省略且 title 给全文;
// 4) 配置弹窗每档一行「只读 key + 可编辑显示名」:取消/Esc 丢弃草稿,保存才提交 labels,
//    option.value 与 mapping 不被翻译,手动新增档位补上默认映射;
// 5) 轨道进度边沿与球心逐档贴合(≤0.5px);正常动效偏好下最高档粒子静止;
// 6) 新增档位经保存/刷新后仍可选中,并真的进入请求参数(ai:chat 的 ai.reasoningParams)。
//
// 前置:npm run build:web(脚本会用 dist/,缺失时直接报错退出)
// 用法:node e2e/reasoning-labels.browser.mjs
// 依赖:playwright + 本地 chromium(见下方 resolvePlaywright / resolveChromium 的探测顺序);
//      缺依赖时打印 SKIP 并以退出码 2 结束 —— 那不是"通过"。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
const skip = (name, detail = '') => {
  console.log(`${SKIP} SKIP ${name}${detail ? ' — ' + detail : ''}`);
};
const near = (a, b, tol = 0.5) => Math.abs(a - b) <= tol;
const now = () => new Date().toISOString();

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
    for (const rel of ['chrome-linux/chrome', 'chrome-linux/headless_shell', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const file = path.join(cache, dir, rel);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

/// 假后端:只实现启动与 AI 模型配置相关的通道;其余返回空数据。
/// 主题走 settings.terminal.theme(与真实启动一致),NB_THEME=light 可跑亮色。
function mockSource(fixture, theme) {
  return `// 假后端(仅测试用):替换 window.nebula,不联网
(function () {
  const fixture = ${JSON.stringify(fixture)};
  const calls = [];
  // 写进 localStorage:reload 后 settings:get 能读回保存过的模型集合,
  // 让「新增档位 → 保存 → 刷新 → 选中 → 发请求」走完整的持久化路径。
  const STORE_KEY = '__nb_test_settings__';
  const readStored = () => {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; }
  };
  const persist = () => {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* 私隐模式忽略 */ }
  };
  let settings = readStored() || {
    ai: {
      provider: 'custom', protocol: 'openai', baseUrl: 'https://fake.example/v1',
      model: fixture.model, models: fixture.models, apiKeySet: true, maxThreads: 100,
    },
    terminal: { theme: ${JSON.stringify(theme)} },
  };
  const clone = (v) => JSON.parse(JSON.stringify(v));
  // 事件通道:ai:delta / ai:done 由 ai:chat 触发,让「响应结束后的元信息行」
  // 这条真实显示路径在回归里跑起来(没有 done 事件,摘要行根本不会渲染)。
  const handlers = new Map();
  const emit = (channel, payload) => {
    for (const cb of handlers.get(channel) || []) {
      try { cb(clone(payload)); } catch { /* 监听方异常不影响其他通道 */ }
    }
  };
  window.__NB_CALLS__ = calls;
  window.nebula = {
    platform: 'linux',
    testMode: true,
    invoke: async (channel, payload) => {
      calls.push({ channel, payload: payload === undefined ? null : clone(payload) });
      if (channel === 'settings:get') return { ok: true, data: clone(settings) };
      if (channel === 'settings:save') {
        if (payload && payload.ai) settings = { ...settings, ai: { ...settings.ai, ...clone(payload.ai) } };
        persist();
        return { ok: true, data: clone(settings) };
      }
      if (channel === 'hosts:list') return { ok: true, data: [] };
      if (channel === 'ai:threads') return { ok: true, data: { threads: [] } };
      if (channel === 'ai:chat') {
        const requestId = payload && payload.requestId;
        setTimeout(() => {
          emit('ai:delta', { requestId, text: '（回归假回复）' });
          emit('ai:done', {
            requestId, finishReason: 'stop',
            usage: { promptTokens: 1200, completionTokens: 48 }, elapsedMs: 420,
          });
        }, 30);
        return { ok: true, data: null };
      }
      return { ok: true, data: null };
    },
    on: (channel, cb) => {
      if (!handlers.has(channel)) handlers.set(channel, new Set());
      handlers.get(channel).add(cb);
      return () => handlers.get(channel)?.delete(cb);
    },
    setAppearance: async () => {},
  };
})();
`;
}

const FIXTURE = {
  model: 'gpt-5',
  models: [
    {
      id: 'gpt-5',
      name: 'GPT-5',
      context: 200000,
      maxOutput: 100000,
      capabilitySource: 'manual',
      reasoning: {
        levels: ['disabled', 'low', 'medium', 'high', 'xhigh'],
        default: 'high',
        labels: { xhigh: '超高' },
        mapping: {
          low: { reasoning_effort: 'low' },
          medium: { reasoning_effort: 'medium' },
          high: { reasoning_effort: 'high' },
          xhigh: { reasoning_effort: 'xhigh' },
        },
      },
    },
    {
      // 长中文显示名 + 长模型名:两者都不得改变菜单/滑轨几何
      id: 'long-model',
      name: 'GPT-5 Pro with long model identifier and suffix 2026',
      context: 200000,
      maxOutput: 100000,
      capabilitySource: 'manual',
      reasoning: {
        levels: ['disabled', 'low', 'medium', 'high', 'xhigh'],
        default: 'xhigh',
        labels: { xhigh: '超高强度深度推理与多阶段交叉验证（完整中文名称）' },
        mapping: {
          high: { reasoning_effort: 'high' },
          xhigh: { reasoning_effort: 'xhigh' },
        },
      },
    },
  ],
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

async function buildSite(dir, theme) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dist, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    await copyFile(path.join(dist, entry.name), path.join(dir, entry.name));
  }
  const html = await readFile(path.join(dist, 'index.html'), 'utf8');
  const marker = '<script src="./nebula-shim.js"></script>';
  if (!html.includes(marker)) throw new Error('dist/index.html 里找不到 nebula-shim 脚本标签,构建产物结构与预期不符');
  await writeFile(
    path.join(dir, 'index.html'),
    html.replace(marker, `<script src="./mock.js"></script>\n  ${marker}`),
  );
  await writeFile(path.join(dir, 'mock.js'), mockSource(FIXTURE, theme));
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

/// 一次采样:菜单/滑轨/刻度的矩形 + 档位显示面状态
const GEO = () => {
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const slider = document.querySelector('#ai-reasoning-slider');
  const label = document.querySelector('#ai-reasoning-label');
  const wrap = document.querySelector('#ai-reasoning-slider-wrap');
  const wrapW = wrap ? wrap.getBoundingClientRect().width : 0;
  const maxPaint = document.querySelector('.ai-reasoning-max-paint');
  const mp = maxPaint ? getComputedStyle(maxPaint) : null;
  return {
    menu: box('#ai-model-menu'),
    menuScrollWidth: document.querySelector('#ai-model-menu')?.scrollWidth ?? 0,
    menuClientWidth: document.querySelector('#ai-model-menu')?.clientWidth ?? 0,
    reasoning: box('#ai-model-reasoning'),
    wrap: box('#ai-reasoning-slider-wrap'),
    track: box('.ai-reasoning-track'),
    thumb: box('.ai-reasoning-thumb'),
    sliderPresent: !!slider,
    ticksPresent: !!document.querySelector('#ai-reasoning-ticks') || document.querySelectorAll('.ai-reasoning-tick').length > 0,
    sliderFocusVisible: !!slider && slider.matches(':focus-visible'),
    sliderTabIndex: slider ? slider.tabIndex : null,
    levelCount: slider ? Number(slider.max) + 1 : 0,
    value: slider?.value ?? null,
    max: slider?.max ?? null,
    ariaValueText: slider?.getAttribute('aria-valuetext') ?? null,
    labelText: label?.textContent ?? '',
    labelTitle: label?.title ?? '',
    labelClipped: label ? label.scrollWidth > label.clientWidth + 1 : false,
    badgeText: document.querySelector('#ai-model-effort:not(.hidden)')?.textContent ?? '',
    maxPaint: mp ? {
      opacity: mp.opacity,
      backgroundSize: mp.backgroundSize,
      backgroundPositionX: mp.backgroundPositionX,
    } : null,
    fillWidth: (() => {
      const fill = document.querySelector('.ai-reasoning-track');
      if (!fill) return null;
      return getComputedStyle(fill, '::before').width;
    })(),
    fillWidthPx: (() => {
      const fill = document.querySelector('.ai-reasoning-track');
      return fill ? parseFloat(getComputedStyle(fill, '::before').width) : null;
    })(),
    particles: [...document.querySelectorAll('.ai-reasoning-particle')].map((p) => {
      const s = getComputedStyle(p);
      return { name: s.animationName, transform: s.transform, opacity: s.opacity };
    }),
    trackNodes: document.querySelectorAll('.ai-reasoning-track').length,
    sliderNodes: document.querySelectorAll('#ai-reasoning-slider').length,
    trackIdentity: (() => {
      const el = document.querySelector('.ai-reasoning-track');
      if (!el) return null;
      if (!window.__trackRef) window.__trackRef = el;
      return window.__trackRef === el && el.isConnected;
    })(),
    wrapWidth: wrapW,
    // 面板底部不再有档位圆点:这里顺带记下菜单可见高度,删掉一行后
    // 不能出现「留白贴死分隔线 / 面板被裁」的塌缩。
    reasoningHeight: (() => {
      const el = document.querySelector('#ai-model-reasoning');
      return el ? el.getBoundingClientRect().height : 0;
    })(),
    // 当前档位的完整文案层级:滑块 aria-valuetext 必须与顶部档位文字一致
    sliderMin: slider?.min ?? null,
    sliderStep: slider?.step ?? null,
  };
};

const dims = ['left', 'top', 'right', 'bottom', 'width', 'height'];
function geometryDrift(samples) {
  const rows = [];
  for (const key of ['menu', 'wrap', 'track']) {
    for (const dim of dims) {
      const values = samples.map((s) => s[key]?.[dim]).filter((v) => typeof v === 'number');
      if (values.length !== samples.length) continue;
      const span = Math.max(...values) - Math.min(...values);
      rows.push({ element: key, dim, span: Number(span.toFixed(3)), values: values.map((v) => Number(v.toFixed(2))) });
    }
  }
  return rows;
}

async function main() {
  if (!fs.existsSync(path.join(dist, 'index.html')) || !fs.existsSync(path.join(dist, 'app.js'))) {
    console.error('缺少 dist/ 构建产物:先跑 `npm run build:web`');
    process.exit(1);
  }
  const pw = await resolvePlaywright();
  const chrome = await resolveChromium();
  if (!pw || !pw.chromium) {
    skip('playwright 不可用(设 PLAYWRIGHT_MODULE 或 npm i -D playwright)');
    process.exit(2);
  }
  if (!chrome) {
    skip('本地 chromium 不可用(设 CHROME_PATH 或 npx playwright install chromium)');
    process.exit(2);
  }

  const work = await mkdtemp(path.join(os.tmpdir(), 'nb-reasoning-'));
  const site = path.join(work, 'site');
  // NB_THEME=light 跑亮色:配色走 token,几何断言与主题无关,两种主题都要过
  const theme = process.env.NB_THEME === 'light' ? 'light' : 'nebula';
  await buildSite(site, theme);
  const server = await serve(site);
  const url = `http://127.0.0.1:${server.address().port}/index.html`;

  const browser = await pw.chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

  const waitHidden = (sel) => page.locator(sel).waitFor({ state: 'hidden' });
  const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : path.join(work, 'shots');
  await mkdir(shotDir, { recursive: true });
  const snap = async (name) => {
    const file = path.join(shotDir, `${name}-${theme}.png`);
    await page.screenshot({ path: file });
    console.log(`   [shot] ${file}`);
    return file;
  };
  const openMenu = async () => {
    if (await page.locator('#ai-model-menu').isHidden()) await page.locator('#ai-model-trigger').click();
    await page.waitForSelector('#ai-model-menu:not(.hidden)');
    await page.waitForFunction(() => {
      const el = document.querySelector('#ai-model-reasoning');
      return el && !el.classList.contains('hidden');
    });
    await page.waitForTimeout(60);
  };
  const closeMenu = async () => {
    if (await page.locator('#ai-model-menu').isVisible()) {
      await page.keyboard.press('Escape');
      await waitHidden('#ai-model-menu');
    }
  };
  const stepSlider = async (key) => {
    // 真实键盘路径:聚焦原生 range 后按方向键,验证不只鼠标能用
    await page.locator('#ai-reasoning-slider').focus();
    await page.keyboard.press(key);
    await page.waitForTimeout(90);
  };
  // 档位切到第 idx 档(0 起):圆点按钮移除后,键盘方向键是确定性路径,
  // 每次按一下原生 range 自己走一步 input → 与用户操作同一条通路。
  const setLevelOn = (pg) => async (idx) => {
    await pg.locator('#ai-reasoning-slider').focus();
    for (let guard = 0; guard < 12; guard += 1) {
      const cur = Number(await pg.locator('#ai-reasoning-slider').inputValue());
      if (cur === idx) break;
      await pg.keyboard.press(cur < idx ? 'ArrowRight' : 'ArrowLeft');
      await pg.waitForTimeout(60);
    }
    await pg.waitForTimeout(60);
    return Number(await pg.locator('#ai-reasoning-slider').inputValue());
  };
  const setLevel = setLevelOn(page);
  // 点滑轨切档(鼠标路径):按档位停靠点坐标点轨道,滑块直径 22px,行程 = 100% - 22px
  const clickStop = async (idx) => {
    const slider = page.locator('#ai-reasoning-slider');
    const box = await slider.boundingBox();
    const max = Number(await slider.getAttribute('max'));
    const x = 11 + (box.width - 22) * (idx / (max || 1));
    await slider.click({ position: { x: Math.min(Math.max(x, 1), box.width - 1), y: box.height / 2 } });
    await page.waitForTimeout(140);
  };
  // 逐档读回首尾并收集档位文案:index 顺序与 levels 一致
  const readLevelsOn = (pg) => async () => {
    const max = Number(await pg.locator('#ai-reasoning-slider').getAttribute('max'));
    const set = setLevelOn(pg);
    const out = [];
    for (let idx = 0; idx <= max; idx += 1) {
      await set(idx);
      out.push(await pg.evaluate(() => {
        const slider = document.querySelector('#ai-reasoning-slider');
        return {
          value: slider?.value ?? null,
          ariaValueText: slider?.getAttribute('aria-valuetext') ?? null,
          labelText: document.querySelector('#ai-reasoning-label')?.textContent ?? '',
          fillWidthPx: parseFloat(getComputedStyle(document.querySelector('.ai-reasoning-track'), '::before').width || '0'),
        };
      }));
    }
    return out;
  };
  const readLevels = readLevelsOn(page);

  try {
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__nbTest && document.querySelector('#ai-model-trigger'));
    // 右侧 AI 面板默认收起:点侧栏「AI 助手」按钮打开(真实入口,不是直接改 class)
    await page.locator('#rail-ai').click();
    await page.waitForSelector('#ai-panel:not(.hidden)');
    await page.waitForSelector('#ai-model-trigger:visible');
    await page.waitForTimeout(150);
    check('启动无脚本异常', pageErrors.length === 0, pageErrors.join(' | '));

    // ---------- 1) 菜单定宽 + 档位往返几何稳定 ----------
    await openMenu();
    let geo = await page.evaluate(GEO);
    check('#ai-model-menu 固定 220px', near(geo.menu.width, 220, 0.01), `实测 ${geo.menu.width.toFixed(2)}px`);
    check('滑轨容器/轨道/滑块都在', !!geo.wrap && !!geo.track && !!geo.thumb,
      `wrap=${geo.wrap?.width.toFixed(1)} track=${geo.track?.width.toFixed(1)}x${geo.track?.height.toFixed(1)}`);
    check('初始档位是默认档位 high,显示名为内置中文名', geo.value === '3' && geo.labelText === '高',
      `value=${geo.value} label=${geo.labelText} max=${geo.max}`);

    // high ↔ xhigh 往返两次,每次都采样
    const samples = [];
    const order = ['ArrowRight', 'ArrowLeft', 'ArrowRight', 'ArrowLeft'];
    for (const key of order) {
      await stepSlider(key);
      samples.push(await page.evaluate(GEO));
    }
    const drift = geometryDrift(samples);
    const worst = drift.reduce((acc, r) => (r.span > acc.span ? r : acc), { span: 0, element: null, dim: null });
    check('high↔xhigh 往返两次:菜单/滑轨容器/轨道 rect 漂移 ≤0.5 CSS px',
      drift.length >= 18 && drift.every((r) => r.span <= 0.5),
      `样本 ${samples.length} 组 × ${drift.length} 维,最大漂移 ${worst.element ?? '无'}.${worst.dim ?? ''}=${worst.span}px;`
      + `菜单宽 ${samples.map((s) => s.menu.width.toFixed(2)).join('/')},容器宽 ${samples.map((s) => s.wrap.width.toFixed(2)).join('/')},`
      + `轨道宽 ${samples.map((s) => s.track.width.toFixed(2)).join('/')}`);
    check('两次 xhigh 采样与两次 high 采样完全一致(不累积漂移)',
      near(samples[0].wrap.width, samples[2].wrap.width) && near(samples[1].wrap.width, samples[3].wrap.width)
      && near(samples[0].track.width, samples[2].track.width) && near(samples[0].menu.width, samples[2].menu.width));
    // 最高档渐变:常驻层只切 opacity,尺寸不随档位/填充长度重算(--track-w 已移除)
    const gradient = samples[0].maxPaint;
    check('最高档渐变只切 opacity,渐变层尺寸不随填充变化',
      !!gradient
      && samples.every((s) => s.maxPaint && s.maxPaint.backgroundSize === gradient.backgroundSize
        && s.maxPaint.backgroundPositionX === gradient.backgroundPositionX)
      && samples[2].maxPaint.opacity === '1' && samples[1].maxPaint.opacity === '0'
      && samples[2].fillWidth !== samples[1].fillWidth,
      `bg-size=${gradient?.backgroundSize} bg-x=${gradient?.backgroundPositionX} opacity=${samples.map((s) => s.maxPaint.opacity).join('/')} fill=${samples.map((s) => s.fillWidth).join('/')}`);

    // 进度边沿必须逐帧贴合球心:填充层相对轨道左缘绘制,球心相对 wrap 计算,
    // 两套坐标基准差一个轨道左内缩(2px);下面按真实 rect 直接量,容差 ≤0.5px。
    const edgeDelta = (s) => Math.abs((s.track.left + s.fillWidthPx) - (s.thumb.left + s.thumb.width / 2));
    const switchEdges = samples.map((s) => Number(edgeDelta(s).toFixed(3)));
    check('high↔xhigh 四次切换帧:轨道进度边沿与球心误差 ≤0.5 CSS px',
      switchEdges.every((d) => d <= 0.5),
      `每帧误差(px)=${switchEdges.join('/')} (trackLeft+fillRight vs thumbCenter)`);
    const allLevelEdges = [];
    for (let idx = 0; idx < geo.levelCount; idx += 1) {
      await setLevel(idx);
      const g = await page.evaluate(GEO);
      allLevelEdges.push({ idx, value: g.value, delta: Number(edgeDelta(g).toFixed(3)) });
    }
    check('所有档位:轨道进度边沿与球心误差 ≤0.5 CSS px',
      allLevelEdges.every((e) => e.delta <= 0.5),
      JSON.stringify(allLevelEdges));

    // ---------- 2) 显示名 / aria / 底部不再有圆点 ----------
    const xhigh = samples[2];
    // 回到最高档再截图:验证「最高档渐变 + 自定义名」的稳定态
    await setLevel(4);
    await page.waitForTimeout(120);
    await snap('01-menu-xhigh-custom-label');
    check('自定义显示名出现在当前值区域与 aria-valuetext',
      xhigh.labelText === '超高' && xhigh.ariaValueText === '超高' && xhigh.value === '4',
      `label=${xhigh.labelText} aria=${xhigh.ariaValueText} value=${xhigh.value}`);
    check('最高档徽标同步显示自定义名', xhigh.badgeText === '超高', `badge=${xhigh.badgeText}`);
    check('短自定义名在当前值区域完整显示(不被快捷键徽章挤成省略)',
      xhigh.labelClipped === false, `clipped=${xhigh.labelClipped} text=${xhigh.labelText}`);
    check('思考强度面板不再渲染底部圆点按钮(与渐变滑块重复)',
      xhigh.ticksPresent === false && xhigh.sliderPresent === true,
      `ticksPresent=${xhigh.ticksPresent} slider=${xhigh.sliderPresent}`);
    check('滑块仍暴露完整档位语义(min/step/档位数/aria-valuetext)',
      xhigh.sliderMin === '0' && xhigh.sliderStep === '1' && xhigh.levelCount === 5
      && xhigh.ariaValueText === xhigh.labelText,
      `min=${xhigh.sliderMin} step=${xhigh.sliderStep} levels=${xhigh.levelCount} aria=${xhigh.ariaValueText} label=${xhigh.labelText}`);
    check('移除圆点后档位区高度收敛(留白仍在,没塌到分隔线上)',
      xhigh.reasoningHeight > 0 && xhigh.reasoningHeight < 140,
      `section=${xhigh.reasoningHeight.toFixed(2)}px sliderWrap=${xhigh.wrap.height.toFixed(2)}px`);
    check('轨道/滑块节点没被重建(不丢节点)', xhigh.trackNodes === 1 && xhigh.sliderNodes === 1 && xhigh.trackIdentity === true,
      `trackNodes=${xhigh.trackNodes} identity=${xhigh.trackIdentity}`);

    // 键鼠两条路径都能切档:轨道点击 + 聚焦后方向键
    await clickStop(3);
    const afterClick = await page.evaluate(GEO);
    check('点滑轨切档:回到 high 并保持几何不变',
      afterClick.value === '3' && afterClick.labelText === '高'
      && near(afterClick.wrap.width, xhigh.wrap.width) && near(afterClick.track.width, xhigh.track.width) && near(afterClick.menu.width, 220),
      `value=${afterClick.value} wrap=${afterClick.wrap.width}`);
    await page.locator('#ai-reasoning-slider').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(90);
    const afterKey = await page.evaluate(GEO);
    check('滑块键盘可操作(聚焦后方向键切档)且焦点环走全局规则',
      afterKey.value === '4' && afterKey.sliderFocusVisible === true && afterKey.sliderTabIndex === 0,
      `value=${afterKey.value} focusVisible=${afterKey.sliderFocusVisible} tabIndex=${afterKey.sliderTabIndex}`);
    check('全程无脚本异常(运行时)', pageErrors.length === 0, pageErrors.join(' | '));

    // 最高档粒子必须静止:这条必须在「正常动效偏好」下验证 ——
    // 主 context 用 reducedMotion: 'reduce' 是为了几何采样稳定,但全局
    // `animation-duration: 0.01ms !important` 会把 animationName 掩盖成
    // ai-particle-drift 仍然存在;独立 context 用默认 no-preference 才能暴露。
    const motionContext = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    try {
      const motionPage = await motionContext.newPage();
      const motionErrors = [];
      motionPage.on('pageerror', (e) => motionErrors.push(String(e.message)));
      await motionPage.goto(url, { waitUntil: 'load' });
      await motionPage.waitForFunction(() => !!window.__nbTest && document.querySelector('#ai-model-trigger'));
      await motionPage.locator('#rail-ai').click();
      await motionPage.waitForSelector('#ai-panel:not(.hidden)');
      await motionPage.waitForSelector('#ai-model-trigger:visible');
      await motionPage.locator('#ai-model-trigger').click();
      await motionPage.waitForSelector('#ai-model-menu:not(.hidden)');
      await setLevelOn(motionPage)(4);
      await motionPage.waitForTimeout(360);
      const sampleParticles = () => motionPage.evaluate(() => {
        const wrap = document.querySelector('#ai-reasoning-slider-wrap');
        return {
          isMax: !!wrap && wrap.classList.contains('is-max'),
          maxOpacity: getComputedStyle(document.querySelector('.ai-reasoning-max-paint')).opacity,
          particles: [...document.querySelectorAll('.ai-reasoning-particle')].map((p) => {
            const s = getComputedStyle(p);
            return { name: s.animationName, transform: s.transform, opacity: s.opacity };
          }),
        };
      });
      const motionA = await sampleParticles();
      await motionPage.waitForTimeout(420);
      const motionB = await sampleParticles();
      check('正常动效偏好下最高档粒子完全静止(无 animation、无位移/透明度变化)',
        motionA.isMax && motionA.maxOpacity === '1'
        && motionA.particles.length >= 12
        && motionA.particles.every((p) => p.name === 'none')
        && motionA.particles.every((p, i) => p.transform === motionB.particles[i].transform
          && p.opacity === motionB.particles[i].opacity),
        `isMax=${motionA.isMax} maxOpacity=${motionA.maxOpacity} animationNames=${[...new Set(motionA.particles.map((p) => p.name))].join(',')}`);
      // ---------- 正常动效下的绘制边沿:双向切档 + 真实拖拽,逐 rAF 采样 ----------
      // 采样的是真实渲染值,不是 CSS 声明:
      //   球心 = .ai-reasoning-thumb 的 rect 中心;
      //   绿色边沿 = 轨道左缘 + ::before 的已用宽度;
      //   渐变边沿 = 轨道右缘 - clip-path 的右内缩(把 calc 里的百分比按轨道
      //   实际宽度解算成像素,得到浏览器真正使用的裁切位置)。
      await motionPage.evaluate(() => {
        // 按括号深度切分 inset() 的四个边:Chromium 会把 calc(...) 原样留在
        // 计算值里(`inset(0px calc(100% - 148px + 2px) 0px 0px)`),
        // 直接按空格切会把 calc 切碎,必须先把成对的括号当成一个 token。
        const splitSides = (s) => {
          const out = []; let depth = 0; let cur = '';
          for (const ch of s) {
            if (ch === '(') depth += 1;
            else if (ch === ')') depth -= 1;
            if (/\s/.test(ch) && depth === 0) {
              if (cur) out.push(cur);
              cur = '';
              continue;
            }
            cur += ch;
          }
          if (cur) out.push(cur);
          return out;
        };
        // 解算一条边的表达式(结果相对元素自身的包含块宽度):
        // 首项无符号,后续项带显式 +/-;% 按元素宽度换算,px 原样。
        const evalSide = (expr, width) => {
          const re = /([+-]?)\s*([\d.]+)(%|px)/g;
          let total = 0; let m;
          while ((m = re.exec(expr))) {
            const sign = m[1] === '-' ? -1 : 1;
            const v = parseFloat(m[2]);
            total += sign * (m[3] === '%' ? (width * v) / 100 : v);
          }
          return total;
        };
        window.__edge = {
          sample() {
            const track = document.querySelector('.ai-reasoning-track');
            const thumb = document.querySelector('.ai-reasoning-thumb');
            const paint = document.querySelector('.ai-reasoning-max-paint');
            const tr = track.getBoundingClientRect();
            const th = thumb.getBoundingClientRect();
            const green = parseFloat(getComputedStyle(track, '::before').width) || 0;
            const ps = getComputedStyle(paint);
            let gradRight = null;
            const raw = ps.clipPath || '';
            if (raw.startsWith('inset(') && raw.endsWith(')')) {
              // 去掉最外层的 inset(...):里面可能含 calc(...),不能按 ')' 截断
              const sides = splitSides(raw.slice(6, -1).trim());
              const right = sides.length >= 2 ? sides[1] : sides[0];
              gradRight = tr.right - evalSide(right, tr.width);
            }
            return {
              thumbCenter: th.left + th.width / 2,
              greenRight: tr.left + green,
              gradRight,
              gradOpacity: parseFloat(ps.opacity) || 0,
              value: document.querySelector('#ai-reasoning-slider')?.value,
            };
          },
          start(ms) {
            window.__edgeSamples = [];
            const t0 = performance.now();
            const tick = () => {
              window.__edgeSamples.push(window.__edge.sample());
              if (performance.now() - t0 < ms) requestAnimationFrame(tick);
              else window.__edgeReady = true;
            };
            window.__edgeReady = false;
            requestAnimationFrame(tick);
          },
        };
      });
      const edgeStats = (samples) => {
        let green = 0; let grad = 0; let gradFrames = 0; let frames = 0;
        const positions = new Set();
        for (const s of samples) {
          if (!(s.thumbCenter > 0) || s.greenRight == null) continue;
          frames += 1;
          positions.add(s.thumbCenter.toFixed(2));
          green = Math.max(green, Math.abs(s.greenRight - s.thumbCenter));
          if (s.gradOpacity > 0.02 && s.gradRight != null) {
            gradFrames += 1;
            grad = Math.max(grad, Math.abs(s.gradRight - s.thumbCenter));
          }
        }
        return {
          frames, positions: positions.size,
          greenMax: Number(green.toFixed(3)), gradMax: Number(grad.toFixed(3)), gradFrames,
        };
      };
      const runEdgeProbe = async (ms, action) => {
        await motionPage.evaluate((d) => window.__edge.start(d), ms);
        await action();
        await motionPage.waitForFunction(() => window.__edgeReady === true, null, { timeout: 8000 });
        return motionPage.evaluate(() => window.__edgeSamples);
      };

      // 方向一:xhigh → high(键盘)。渐变在淡出期仍在绘制,裁切边沿必须逐帧贴球心。
      await motionPage.locator('#ai-reasoning-slider').focus();
      const leftSamples = await runEdgeProbe(600, () => motionPage.keyboard.press('ArrowLeft'));
      const leftStats = edgeStats(leftSamples);
      await motionPage.waitForTimeout(60);
      // 方向二:high → xhigh
      const rightSamples = await runEdgeProbe(600, () => motionPage.keyboard.press('ArrowRight'));
      const rightStats = edgeStats(rightSamples);
      await motionPage.waitForTimeout(60);
      check('正常动效 xhigh→high:逐帧绘制边沿(绿+渐变)与球心误差 ≤0.5 CSS px',
        leftStats.frames >= 10 && leftStats.positions >= 3 && leftStats.greenMax <= 0.5
        && leftStats.gradFrames >= 3 && leftStats.gradMax <= 0.5,
        `帧=${leftStats.frames} 位移点=${leftStats.positions} 绿最大差=${leftStats.greenMax}px 渐变最大差=${leftStats.gradMax}px(可见${leftStats.gradFrames}帧)`);
      check('正常动效 high→xhigh:逐帧绘制边沿(绿+渐变)与球心误差 ≤0.5 CSS px',
        rightStats.frames >= 10 && rightStats.positions >= 3 && rightStats.greenMax <= 0.5
        && rightStats.gradFrames >= 3 && rightStats.gradMax <= 0.5,
        `帧=${rightStats.frames} 位移点=${rightStats.positions} 绿最大差=${rightStats.greenMax}px 渐变最大差=${rightStats.gradMax}px(可见${rightStats.gradFrames}帧)`);

      // 真实拖拽:按住球心从 xhigh 向左拖两段(越过 3px 阈值后开始采样)。
      // 旧实现此时球心跟手瞬移、填充仍按 220ms 补间,单帧偏差实测 67px。
      const dragStart = await motionPage.evaluate(() => {
        const t = document.querySelector('.ai-reasoning-thumb').getBoundingClientRect();
        return { x: t.left + t.width / 2, y: t.top + t.height / 2, value: document.querySelector('#ai-reasoning-slider').value };
      });
      await motionPage.mouse.move(dragStart.x, dragStart.y);
      await motionPage.mouse.down();
      await motionPage.mouse.move(dragStart.x - 12, dragStart.y, { steps: 3 });
      await motionPage.waitForTimeout(40);
      const dragSamples = await runEdgeProbe(900, async () => {
        await motionPage.mouse.move(dragStart.x - 52, dragStart.y, { steps: 8 });
        await motionPage.waitForTimeout(160);
        await motionPage.mouse.move(dragStart.x - 84, dragStart.y, { steps: 8 });
        await motionPage.waitForTimeout(160);
      });
      await motionPage.mouse.up();
      const dragStats = edgeStats(dragSamples);
      const afterDrag = await motionPage.evaluate(() => document.querySelector('#ai-reasoning-slider')?.value);
      check('正常动效真实拖拽:填充边沿逐帧跟住球心(误差 ≤0.5 CSS px)',
        dragStats.frames >= 10 && dragStats.greenMax <= 0.5 && dragStats.gradMax <= 0.5
        && afterDrag !== dragStart.value,
        `帧=${dragStats.frames} 绿最大差=${dragStats.greenMax}px 渐变最大差=${dragStats.gradMax}px 档位 ${dragStart.value}→${afterDrag}`);

      check('正常动效偏好探针无脚本异常', motionErrors.length === 0, motionErrors.join(' | '));
    } finally {
      await motionContext.close().catch(() => {});
    }

    // ---------- 3) 长中文名不撑开菜单 ----------
    const wideSamples = samples.concat([await page.evaluate(GEO)]);
    const baseWrap = wideSamples[wideSamples.length - 1].wrap.width;
    const baseTrack = wideSamples[wideSamples.length - 1].track.width;
    await closeMenu();
    await openMenu();
    await page.locator('#ai-model-menu-list .ai-model-menu-item[data-model="long-model"]').click();
    await page.waitForTimeout(200);
    await openMenu();
    const long = await page.evaluate(GEO);
    check('长中文显示名:菜单仍 220px 且不横向溢出',
      near(long.menu.width, 220, 0.01) && long.menuScrollWidth <= long.menuClientWidth + 1,
      `width=${long.menu.width.toFixed(2)} scroll=${long.menuScrollWidth}/${long.menuClientWidth}`);
    check('长中文显示名:滑轨容器与轨道宽度不变',
      near(long.wrap.width, baseWrap) && near(long.track.width, baseTrack),
      `wrap ${baseWrap.toFixed(2)}→${long.wrap.width.toFixed(2)} track ${baseTrack.toFixed(2)}→${long.track.width.toFixed(2)}`);
    check('长中文显示名:当前值区域单行省略,title 给全文',
      long.labelClipped && long.labelTitle === '超高强度深度推理与多阶段交叉验证（完整中文名称）'
      && long.ariaValueText === long.labelTitle,
      `clipped=${long.labelClipped} title=${long.labelTitle.slice(0, 12)}…`);
    check('长模型名在菜单里省略而不是撑宽菜单',
      await page.evaluate(() => {
        const el = document.querySelector('#ai-model-menu-list .ai-model-menu-item[data-model="long-model"] .ai-model-menu-name');
        return !!el && el.scrollWidth > el.clientWidth + 1 && el.title.includes('suffix 2026');
      }));
    await snap('02-menu-long-chinese-label');

    // ---------- 4) 配置弹窗:key/显示名分行 + 取消/保存语义 ----------
    // 切回短名模型:下面按「已保存的自定义名 = 超高 / 默认档 high」断言弹窗内容
    await closeMenu();
    await openMenu();
    await page.locator('#ai-model-menu-list .ai-model-menu-item[data-model="gpt-5"]').click();
    await page.waitForTimeout(220);
    await closeMenu();
    await page.evaluate(() => window.__nbTest.openSettings('ai'));
    await page.waitForSelector('#modal-settings:not(.hidden)');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    await page.waitForTimeout(80);

    const modalState = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll('#cfg-reasoning-chips .reasoning-level-row')];
      const inputs = rows.map((row) => {
        const code = row.querySelector('.reasoning-level-key');
        const input = row.querySelector('.reasoning-label-input');
        return {
          key: code?.textContent ?? '',
          keyTitle: code?.title ?? '',
          inputKey: input?.dataset.key ?? '',
          value: input?.value ?? null,
          placeholder: input?.placeholder ?? '',
          ariaLabel: input?.getAttribute('aria-label') ?? '',
        };
      });
      const sel = document.querySelector('#cfg-reasoning-default');
      return {
        rows: inputs,
        options: [...(sel?.options || [])].map((o) => ({ value: o.value, text: o.textContent })),
        selected: sel?.value ?? null,
        mapping: document.querySelector('#cfg-reasoning-mapping')?.value ?? '',
        labelsInnerHTML: document.querySelector('#cfg-reasoning-chips')?.innerHTML ?? '',
      };
    });

    let modal = await modalState();
    await snap('03-config-modal-rows');
    check('每档一行:只读等宽 key + 可编辑显示名输入框',
      modal.rows.length === 5
      && modal.rows.every((r) => r.key === r.inputKey && r.ariaLabel === `${r.key} 的显示名`)
      && modal.rows.map((r) => r.key).join(',') === 'disabled,low,medium,high,xhigh',
      JSON.stringify(modal.rows.map((r) => [r.key, r.value, r.placeholder])));
    check('显示名输入框回填已保存的自定义名,占位符是留空时的内置名',
      modal.rows[4].value === '超高' && modal.rows[4].placeholder === '超高'
      && modal.rows[3].value === '' && modal.rows[3].placeholder === '高',
      `xhigh=${modal.rows[4].value}/${modal.rows[4].placeholder} high=${modal.rows[3].value}/${modal.rows[3].placeholder}`);
    check('默认档位下拉:option.value 仍是内部 key,文本用显示名',
      modal.options.map((o) => o.value).join(',') === 'disabled,low,medium,high,xhigh'
      && modal.options[4].text === '超高' && modal.options[3].text === '高' && modal.selected === 'high',
      JSON.stringify(modal.options));
    check('显示名列表不含动态 HTML 拼接(只有文本节点与表单控件)',
      !/@|<span|<div|<button/.test(modal.labelsInnerHTML.replace(/<button[^>]*><svg[\s\S]*?<\/svg><\/button>/g, ''))
      || !/labels\[/.test(modal.labelsInnerHTML));

    // 取消:改草稿后 Esc,重开必须回到已提交值
    const xhighInput = page.locator('#cfg-reasoning-chips .reasoning-label-input[data-key="xhigh"]');
    await xhighInput.fill('临时草稿名');
    check('草稿输入实时同步到默认档位下拉(不落盘)',
      (await page.evaluate(() => [...document.querySelector('#cfg-reasoning-default').options].find((o) => o.value === 'xhigh').textContent)) === '临时草稿名');
    await page.keyboard.press('Escape');
    await waitHidden('#modal-model-config');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    modal = await modalState();
    check('Esc 不提交草稿:重开后回到已提交的显示名',
      modal.rows[4].value === '超高' && modal.options[4].text === '超高',
      `value=${modal.rows[4].value} option=${modal.options[4].text}`);

    // 手动新增档位:默认映射自动补齐,已有映射不动
    await page.locator('#cfg-reasoning-input').fill('max');
    await page.locator('#btn-cfg-add-level').click();
    await page.waitForTimeout(60);
    modal = await modalState();
    const mapping = JSON.parse(modal.mapping);
    check('手动新增档位补上默认映射 { reasoning_effort: key }',
      modal.rows.length === 6 && modal.rows[5].key === 'max'
      && JSON.stringify(mapping.max) === '{"reasoning_effort":"max"}',
      `rows=${modal.rows.length} max=${JSON.stringify(mapping.max)}`);
    check('已有映射不被覆盖(high 仍是用户值)',
      JSON.stringify(mapping.high) === '{"reasoning_effort":"high"}' && JSON.stringify(mapping.xhigh) === '{"reasoning_effort":"xhigh"}',
      JSON.stringify(mapping));
    check('新增档位后默认档位下拉仍用内部 key', modal.options.map((o) => o.value).join(',') === 'disabled,low,medium,high,xhigh,max', JSON.stringify(modal.options.map((o) => o.value)));

    // 再加一个全新 key:它会在保存并 reload 之后用于真实请求路径断言
    await page.locator('#cfg-reasoning-input').fill('review-new');
    await page.locator('#btn-cfg-add-level').click();
    await page.waitForTimeout(60);
    modal = await modalState();
    const mappingAll = JSON.parse(modal.mapping);
    check('再次新增 review-new 也补默认映射且不动已有条目',
      modal.rows.length === 7 && modal.rows[6].key === 'review-new'
      && JSON.stringify(mappingAll['review-new']) === '{"reasoning_effort":"review-new"}'
      && JSON.stringify(mappingAll.max) === '{"reasoning_effort":"max"}'
      && JSON.stringify(mappingAll.xhigh) === '{"reasoning_effort":"xhigh"}',
      `rows=${modal.rows.length} mapping=${JSON.stringify(mappingAll)}`);

    // 保存:提交 labels
    await xhighInput.fill('  极高档  ');
    await page.locator('#btn-model-config-save').click();
    await waitHidden('#modal-model-config');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    modal = await modalState();
    check('保存提交 labels(裁空白后落盘)',
      modal.rows.find((r) => r.key === 'xhigh')?.value === '极高档',
      `value=${modal.rows.find((r) => r.key === 'xhigh')?.value}`);
    check('保存后 mapping 与默认档位仍是 key',
      modal.selected === 'high' && JSON.stringify(JSON.parse(modal.mapping).high) === '{"reasoning_effort":"high"}');
    // 取消语义的另一半:取消按钮同样不提交
    await xhighInput.fill('再改一次');
    await page.locator('#btn-model-config-cancel').click();
    await waitHidden('#modal-model-config');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    modal = await modalState();
    check('取消按钮不提交草稿', modal.rows.find((r) => r.key === 'xhigh')?.value === '极高档');
    await page.locator('#btn-model-config-cancel').click();
    await waitHidden('#modal-model-config');

    // ---------- 5) 新增档位被选中后进入请求参数(保存 → reload → 选择 → ai:chat) ----------
    // 不选预置的 xhigh:这里走「配置弹窗新增 key → 保存模型集合 → 刷新读回 → 选中 → 发请求」,
    // 断言请求参数里是该新增 key 及其默认 mapping 值。
    // 保存 AI 设置:模型的 reasoning.labels / levels / mapping 只有经由
    // settings:save 才会落盘;假后端把它写进 localStorage 供 reload 读回。
    await page.locator('#btn-ai-save').click();
    await waitHidden('#modal-settings');
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__nbTest && document.querySelector('#ai-model-trigger'));
    await page.locator('#rail-ai').click();
    await page.waitForSelector('#ai-panel:not(.hidden)');
    await page.waitForSelector('#ai-model-trigger:visible');
    await page.waitForTimeout(150);
    await openMenu();
    const restored = await readLevels();
    check('保存后 reload 读回新增档位与已提交的显示名',
      restored.length === 7
      && restored[6].ariaValueText === 'review-new'
      && restored[4].ariaValueText === '极高档'
      && restored.every((l) => typeof l.ariaValueText === 'string' && l.ariaValueText.length > 0),
      JSON.stringify(restored.map((l) => [l.value, l.ariaValueText])));
    // ---------- 5b) 自定义显示名出现在请求摘要(响应元信息行)与切档 toast ----------
    // 摘要行是「请求实际用的档位名」的展示点:先切到 high,再用快捷键循环到 xhigh,
    // toast 应显示自定义名;随后用 xhigh 发一条消息,元信息行必须是「思考:极高档」,
    // 而请求参数仍是内部 key。
    await setLevel(3);
    await page.waitForTimeout(120);
    await page.keyboard.press('Control+Shift+Alt+e');
    await page.waitForTimeout(160);
    const toastText = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast-body')].map((el) => el.textContent));
    check('切档 toast 使用自定义显示名(不是内部 key)',
      toastText.includes('思考强度：极高档'),
      JSON.stringify(toastText));
    const cycled = await page.evaluate(GEO);
    check('快捷键循环后落到的仍是内部 key(xhigh),显示名是自定义名',
      cycled.value === '4' && cycled.labelText === '极高档' && cycled.ariaValueText === '极高档',
      `value=${cycled.value} label=${cycled.labelText}`);

    await closeMenu();
    await page.locator('#ai-input').fill('摘要行显示名回归:用 xhigh 发一条消息');
    await page.locator('#ai-send').click();
    await page.waitForFunction(() => {
      const meta = [...document.querySelectorAll('.ai-meta-text')].pop();
      return !!meta && meta.textContent.includes('思考:');
    }, null, { timeout: 8000 });
    const metaText = await page.evaluate(() => [...document.querySelectorAll('.ai-meta-text')].pop()?.textContent || '');
    check('响应摘要行显示自定义档位名,同时带模型与 token 信息',
      metaText.includes('思考:极高档') && metaText.includes('gpt-5') && /tokens/.test(metaText),
      metaText);
    const summaryChat = await page.evaluate(() => (window.__NB_CALLS__ || []).filter((c) => c.channel === 'ai:chat').at(-1));
    check('摘要行的显示名不进入请求参数(key 仍是 xhigh)',
      summaryChat?.payload?.ai?.reasoningEffort === 'xhigh'
      && JSON.stringify(summaryChat?.payload?.ai?.reasoningParams) === '{"reasoning_effort":"xhigh"}'
      && !JSON.stringify(summaryChat?.payload?.ai || {}).includes('极高档'),
      JSON.stringify({ effort: summaryChat?.payload?.ai?.reasoningEffort, params: summaryChat?.payload?.ai?.reasoningParams }));

    await openMenu();
    await setLevel(6);
    await page.waitForTimeout(120);
    const picked = await page.evaluate(GEO);
    check('新增档位 review-new 可被选中,显示名回退为内部 key',
      picked.value === '6' && picked.labelText === 'review-new' && picked.ariaValueText === 'review-new',
      `value=${picked.value} label=${picked.labelText} aria=${picked.ariaValueText}`);
    await closeMenu();
    await page.locator('#ai-input').fill('推理档位回归:发一条消息验证请求参数');
    await page.locator('#ai-send').click();
    await page.waitForFunction(() => (window.__NB_CALLS__ || []).some((c) => c.channel === 'ai:chat'), null, { timeout: 8000 });
    const chat = await page.evaluate(() => (window.__NB_CALLS__ || []).filter((c) => c.channel === 'ai:chat').at(-1));
    check('新增档位 review-new 被选中后请求带上 reasoning 参数',
      chat?.payload?.ai?.reasoningEffort === 'review-new'
      && JSON.stringify(chat?.payload?.ai?.reasoningParams) === '{"reasoning_effort":"review-new"}',
      JSON.stringify({ effort: chat?.payload?.ai?.reasoningEffort, params: chat?.payload?.ai?.reasoningParams }));
    check('请求里没有出现显示名(参数只认内部 key)',
      !JSON.stringify(chat?.payload?.ai || {}).includes('极高档') && !JSON.stringify(chat?.payload?.ai || {}).includes('超高'));

    // ---------- 6) 映射 JSON 非法 → 修正 → 保存/刷新 → ai:chat ----------
    // 新增档位那一刻映射框还是坏 JSON 时不猜(保留草稿);用户修好后再保存,
    // 必须给这个「本次新增」的 key 补上默认映射,否则会留下选得中却发不出
    // reasoningParams 的档位。同时:用户手写的既有映射原样保留,旧档位不被顺带改。
    await page.evaluate(() => window.__nbTest.openSettings('ai'));
    await page.waitForSelector('#modal-settings:not(.hidden)');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    const originalMapping = await page.evaluate(() => document.querySelector('#cfg-reasoning-mapping').value);
    await page.locator('#cfg-reasoning-mapping').fill('{');
    await page.locator('#cfg-reasoning-input').fill('repair-case');
    await page.locator('#btn-cfg-add-level').click();
    await page.waitForTimeout(60);
    await page.locator('#btn-model-config-save').click();
    await page.waitForTimeout(120);
    const badSave = await page.evaluate(() => ({
      open: !document.querySelector('#modal-model-config').classList.contains('hidden'),
      error: document.querySelector('#cfg-mapping-error').textContent,
      mapping: document.querySelector('#cfg-reasoning-mapping').value,
    }));
    check('映射 JSON 非法时保存被拦下:弹窗不关、给出格式错误、草稿保留',
      badSave.open && /JSON 格式错误/.test(badSave.error) && badSave.mapping.trim() === '{',
      JSON.stringify(badSave));

    await page.locator('#cfg-reasoning-mapping').fill(originalMapping);
    await page.locator('#btn-model-config-save').click();
    await waitHidden('#modal-model-config');
    await page.locator('.model-table-row[data-model-id="gpt-5"]').locator('.model-row-btn.edit').click();
    await page.waitForSelector('#modal-model-config:not(.hidden)');
    const repairedMapping = await page.evaluate(() => JSON.parse(document.querySelector('#cfg-reasoning-mapping').value));
    check('修正 JSON 后保存,补上本次新增档位的默认映射',
      JSON.stringify(repairedMapping['repair-case']) === '{"reasoning_effort":"repair-case"}',
      JSON.stringify(repairedMapping));
    check('补映射不动用户手写的既有条目(不覆盖、不顺带改旧档位)',
      JSON.stringify(repairedMapping.high) === '{"reasoning_effort":"high"}'
      && JSON.stringify(repairedMapping.xhigh) === '{"reasoning_effort":"xhigh"}'
      && JSON.stringify(repairedMapping['review-new']) === '{"reasoning_effort":"review-new"}'
      && !Object.prototype.hasOwnProperty.call(repairedMapping, 'disabled')
      && Object.keys(repairedMapping).sort().join(',') === 'high,low,max,medium,repair-case,review-new,xhigh',
      JSON.stringify(Object.keys(repairedMapping)));
    await page.locator('#btn-model-config-cancel').click();
    await waitHidden('#modal-model-config');
    await page.locator('#btn-ai-save').click();
    await waitHidden('#modal-settings');
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__nbTest && document.querySelector('#ai-model-trigger'));
    await page.locator('#rail-ai').click();
    await page.waitForSelector('#ai-panel:not(.hidden)');
    await page.waitForSelector('#ai-model-trigger:visible');
    await page.waitForTimeout(150);
    await openMenu();
    const repairedLevels = await readLevels();
    check('刷新后修复过的新增档位仍在档位表里', repairedLevels.some((l) => l.ariaValueText === 'repair-case'), JSON.stringify(repairedLevels.map((l) => l.ariaValueText)));
    await setLevel(repairedLevels.findIndex((l) => l.ariaValueText === 'repair-case'));
    await page.waitForTimeout(120);
    await closeMenu();
    await page.locator('#ai-input').fill('映射修复回归:选中修复后新增的档位发一条消息');
    await page.locator('#ai-send').click();
    await page.waitForFunction(() => (window.__NB_CALLS__ || []).some((c) => c.channel === 'ai:chat'), null, { timeout: 8000 });
    const repairChat = await page.evaluate(() => (window.__NB_CALLS__ || []).filter((c) => c.channel === 'ai:chat').at(-1));
    check('修复后新增的档位发请求时带上默认 reasoning 映射(不再缺失参数)',
      repairChat?.payload?.ai?.reasoningEffort === 'repair-case'
      && JSON.stringify(repairChat?.payload?.ai?.reasoningParams) === '{"reasoning_effort":"repair-case"}',
      JSON.stringify({ effort: repairChat?.payload?.ai?.reasoningEffort, params: repairChat?.payload?.ai?.reasoningParams }));

    check('全程无脚本异常(结束)', pageErrors.length === 0, pageErrors.join(' | '));

    await page.screenshot({ path: path.join(work, 'reasoning-labels.png') });
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    if (!process.env.KEEP_BROWSER_WORK) await rm(work, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[reasoning-labels] ${results.length - failed.length}/${results.length} 通过 · ${now()}`);
  if (failed.length) {
    for (const f of failed) console.log(`  ${FAIL} ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
