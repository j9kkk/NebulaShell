/// 输入法组合态（IME Composition）按键判定。
/// 兼容 WebKitGTK（Linux Tauri）在上屏瞬间 `isComposing === false` 但 `keyCode === 229` 的行为。
export function isImeKeydown(event) {
  return !!event && (!!event.isComposing || event.keyCode === 229 || event.which === 229);
}
