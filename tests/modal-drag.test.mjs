// 模态弹窗拖拽与视口钳制单元测试（Issue #9）。
// Run: node --experimental-vm-modules --test tests/modal-drag.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeDom, FakeEvent, loadModule } from './helpers/vm-module-loader.mjs';

function pointerEvt(type, props = {}) {
  const ev = new FakeEvent(type, { bubbles: true, cancelable: true });
  ev.button = props.button ?? 0;
  ev.isPrimary = props.isPrimary ?? true;
  ev.pointerId = props.pointerId ?? 1;
  ev.clientX = props.clientX ?? 0;
  ev.clientY = props.clientY ?? 0;
  return ev;
}

async function setupEnv({ vw = 1000, vh = 700, tbBottom = 36, deferExit = false, consumeOverlayEsc = false } = {}) {
  const dom = createFakeDom();
  const { document, window } = dom;
  window.innerWidth = vw;
  window.innerHeight = vh;

  const tb = document.createElement('div');
  tb.id = 'titlebar';
  tb._rect = { left: 0, top: 0, width: vw, height: tbBottom, right: vw, bottom: tbBottom };
  document.body.appendChild(tb);

  const tip = document.createElement('div');
  tip.id = 'nb-tooltip';
  document.body.appendChild(tip);

  const app = document.createElement('div');
  app.id = 'app';
  document.body.appendChild(app);

  let ctxClosed = 0;
  let overlaysClosed = 0;
  const pendingExits = [];

  const motionStub = {
    isSurfaceOpen: (el) => !!el && !el.classList.contains('hidden') && !el.classList.contains('is-closing'),
    cancelExitTransition: () => false,
    runExitTransition: (_el, cls, done) => {
      _el?.classList?.add(cls);
      if (deferExit) {
        pendingExits.push(() => {
          _el?.classList?.remove(cls);
          done?.();
        });
      } else {
        _el?.classList?.remove(cls);
        done?.();
      }
    },
  };

  const stubs = {
    'src/modules/core/base.js': {
      $: (sel) => document.querySelector(sel),
      api: async () => ({}),
      toast() {},
    },
    'src/modules/core/state.js': {
      state: { activeTabId: null, activeId: null, activePaneId: null },
    },
    'src/modules/core/ctx-menu.js': {
      closeCtxMenu: () => { ctxClosed += 1; },
    },
    'src/modules/overlay-manager.js': {
      closeAllOverlays: () => { overlaysClosed += 1; },
      handleOverlayEscape: () => consumeOverlayEsc,
    },
    'src/modules/core/motion.js': motionStub,
  };

  const dialogs = await loadModule('src/modules/core/modal-dialogs.js', {
    stubs,
    globals: {
      ...dom.globals,
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
    },
  });
  dialogs.bindModalInteractions();

  const makeModal = ({
    id = 'modal-test',
    cls = 'modal hidden',
    headCls = 'modal-head',
    left = 240,
    top = 150,
    width = 520,
    height = 360,
  } = {}) => {
    const modal = document.createElement('div');
    modal.id = id;
    modal.className = cls;
    const card = document.createElement('div');
    card.className = 'modal-card';
    // 动态 rect：模拟真实浏览器中 getBoundingClientRect() 反映独立 CSS translate 位移
    card.getBoundingClientRect = () => {
      const dx = card._dragDx || 0;
      const dy = card._dragDy || 0;
      const l = left + dx;
      const t = top + dy;
      return { left: l, top: t, width, height, right: l + width, bottom: t + height };
    };
    const head = document.createElement('div');
    head.className = headCls;
    const h3 = document.createElement('h3');
    h3.textContent = 'Test Modal';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.dataset.modalClose = '';
    const sel = document.createElement('select');
    const helpTip = document.createElement('button');
    helpTip.className = 'nb-help-tip';
    head.appendChild(h3);
    head.appendChild(sel);
    head.appendChild(helpTip);
    head.appendChild(closeBtn);
    card.appendChild(head);
    modal.appendChild(card);
    document.body.appendChild(modal);
    return { modal, card, head, h3, closeBtn, sel, helpTip };
  };

  return {
    dom,
    document,
    window,
    tip,
    dialogs,
    makeModal,
    pendingExits,
    getDismissCounts: () => ({ ctxClosed, overlaysClosed }),
  };
}

