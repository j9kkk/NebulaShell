// 验证 Item 17: e2e/helpers/browser-harness.mjs 的浏览器缺失处理、并发隔离、
// 模拟数据/主题注入以及断言失败后的完整资源释放(browser / context / HTTP 端口 / 临时目录)。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
  prepareBrowserSession,
  resolveChromium,
  resolvePlaywright,
  withBrowserSession,
} from './helpers/browser-harness.mjs';

async function makeFakeDist() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nb-fake-dist-'));
  await writeFile(
    path.join(dir, 'index.html'),
    '<!doctype html><html><body><script src="./nebula-shim.js"></script><script src="./app.js"></script></body></html>',
  );
  await writeFile(path.join(dir, 'nebula-shim.js'), '// shim\n');
  await writeFile(path.join(dir, 'app.js'), '// app\n');
  return dir;
}

function makeFakePlaywright(log = []) {
  return {
    chromium: {
      async launch(opts) {
        log.push({ op: 'launch', executablePath: opts.executablePath });
        return {
          async newContext(ctxOpts) {
            log.push({ op: 'newContext', viewport: ctxOpts.viewport });
            return {
              async newPage() {
                return {
                  on() {},
                  setDefaultTimeout() {},
                  async screenshot({ path: p }) { await writeFile(p, 'png'); },
                };
              },
              async close() { log.push({ op: 'context.close' }); },
            };
          },
          async close() { log.push({ op: 'browser.close' }); },
        };
      },
    },
  };
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
  });
}

