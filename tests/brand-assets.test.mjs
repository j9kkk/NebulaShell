// 方案 A · 星轨终端(Orbit Terminal)品牌资产全平台一致性守卫。
// 背景:v0.17.0 (#14) 要求 macOS / Windows / Linux 三个平台的桌面图标、
// Windows 磁贴、NSIS 安装包图与应用内品牌入口全部来自同一套方案 A 母版,
// 且不再残留旧星云图标 / 旧 ✦ 字符徽记。本测试只读产物字节,不依赖外部工具:
// 逐个核对 PNG/ICO/ICNS/BMP 的魔数、尺寸、色深与 SVG/HTML/JS 的同源引用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { readAllCss } from './helpers/source-bundle.mjs';
import { readAiSourceSync } from './helpers/ai-source.mjs';

const ROOT = join(import.meta.dirname, '..');
const ICONS = join(ROOT, 'src-tauri/icons');
const read = (rel) => readFileSync(join(ICONS, rel));

/// 从 PNG 的 IHDR 读 (width, height);校验 PNG 魔数。
function pngSize(buf) {
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'PNG 魔数不对');
  assert.equal(buf.subarray(12, 16).toString('latin1'), 'IHDR', 'PNG 缺 IHDR');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test('全平台 PNG 图标尺寸齐全且均为 RGBA 合法 PNG', () => {
  const expect = {
    'icon.png': [512, 512], '32x32.png': [32, 32], '64x64.png': [64, 64],
    '128x128.png': [128, 128], '128x128@2x.png': [256, 256],
    'Square30x30Logo.png': [30, 30], 'Square44x44Logo.png': [44, 44],
    'Square71x71Logo.png': [71, 71], 'Square89x89Logo.png': [89, 89],
    'Square107x107Logo.png': [107, 107], 'Square142x142Logo.png': [142, 142],
    'Square150x150Logo.png': [150, 150], 'Square284x284Logo.png': [284, 284],
    'Square310x310Logo.png': [310, 310], 'StoreLogo.png': [50, 50],
  };
  for (const [name, size] of Object.entries(expect)) {
    const buf = read(name);
    assert.deepEqual(pngSize(buf), size, `${name} 尺寸`);
    // IHDR 颜色类型 6 = RGBA(应用图标/磁贴带透明圆角)
    assert.equal(buf[25], 6, `${name} 应为 RGBA`);
  }
});

test('icon.icns:完整多帧(16/32/64/128/256/512/1024)且每帧 PNG 尺寸正确', () => {
  const buf = read('icon.icns');
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'icns', 'ICNS 魔数不对');
  assert.equal(buf.readUInt32BE(4), buf.length, 'ICNS 总长度字段与文件长度一致');
  const chunks = new Map();
  for (let off = 8; off < buf.length;) {
    const type = buf.subarray(off, off + 4).toString('latin1');
    const len = buf.readUInt32BE(off + 4);
    assert.ok(len >= 8 && off + len <= buf.length, `${type} chunk 越界`);
    const data = buf.subarray(off + 8, off + len);
    chunks.set(type, pngSize(data));
    off += len;
  }
  const expect = {
    icp4: [16, 16], icp5: [32, 32], icp6: [64, 64], ic07: [128, 128],
    ic08: [256, 256], ic09: [512, 512], ic10: [1024, 1024],
    ic11: [32, 32], ic12: [64, 64], ic13: [256, 256], ic14: [512, 512],
  };
  for (const [type, size] of Object.entries(expect)) {
    assert.deepEqual(chunks.get(type), size, `ICNS ${type} 帧尺寸`);
  }
});

/// 解码 8-bit RGBA 非隔行 PNG(仅够本测试读 alpha),返回 {w,h,alpha:Uint8Array}。
function decodePngAlpha(buf) {
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  assert.equal(buf[24], 8, 'PNG bit depth=8');
  assert.equal(buf[25], 6, 'PNG color type=6 RGBA');
  assert.equal(buf[28], 0, 'PNG 非隔行');
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = w * bpp;
  const px = new Uint8Array(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      const v = ft === 0 ? src[x] : ft === 1 ? src[x] + a : ft === 2 ? src[x] + b
        : ft === 3 ? src[x] + ((a + b) >> 1) : src[x] + paeth(a, b, c);
      px[y * stride + x] = v & 0xff;
    }
  }
  const alpha = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = px[i * 4 + 3];
  return { w, h, alpha };
}

