import { updateAiContextIndicator } from './context-meter.js';
import { focusAiInput } from './thread-ui.js';
import { activeAiThread, threadBusy } from './threads.js';
import { $, state } from '../core.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import { setComposerSegs } from '../ai-composer.js';
import { hostKeyOf, hostLabelOf, scopeSummary, threadScope } from '../../shared/ai-target-state.js';
import { syncComposerScopeCheck } from '../ai-agent-run.js';


// 空对话态的场景引导卡:按 scope 分「关联主机」与「纯对话」两套。
// 只填草稿不自动发送 —— 用户还能改一句再按回车。
const EMPTY_GUIDES = {
  host: {
    sub: '支持 @ 文件、/ 运维指令或直接点选任务',
    cards: [
      { icon: 'zap', t: '排查服务报错与日志', d: '聚合 journalctl 与 Nginx error.log', prompt: '排查最近 5 分钟的服务报错：先看 journalctl 里的异常记录，再定位 Nginx error.log 中的报错。' },
      { icon: 'activity', t: '定位高负载与瓶颈', d: '分析 top / iostat 与连接数', prompt: '主机负载偏高，请对比 top、iostat 与连接数，定位是 CPU、IO 还是网络瓶颈。' },
      { icon: 'terminal', t: '端口与网络连通性检查', d: '核对 ss -tulpn 与上游可达性', prompt: '检查端口监听与上游连通性：核对 ss -tulpn 的监听状态，并验证上游地址是否可达。' },
    ],
  },
  chat: {
    sub: '未关联主机，可直接提问或 @ 一台主机',
    cards: [
      { icon: 'terminal', t: '解释一段命令', d: '贴出命令或报错，逐段拆解', prompt: '请逐段解释下面这条命令的作用与风险：\n' },
      { icon: 'zap', t: '生成安全运维脚本', d: '带注释、幂等与回滚说明', prompt: '帮我写一个带注释、可重复执行且有回滚说明的运维脚本：\n' },
      { icon: 'sparkles', t: '梳理排障思路', d: '从现象到验证步骤', prompt: '我把现象描述一下，请给出一步步的排障思路与验证命令：\n' },
    ],
  },
  // 多机协同：范围 ≥ 2 台时用跨机对比/联调任务替代单机排障卡。
  multi: {
    sub: '多机协同 · 结果会按主机对齐汇总',
    cards: [
      { icon: 'activity', t: '横向对比负载与磁盘', d: '按主机对齐 CPU / IO / 磁盘占用', prompt: '请横向对比所选主机的负载与磁盘占用：CPU、内存、磁盘使用率和 IO 等指标按主机列成对照表。' },
      { icon: 'server', t: '跨机检查统一服务状态', d: '同一服务的进程与端口逐台核对', prompt: '逐台检查所选主机上统一服务的运行状态：进程、监听端口与最近的错误日志，最后按主机汇总差异。' },
      { icon: 'file', t: '比对关键配置文件差异', d: '同一路径的配置逐台 diff', prompt: '请比对所选主机上关键配置文件的差异：先读取同一路径的配置文件，再按主机列出差异项与影响。' },
    ],
  },
};


/// 空对话引导卡的挂载点:只在「当前会话没有任何消息且未在生成」时存在,
/// 首句发出后 refreshThreadUi 会把它摘掉。
/// 引导卡的内容跟着 scope 走(纯对话 / 单机 / 多机三套),所以用签名缓存:
/// 用户在会话里改了主机范围,签名一变就整块重建 —— 否则空态会一直停在
/// 进会话时的那一套卡片上(改了范围却还是「解释一段命令」)。
export function refreshAiEmptyGuide() {
  const thread = activeAiThread();
  const container = thread?.containerEl;
  if (!container) return;
  const existing = container.querySelector?.('.ai-empty-guide');
  const show = !!thread && (thread.history?.length || 0) === 0 && !threadBusy(thread);
  if (!show) {
    existing?.remove?.();
    return;
  }
  const sig = emptyGuideSignature(thread);
  if (existing) {
    if (existing.dataset?.scopeSig === sig) return;
    existing.remove?.();
  }
  const el = buildEmptyGuide(thread);
  el.dataset.scopeSig = sig;
  container.appendChild(el);
}


/// 引导卡签名 = 模式(纯对话/单机/多机) + 范围内主机 key(有序)。
function emptyGuideSignature(thread) {
  const scope = threadScope(thread, state.hosts);
  const mode = scope.length >= 2 ? 'multi' : (scope.length ? 'host' : 'chat');
  return `${mode}:${scope.slice().map(String).sort().join(',')}`;
}


function buildEmptyGuide(thread) {
  const scope = threadScope(thread, state.hosts);
  const hostMode = scope.length > 0;
  const multiMode = scope.length >= 2;
  const preset = multiMode ? EMPTY_GUIDES.multi : (hostMode ? EMPTY_GUIDES.host : EMPTY_GUIDES.chat);
  const summary = scopeSummary(scope, state.hosts);
  const names = scope.map((k) => hostLabelOf((state.hosts || []).find((h) => hostKeyOf(h) === k)) || k);
  // 多机抬头：首台、次台 +M（与抽屉行「首台 +N」同一套口径）
  const head = multiMode
    ? `多机协同 · 已选 ${scope.length} 台（${names.slice(0, 2).join('、')}${names.length > 2 ? ` +${names.length - 2}` : ''}）`
    : (hostMode ? `已关联 ${summary.label || thread.hostName || scope[0]}` : '纯对话');
  const el = document.createElement('div');
  el.className = 'ai-empty-guide';
  el.innerHTML = '<div class="ai-empty-head">'
    + `<span class="ai-empty-ico">${icon(hostMode ? 'sparkles' : 'messageSquare', { size: 15 })}</span>`
    + `<div><div class="ai-empty-title">${escapeHtml(head)}</div><div class="ai-empty-sub">${escapeHtml(preset.sub)}</div></div>`
    + '</div>';
  const prompts = document.createElement('div');
  prompts.className = 'ai-empty-prompts';
  for (const card of preset.cards) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-empty-card';
    btn.innerHTML = `<span class="ai-empty-card-ico">${icon(card.icon, { size: 14 })}</span>`
      + `<div class="ai-empty-card-body"><div class="ai-empty-card-t">${escapeHtml(card.t)}</div>`
      + `<div class="ai-empty-card-d">${escapeHtml(card.d)}</div></div>`;
    btn.addEventListener('click', () => {
      const input = $('#ai-input');
      if (input) setComposerSegs(card.prompt, input);
      focusAiInput();
      updateAiContextIndicator();
      // 程序化写入草稿不派发 input 事件：发送钮的可用性得在这里同步落定
      syncComposerScopeCheck();
    });
    prompts.appendChild(btn);
  }
  el.appendChild(prompts);
  return el;
}


export function formatThreadTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (isToday) return timeStr;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;
}
