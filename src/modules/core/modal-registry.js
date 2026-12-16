// 弹窗栈只读查询（独立成模块以避免 ctx-menu 与 modal-dialogs 成环）。
export function topModal() {
  return [...document.querySelectorAll('.modal:not(.hidden), dialog[open]')]
    .sort((a, b) => (Number(a.dataset.modalOrder) || 0) - (Number(b.dataset.modalOrder) || 0)).at(-1) || null;
}

export function hasOpenModal() { return !!topModal(); }
