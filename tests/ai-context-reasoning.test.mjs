import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inferModelDefaults,
  normModel,
  modelKindOf,
  estimateMessageTokens,
  formatCompactNumber,
  formatTokenCount,
  builtinReasoningLabel,
  calculateThreadContextTokens,
  commitReasoningLabels,
  ensureLevelMapping,
  ensureLevelsMapping,
  modelReasoningLabel,
  normalizeReasoningLabels,
  trimMessagesForContext,
  resolveReasoningParams,
  reasoningLevelLabel,
} from '../src/shared/ai-context-reasoning.js';

test('inferModelDefaults generates appropriate defaults for reasoning and general models', () => {
  const o1 = inferModelDefaults('o1-mini', null, false);
  assert.equal(o1.contextWindow, 200000);
  assert.equal(o1.maxOutput, 100000);
  assert.deepEqual(o1.reasoning.levels, ['disabled', 'low', 'medium', 'high']);
  assert.equal(o1.reasoning.default, 'medium');
  assert.deepEqual(o1.reasoning.mapping.high, { reasoning_effort: 'high' });

  const r1 = inferModelDefaults('deepseek-r1-distill', null, false);
  assert.equal(r1.contextWindow, 64000);
  assert.deepEqual(r1.reasoning.levels, ['disabled', 'high']);
  assert.equal(r1.reasoning.default, 'high');

  const claude = inferModelDefaults('claude-3-7-sonnet', null, false);
  assert.deepEqual(claude.reasoning.mapping.medium, { thinking: { type: 'enabled', budget_tokens: 8192 } });

  const generic = inferModelDefaults('gpt-4o-mini', 128000, true);
  assert.equal(generic.contextWindow, 128000);
  assert.deepEqual(generic.reasoning.levels, ['disabled']);
});

test('inferModelDefaults knows current DeepSeek models are 1M in / 384K out', () => {
  for (const id of ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash']) {
    const m = inferModelDefaults(id, null, false);
    assert.equal(m.contextWindow, 1000000, id);
    assert.equal(m.maxOutput, 384000, id);
    assert.deepEqual(m.reasoning.levels, ['disabled', 'low', 'medium', 'high']);
    assert.deepEqual(m.reasoning.mapping.high, { reasoning_effort: 'high' });
  }
  // r1 / reasoner 仍走旧的思考映射分支,不被 deepseek 泛化分支吞掉
  const r1 = inferModelDefaults('deepseek-reasoner', null, false);
  assert.deepEqual(r1.reasoning.levels, ['disabled', 'high']);
});

test('upstream /models capability values win over ID-inferred defaults', () => {
  // DeepSeek 新版 /models 会直给 context_window / max_output_tokens / effort
  const m = normModel({
    id: 'deepseek-flash',
    name: 'DeepSeek Flash',
    context: 1000000,
    maxOutput: 384000,
    effortLevels: ['low', 'medium', 'high'],
    effortDefault: 'medium',
    vision: false,
  });
  assert.equal(m.contextWindow, 1000000);
  assert.equal(m.maxOutput, 384000);
  assert.deepEqual(m.reasoning.levels, ['low', 'medium', 'high']);
  assert.equal(m.reasoning.default, 'medium');
  assert.equal(m.capabilitySource, 'upstream');
  // 上游档位名配上本地按 ID 推的请求参数映射
  assert.deepEqual(m.reasoning.mapping.high, { reasoning_effort: 'high' });
});

test('normModel falls back to inferred defaults when upstream omits capabilities', () => {
  const bare = normModel({ id: 'deepseek-flash', name: 'deepseek-flash' });
  assert.equal(bare.contextWindow, 1000000);
  assert.equal(bare.maxOutput, 384000);
  assert.equal(bare.capabilitySource, 'inferred');
  // 完全没有上游信息的手填模型 ID 也走同一套推荐值
  const manual = normModel('deepseek-flash');
  assert.equal(manual.contextWindow, 1000000);
  assert.equal(manual.capabilitySource, 'inferred');
});