test('icon.icns 全 11 帧保留 macOS Big Sur 824/1024 透明安全边距(非满铺)', () => {
  const buf = read('icon.icns');
  const frames = new Map();
  for (let off = 8; off < buf.length;) {
    const type = buf.subarray(off, off + 4).toString('latin1');
    const len = buf.readUInt32BE(off + 4);
    frames.set(type, buf.subarray(off + 8, off + len));
    off += len;
  }
  for (const [type, data] of frames) {
    const { w, h, alpha } = decodePngAlpha(data);
    // 角点必须透明(满铺 Windows 母版四角 alpha=255)
    assert.ok(alpha[0] < 32 && alpha[w - 1] < 32 && alpha[(h - 1) * w] < 32,
      `ICNS ${type} 角点不透明,疑为满铺 Windows 母版`);
    // a>128 不透明包围盒占比应落在 Big Sur 安全边距区间(16px 帧量化后下限 0.72)
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (alpha[y * w + x] > 128) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    const rw = (x1 - x0 + 1) / w, rh = (y1 - y0 + 1) / h;
    assert.ok(rw >= 0.72 && rw <= 0.88 && rh >= 0.72 && rh <= 0.88,
      `ICNS ${type} 内容占比 ${rw.toFixed(3)}×${rh.toFixed(3)} 不在 824/1024 安全边距区间`);
  }
  // 同尺寸帧必须同源(ic11=icp5, ic12=icp6, ic13=ic08, ic14=ic09)
  for (const [a, b] of [['icp5', 'ic11'], ['icp6', 'ic12'], ['ic08', 'ic13'], ['ic09', 'ic14']]) {
    assert.deepEqual(frames.get(a), frames.get(b), `ICNS ${a}/${b} 同尺寸帧应完全一致`);
  }
});

test('icon.ico / installer-icon.ico:多帧 32 位且尺寸表完整', () => {
  const frames = (buf) => {
    assert.equal(buf.readUInt16LE(0), 0, 'ICO reserved');
    assert.equal(buf.readUInt16LE(2), 1, 'ICO type=1(icon)');
    const n = buf.readUInt16LE(4);
    return Array.from({ length: n }, (_, i) => {
      const o = 6 + i * 16;
      const w = buf[o] || 256, h = buf[o + 1] || 256, bpp = buf.readUInt16LE(o + 6);
      const size = buf.readUInt32LE(o + 8), ofs = buf.readUInt32LE(o + 12);
      const data = buf.subarray(ofs, ofs + size);
      if (data.subarray(0, 8).toString('latin1').startsWith('\x89PNG')) {
        assert.deepEqual(pngSize(data), [w, h], `ICO ${w}px 帧 PNG 尺寸一致`);
      }
      return { w, h, bpp };
    });
  };
  const app = frames(read('icon.ico'));
  assert.deepEqual(app.map((f) => f.w).sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);
  assert.ok(app.every((f) => f.w === f.h && f.bpp === 32), 'app ICO 全部方形 32 位');
  const inst = frames(read('installer/installer-icon.ico'));
  assert.deepEqual(inst.map((f) => f.w).sort((a, b) => a - b), [16, 24, 32, 48, 64, 256]);
  assert.ok(inst.every((f) => f.w === f.h && f.bpp === 32), 'installer ICO 全部方形 32 位');
});

test('NSIS 安装包图:164×314 / 150×57 的 24 位无压缩 BMP 与 PNG 图尺寸正确', () => {
  for (const [name, w, h] of [['installer/sidebar.bmp', 164, 314], ['installer/header.bmp', 150, 57]]) {
    const buf = read(name);
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'BM', `${name} BMP 魔数`);
    assert.deepEqual([buf.readInt32LE(18), Math.abs(buf.readInt32LE(22))], [w, h], `${name} 尺寸`);
    assert.equal(buf.readUInt16LE(28), 24, `${name} 24-bit RGB`);
    assert.equal(buf.readUInt32LE(30), 0, `${name} 无压缩`);
  }
  assert.deepEqual(pngSize(read('installer/sidebar.png')), [164, 314]);
  assert.deepEqual(pngSize(read('installer/header.png')), [150, 57]);
});