test('拖拽标题栏按整数像素更新独立 translate，静止态不写 translate，起拖收起浮层', async () => {
  const { document, tip, dialogs, makeModal, getDismissCounts } = await setupEnv();
  const { modal, card, head, h3 } = makeModal({ left: 240, top: 150, width: 520, height: 360 });
  dialogs.openModal(modal);
  assert.equal(card.style.translate, '', '静止态不得写入 translate（保护 ClearType）');

  tip.classList.add('show');
  h3.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  // 未达 3px 阈值：不启动拖拽，不收起浮层
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 301.2, clientY: 171.1 }));
  assert.equal(card.classList.contains('is-dragging'), false);
  assert.equal(card.style.translate, '');

  // 超过阈值后启动拖拽并按整数像素平移
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 350.6, clientY: 200.4 }));
  assert.equal(card.classList.contains('is-dragging'), true);
  assert.equal(document.body.classList.contains('modal-dragging'), true);
  assert.equal(card.style.translate, '51px 30px');
  assert.equal(tip.classList.contains('show'), false, '开始拖拽后应隐藏 #nb-tooltip');
  const counts = getDismissCounts();
  assert.ok(counts.ctxClosed >= 2 && counts.overlaysClosed >= 2, '开始拖拽后应关闭右键菜单与 popover');

  document.dispatchEvent(pointerEvt('pointerup', { clientX: 350.6, clientY: 200.4 }));
  assert.equal(card.classList.contains('is-dragging'), false);
  assert.equal(document.body.classList.contains('modal-dragging'), false);
  assert.equal(card.style.translate, '51px 30px');

  // 双击标题栏非交互区复位到原位并清空 inline translate
  head.dispatchEvent(new FakeEvent('dblclick', { bubbles: true }));
  assert.equal(card.style.translate, '');
  assert.equal(card._dragDx, 0);
  assert.equal(card._dragDy, 0);
});

test('支持 .io-head 导入导出弹窗，排除命令面板(#modal-palette)与标题栏交互控件', async () => {
  const { document, dialogs, makeModal } = await setupEnv();

  // .io-head 可拖拽
  const io = makeModal({ id: 'modal-export', headCls: 'io-head', left: 220, top: 140, width: 560, height: 320 });
  dialogs.openModal(io.modal);
  io.head.dispatchEvent(pointerEvt('pointerdown', { clientX: 250, clientY: 160 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 290, clientY: 185 }));
  document.dispatchEvent(pointerEvt('pointerup', { clientX: 290, clientY: 185 }));
  assert.equal(io.card.style.translate, '40px 25px');

  // 点击关闭按钮 / select / .nb-help-tip 不触发拖拽
  for (const interactive of [io.closeBtn, io.sel, io.helpTip]) {
    interactive.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 160 }));
    document.dispatchEvent(pointerEvt('pointermove', { clientX: 380, clientY: 240 }));
    document.dispatchEvent(pointerEvt('pointerup', { clientX: 380, clientY: 240 }));
    assert.equal(io.card.style.translate, '40px 25px', '交互子元素不得触发拖拽');
  }
  dialogs.closeModal(io.modal);

  // 命令面板排除
  const pal = makeModal({ id: 'modal-palette', cls: 'modal palette-modal hidden', left: 200, top: 90, width: 600, height: 300 });
  dialogs.openModal(pal.modal);
  pal.head.dispatchEvent(pointerEvt('pointerdown', { clientX: 250, clientY: 110 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 320, clientY: 190 }));
  document.dispatchEvent(pointerEvt('pointerup', { clientX: 320, clientY: 190 }));
  assert.equal(pal.card.style.translate, '', '#modal-palette 必须排除拖拽');
});