test('browser-harness: 浏览器或 playwright 缺失时返回 skipped 且不泄漏临时目录', async () => {
  const distDir = await makeFakeDist();
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'nb-empty-deps-'));
  try {
    const noPw = await resolvePlaywright({
      rootDir: emptyDir,
      env: {},
      includeNpx: false,
    });
    assert.equal(noPw, null);

    const noChrome = await resolveChromium({
      env: {},
      cacheDir: path.join(emptyDir, 'missing-cache'),
    });
    assert.equal(noChrome, null);

    const resNoPw = await withBrowserSession(
      {
        distDir,
        rootDir: emptyDir,
        env: {},
        includeNpx: false,
        cacheDir: path.join(emptyDir, 'missing-cache'),
      },
      () => {
        throw new Error('should not execute callback when playwright missing');
      },
    );
    assert.equal(resNoPw.skipped, true);
    assert.match(resNoPw.reason, /playwright/);

    const resNoChrome = await withBrowserSession(
      {
        distDir,
        env: {},
        cacheDir: path.join(emptyDir, 'missing-cache'),
        playwrightModule: makeFakePlaywright(),
      },
      () => {
        throw new Error('should not execute callback when chromium missing');
      },
    );
    assert.equal(resNoChrome.skipped, true);
    assert.match(resNoChrome.reason, /chromium/);
  } finally {
    await rm(distDir, { recursive: true, force: true });
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('browser-harness: 并发会话各自隔离站点、端口与模拟数据/主题,结束后全部回收', async () => {
  const distDir = await makeFakeDist();
  try {
    const [s1, s2] = await Promise.all([
      prepareBrowserSession({
        prefix: 'nb-conc-a-',
        distDir,
        theme: 'nebula',
        mockData: { model: 'alpha' },
        buildMockScript: ({ theme, mockData }) => `window.__MOCK__ = ${JSON.stringify({ theme, mockData })};`,
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
        keepWork: false,
      }),
      prepareBrowserSession({
        prefix: 'nb-conc-b-',
        distDir,
        theme: 'light',
        mockData: { model: 'beta' },
        buildMockScript: ({ theme, mockData }) => `window.__MOCK__ = ${JSON.stringify({ theme, mockData })};`,
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
        keepWork: false,
      }),
    ]);

    try {
      assert.equal(s1.skipped, false);
      assert.equal(s2.skipped, false);
      assert.notEqual(s1.port, s2.port, '并发实例必须分配不同端口');
      assert.notEqual(s1.work, s2.work, '并发实例必须使用隔离临时目录');

      const [r1, r2, idx1] = await Promise.all([
        fetch(`http://127.0.0.1:${s1.port}/mock.js`).then((r) => r.text()),
        fetch(`http://127.0.0.1:${s2.port}/mock.js`).then((r) => r.text()),
        fetch(s1.url).then((r) => r.text()),
      ]);
      assert.match(r1, /"theme":"nebula"/);
      assert.match(r1, /"model":"alpha"/);
      assert.match(r2, /"theme":"light"/);
      assert.match(r2, /"model":"beta"/);
      assert.match(idx1, /<script src="\.\/mock\.js"><\/script>\s*<script src="\.\/nebula-shim\.js"><\/script>/);
    } finally {
      await Promise.all([s1.cleanup(), s2.cleanup()]);
    }

    assert.equal(fs.existsSync(s1.work), false, '会话 1 清理后临时目录应删除');
    assert.equal(fs.existsSync(s2.work), false, '会话 2 清理后临时目录应删除');
    assert.equal(await isPortListening(s1.port), false, '会话 1 HTTP 端口应已释放');
    assert.equal(await isPortListening(s2.port), false, '会话 2 HTTP 端口应已释放');
  } finally {
    await rm(distDir, { recursive: true, force: true });
  }
});

test('browser-harness: 场景断言失败抛错时仍释放浏览器、端口与临时目录', async () => {
  const distDir = await makeFakeDist();
  const log = [];
  let capturedWork = null;
  let capturedPort = null;
  try {
    await assert.rejects(
      withBrowserSession(
        {
          prefix: 'nb-fail-clean-',
          distDir,
          theme: 'light',
          mockScript: '// fail test',
          playwrightModule: makeFakePlaywright(log),
          chromiumPath: '/fake/chrome',
          keepWork: false,
        },
        async ({ work, port, url }) => {
          capturedWork = work;
          capturedPort = port;
          const res = await fetch(url);
          assert.equal(res.status, 200);
          assert.fail('simulated assertion failure');
        },
      ),
      /simulated assertion failure/,
    );

    assert.ok(capturedWork && capturedPort);
    assert.deepEqual(
      log.map((x) => x.op),
      ['launch', 'newContext', 'context.close', 'browser.close'],
      '断言失败后必须按序关闭 context 与 browser',
    );
    assert.equal(fs.existsSync(capturedWork), false, '断言失败后临时目录必须被回收');
    assert.equal(await isPortListening(capturedPort), false, '断言失败后静态服务端口必须已关闭');
  } finally {
    await rm(distDir, { recursive: true, force: true });
  }
});

test('browser-harness: 默认截图保存在独立持久目录且退出后仍保留，同时清理临时站点', async () => {
  const distDir = await makeFakeDist();
  let capturedWork = null;
  let capturedSiteDir = null;
  let capturedShotDir = null;
  let capturedFile = null;
  try {
    const res = await withBrowserSession(
      {
        prefix: 'nb-shot-persist-',
        distDir,
        env: {},
        theme: 'nebula',
        mockScript: '// shot persist',
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
      },
      async ({ work, siteDir, shotDir, snap }) => {
        capturedWork = work;
        capturedSiteDir = siteDir;
        capturedShotDir = shotDir;
        assert.equal(
          shotDir.startsWith(work + path.sep),
          false,
          '默认截图目录必须独立于临时工作目录之外',
        );
        capturedFile = await snap('sample');
        assert.equal(fs.existsSync(capturedFile), true);
      },
    );
    assert.equal(res.skipped, false);
    assert.equal(fs.existsSync(capturedWork), false, '退出后临时工作目录必须被清理');
    assert.equal(fs.existsSync(capturedSiteDir), false, '退出后临时站点目录必须被清理');
    assert.equal(fs.existsSync(capturedShotDir), true, '退出后默认截图目录必须保留');
    assert.equal(fs.existsSync(capturedFile), true, '退出后默认输出 PNG 必须保留');
  } finally {
    if (capturedShotDir) await rm(capturedShotDir, { recursive: true, force: true });
    await rm(distDir, { recursive: true, force: true });
  }
});

test('browser-harness: 兼容 SHOT_DIR 与 KEEP_BROWSER_WORK，且未截图时清理空默认截图目录', async () => {
  const distDir = await makeFakeDist();
  const customShotDir = await mkdtemp(path.join(os.tmpdir(), 'nb-custom-shot-'));
  let keptWork = null;
  let keptShotDir = null;
  let failShotDir = null;
  try {
    // 1) SHOT_DIR 生效：PNG 写入指定目录，临时站点仍被清理
    let shotEnvWork = null;
    let shotEnvFile = null;
    await withBrowserSession(
      {
        prefix: 'nb-shot-env-',
        distDir,
        env: { SHOT_DIR: customShotDir },
        theme: 'light',
        mockScript: '// shot env',
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
      },
      async ({ work, shotDir, snap }) => {
        shotEnvWork = work;
        assert.equal(shotDir, path.resolve(customShotDir));
        shotEnvFile = await snap('env-case');
      },
    );
    assert.equal(fs.existsSync(shotEnvWork), false, 'SHOT_DIR 模式下临时站点目录仍应清理');
    assert.equal(fs.existsSync(shotEnvFile), true, 'SHOT_DIR 下的 PNG 必须保留');

    // 2) KEEP_BROWSER_WORK 生效：同时保留临时站点目录与默认截图目录
    let keptFile = null;
    await withBrowserSession(
      {
        prefix: 'nb-keep-work-',
        distDir,
        env: { KEEP_BROWSER_WORK: '1' },
        theme: 'nebula',
        mockScript: '// keep work',
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
      },
      async ({ work, siteDir, shotDir, snap }) => {
        keptWork = work;
        keptShotDir = shotDir;
        assert.equal(fs.existsSync(siteDir), true);
        keptFile = await snap('kept');
      },
    );
    assert.equal(fs.existsSync(keptWork), true, 'KEEP_BROWSER_WORK 启用时临时工作目录必须保留');
    assert.equal(fs.existsSync(keptFile), true, 'KEEP_BROWSER_WORK 启用时截图必须保留');

    // 3) 截图后断言失败：临时站点被清理，但失败现场 PNG 保留
    let failWork = null;
    let failFile = null;
    await assert.rejects(
      withBrowserSession(
        {
          prefix: 'nb-fail-shot-',
          distDir,
          env: {},
          theme: 'nebula',
          mockScript: '// fail after snap',
          playwrightModule: makeFakePlaywright(),
          chromiumPath: '/fake/chrome',
        },
        async ({ work, shotDir, snap }) => {
          failWork = work;
          failShotDir = shotDir;
          failFile = await snap('before-fail');
          assert.fail('boom after screenshot');
        },
      ),
      /boom after screenshot/,
    );
    assert.equal(fs.existsSync(failWork), false, '断言失败后临时站点目录必须清理');
    assert.equal(fs.existsSync(failFile), true, '断言失败前拍摄的 PNG 必须保留');

    // 4) 默认模式未调用 snap：空默认截图目录随清理回收，不残留空目录
    let emptyShotDir = null;
    await withBrowserSession(
      {
        prefix: 'nb-no-shot-',
        distDir,
        env: {},
        theme: 'nebula',
        mockScript: '// no snap',
        playwrightModule: makeFakePlaywright(),
        chromiumPath: '/fake/chrome',
      },
      async ({ shotDir }) => {
        emptyShotDir = shotDir;
        assert.equal(fs.existsSync(shotDir), true);
      },
    );
    assert.equal(fs.existsSync(emptyShotDir), false, '未输出截图时默认空目录应一并清理');
  } finally {
    await rm(customShotDir, { recursive: true, force: true });
    if (keptWork) await rm(keptWork, { recursive: true, force: true });
    if (keptShotDir) await rm(keptShotDir, { recursive: true, force: true });
    if (failShotDir) await rm(failShotDir, { recursive: true, force: true });
    await rm(distDir, { recursive: true, force: true });
  }
});

test('browser-harness: 浏览器回归脚本的所有截图均走 snap/shotDir，不写入退出即删的 work 目录', async () => {
  const e2eDir = path.dirname(new URL(import.meta.url).pathname);
  const scripts = [
    'reasoning-labels.browser.mjs',
    'settings-help-tips.browser.mjs',
    'terminal-theme.browser.mjs',
  ];
  for (const name of scripts) {
    const src = fs.readFileSync(path.join(e2eDir, name), 'utf8');
    assert.equal(
      /page\.screenshot\s*\([^)]*\bwork\b/.test(src),
      false,
      `${name} 不得把截图写入临时 work 目录（退出即删且忽略 SHOT_DIR）`,
    );
    assert.match(src, /\bsnap\s*\(/, `${name} 应通过 harness 提供的 snap() 写入 shotDir`);
  }
});