test('icon.svg / icon-windows.svg 为方案 A 星轨终端新矢量,无旧星云设计残留', () => {
  const oldMarkers = ['nebulaBlue', 'nebulaViolet', 'nebulaCyan', '#b47cf0', '#4dd0e1', '#121b30', 'M300 402'];
  for (const [name, prompt] of [['icon.svg', 'M309 357'], ['icon-windows.svg', 'M271 320.5']]) {
    const svg = read(name).toString('utf8');
    assert.match(svg, /viewBox="0 0 1024 1024"/, `${name} viewBox`);
    for (const marker of oldMarkers) assert.ok(!svg.includes(marker), `${name} 不应残留旧星云标记 ${marker}`);
    // 方案 A:星轨三层(宽晕/带体/亮芯) + 四角光晕 + 白色 >_ 提示符
    assert.match(svg, /id="sABlurWide"/, `${name} 缺星轨宽晕层`);
    assert.match(svg, /url\(#sAOrb0\)/, `${name} 缺星轨分段渐变`);
    assert.ok(svg.includes(prompt), `${name} 缺白色 >_ 提示符路径`);
    assert.match(svg, /stroke="#FFFFFF"/, `${name} 提示符应为纯白`);
    // 圆角方砖:连续曲率超椭圆路径(非 rx 矩形)
    assert.match(svg, /^<svg[\s\S]*<path d="M[\d.]+ [\d.]+C/, `${name} 圆角方砖应为超椭圆路径`);
  }
  // macOS 824/1024 内缩小图不得被替换成 Windows 满铺母版
  const mac = read('icon.svg').toString('utf8');
  const win = read('icon-windows.svg').toString('utf8');
  assert.notEqual(mac, win, 'macOS 与 Windows/Linux 矢量源应各自保留对应网格');
});

test('ai-avatar.svg 为 48 网格 AI 对话精调头像', () => {
  const svg = read('ai-avatar.svg').toString('utf8');
  assert.match(svg, /viewBox="0 0 48 48"/);
  assert.match(svg, /id="aAvBg"/);
  assert.match(svg, /id="aAvArc"/);
  assert.match(svg, /M 13\.5 16\.5 L 22\.5 24 L 13\.5 31\.5/);
});

test('应用内品牌入口同源:标题栏/欢迎页/关于页为 icon-windows.svg,AI 头像为 ai-avatar.svg,旧 ✦ 已清零', () => {
  const html = readFileSync(join(ROOT, 'src/index.html'), 'utf8');
  const menubar = readFileSync(join(ROOT, 'src/modules/menubar.js'), 'utf8');
  const ai = readAiSourceSync(ROOT);
  const build = readFileSync(join(ROOT, 'build.mjs'), 'utf8');
  // 四处界面入口:mac 顶栏 / Windows 主菜单钮 / 欢迎页 / 关于页
  assert.match(html, /class="logo tb-mac"[^>]*><img class="logo-mark" src="\.\/icon-windows\.svg"[^>]*draggable="false"/);
  assert.match(html, /class="launch-emblem"[^>]*><img src="\.\/icon-windows\.svg"/);
  assert.match(html, /class="about-logo"[^>]*><img src="\.\/icon-windows\.svg"/);
  assert.match(menubar, /mark\.setAttribute\('src', '\.\/icon-windows\.svg'\)/);
  assert.match(menubar, /mark\.setAttribute\('draggable', 'false'\)/);
  // macOS 标题栏位于 data-tauri-drag-region="deep" 内:.logo-mark 必须 pointer-events:none,防止按住图标触发原生拖图
  const css = readAllCss(join(ROOT, 'src/style.css'));
  assert.match(css, /\.logo-mark \{[^}]*pointer-events: none;/);
  assert.match(ai, /<img src="\.\/ai-avatar\.svg" alt="" width="24" height="24">/);
  assert.ok(!html.includes('✦') && !menubar.includes('✦'), '旧字符徽记 ✦ 必须清零');
  // build.mjs 把三份 SVG 从 src-tauri/icons 复制进 dist(单一来源,勿在 JS 里复制路径)
  assert.match(build, /\['icon\.svg', 'icon-windows\.svg', 'ai-avatar\.svg'\]/);
});

test('ICONS.sparkles 已替换为方案 A Orbit Spark(开放星轨 + 四芒星核 + 脉冲卫星点)', async () => {
  const { icon } = await import('../src/shared/icons.js');
  const svg = icon('sparkles', { size: 16 });
  assert.ok(svg.includes('<path d="M19.5 14A8.2 8.2 0 1 1 10 4.5"/>'), '缺开放星轨弧(未合成闭环)');
  assert.ok(svg.includes('<path d="m11 7.8 1.15 3.65 3.65 1.15-3.65 1.15L11 17.4l-1.15-3.65L6.2 12.6l3.65-1.15z"/>'), '缺四芒星核');
  assert.ok(svg.includes('<circle cx="18.6" cy="5.4" r="1.25" fill="currentColor" stroke="none"/>'), '缺离子青绿卫星点');
  assert.ok(!svg.includes('m12 3 1.9 5.8'), '旧 Lucide sparkles 路径仍残留');
});