test('normModel is idempotent so repeated selection does not drop upstream capabilities', () => {
  const upstream = {
    id: 'deepseek-flash', name: 'deepseek-flash',
    context: 1000000, maxOutput: 384000,
    effortLevels: ['low', 'medium', 'high'], effortDefault: 'medium',
  };
  const once = normModel(upstream);
  const twice = normModel(once);
  const thrice = normModel(twice);
  assert.deepEqual(once, twice);
  assert.deepEqual(once, thrice);
  assert.equal(twice.capabilitySource, 'upstream');
  assert.equal(twice.reasoning.source, 'upstream');
});

test('upstream effort levels keep an unknown default level out rather than inventing one', () => {
  const m = normModel({
    id: 'x-model', context: 32000, maxOutput: 4096,
    effortLevels: ['low', 'high'], effortDefault: 'medium',
  });
  // medium 不在上游档位里:落到第一个有效档位,而不是凭空造一个 medium
  assert.equal(m.reasoning.default, 'low');
  assert.deepEqual(m.reasoning.levels, ['low', 'high']);
});

test('capabilitySource distinguishes upstream, inferred, manual and legacy saved configs', () => {
  // 上游原始条目(后端刚拉回来):有 context、还没有前端补的 contextWindow
  const fresh = normModel({ id: 'deepseek-flash', context: 1000000, maxOutput: 384000 });
  assert.equal(fresh.capabilitySource, 'upstream');

  // 同一个模型二次规范化(勾选/保存会走一遍):来源标记必须保持
  assert.equal(normModel(fresh).capabilitySource, 'upstream');

  // 上游只给了 id,没有能力字段 → 本地推荐
  const bare = normModel({ id: 'deepseek-flash', name: 'deepseek-flash' });
  assert.equal(bare.capabilitySource, 'inferred');

  // 旧版保存的配置:没有 context,只有当初推导出来的 contextWindow → 仍算本地推荐
  const legacy = normModel({ id: 'deepseek-flash', context: null, contextWindow: 128000, maxOutput: 8192 });
  assert.equal(legacy.capabilitySource, 'inferred');

  // 用户手动改过:来源锁定为 manual,后续规范化不被洗回 upstream
  const manual = normModel({ ...fresh, contextWindow: 200000, capabilitySource: 'manual' });
  assert.equal(manual.capabilitySource, 'manual');
  assert.equal(normModel(manual).capabilitySource, 'manual');
  assert.equal(manual.contextWindow, 200000);
});

test('normModel standardizes model capabilities and retains existing overrides', () => {
  const stringModel = normModel('deepseek-r1');
  assert.equal(stringModel.id, 'deepseek-r1');
  assert.equal(stringModel.reasoning.default, 'high');
  assert.equal(stringModel.autoConfig, true);

  const customModel = normModel({
    id: 'my-custom',
    name: '我的大模型',
    contextWindow: 65536,
    maxOutput: 4096,
    reasoning: {
      levels: ['disabled', 'fast', 'smart'],
      default: 'smart',
      mapping: { smart: { extra: true } },
    },
    autoConfig: false,
  });
  assert.equal(customModel.contextWindow, 65536);
  assert.equal(customModel.maxOutput, 4096);
  assert.deepEqual(customModel.reasoning.levels, ['disabled', 'fast', 'smart']);
  assert.equal(customModel.reasoning.default, 'smart');
  assert.equal(customModel.autoConfig, false);
});

test('estimateMessageTokens estimates correctly for text, reasoning and tool calls', () => {
  assert.equal(estimateMessageTokens(null), 0);
  const plainMsg = { role: 'user', content: 'hello world' }; // 11 chars -> ceil(11/3.5)+4 = 4+4 = 8
  assert.equal(estimateMessageTokens(plainMsg), 8);

  const toolMsg = {
    role: 'assistant',
    content: 'call tool',
    reasoning: 'thinking...',
    toolCalls: [{ name: 'run_cmd', arguments: '{"cmd":"ls"}' }],
  };
  const tokenCount = estimateMessageTokens(toolMsg);
  assert.ok(tokenCount > 15);
});

