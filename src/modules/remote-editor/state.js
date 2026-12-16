// 编辑器会话状态(一次只开一个弹窗,关闭即清空)。
export const MODAL_ID = '#modal-remote-editor';
export const CONFLICT_ID = '#modal-re-conflict';

/// 语法校验的文本上限:再大就不实时校验了(整篇 parse 会卡住输入),只留高亮。
export const MAX_CHECK_CHARS = 512 * 1024;

/// 编辑器会话状态:一次只开一个弹窗,状态挂在模块级(关闭即清空)。
export const ed = {
  sessionId: '',
  path: '',
  baseline: '',
  baselineEol: 'lf', // 加载时的换行风格:切 LF/CRLF 同样算未保存改动
  sha256: '',
  eol: 'lf',
  lang: 'plaintext',
  mode: 0,
  size: 0,
  mtime: 0,
  dirty: false,
  saving: false,
  loading: false,
  // offset = 当前命中的字符偏移(index 只给 x/N 计数用);seq = 加载代次,
  // 用来丢弃「关窗/换文件之后才回来」的迟到响应
  find: { query: '', hits: [], index: -1, offset: -1, anchor: 0, rev: 0 },
  diagnostics: [],
  seq: 0,
  lines: 0,
};

/* ---------------- 纯函数(单测覆盖) ---------------- */

/// 后端错误串是 `<CODE>: <中文>`;前端按码分流到「改用系统程序打开」。

export function isDirty(content, eol = ed.eol) {
  return content !== ed.baseline || (eol === 'crlf' ? 'crlf' : 'lf') !== ed.baselineEol;
}

/// Tab / Shift+Tab 的缩进语义(单测锁定的纯算法):多行选区整体缩进或反缩进,
/// 单光标插入两个空格。CM6 侧 Tab 键由 indentWithTab 走同一份语义(缩进单位 2 空格)。
