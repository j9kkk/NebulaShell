// 常用命令的动态参数模板 —— {{变量}} / {{变量:默认值}} 的解析、探测与展开。
//
// 纯函数、零 DOM、零副作用:解析结果就是「要问用户什么」,展开结果就是要送进终端的
// 最终命令。填参弹窗、最近值记忆与发送/填入衔接都在 monitor.js,这里只管语法。
//
// 语法契约:
// - {{name}} / {{name:defaultValue}};变量名 [a-zA-Z0-9_中文][a-zA-Z0-9_中文.-]*
//   (不认空格、冒号、花括号;首字符禁止 `.`,天然放过 Go 模板 {{.Name}} / {{.CPUPerc}});
// - 默认值取到「首个 }}」为止,可以含空格与常见符号(路径、`$(...)`、引号等);
// - 同一变量名多次出现只算一个输入项(去重保序),默认值取首个非空的那一个;
// - 不配对的花括号(`{{name` 没有收尾)不视为变量,原样留在命令里 —— 用户写错的语法
//   不应该被静默吞掉,预览里能看见才是可修的。
const VAR_TOKEN = /\{\{([a-zA-Z0-9_\u4e00-\u9fa5][a-zA-Z0-9_\u4e00-\u9fa5.-]*)(?::([\s\S]*?))?\}\}/g;

function normalizeText(cmd) {
  return cmd == null ? '' : String(cmd);
}

/// 解析命令里出现的变量:返回 Array<{ name, defaultValue }>,按首次出现顺序、已去重。
/// defaultValue 为 '' 表示「没有默认值」(必填)。
export function parseSnippetVars(cmd) {
  const out = [];
  const seen = new Map();
  for (const m of normalizeText(cmd).matchAll(VAR_TOKEN)) {
    const name = m[1];
    const defaultValue = m[2] ?? '';
    const hit = seen.get(name);
    if (!hit) {
      const item = { name, defaultValue };
      seen.set(name, item);
      out.push(item);
    } else if (!hit.defaultValue && defaultValue) {
      // 首次出现没带默认值、后续带了:取首个非空默认值(去重保序,但不能因此丢默认值)
      hit.defaultValue = defaultValue;
    }
  }
  return out;
}

/// 命令里是否含变量模板。填参弹窗、行内角标、发送路径都用它做分流。
export function hasSnippetVars(cmd) {
  return parseSnippetVars(cmd).length > 0;
}

function pickValue(values, name) {
  if (!values) return undefined;
  if (typeof values.get === 'function') return values.get(name);
  if (typeof values === 'object' && Object.prototype.hasOwnProperty.call(values, name)) return values[name];
  return undefined;
}

/// 单个值清洗:单行输入之外的东西(粘贴进来的换行)不该出现在一条命令里。
function normalizeValue(raw) {
  return String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/// 展开命令。values 可以是 { name: value } 或 Map。
/// 必填项(既没有值也没有默认值)一律抛错 —— 调用方据此提示用户,绝不静默发一条
/// 带 `{{name}}` 字面量的命令给远程主机。
export function renderSnippetCmd(cmd, values) {
  const vars = parseSnippetVars(cmd);
  if (!vars.length) return normalizeText(cmd);
  const resolved = new Map();
  const missing = [];
  for (const v of vars) {
    const value = normalizeValue(pickValue(values, v.name));
    const picked = value || normalizeValue(v.defaultValue);
    if (picked) resolved.set(v.name, picked);
    else missing.push(v.name);
  }
  if (missing.length) throw new Error(`缺少必填参数：${missing.join('、')}`);
  return normalizeText(cmd).replace(VAR_TOKEN, (_all, name) => resolved.get(name) ?? '');
}

/// 预览用展开:与 renderSnippetCmd 同一条替换路径,但未填的必填项原样留 `{{name}}`
/// 而**不抛错**(预览区要一边打字一边更新,不能因为还差一个参数就黑掉)。
/// 返回 { text, complete }:complete=false 表示还有必填项没填。
export function previewSnippetCmd(cmd, values) {
  const vars = parseSnippetVars(cmd);
  const resolved = new Map();
  let complete = true;
  for (const v of vars) {
    const value = normalizeValue(pickValue(values, v.name));
    const picked = value || normalizeValue(v.defaultValue);
    if (picked) resolved.set(v.name, picked);
    else complete = false;
  }
  const text = normalizeText(cmd).replace(VAR_TOKEN, (all, name) => resolved.get(name) ?? all);
  return { text, complete };
}