test('trimMessagesForContext preserves system prompt and latest user prompt, trimming older history when exceeding budget', () => {
  const systemMsg = { role: 'system', content: 'You are an AI assistant.' };
  const oldUser1 = { role: 'user', content: 'First message '.repeat(50) };
  const oldAssistant1 = { role: 'assistant', content: 'First reply '.repeat(50) };
  const oldUser2 = { role: 'user', content: 'Second message '.repeat(50) };
  const oldAssistant2 = { role: 'assistant', content: 'Second reply '.repeat(50) };
  const latestUser = { role: 'user', content: 'Latest question' };

  const fullHistory = [systemMsg, oldUser1, oldAssistant1, oldUser2, oldAssistant2, latestUser];

  // 1. 预算很大时，不裁剪
  const resUnlimited = trimMessagesForContext(fullHistory, 1000000);
  assert.equal(resUnlimited.trimmedCount, 0);
  assert.equal(resUnlimited.messages.length, 6);

  // 2. 预算受限时，优先保留较新的消息，裁剪最旧的消息
  const resLimited = trimMessagesForContext(fullHistory, 300);
  assert.ok(resLimited.trimmedCount > 0);
  assert.equal(resLimited.messages[0].role, 'system');
  assert.equal(resLimited.messages[resLimited.messages.length - 1], latestUser);
  assert.ok(resLimited.messages.length < fullHistory.length);

  // 3. 预算极小（无法容纳任何历史）时，至少保留系统消息与最新消息
  const resExtreme = trimMessagesForContext(fullHistory, 10);
  assert.equal(resExtreme.trimmedCount, 4);
  assert.deepEqual(resExtreme.messages, [systemMsg, latestUser]);
});

test('resolveReasoningParams resolves parameters per level mapping and returns null for disabled', () => {
  const model = {
    reasoning: {
      mapping: {
        low: { reasoning_effort: 'low' },
        high: { reasoning_effort: 'high' },
      },
    },
  };
  assert.equal(resolveReasoningParams(model, 'disabled'), null);
  assert.equal(resolveReasoningParams(model, 'unknown'), null);
  assert.deepEqual(resolveReasoningParams(model, 'low'), { reasoning_effort: 'low' });
  assert.deepEqual(resolveReasoningParams(model, 'high'), { reasoning_effort: 'high' });
});

test('reasoningLevelLabel maps level keys to user-friendly Chinese labels', () => {
  assert.equal(reasoningLevelLabel('disabled'), '关闭');
  assert.equal(reasoningLevelLabel('minimal'), '极低');
  assert.equal(reasoningLevelLabel('low'), '低');
  assert.equal(reasoningLevelLabel('medium'), '中');
  assert.equal(reasoningLevelLabel('high'), '高');
  assert.equal(reasoningLevelLabel('xhigh'), '超高');
  assert.equal(reasoningLevelLabel('max'), '最高');
  assert.equal(reasoningLevelLabel('ultra'), '极致');
  assert.equal(reasoningLevelLabel('custom-tag'), 'custom-tag');
});

test('档位显示名解析:trim(模型级 labels[key]) || 内置中文名 || 原始 key', () => {
  const labels = { xhigh: '  超高  ', high: '   ', low: '低档' };
  assert.equal(reasoningLevelLabel('xhigh', labels), '超高', '自定义名裁掉首尾空白');
  assert.equal(reasoningLevelLabel('high', labels), '高', '纯空白等于没填 → 内置中文名');
  assert.equal(reasoningLevelLabel('low', labels), '低档');
  assert.equal(reasoningLevelLabel('medium', labels), '中', '没自定义的档位回退内置中文名');
  assert.equal(reasoningLevelLabel('xhigh'), '超高', '内置中文名覆盖到 xhigh');
  assert.equal(reasoningLevelLabel('xhigh', {}), '超高');
  assert.equal(reasoningLevelLabel('disabled', { disabled: '关掉思考' }), '关掉思考');
  // 脏值不炸、也不把对象拼成 "[object Object]"
  assert.equal(reasoningLevelLabel('low', { low: { text: 'x' } }), '低');
  assert.equal(reasoningLevelLabel('low', { low: 42 }), '低');
  assert.equal(reasoningLevelLabel('', {}), '');
  // 内置名查询:占位提示用「留空时实际显示的名字」
  assert.equal(builtinReasoningLabel('high'), '高');
  assert.equal(builtinReasoningLabel('minimal'), '极低');
  assert.equal(builtinReasoningLabel('xhigh'), '超高');
  assert.equal(builtinReasoningLabel('max'), '最高');
  assert.equal(builtinReasoningLabel('ultra'), '极致');
  assert.equal(builtinReasoningLabel('smart'), '', '自造档位没有内置译名');
  assert.equal(modelReasoningLabel({ reasoning: { labels } }, 'xhigh'), '超高');
  assert.equal(modelReasoningLabel(null, 'high'), '高');
});

