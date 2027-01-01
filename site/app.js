// NebulaShell 官网交互引擎：
// - 按需唤醒 / 静止自动休眠的双轴视差（Scroll + Fine-Pointer Mouse 解耦，0 空转 rAF）；
// - 桌面空闲流式挂载宣传片背景视频 + 视口外自动暂停 + 有声影院 <dialog> 弹窗；
// - 智能 OS/Arch 分体下载器（字面量直链严格兼容 scripts/bump-version.mjs）。
(function () {
  'use strict';

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const hasFinePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  // ── 1. 智能平台下载器（字面量直链供 scripts/bump-version.mjs 自动同步） ──
  const RELEASE_LINKS = {
    'mac-arm64': {
      label: '下载 macOS Apple Silicon · 7.2 MB',
      href: 'https://github.com/j9kkk/NebulaShell/releases/download/v0.21.13/NebulaShell_0.21.13_aarch64.dmg',
    },
    'mac-x64': {
      label: '下载 macOS Intel · 8.0 MB',
      href: 'https://github.com/j9kkk/NebulaShell/releases/download/v0.21.13/NebulaShell_0.21.13_x64.dmg',
    },
    'win-exe': {
      label: '下载 Windows 64位 · 6.0 MB',
      href: 'https://github.com/j9kkk/NebulaShell/releases/download/v0.21.13/NebulaShell_0.21.13_x64-setup.exe',
    },
    'linux-appimage': {
      label: '下载 Linux AppImage · 82.4 MB',
      href: 'https://github.com/j9kkk/NebulaShell/releases/download/v0.21.13/NebulaShell_0.21.13_amd64.AppImage',
    },
    'linux-deb': {
      label: '下载 Linux .deb · 8.3 MB',
      href: 'https://github.com/j9kkk/NebulaShell/releases/download/v0.21.13/NebulaShell_0.21.13_amd64.deb',
    },
  };

  function detectClientTarget() {
    const ua = navigator.userAgent || '';
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    const low = `${ua} ${plat}`.toLowerCase();
    if (low.includes('win')) return { os: 'win', arch: 'exe', key: 'win-exe' };
    if (low.includes('mac')) {
      const isIntel = low.includes('intel') && !low.includes('arm');
      return isIntel
        ? { os: 'mac', arch: 'x64', key: 'mac-x64' }
        : { os: 'mac', arch: 'arm64', key: 'mac-arm64' };
    }
    if (low.includes('linux')) return { os: 'linux', arch: 'appimage', key: 'linux-appimage' };
    return { os: 'mac', arch: 'arm64', key: 'mac-arm64' };
  }

  const splitGroup = document.getElementById('dl-split-group');
  const dlBtn = document.getElementById('hero-dl-btn');
  const dlLabel = document.getElementById('hero-dl-label');
  const dlToggle = document.getElementById('hero-dl-toggle');
  const detected = detectClientTarget();

  if (dlBtn && dlLabel && RELEASE_LINKS[detected.key]) {
    dlBtn.href = RELEASE_LINKS[detected.key].href;
    dlLabel.textContent = RELEASE_LINKS[detected.key].label;
  }

  document.querySelectorAll('.dl-menu-item').forEach((item) => {
    if (item.dataset.os === detected.os && item.dataset.arch === detected.arch) {
      item.classList.add('is-rec');
    }
  });

  function setDropdownOpen(open) {
    if (!splitGroup || !dlToggle) return;
    splitGroup.classList.toggle('open', open);
    dlToggle.setAttribute('aria-expanded', String(open));
  }

  if (dlToggle && splitGroup) {
    dlToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      setDropdownOpen(!splitGroup.classList.contains('open'));
    });
    document.addEventListener('click', (e) => {
      if (splitGroup.classList.contains('open') && !splitGroup.contains(e.target)) {
        setDropdownOpen(false);
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && splitGroup.classList.contains('open')) {
        setDropdownOpen(false);
        dlToggle.focus();
      }
    });
  }

  // ── 2. 一键复制命令 + 轻提示 ───────────────────────────────────────────────
  const toastEl = document.getElementById('site-toast');
  let toastTimer = 0;

  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = btn.getAttribute('data-copy') || '';
      if (!text) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          () => showToast('已复制修复命令到剪贴板'),
          () => showToast('复制失败，请手动选中命令复制')
        );
      } else {
        showToast('请手动复制命令');
      }
    });
  });

  // ── 3. AI 权限档位与步骤折叠试玩 ───────────────────────────────────────────
  const MODE_DESCS = {
    manual: '<strong>手动逐条确认</strong>：每条下发命令先弹确认卡，安全底线始终在你手里。',
    auto: '<strong>自动巡检执行</strong>：只读查询自动运行，修改/高危命令自动拦截确认并展示 Diff。',
    full: '<strong>完全托管交付</strong>：端到端自主排查与修复，仍保留 SHA256 校验与 .bak 回滚留痕。',
  };
  const modeDescEl = document.getElementById('mode-desc-text');
  const modeChips = document.querySelectorAll('.mode-chip');
  modeChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      modeChips.forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const html = MODE_DESCS[chip.dataset.mode];
      if (modeDescEl && html) modeDescEl.innerHTML = html;
    });
  });

  const foldBtn = document.getElementById('mock-fold-toggle');
  const foldBadge = document.getElementById('mock-fold-badge');
  if (foldBtn) {
    foldBtn.addEventListener('click', () => {
      const open = foldBtn.classList.toggle('open');
      foldBtn.setAttribute('aria-expanded', String(open));
      if (foldBadge) foldBadge.textContent = open ? '收起记录' : '展开记录';
    });
  }

  // ── 4. 宣传片背景空闲流式挂载 + 视口暂停 + 有声影院弹窗 ───────────────────
  const bgVideo = document.getElementById('hero-bg-video');
  const heroStage = document.getElementById('hero-video-stage');
  const cinemaDialog = document.getElementById('cinema-dialog');
  const cinemaVideo = document.getElementById('cinema-video');
  const openCinemaBtns = [
    document.getElementById('btn-open-cinema'),
    document.getElementById('hud-open-cinema'),
  ].filter(Boolean);
  const closeCinemaBtn = document.getElementById('cinema-close');

  let bgMounted = false;
  let heroVisible = true;
  let lastCinemaTrigger = null;

  function canStreamAmbientVideo() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const saveData = Boolean(conn && conn.saveData);
    return !reducedMotion && !saveData && window.innerWidth >= 900;
  }

  function mountAmbientVideo() {
    if (!bgVideo || bgMounted || !canStreamAmbientVideo()) return;
    bgMounted = true;
    bgVideo.src = 'assets/promo-web.mp4';
    bgVideo.addEventListener('canplay', () => {
      bgVideo.classList.add('is-ready');
      if (heroVisible && (!cinemaDialog || !cinemaDialog.open)) {
        const p = bgVideo.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => bgVideo.classList.remove('is-ready'));
        }
      }
    }, { once: true });
    bgVideo.load();
  }

  if (bgVideo && heroStage && canStreamAmbientVideo()) {
    const scheduleMount = () => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(mountAmbientVideo, { timeout: 1500 });
      } else {
        setTimeout(mountAmbientVideo, 600);
      }
    };
    if (document.readyState === 'complete') scheduleMount();
    else window.addEventListener('load', scheduleMount, { once: true });

    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        heroVisible = entries[0] ? entries[0].isIntersecting : false;
        if (!bgMounted) return;
        if (heroVisible && (!cinemaDialog || !cinemaDialog.open)) {
          const p = bgVideo.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } else {
          bgVideo.pause();
        }
      }, { threshold: 0.08 });
      io.observe(heroStage);
    }
  }

  function openCinema(trigger) {
    if (!cinemaDialog || !cinemaVideo) return;
    lastCinemaTrigger = trigger || document.activeElement;
    if (bgVideo) bgVideo.pause();
    if (!cinemaVideo.getAttribute('src')) {
      cinemaVideo.src = 'assets/promo-web.mp4';
    }
    cinemaVideo.muted = false;
    if (typeof cinemaDialog.showModal === 'function') cinemaDialog.showModal();
    else cinemaDialog.setAttribute('open', '');
    const p = cinemaVideo.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }

  function closeCinema() {
    if (!cinemaDialog || !cinemaVideo) return;
    cinemaVideo.pause();
    cinemaVideo.muted = true;
    if (typeof cinemaDialog.close === 'function' && cinemaDialog.open) cinemaDialog.close();
    else cinemaDialog.removeAttribute('open');
    if (bgVideo && bgMounted && heroVisible && !reducedMotion) {
      const p = bgVideo.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    const focusTarget = lastCinemaTrigger && !lastCinemaTrigger.closest?.('[aria-hidden="true"]')
      ? lastCinemaTrigger
      : document.getElementById('btn-open-cinema');
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
    }
  }

  openCinemaBtns.forEach((b) => b.addEventListener('click', () => openCinema(b)));
  if (closeCinemaBtn) closeCinemaBtn.addEventListener('click', closeCinema);
  if (cinemaDialog) {
    cinemaDialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      closeCinema();
    });
    cinemaDialog.addEventListener('click', (e) => {
      if (e.target === cinemaDialog) closeCinema();
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (bgVideo) bgVideo.pause();
      if (cinemaVideo && !cinemaVideo.paused) cinemaVideo.pause();
    }
  });

  // ── 5. 双轴按需休眠视差引擎（Scroll + Fine-Pointer Mouse 完全解耦） ───────
  const spineShell = document.getElementById('telemetry-spine');
  const spineFill = document.getElementById('spine-fill');
  const scrollNodes = [...document.querySelectorAll('[data-parallax-scroll]')];
  const mouseNodes = [...document.querySelectorAll('[data-parallax-mouse]')];

  if (!reducedMotion && (scrollNodes.length || mouseNodes.length || spineFill)) {
    const visibleScrollSet = new Set();
    let scrollMeta = new Map();
    let rafId = 0;
    let scrollDirty = true;
    let pointerActive = false;
    let targetX = 0;
    let targetY = 0;
    let curX = 0;
    let curY = 0;

    function measureLayout() {
      const sy = window.scrollY || 0;
      const next = new Map();
      scrollNodes.forEach((el) => {
        const rect = el.getBoundingClientRect();
        next.set(el, {
          top: rect.top + sy,
          height: rect.height || 1,
          depth: parseFloat(el.dataset.depth || '0.12'),
        });
      });
      if (spineShell) {
        const r = spineShell.getBoundingClientRect();
        next.set(spineShell, { top: r.top + sy, height: r.height || 1 });
      }
      scrollMeta = next;
      scrollDirty = true;
      wake();
    }

    if ('IntersectionObserver' in window) {
      const sio = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) visibleScrollSet.add(entry.target);
          else visibleScrollSet.delete(entry.target);
        });
        scrollDirty = true;
        wake();
      }, { rootMargin: '160px 0px' });
      scrollNodes.forEach((el) => sio.observe(el));
    } else {
      scrollNodes.forEach((el) => visibleScrollSet.add(el));
    }

    function applyScrollParallax() {
      const sy = window.scrollY || 0;
      const vh = window.innerHeight || 900;
      const mid = sy + vh * 0.5;

      visibleScrollSet.forEach((el) => {
        const m = scrollMeta.get(el);
        if (!m) return;
        const center = m.top + m.height * 0.5;
        const progress = Math.max(-1, Math.min(1, (center - mid) / vh));
        const dy = Math.max(-45, Math.min(45, Math.round(progress * m.depth * 180 * 10) / 10));
        el.style.transform = `translate3d(0, ${dy}px, 0)`;
      });

      if (spineShell && spineFill) {
        const sm = scrollMeta.get(spineShell);
        if (sm) {
          const prog = Math.max(0, Math.min(1, (sy + vh * 0.55 - sm.top) / sm.height));
          spineFill.style.transform = `scaleY(${prog.toFixed(4)})`;
        }
      }
    }

    function applyMouseParallax() {
      if (!hasFinePointer || !mouseNodes.length) return false;
      curX += (targetX - curX) * 0.12;
      curY += (targetY - curY) * 0.12;
      const moving = Math.abs(targetX - curX) > 0.002 || Math.abs(targetY - curY) > 0.002;
      if (!moving) {
        curX = targetX;
        curY = targetY;
      }
      mouseNodes.forEach((el) => {
        const shift = parseFloat(el.dataset.shift || '0');
        const tilt = parseFloat(el.dataset.tilt || '0');
        const dx = Math.round(curX * shift * 10) / 10;
        const dy = Math.round(curY * shift * 10) / 10;
        if (tilt > 0) {
          const ry = (curX * tilt).toFixed(2);
          const rx = (-curY * tilt).toFixed(2);
          el.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotateY(${ry}deg) rotateX(${rx}deg)`;
        } else {
          el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        }
      });
      return moving;
    }

    function tick() {
      rafId = 0;
      if (scrollDirty) {
        scrollDirty = false;
        applyScrollParallax();
      }
      const keepGoing = pointerActive && applyMouseParallax();
      if (keepGoing || scrollDirty) {
        rafId = requestAnimationFrame(tick);
      } else {
        pointerActive = false;
      }
    }

    function wake() {
      if (!rafId) rafId = requestAnimationFrame(tick);
    }

    window.addEventListener('scroll', () => {
      scrollDirty = true;
      wake();
    }, { passive: true });

    window.addEventListener('resize', measureLayout, { passive: true });

    if (hasFinePointer) {
      window.addEventListener('pointermove', (e) => {
        const w = window.innerWidth || 1;
        const h = window.innerHeight || 1;
        targetX = Math.max(-1, Math.min(1, (e.clientX / w - 0.5) * 2));
        targetY = Math.max(-1, Math.min(1, (e.clientY / h - 0.5) * 2));
        pointerActive = true;
        wake();
      }, { passive: true });

      document.addEventListener('pointerleave', () => {
        targetX = 0;
        targetY = 0;
        pointerActive = true;
        wake();
      });
    }

    measureLayout();
  }
})();