test('视口钳制：严禁侵入 #titlebar 下沿+4px，超高弹窗由 minY 胜出，window.resize 自动回钳', async () => {
  const { document, window, dialogs, makeModal } = await setupEnv({ vw: 1000, vh: 700, tbBottom: 36 });
  const { modal, card, head } = makeModal({ left: 240, top: 150, width: 520, height: 360 });
  dialogs.openModal(modal);

  // 向左上极远拖出 -> 钳到 minX=8 (dx=-232), minY=36+4=40 (dy=-110)
  head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: -500, clientY: -500 }));
  assert.equal(card.style.translate, '-232px -110px');

  // 向右下极远拖出 -> maxX=1000-520-8=472 (dx=232), maxY=700-360-8=332 (dy=182)
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 2000, clientY: 2000 }));
  document.dispatchEvent(pointerEvt('pointerup', { clientX: 2000, clientY: 2000 }));
  assert.equal(card.style.translate, '232px 182px');

  // 缩小视口触发 resize -> 重新钳制到新视口内
  window.innerWidth = 700;
  window.innerHeight = 500;
  window.dispatchEvent(new FakeEvent('resize'));
  // 新 maxX = 700-520-8 = 172 -> dx = 172-240 = -68; 新 maxY = 500-360-8 = 132 -> dy = 132-150 = -18
  assert.equal(card.style.translate, '-68px -18px');
  dialogs.closeModal(modal);

  // 卡片高于视口时 minY = tbBottom + 4 胜出，标题栏永不被顶栏遮挡
  window.innerWidth = 1000;
  window.innerHeight = 400;
  const tall = makeModal({ id: 'modal-tall', left: 240, top: 60, width: 520, height: 500 });
  dialogs.openModal(tall.modal);
  tall.head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 80 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 300, clientY: 260 }));
  document.dispatchEvent(pointerEvt('pointerup', { clientX: 300, clientY: 260 }));
  // minY = 40, vh - height - 8 = -108 => maxY = Math.max(40, -108) = 40 => dy = 40 - 60 = -20
  assert.equal(tall.card.style.translate, '0px -20px');
});

test('拖拽中按 Esc 中止拖拽，且关闭动画期间保留偏移直到 finalizeVisualClose 才复位', async () => {
  const { document, dialogs, makeModal, pendingExits } = await setupEnv({ deferExit: true });
  const { modal, card, head } = makeModal({ left: 240, top: 150, width: 520, height: 360 });
  dialogs.openModal(modal);

  head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 360, clientY: 210 }));
  assert.equal(card.classList.contains('is-dragging'), true);
  assert.equal(card.style.translate, '60px 40px');

  // 拖拽中按 Escape 关闭弹窗：立即中止拖拽状态，但保留偏移让 card-out 原地退场
  const esc = new FakeEvent('keydown', { bubbles: true, cancelable: true });
  esc.key = 'Escape';
  document.dispatchEvent(esc);
  assert.equal(card.classList.contains('is-dragging'), false, 'closeModal 必须中止在途拖拽');
  assert.equal(document.body.classList.contains('modal-dragging'), false);
  assert.equal(card.style.translate, '60px 40px', '退场动画期间不得立刻闪回中心');

  // 后续 pointermove 不再驱动已中止的拖拽
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 450, clientY: 300 }));
  assert.equal(card.style.translate, '60px 40px');

  // 退场动画完成后 finalizeVisualClose 复位 translate
  assert.equal(pendingExits.length, 1);
  pendingExits.shift()();
  assert.equal(card.style.translate, '');
  assert.equal(card._dragDx, 0);
  assert.equal(card._dragDy, 0);
});