test('normModel 往返完整保留 labels,不改 key / 档位顺序 / 默认档位 / mapping', () => {
  const raw = {
    id: 'x-model',
    name: 'X 模型',
    context: 200000,
    reasoning: {
      levels: ['disabled', 'low', 'high', 'xhigh'],
      default: 'xhigh',
      // 用户手写的映射值必须原样保留(不能被显示名或默认 mapping 覆盖)
      mapping: { high: { reasoning_effort: 'ultra' } },
      labels: { xhigh: ' 超高 ', low: '低档', removed: '旧档位名字', high: '' },
    },
    capabilitySource: 'manual',
  };
  const once = normModel(raw);
  assert.deepEqual(once.reasoning.levels, ['disabled', 'low', 'high', 'xhigh']);
  assert.equal(once.reasoning.default, 'xhigh', '默认档位仍是内部 key,不被翻译');
  assert.deepEqual(once.reasoning.labels, { xhigh: '超高', low: '低档', removed: '旧档位名字' });
  assert.deepEqual(once.reasoning.mapping, { high: { reasoning_effort: 'ultra' } });

  // 二次规范化 / 序列化往返:labels 不丢、不重复裁、不新增字段
  const twice = normModel(once);
  assert.deepEqual(twice, once);
  assert.deepEqual(normModel(JSON.parse(JSON.stringify(once))), once);

  // 没有 labels 的历史配置:标签表为空,显示回退内置名或 key
  const legacy = normModel({ id: 'deepseek-flash' });
  assert.deepEqual(legacy.reasoning.labels, {});
  assert.equal(reasoningLevelLabel('high', legacy.reasoning.labels), '高');
  assert.equal(reasoningLevelLabel('xhigh', legacy.reasoning.labels), '超高');
  // 推导默认值里也带空标签表(上游档位同理)
  assert.deepEqual(inferModelDefaults('o1-mini', null, false).reasoning.labels, {});
  assert.deepEqual(normModel({ id: 'x', effortLevels: ['low', 'high'] }).reasoning.labels, {});
});

test('commitReasoningLabels 只提交非空草稿,并丢掉已删除的档位', () => {
  const levels = ['disabled', 'low', 'xhigh'];
  const draft = { low: '  低档 ', xhigh: '   ', removed: '遗留名字', '': '空 key', disabled: '关闭思考' };
  assert.deepEqual(commitReasoningLabels(levels, draft), { low: '低档', disabled: '关闭思考' });
  assert.deepEqual(commitReasoningLabels(levels, null), {});
  assert.deepEqual(commitReasoningLabels([], draft), {});
  // 规范化(保存/恢复路径)不按档位过滤:未知 key 的旧名字照样留着
  assert.deepEqual(normalizeReasoningLabels({ xhigh: ' 超高 ', low: '   ' }), { xhigh: '超高' });
  assert.deepEqual(normalizeReasoningLabels(null), {});
  assert.deepEqual(normalizeReasoningLabels(['xhigh']), {});
});

