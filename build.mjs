// 前端构建:esbuild 打包渲染层 → dist/(由 Tauri 的 frontendDist 引用)
// 平台样式在构建期烙进产物:Tauri 不支持跨平台打包,build 永远发生在目标
// 平台上(process.platform 即目标平台),故 index.html 预置两套 class
// (platform-darwin / platform-nonmacos),构建时删掉不适用的那套 ——
// 不依赖运行时 UA/平台探测,也不会因字符串差异失效。
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '.');

/// 构造真实前端应用 esbuild 打包配置（供 build.mjs 与 scripts/check-arch-guards.mjs 共用）。
/// 使用 ESM 代码分割（`format: 'esm', splitting: true`），将远程编辑器 14 种 CodeMirror 语言包拆分为按需 chunk；
/// 当 includeE2EProbes=false（即 NEBULA_INCLUDE_E2E_PROBES=0 发布构建）时开启完整压缩（minify），
/// 彻底消除 `if (false)` / `false && ...` 死分支并确保主入口与所有分包中 E2E 与终端探针标识零残留。
export function createAppEsbuildConfig({
  rootDir = root,
  includeE2EProbes = true,
  outfile = null,
  outdir = outfile ? path.dirname(outfile) : path.join(rootDir, 'dist'),
  write = true,
  metafile = false,
  logLevel = 'warning',
} = {}) {
  const outExt = outfile ? path.extname(outfile) : '';
  const common = {
    bundle: true,
    write,
    metafile,
    format: 'esm',
    target: 'chrome120',
    absWorkingDir: rootDir,
    minify: !includeE2EProbes,
    define: {
      'globalThis.__NB_BUILD_E2E_PROBES__': JSON.stringify(includeE2EProbes),
    },
    logLevel,
  };
  // esbuild 不允许 `outExtension: { '.js': '' }` 与 `splitting: true` 组合；
  // 当调用方显式传入无扩展名 `outfile` 时退回单文件 ESM 输出以精确保留目标路径。
  if (outfile && !outExt) {
    return {
      ...common,
      entryPoints: [path.join(rootDir, 'src/app.js')],
      outfile,
    };
  }
  const entryName = outfile ? (path.basename(outfile, outExt) || 'app') : 'app';
  return {
    ...common,
    entryPoints: { [entryName]: path.join(rootDir, 'src/app.js') },
    splitting: true,
    outdir,
    entryNames: '[name]',
    chunkNames: 'chunk-[name]-[hash]',
    ...(outExt && outExt !== '.js' ? { outExtension: { '.js': outExt } } : {}),
  };
}

async function runWebBuild() {
  const dist = path.join(root, 'dist');
  // HTML/CSS 分支 class:macOS 构建留 darwin,Windows/Linux 留 nonmacos。
  // NEBULA_UI_PLATFORM=darwin|nonmacos 可覆盖:在 macOS 上构建 Windows/Linux 外观,
  // 供假后端截图与几何审计使用。正式打包不要设置。
  const uiPlatform = process.env.NEBULA_UI_PLATFORM || (process.platform === 'darwin' ? 'darwin' : 'nonmacos');
  if (!['darwin', 'nonmacos'].includes(uiPlatform)) {
    throw new Error(`NEBULA_UI_PLATFORM 只能是 darwin 或 nonmacos,收到 ${uiPlatform}`);
  }
  const keep = `platform-${uiPlatform}`;
  // 测试探针构建开关:默认包含(确保 npm run build:web 兼容 test:web / ui:check / browser 回归);
  // 发布包可设 NEBULA_INCLUDE_E2E_PROBES=0 在构建期剔除 E2E 探针代码。
  const includeE2EProbes = process.env.NEBULA_INCLUDE_E2E_PROBES !== '0';

  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  await build(createAppEsbuildConfig({
    rootDir: root,
    includeE2EProbes,
    outdir: dist,
    write: true,
    metafile: false,
    logLevel: 'warning',
  }));

  // index.html:body class 只保留本平台的那个
  const placeholder = '<body class="platform-darwin platform-nonmacos">';
  const source = await readFile(path.join(root, 'src/index.html'), 'utf8');
  if (!source.includes(placeholder)) throw new Error('index.html 的 body 平台 class 占位已变,build.mjs 需同步');
  await writeFile(path.join(dist, 'index.html'), source.replace(placeholder, `<body class="${keep}">`));

  // CSS:esbuild 处理 app.js 的 `import '@xterm/xterm/css/xterm.css'` 与
  // `import './style.css'`,合并输出到 dist/app.css。绝不能在这里再 cp
  // src/style.css 覆盖它 —— 那会把 xterm.css 剪掉(现象:终端 textarea/测宽
  // 元素失去 absolute 定位,把 .xterm-rows 往下顶约 40px,整屏内容压边错乱)。
  await cp(path.join(root, 'src/nebula-shim.js'), path.join(dist, 'nebula-shim.js'));
  // 品牌图标与 AI 头像(单一来源:src-tauri/icons/*.svg,勿在 JS/HTML 里复制路径数据)
  // - icon.svg         macOS 824/1024 网格矢量源(桌面应用图标母版)
  // - icon-windows.svg 满铺圆角矢量源:应用内标题栏/欢迎页/关于页品牌标与 Windows/Linux 图标同源
  // - ai-avatar.svg    AI 对话 24×24 精调头像(粗描边版,48 网格)
  for (const name of ['icon.svg', 'icon-windows.svg', 'ai-avatar.svg']) {
    await cp(path.join(root, 'src-tauri/icons', name), path.join(dist, name));
  }
  // 新建主机协议选择卡彩色高清徽标(SSH / RDP / macOS VNC)
  for (const name of ['proto-ssh.svg', 'proto-rdp.svg', 'proto-vnc.svg']) {
    await cp(path.join(root, 'src-tauri/icons', name), path.join(dist, name));
  }

  console.log(`[build] frontend -> dist/ (platform: ${uiPlatform}, e2eProbes: ${includeE2EProbes ? 'on' : 'off'})`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runWebBuild();
}
