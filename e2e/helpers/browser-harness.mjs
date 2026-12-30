// 真实浏览器回归脚本共用的环境准备、静态站点服务与资源回收模块。
// 统一三份 e2e/*.browser.mjs 的 Playwright / Chromium 探测、dist 站点注入、
// 临时目录隔离、HTTP 服务启动与异常/失败场景的兜底清理。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DIST_DIR = path.join(ROOT, 'dist');
export const PASS = '\x1b[32m✔\x1b[0m';
export const FAIL = '\x1b[31m✗\x1b[0m';
export const SKIP = '\x1b[33m…\x1b[0m';

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
});

const SHIM_MARKER = '<script src="./nebula-shim.js"></script>';

export function resolveTheme(env = process.env) {
  return env?.NB_THEME === 'light' ? 'light' : 'nebula';
}

export async function resolvePlaywright({
  rootDir = ROOT,
  env = process.env,
  npxDir = path.join(os.homedir(), '.npm/_npx'),
  includeNpx = true,
} = {}) {
  const candidates = [];
  if (env?.PLAYWRIGHT_MODULE) candidates.push(env.PLAYWRIGHT_MODULE);
  candidates.push(path.join(rootDir, 'node_modules/playwright/index.mjs'));
  candidates.push(path.join(rootDir, 'node_modules/playwright-core/index.mjs'));
  if (includeNpx && npxDir && fs.existsSync(npxDir)) {
    for (const dir of await readdir(npxDir)) {
      candidates.push(path.join(npxDir, dir, 'node_modules/playwright/index.mjs'));
      candidates.push(path.join(npxDir, dir, 'node_modules/playwright-core/index.mjs'));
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

export async function resolveChromium({
  env = process.env,
  cacheDir = path.join(os.homedir(), '.cache/ms-playwright'),
} = {}) {
  if (env?.CHROME_PATH && fs.existsSync(env.CHROME_PATH)) return env.CHROME_PATH;
  if (!cacheDir || !fs.existsSync(cacheDir)) return null;
  const dirs = (await readdir(cacheDir)).filter((d) => d.startsWith('chromium-')).sort().reverse();
  const rels = [
    'chrome-linux/chrome',
    'chrome-linux64/chrome',
    'chrome-linux/headless_shell',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const dir of dirs) {
    for (const rel of rels) {
      const file = path.join(cacheDir, dir, rel);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

export function assertDistReady(distDir = DIST_DIR) {
  if (!fs.existsSync(path.join(distDir, 'index.html')) || !fs.existsSync(path.join(distDir, 'app.js'))) {
    const err = new Error('缺少 dist/ 构建产物:先跑 `npm run build:web`');
    err.code = 'DIST_MISSING';
    throw err;
  }
}

export async function buildMockSite({ distDir = DIST_DIR, siteDir, mockScript }) {
  assertDistReady(distDir);
  await mkdir(siteDir, { recursive: true });
  for (const entry of await readdir(distDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    await copyFile(path.join(distDir, entry.name), path.join(siteDir, entry.name));
  }
  const html = await readFile(path.join(distDir, 'index.html'), 'utf8');
  if (!html.includes(SHIM_MARKER)) {
    throw new Error('dist/index.html 里找不到 nebula-shim 脚本标签,构建产物结构与预期不符');
  }
  await writeFile(
    path.join(siteDir, 'index.html'),
    html.replace(SHIM_MARKER, `<script src="./mock.js"></script>\n  ${SHIM_MARKER}`),
  );
  await writeFile(path.join(siteDir, 'mock.js'), String(mockScript ?? ''));
}

export function serveStaticSite(dir) {
  const resolvedDir = path.resolve(dir);
  const server = http.createServer(async (req, res) => {
    try {
      const url = decodeURIComponent((req.url || '/').split('?')[0]);
      if (url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
      const file = path.resolve(resolvedDir, rel);
      if (file !== resolvedDir && !file.startsWith(resolvedDir + path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      let closed = false;
      const close = () => {
        if (closed) return Promise.resolve();
        closed = true;
        if (typeof server.closeAllConnections === 'function') {
          try { server.closeAllConnections(); } catch { /* ignore */ }
        }
        return new Promise((done) => server.close(() => done()));
      };
      resolve({
        server,
        port,
        url: `http://127.0.0.1:${port}/index.html`,
        close,
      });
    });
  });
}

/// 准备完整浏览器测试会话(依赖探测 → 隔离临时站点 → 本地静态服务 → Chromium 页面)。
/// 任何中间步骤出错都会自动回收已分配资源后再抛出;缺失浏览器依赖时返回 `{ skipped: true, reason }`。
export async function prepareBrowserSession({
  prefix = 'nb-browser-',
  distDir = DIST_DIR,
  rootDir = ROOT,
  env = process.env,
  npxDir,
  includeNpx = true,
  cacheDir,
  theme = resolveTheme(env),
  mockData = undefined,
  buildMockScript = null,
  mockScript = null,
  viewport = { width: 1280, height: 820 },
  reducedMotion = 'reduce',
  defaultTimeout = null,
  launchArgs = ['--no-sandbox'],
  shotDir: explicitShotDir = undefined,
  keepWork = Boolean(env?.KEEP_BROWSER_WORK),
  playwrightModule = undefined,
  chromiumPath = undefined,
} = {}) {
  assertDistReady(distDir);

  const pw = playwrightModule !== undefined
    ? playwrightModule
    : await resolvePlaywright({ rootDir, env, npxDir, includeNpx });
  if (!pw || !pw.chromium) {
    return {
      skipped: true,
      reason: 'playwright 不可用(设 PLAYWRIGHT_MODULE 或 npm i -D playwright)',
    };
  }

  const chrome = chromiumPath !== undefined
    ? chromiumPath
    : await resolveChromium({ env, cacheDir });
  if (!chrome) {
    return {
      skipped: true,
      reason: '本地 chromium 不可用(设 CHROME_PATH 或 npx playwright install chromium)',
    };
  }

  const work = await mkdtemp(path.join(os.tmpdir(), prefix));
  const siteDir = path.join(work, 'site');
  const envShotDir = typeof env?.SHOT_DIR === 'string' && env.SHOT_DIR.trim()
    ? env.SHOT_DIR.trim()
    : null;
  const customShotDir = explicitShotDir || envShotDir;
  const ownedShotDir = !customShotDir;
  let shotDir = customShotDir ? path.resolve(customShotDir) : null;

  let siteServer = null;
  let browser = null;
  let context = null;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await siteServer?.close().catch(() => {});
    if (!keepWork) {
      await rm(work, { recursive: true, force: true }).catch(() => {});
      // 默认截图目录独立于临时站点目录：有 PNG 输出时保留，空目录则随会话收尾清理。
      if (ownedShotDir && shotDir) {
        await rmdir(shotDir).catch(() => {});
      }
    }
  };

  try {
    const resolvedMockScript = typeof buildMockScript === 'function'
      ? buildMockScript({ theme, mockData })
      : (mockScript ?? '');
    await buildMockSite({ distDir, siteDir, mockScript: resolvedMockScript });
    siteServer = await serveStaticSite(siteDir);
    browser = await pw.chromium.launch({
      headless: true,
      executablePath: chrome,
      args: launchArgs,
    });
    context = await browser.newContext({ viewport, reducedMotion });
    const page = await context.newPage();
    if (typeof defaultTimeout === 'number') {
      page.setDefaultTimeout(defaultTimeout);
    }
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e.message)));
    page.on('console', (m) => {
      if (m.type() === 'error') pageErrors.push('console: ' + m.text());
    });

    if (ownedShotDir) {
      shotDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}shots-`));
    } else {
      await mkdir(shotDir, { recursive: true });
    }
    const snap = async (name) => {
      const file = path.join(shotDir, `${name}-${theme}.png`);
      await page.screenshot({ path: file });
      console.log(`   [shot] ${file}`);
      return file;
    };

    return {
      skipped: false,
      work,
      siteDir,
      shotDir,
      theme,
      port: siteServer.port,
      url: siteServer.url,
      server: siteServer.server,
      browser,
      context,
      page,
      pageErrors,
      snap,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/// 托管整个浏览器会话生命周期:无论场景通过、断言失败还是抛错,均在 finally 释放浏览器、端口与临时目录。
export async function withBrowserSession(options, fn) {
  const session = await prepareBrowserSession(options);
  if (session.skipped) {
    return { skipped: true, reason: session.reason };
  }
  try {
    const value = await fn(session);
    return { skipped: false, value };
  } finally {
    await session.cleanup();
  }
}