test('ensureLevelMapping 手动新增档位补默认映射,已有映射不覆盖', () => {
  assert.deepEqual(ensureLevelMapping({}, 'xhigh'), { xhigh: { reasoning_effort: 'xhigh' } });
  assert.deepEqual(ensureLevelMapping(undefined, 'max'), { max: { reasoning_effort: 'max' } });
  // 用户手写的映射优先:补映射不是"重置映射"
  assert.deepEqual(
    ensureLevelMapping({ high: { reasoning_effort: 'ultra' } }, 'high'),
    { high: { reasoning_effort: 'ultra' } },
  );
  // 已有 key 的 undefined 值也算"已有",不擅自改写
  assert.deepEqual(ensureLevelMapping({ xhigh: null }, 'xhigh'), { xhigh: null });
  // 输入不是对象时按空表处理,不抛错
  assert.deepEqual(ensureLevelMapping(null, 'low'), { low: { reasoning_effort: 'low' } });
  assert.deepEqual(ensureLevelMapping('[]', ''), {});

  // 新增档位被选中后真的进入请求参数
  const model = normModel({ id: 'x-model', reasoning: { levels: ['disabled', 'xhigh'], mapping: {} } });
  assert.equal(resolveReasoningParams(model, 'xhigh'), null, '没有映射的档位不会发参数');
  const patched = {
    ...model,
    reasoning: { ...model.reasoning, mapping: ensureLevelMapping(model.reasoning.mapping, 'xhigh') },
  };
  assert.deepEqual(resolveReasoningParams(patched, 'xhigh'), { reasoning_effort: 'xhigh' });
});

test('formatTokenCount formats small, kilo and mega token numbers accurately', () => {
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(520), '520');
  assert.equal(formatTokenCount(1200), '1K');
  assert.equal(formatTokenCount(128000), '128K');
  assert.equal(formatTokenCount(1000000), '1M');
  assert.equal(formatTokenCount(2000000), '2M');
});

test('formatTokenCount promotes units by the rounded result, never showing 1000K', () => {
  // 1000K 这类"满一千个下级单位"的写法没有意义,必须进位到 M
  assert.equal(formatTokenCount(999499), '999K');
  assert.equal(formatTokenCount(999500), '1M');
  assert.equal(formatTokenCount(999999), '1M');
  assert.equal(formatTokenCount(1048576), '1M');
  // 小数边界:999 原样显示,不提前进位成 1K
  assert.equal(formatTokenCount(999), '999');
  assert.equal(formatTokenCount(1000), '1K');
});

test('calculateThreadContextTokens breaks down tokens and reflects load status', () => {
  const thread = {
    history: [
      { role: 'user', content: 'What is the server load?' },
      { role: 'assistant', content: 'CPU load is around 12%.' },
    ],
    trimmedCount: 2,
  };
  const result = calculateThreadContextTokens({
    thread,
    systemPrompt: 'System instructions',
    inputDraft: 'Show me top processes',
    contextLimit: 1000,
  });

  assert.ok(result.systemTokens > 0);
  assert.ok(result.historyTokens > 0);
  assert.ok(result.draftTokens > 0);
  assert.equal(result.totalTokens, result.systemTokens + result.historyTokens + result.draftTokens);
  assert.equal(result.contextLimit, 1000);
  assert.equal(result.status, 'normal');
  assert.equal(result.trimmedCount, 2);
  assert.equal(result.historyCount, 2);

  // High usage triggers warn / danger
  const highResult = calculateThreadContextTokens({
    thread,
    systemPrompt: 'System instructions',
    inputDraft: 'x'.repeat(3000), // ~860 tokens
    contextLimit: 1000,
  });
  assert.equal(highResult.status, 'warn');

  const overflowResult = calculateThreadContextTokens({
    thread,
    systemPrompt: 'System instructions',
    inputDraft: 'x'.repeat(4000), // ~1145 tokens
    contextLimit: 1000,
  });
  assert.equal(overflowResult.status, 'danger');
});

test('GLM family picks window by version: 5.2/5.3 are 1M, 5/5.1 and 4.x are 200K', () => {
  for (const id of ['glm-5.3-flash', 'glm-5.2', 'glm-5.3', 'glm-5.3-flashx']) {
    const m = inferModelDefaults(id, null, false);
    assert.equal(m.contextWindow, 1000000, id);
    assert.equal(m.maxOutput, 128000, id);
  }
  for (const id of ['glm-5', 'glm-5.1', 'glm-5-turbo', 'glm-4.6']) {
    const m = inferModelDefaults(id, null, false);
    assert.equal(m.contextWindow, 200000, id);
    assert.equal(m.maxOutput, 128000, id);
  }
});