test('拖拽进行中发生 window.resize 会刷新基线与视口边界，下一次 pointermove 绝不越界跳变', async () => {
  const { document, window, dialogs, makeModal } = await setupEnv({ vw: 1000, vh: 700, tbBottom: 36 });
  let baseLeft = 240;
  let baseTop = 150;
  const width = 520;
  const height = 360;
  const { modal, card, head } = makeModal({ left: baseLeft, top: baseTop, width, height });
  card.getBoundingClientRect = () => {
    const dx = card._dragDx || 0;
    const dy = card._dragDy || 0;
    const l = baseLeft + dx;
    const t = baseTop + dy;
    return { left: l, top: t, width, height, right: l + width, bottom: t + height };
  };
  dialogs.openModal(modal);

  // 开始拖拽到靠左边缘 (left=8 -> dx=-232)
  head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 60, clientY: 170 }));
  assert.equal(card.getBoundingClientRect().left, 8);

  // 拖拽未松手期间窗口变窄，flex 居中基线从 240 左移到 90（新视口宽 700）
  window.innerWidth = 700;
  baseLeft = 90;
  window.dispatchEvent(new FakeEvent('resize'));
  // 回钳后 left 应严格落在 [8, 700-520-8=172] 内（= 8，dx = -82）
  assert.equal(card.getBoundingClientRect().left, 8);

  // 继续微移 +10px：必须从缩放后的新基线继续平移到 left=18，绝不能用旧基线跳到负数坐标
  document.dispatchEvent(pointerEvt('pointermove', { clientX: 70, clientY: 175 }));
  const after = card.getBoundingClientRect();
  assert.equal(after.left, 18, 'resize 后下一次 pointermove 必须基于最新基线平滑移动，不得越界跳变');
  assert.ok(after.left >= 8 && after.right <= window.innerWidth - 8);
  document.dispatchEvent(pointerEvt('pointerup', { clientX: 70, clientY: 175 }));
});

test('拖拽中按 Esc 若被子浮层消费或 dismiss 守卫拦截，仍立即中止拖拽并保留当前偏移', async () => {
  // 场景 A：子浮层消费 Esc（handleOverlayEscape 返回 true）
  const envA = await setupEnv({ consumeOverlayEsc: true });
  const a = envA.makeModal({ id: 'modal-esc-overlay', left: 240, top: 150, width: 520, height: 360 });
  envA.dialogs.openModal(a.modal);
  a.head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  envA.document.dispatchEvent(pointerEvt('pointermove', { clientX: 345, clientY: 195 }));
  assert.equal(a.card.classList.contains('is-dragging'), true);
  assert.equal(a.card.style.translate, '45px 25px');

  const escA = new FakeEvent('keydown', { bubbles: true, cancelable: true });
  escA.key = 'Escape';
  envA.document.dispatchEvent(escA);
  assert.equal(a.card.classList.contains('is-dragging'), false, '子浮层消费 Esc 时仍须中止弹窗拖拽');
  assert.equal(envA.document.body.classList.contains('modal-dragging'), false);
  assert.equal(a.modal.classList.contains('hidden'), false, '子浮层消费 Esc 后弹窗保持打开');
  assert.equal(a.card.style.translate, '45px 25px', '保持当前位置不闪回');
  envA.document.dispatchEvent(pointerEvt('pointermove', { clientX: 420, clientY: 260 }));
  assert.equal(a.card.style.translate, '45px 25px', '拖拽已中止，后续 pointermove 不再移动');

  // 场景 B：dismiss 守卫拦截关闭（setModalDismissHandler 返回 false）
  const envB = await setupEnv();
  const b = envB.makeModal({ id: 'modal-esc-veto', left: 240, top: 150, width: 520, height: 360 });
  envB.dialogs.setModalDismissHandler(b.modal, () => false);
  envB.dialogs.openModal(b.modal);
  b.head.dispatchEvent(pointerEvt('pointerdown', { clientX: 300, clientY: 170 }));
  envB.document.dispatchEvent(pointerEvt('pointermove', { clientX: 350, clientY: 205 }));
  assert.equal(b.card.classList.contains('is-dragging'), true);
  assert.equal(b.card.style.translate, '50px 35px');

  const escB = new FakeEvent('keydown', { bubbles: true, cancelable: true });
  escB.key = 'Escape';
  envB.document.dispatchEvent(escB);
  assert.equal(b.card.classList.contains('is-dragging'), false, 'dismiss 守卫拦截关闭时仍须中止弹窗拖拽');
  assert.equal(envB.document.body.classList.contains('modal-dragging'), false);
  assert.equal(b.modal.classList.contains('hidden'), false, 'dismiss 守卫拦截后弹窗保持打开');
  assert.equal(b.card.style.translate, '50px 35px');
  envB.document.dispatchEvent(pointerEvt('pointermove', { clientX: 430, clientY: 280 }));
  assert.equal(b.card.style.translate, '50px 35px');
});