test('Claude 5 family is recognised as a thinking model with 200K/64K', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1']) {
    const m = inferModelDefaults(id, null, false);
    assert.equal(m.contextWindow, 200000, id);
    assert.equal(m.maxOutput, 64000, id);
    assert.deepEqual(m.reasoning.levels, ['disabled', 'low', 'medium', 'high'], id);
    assert.deepEqual(m.reasoning.mapping.medium, { thinking: { type: 'enabled', budget_tokens: 8192 } }, id);
  }
});

test('gpt-6 uses the same 200K/100K reasoning defaults as the gpt-5 family', () => {
  const m = inferModelDefaults('gpt-6-luna', null, false);
  assert.equal(m.contextWindow, 200000);
  assert.equal(m.maxOutput, 100000);
  assert.deepEqual(m.reasoning.mapping.high, { reasoning_effort: 'high' });
});

test('unknown vendor families stay conservative rather than borrowing another model spec', () => {
  // minimax / step / hy4 / space-bunny 没有可查的权威规格:保持保守默认
  for (const id of ['minimax-m3', 'minimax-m3.1-flash', 'step-5-preview', 'hy4-preview', 'space-bunny', 'codex-auto-review']) {
    const m = inferModelDefaults(id, null, false);
    assert.equal(m.contextWindow, 128000, id);
    assert.equal(m.maxOutput, 8192, id);
  }
  // gemini 目前没有专门分支,不应被 gpt/claude 的规则误伤
  const gem = inferModelDefaults('gemini-3.8-flash-high', null, false);
  assert.equal(gem.contextWindow, 128000);
});

test('modelKindOf separates image generation models from chat models', () => {
  for (const id of ['gpt-image-2.5', 'gpt-image-2.5-flare', 'dall-e-3', 'flux-pro', 'seedream-3']) {
    assert.equal(modelKindOf(id), 'image', id);
  }
  for (const id of ['deepseek-flash', 'gpt-6-luna', 'glm-5.3-flash', 'claude-opus-5-5']) {
    assert.equal(modelKindOf(id), 'chat', id);
  }
  // 名字里含 image 但不是图像生成模型的不该被误判
  assert.equal(modelKindOf('imagemagick-assistant'), 'chat');
});

test('normModel carries the model kind so the picker can label image models', () => {
  assert.equal(normModel('gpt-image-2.5').kind, 'image');
  assert.equal(normModel({ id: 'gpt-image-2.5' }).kind, 'image');
  assert.equal(normModel({ id: 'deepseek-flash' }).kind, 'chat');
  // 已标注过的 kind 在二次规范化后保持不变
  assert.equal(normModel({ id: 'x', kind: 'image' }).kind, 'image');
});

test('a relay returning only id/owned_by/created leaves every model on inferred defaults', () => {
  // 实测中转站响应:只有这四个字段,没有任何能力信息
  const relayModels = [
    { id: 'glm-5.3-flash', object: 'model', owned_by: 'WorkBuddy', created: 1792647538 },
    { id: 'deepseek-flash', object: 'model', owned_by: 'WorkBuddy', created: 1792647538 },
    { id: 'claude-opus-5-5', object: 'model', owned_by: 'anthropic', created: 1790035200 },
  ];
  for (const raw of relayModels) {
    const m = normModel(raw);
    assert.equal(m.capabilitySource, 'inferred', raw.id);
    assert.equal(m.context, null, raw.id);
    // 但能力值仍然可用(来自本地表),不是 0/空
    assert.ok(m.contextWindow > 0, raw.id);
    assert.ok(m.maxOutput > 0, raw.id);
  }
  assert.equal(normModel(relayModels[0]).contextWindow, 1000000);
  assert.equal(normModel(relayModels[1]).contextWindow, 1000000);
});

test('formatCompactNumber uses 万/亿 with one decimal and drops trailing .0', () => {
  // 小于 1 万:千分位原数,不写成「0.9万」
  assert.equal(formatCompactNumber(0), '0');
  assert.equal(formatCompactNumber(853), '853');
  assert.equal(formatCompactNumber(8532), '8,532');
  assert.equal(formatCompactNumber(9999), '9,999');
  // 1 万起用「万」,保留 1 位小数
  assert.equal(formatCompactNumber(10000), '1万');
  assert.equal(formatCompactNumber(441000), '44.1万');
  assert.equal(formatCompactNumber(1000000), '100万');
  // 整数不显示 .0(100万 而不是 100.0万)
  assert.equal(formatCompactNumber(2000000), '200万');
  assert.equal(formatCompactNumber(128000), '12.8万');
  // 1 亿起改用「亿」
  assert.equal(formatCompactNumber(100000000), '1亿');
  assert.equal(formatCompactNumber(120000000), '1.2亿');
  // 异常输入不抛错
  assert.equal(formatCompactNumber(null), '0');
  assert.equal(formatCompactNumber(NaN), '0');
  assert.equal(formatCompactNumber(-441000), '-44.1万');
});

test('内置映射覆盖 minimal / xhigh / max / ultra:通用族走 reasoning_effort,Claude 走 thinking 预算', () => {
  const ds = inferModelDefaults('deepseek-flash', null, false);
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.deepEqual(ds.reasoning.mapping[level], { reasoning_effort: level }, `通用族 ${level}`);
  }
  // 关闭档不发任何参数,也就不该有映射项
  assert.equal('disabled' in ds.reasoning.mapping, false);

  const claude = inferModelDefaults('claude-opus-5-5', null, false);
  const budgets = { low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768, ultra: 65536 };
  for (const [level, tokens] of Object.entries(budgets)) {
    assert.deepEqual(
      claude.reasoning.mapping[level],
      { thinking: { type: 'enabled', budget_tokens: tokens } },
      `Claude ${level}`,
    );
  }
});

test('normModel 给上游新增档位补齐映射:选中 xhigh / max / ultra 时真的会发参数', () => {
  // DeepSeek 上游声明了 xhigh,本地按 ID 推出来的映射必须跟着补齐
  const ds = normModel({
    id: 'deepseek-flash',
    effortLevels: ['disabled', 'low', 'medium', 'high', 'xhigh'],
    effortDefault: 'medium',
  });
  assert.deepEqual(ds.reasoning.levels, ['disabled', 'low', 'medium', 'high', 'xhigh']);
  for (const level of ['low', 'medium', 'high', 'xhigh']) {
    assert.deepEqual(resolveReasoningParams(ds, level), { reasoning_effort: level }, `上游档位 ${level} 有映射`);
  }
  assert.equal(resolveReasoningParams(ds, 'disabled'), null, '关闭档不发参数');

  // Claude:上游给的高档位同样有映射,而且是 thinking 预算(不是 reasoning_effort)
  const cl = normModel({ id: 'claude-opus-5-5', effortLevels: ['low', 'xhigh', 'ultra'] });
  assert.deepEqual(resolveReasoningParams(cl, 'low'), { thinking: { type: 'enabled', budget_tokens: 2048 } });
  assert.deepEqual(resolveReasoningParams(cl, 'xhigh'), { thinking: { type: 'enabled', budget_tokens: 24576 } });
  assert.deepEqual(resolveReasoningParams(cl, 'ultra'), { thinking: { type: 'enabled', budget_tokens: 65536 } });

  // 幂等:补齐过的映射在二次规范化后原样保留
  assert.deepEqual(normModel(ds), ds);
  assert.deepEqual(normModel(cl), cl);
});

test('ensureLevelMapping 按协议/模型族补默认参数,双参调用保持向后兼容', () => {
  // 双参(旧调用点):通用 reasoning_effort
  assert.deepEqual(ensureLevelMapping({}, 'ultra'), { ultra: { reasoning_effort: 'ultra' } });
  // 协议名 anthropic:走 thinking 预算表
  assert.deepEqual(
    ensureLevelMapping({}, 'xhigh', 'anthropic'),
    { xhigh: { thinking: { type: 'enabled', budget_tokens: 24576 } } },
  );
  // 模型 ID 里带 claude 同样识别为 Anthropic 家族
  assert.deepEqual(
    ensureLevelMapping({}, 'ultra', 'claude-opus-5-5'),
    { ultra: { thinking: { type: 'enabled', budget_tokens: 65536 } } },
  );
  // 表外自造档位:按中档预算补齐,不给 Anthropic 发它不认识的 reasoning_effort
  assert.deepEqual(
    ensureLevelMapping({}, 'paranoid', 'anthropic'),
    { paranoid: { thinking: { type: 'enabled', budget_tokens: 8192 } } },
  );
  // 「关闭」类档位本来就不发参数,不补映射
  assert.deepEqual(ensureLevelMapping({}, 'disabled', 'anthropic'), {});
  assert.deepEqual(ensureLevelMapping({}, 'off'), {});
  // 已有键(哪怕是 null)不覆盖
  assert.deepEqual(ensureLevelMapping({ xhigh: null }, 'xhigh', 'anthropic'), { xhigh: null });
});

test('ensureLevelsMapping 整表补齐且不覆盖用户手写映射', () => {
  const filled = ensureLevelsMapping({ high: { reasoning_effort: 'ultra' } }, ['disabled', 'low', 'high', 'xhigh']);
  assert.deepEqual(filled.high, { reasoning_effort: 'ultra' }, '用户手写值优先');
  assert.deepEqual(filled.low, { reasoning_effort: 'low' });
  assert.deepEqual(filled.xhigh, { reasoning_effort: 'xhigh' });
  assert.equal('disabled' in filled, false, '关闭档不需要映射');
  // 传入的映射对象不被就地改写(纯函数)
  const original = { low: { reasoning_effort: 'low' } };
  ensureLevelsMapping(original, ['low', 'max']);
  assert.deepEqual(original, { low: { reasoning_effort: 'low' } });
});

test('normModel 对带上游档位的 claude 模型按协议/模型族补 thinking 预算', () => {
  // 未命中固定版本正则的新代 Claude 模型(claude-6-opus):推导映射是空的,
  // 但补映射必须仍按 anthropic 走 thinking 预算 —— 发 reasoning_effort 会被拒。
  const m = normModel({ id: 'claude-6-opus', effortLevels: ['disabled', 'low', 'high', 'xhigh', 'max', 'ultra'] });
  assert.deepEqual(resolveReasoningParams(m, 'low'), { thinking: { type: 'enabled', budget_tokens: 2048 } });
  assert.deepEqual(resolveReasoningParams(m, 'xhigh'), { thinking: { type: 'enabled', budget_tokens: 24576 } });
  assert.deepEqual(resolveReasoningParams(m, 'max'), { thinking: { type: 'enabled', budget_tokens: 32768 } });
  assert.deepEqual(resolveReasoningParams(m, 'ultra'), { thinking: { type: 'enabled', budget_tokens: 65536 } });
  assert.equal('disabled' in m.reasoning.mapping, false, '关闭档不需要映射');

  // 上游条目自带 protocol 时同理:中转站别名模型 ID 不含 claude 字样也能认出来
  const viaProtocol = normModel({ id: 'my-sonnet-4', protocol: 'anthropic', effortLevels: ['low', 'xhigh'] });
  assert.deepEqual(resolveReasoningParams(viaProtocol, 'xhigh'), { thinking: { type: 'enabled', budget_tokens: 24576 } });

  // 已有手写 thinking 映射(没有协议信息)仍保持 anthropic 家族
  const handWritten = ensureLevelsMapping({ low: { thinking: { type: 'enabled', budget_tokens: 1024 } } }, ['low', 'high']);
  assert.deepEqual(handWritten.high, { thinking: { type: 'enabled', budget_tokens: 16384 } });

  // 非 Anthropic 家族不受影响:仍然按 reasoning_effort 补齐
  const ds = normModel({ id: 'deepseek-flash', effortLevels: ['minimal', 'low', 'xhigh', 'ultra'] });
  assert.deepEqual(resolveReasoningParams(ds, 'ultra'), { reasoning_effort: 'ultra' });
});
