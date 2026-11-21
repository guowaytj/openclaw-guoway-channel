/**
 * 入站处理：把果唯云 Bot 推送的访客消息转成 OpenClaw 的入站上下文，交给 Agent 处理，
 * 再把 Agent 的最终回复通过 Bot HTTP 接口发回访客。
 *
 * 关键约束：
 *   - 服务端只给 Bot 60s 的回复窗口，超时会回退内置机器人/兜底提示；
 *   - 同一会话串行处理，避免回复乱序；
 *   - 只处理机器人阶段（serve_status=0 且 serve_type!=2）的消息；
 *   - client_msg_id 使用访客 msg_id，网络重试不会重复发消息。
 */
import { CHANNEL_ID } from './config.js';
import {
  DEFAULT_OUTPUT_BLOCK_REPLY,
  GROUNDING_RULES,
  buildGreetingReply,
  buildGuardedBody,
  buildKnowledgeNote,
  extractReplySource,
  finalizeReply,
  inspectAgentReply,
  inspectVisitorText,
  isGreetingText,
  toSafeCommandBody
} from './guard.js';
import { consumeKnowledge, recordKnowledge } from './knowledge-state.js';
import { maskId } from './util.js';

const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX = 5000;
// 会话事件（坐席接入/会话关闭）后的抑制时长：事件只是加速通道，
// 过期后仍以消息自带的 serve_status/serve_type 判断
const MUTED_TTL_MS = 30 * 60 * 1000;
const MAX_MUTED_SESSIONS = 1000;
const UNSUPPORTED_MESSAGE_HINT = '已收到您的文件/图片，正在为您转接人工客服，请稍候。';
// 服务端 60s 硬窗口对发送阶段同样有效：超过后内置兜底已回复，
// 插件再发就会形成“双重答案”，因此发送前必须再检查一次。
const HARD_REPLY_WINDOW_MS = 60000;
// latestMsgBySession 只保留最近若干个会话，避免长跑进程按会话数无界增长
const MAX_LATEST_SESSIONS = 500;
const WINDOW_SAFETY_MS = 500;
const SEND_TIMEOUT_MS = 15000;
// 剩余窗口不足 1s 时不再尝试发送，否则 HTTP 超时会直接越过硬窗口
const MIN_REMAINING_SEND_MS = 1000;
// 迟到补发前缀：兜底已先回一句，补上的答案必须让访客知道这是后补的
const LATE_REPLY_PREFIX = '补充：';

function toTimestamp(value) {
  const ts = Date.parse(String(value ?? ''));
  return Number.isFinite(ts) ? ts : Date.now();
}

function normalizeQueuedFinal(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return value.text.trim();
  }
  return '';
}

function matchTransferKeyword(text, keywords) {
  if (!keywords?.length) return '';
  const lower = String(text || '').toLowerCase();
  return keywords.find((keyword) => keyword && lower.includes(keyword.toLowerCase())) || '';
}

/**
 * @param {{
 *   cfg: object,
 *   account: object,
 *   runtime: object,
 *   queue: import('./queue.js').KeyedQueue,
 *   sendMessage: (params: object) => Promise<any>,
 *   transferToHuman: (sessionId: string) => Promise<any>,
 *   getTenantInfo?: () => Promise<object|null>,
 *   log: object
 * }} options
 */
export function createInboundHandler({
  cfg,
  account,
  runtime,
  queue,
  sendMessage,
  transferToHuman,
  getTenantInfo,
  searchKnowledge,
  log
}) {
  const seen = new Map();
  // 已由坐席接管或已关闭的会话：收到 WS 会话事件后立即抑制，
  // 避免在飞轮次把答案发给已被坐席接管的访客
  const mutedSessions = new Map();
  const startedAt = Date.now();
  const stats = {
    received: 0,
    ignored: 0,
    duplicates: 0,
    replied: 0,
    failed: 0,
    transferred: 0,
    expired: 0,
    degraded: 0,
    greeting: 0,
    blocked: 0,
    filtered: 0,
    lateReply: 0,
    sessionEvents: 0,
    muted: 0
  };

  // 超时后仍在后台运行的 dispatch：用它阻止同一会话并发跑两轮 Agent，
  // 并把全局悬挂轮次限制在可预期范围内（每会话最多一个）。
  const staleDispatches = new Map();
  const maxStaleDispatches = Math.max(4, Number(account.maxConcurrency || 8) * 2);
  // 每个会话最新的一条待回复消息：迟到补发前比一下，避免把旧答案插到新对话里
  const latestMsgBySession = new Map();
  // 进行中的轮次可被 dispose 立即结束，避免停止账号后任务仍占住队列
  const activeReleases = new Set();
  let disposed = false;

  /** 停止接收新消息：丢弃排队任务，并让在飞轮次立即结束（不再回复访客）。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const release of [...activeReleases]) release(new Error('inbound disposed'));
    activeReleases.clear();
    queue.clear(new Error('inbound disposed'));
    mutedSessions.clear();
  }

  function isMuted(sessionId) {
    const key = String(sessionId || '');
    if (!key) return false;
    const entry = mutedSessions.get(key);
    if (!entry) return false;
    if (entry.until <= Date.now()) {
      mutedSessions.delete(key);
      return false;
    }
    return true;
  }

  function muteSession(sessionId, reason) {
    const key = String(sessionId || '');
    if (!key) return;
    mutedSessions.set(key, { reason, until: Date.now() + MUTED_TTL_MS });
    if (mutedSessions.size <= MAX_MUTED_SESSIONS) return;
    const now = Date.now();
    for (const [id, entry] of mutedSessions) {
      if (entry.until <= now) mutedSessions.delete(id);
    }
    while (mutedSessions.size > MAX_MUTED_SESSIONS) {
      mutedSessions.delete(mutedSessions.keys().next().value);
    }
  }

  /**
   * 处理服务端会话事件：坐席接入（session_transfer）或会话关闭（session_closed）后，
   * Bot 不再回复该会话。在飞轮次的发送会被 sendReply 拦下，排队消息直接跳过。
   * @returns {boolean} 是否识别并处理了该事件
   */
  function handleSessionEvent(event, data) {
    if (disposed) return false;
    if (event !== 'session_transfer' && event !== 'session_closed') return false;
    const sessionId = String(data?.session_id || '');
    if (!sessionId) return false;
    stats.sessionEvents += 1;
    const reason =
      String(data?.reason || '') || (event === 'session_transfer' ? 'agent_accepted' : 'closed');
    muteSession(sessionId, event + ':' + reason);
    // 释放该会话的上下文引用，避免已被接管的会话长期占用内存
    latestMsgBySession.delete(sessionId);
    log.info('会话已转人工或已关闭，Bot 停止回复', {
      event,
      reason,
      session_id: maskId(sessionId)
    });
    return true;
  }

  /**
   * 指标快照：给账号状态（`channels status --json`）与日志采集用。
   * 只含计数与队列水位，不含会话/消息内容。
   */
  function snapshot() {
    return {
      ...stats,
      queue_active: queue.active,
      queue_pending: Array.isArray(queue.pending) ? queue.pending.length : 0,
      stale_dispatches: staleDispatches.size,
      latest_sessions: latestMsgBySession.size,
      muted_sessions: mutedSessions.size,
      started_at: startedAt
    };
  }

  function isDuplicate(msgId) {
    const now = Date.now();
    const prev = seen.get(msgId);
    if (prev !== undefined && now - prev < DEDUP_TTL_MS) return true;

    seen.set(msgId, now);
    if (seen.size > DEDUP_MAX) {
      for (const [id, ts] of seen) {
        if (now - ts > DEDUP_TTL_MS) seen.delete(id);
      }
      while (seen.size > DEDUP_MAX) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
    }
    return false;
  }

  function isAllowed(data) {
    if (account.dmPolicy === 'closed') return false;
    if (account.dmPolicy !== 'allowlist') return true;

    const visitorId = String(data.visitor_id || '').toLowerCase();
    const sessionId = String(data.session_id || '').toLowerCase();
    const allow = account.allowFrom.map((item) => String(item).toLowerCase());
    return allow.includes(visitorId) || allow.includes(sessionId);
  }

  async function transfer(sessionId, reason) {
    try {
      const data = await transferToHuman(sessionId);
      stats.transferred += 1;
      // 转人工成功后立即抑制：WS 的 session_transfer 事件随后会到，但不能等它
      muteSession(sessionId, 'bot_transfer:' + reason);
      log.info('已转人工', {
        session_id: maskId(sessionId),
        reason,
        queue: data?.queue ?? null
      });
      return true;
    } catch (err) {
      log.error('转人工失败', { session_id: maskId(sessionId), reason, err });
      return false;
    }
  }

  /**
   * 企业资料（企业名/机器人名/欢迎语）：按 token 绑定的租户查询并缓存。
   * 查询失败时返回 null，调用方回退到中性称呼与默认接待语。
   */
  async function loadTenant(sessionId, logContext = {}) {
    if (typeof getTenantInfo !== 'function') return null;
    try {
      return await getTenantInfo();
    } catch (err) {
      log.warn('获取企业信息失败，回退到中性称呼', {
        session_id: maskId(sessionId),
        ...logContext,
        error: err?.message
      });
      return null;
    }
  }

  async function sendReply(sessionId, msgId, text, index, hardDeadline, idSuffix = '') {
    const content = String(text || '').trim();
    if (!content || disposed) return false;
    // 坐席已接管/会话已关闭：在飞轮次的最终答案也不再发给访客
    if (isMuted(sessionId)) {
      log.info('会话已转人工或已关闭，丢弃待发送回复', { session_id: maskId(sessionId) });
      return false;
    }

    // 发送阶段同样受服务端 60s 硬窗口约束：剩余时间不足时直接放弃，
    // 避免内置兜底已经回复、插件又补一条“双重答案”。
    const remainingMs = Number.isFinite(hardDeadline)
      ? hardDeadline - Date.now()
      : SEND_TIMEOUT_MS;
    if (remainingMs < MIN_REMAINING_SEND_MS) {
      stats.expired += 1;
      log.warn('回复窗口已过，放弃发送', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        part: index,
        remaining_ms: Math.round(remainingMs)
      });
      return false;
    }

    // 迟到补发必须换幂等键：服务端按 client_msg_id 去重，沿用 msg_id 会被当成重试直接吞掉
    const idBase = idSuffix ? `${msgId}${idSuffix}` : msgId;
    const clientMsgId = index <= 1 ? idBase : `${idBase}-f${index}`;
    // HTTP 超时不能超出剩余窗口，避免发送阶段把总耗时拖过 60s
    const timeoutMs = Math.min(SEND_TIMEOUT_MS, remainingMs);
    try {
      await sendMessage({
        sessionId,
        content,
        msgType: account.msgType ?? 1,
        clientMsgId,
        timeoutMs,
        deadline: hardDeadline
      });
      stats.replied += 1;
      log.info('已回复访客', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        part: index,
        reply_len: content.length
      });
      return true;
    } catch (err) {
      // 分块发送途中越过硬窗口：剩余分块不再发送，也不算失败
      if (err?.windowExpired) {
        stats.expired += 1;
        log.warn('回复窗口已过，停止发送剩余分块', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          part: index
        });
        return false;
      }
      // 409：会话已转人工/已关闭，Bot 不能再回复，属于正常竞态
      if (err?.status === 409) {
        log.info('会话已转人工或已关闭，停止 Bot 回复', {
          session_id: maskId(sessionId)
        });
        return false;
      }
      stats.failed += 1;
      log.error('发送回复失败', { session_id: maskId(sessionId), err });
      throw err;
    }
  }

  /**
   * 回复侧兜底：Agent 输出里出现终端/私钥等“命令确实跑过”的痕迹时替换为安全话术，
   * 避免模型被提示注入绕过时把执行结果带出去。
   */
  // 内部系统提示（skill workshop / 运维提示）绝不允许发给访客：
  // 它们可能出现在与渠道共用同一 agent session 的对话里，被当成 final 转发出去。
  const INTERNAL_NOTICE_RE =
    /^\s*(Learned:|💾|Skill\b.*\b(updated|created|patched)|Say "undo"|OpenClaw (requires|warning)|\[\[)/i;

  function stripInternalNotices(text) {
    const kept = [];
    let skipping = false;
    for (const line of String(text || '').split('\n')) {
      if (INTERNAL_NOTICE_RE.test(line)) {
        // 内部提示通常是「首行 + 若干缩进续行」，整块丢弃，避免续行漏给访客
        skipping = true;
        continue;
      }
      if (skipping) {
        if (!line.trim() || /^\s{2,}/.test(line)) continue;
        skipping = false;
      }
      kept.push(line);
    }
    return kept.join('\n').trim();
  }

  function filterReply(text, sessionId, msgId) {
    // 来源标记已在 finalizeOutbound 里剥离；这里再兜一层，
    // 避免「[来源:本地] + 内部提示」把标记行当成正文残留发出去。
    const withoutNotices = stripInternalNotices(extractReplySource(text).text);
    if (!withoutNotices) {
      stats.filtered += 1;
      log.warn('Agent 输出为系统提示，已丢弃，改为兜底文案', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId)
      });
      // 不能返回空串：sendReply 会直接跳过，访客在预算内收不到任何回复
      return account.fallbackReply;
    }
    if (account.sanitizeAgentOutput === false) return withoutNotices;
    const verdict = inspectAgentReply(withoutNotices);
    if (!verdict.blocked) return withoutNotices;

    stats.filtered += 1;
    log.warn('Agent 回复包含执行痕迹，已替换为安全话术', {
      session_id: maskId(sessionId),
      msg_id: maskId(msgId),
      rule: verdict.ruleId
    });
    return DEFAULT_OUTPUT_BLOCK_REPLY;
  }

  // 访客级限流：同会话每 60s 最多 N 条，超限不进入 Agent，避免刷屏与配额消耗
  // 桶本身也要有上限：长期运行下会话数无限增长会让 Map 占满内存。
  const RATE_WINDOW_MS = 60_000;
  const RATE_BUCKET_MAX = 5000;
  const rateBuckets = new Map();
  function pruneRateBuckets(now) {
    // 先清已过窗口的会话（之后即便再有消息也是空桶，等价于重建）
    for (const [key, times] of rateBuckets) {
      const last = times.length ? times[times.length - 1] : 0;
      if (!last || now - last >= RATE_WINDOW_MS) rateBuckets.delete(key);
    }
    // 仍超限时按插入顺序（最久未活跃）淘汰
    while (rateBuckets.size > RATE_BUCKET_MAX) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
  }
  function allowRate(sessionId) {
    const limit = Number(account.rateLimitPerMinute) || 0;
    if (limit <= 0) return true;
    const now = Date.now();
    const hits = (rateBuckets.get(sessionId) || []).filter((t) => now - t < RATE_WINDOW_MS);
    // 重新 set 以刷新插入顺序：活跃会话不应被优先淘汰
    rateBuckets.delete(sessionId);
    if (hits.length >= limit) {
      rateBuckets.set(sessionId, hits);
      return false;
    }
    hits.push(now);
    rateBuckets.set(sessionId, hits);
    if (rateBuckets.size > RATE_BUCKET_MAX) pruneRateBuckets(now);
    return true;
  }

  async function dispatchToAgent(
    data,
    sessionId,
    msgId,
    text,
    visitorName,
    visitorId,
    deadline,
    hardDeadline
  ) {
    if (disposed) return;
    // 兼容两种注入结构：2026.10.x 顶层直出 routing/reply/session，旧版为 { channel } 嵌套
    const rt = runtime?.channel ?? runtime;
    if (!rt?.routing || !rt?.reply || !rt?.session) {
      throw new Error('OpenClaw channel runtime 不可用（缺少 routing/reply/session 适配器）');
    }
    if (typeof rt.reply.dispatchReplyWithBufferedBlockDispatcher !== 'function') {
      throw new Error(
        '当前 OpenClaw 版本缺少 dispatchReplyWithBufferedBlockDispatcher，请升级 OpenClaw'
      );
    }

    // 纯问候：直接回确定性接待语，不进入模型。
    // Agent 每轮准备上下文常耗 7–30s（system-prompt 占大头），问候走模型是
    // 「你好」被误判超时的主要原因；秒回也不占知识库检索与模型配额。
    // 斜杠转义始终生效，与「正文标注」开关解耦：否则访客发 /new、/model 会被宿主当文本命令执行。
    const safeText = toSafeCommandBody(text);
    const greeting = isGreetingText(safeText);
    if (account.greetingFastReply !== false && greeting) {
      const greetTenant = await loadTenant(sessionId, { stage: 'greeting' });
      stats.greeting += 1;
      await sendReply(sessionId, msgId, buildGreetingReply(greetTenant), 1, hardDeadline);
      log.info('纯问候直接秒回，未调用 Agent', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId)
      });
      return;
    }

    // 60s 窗口从消息到达服务端开始计时，排队等待也消耗预算。
    // 预算耗尽时不再调用 Agent，直接给访客一个确定性答复，避免再无谓占用模型资源。
    const remainingMs = Number.isFinite(deadline)
      ? deadline - Date.now()
      : account.replyTimeoutMs;
    if (remainingMs <= 0) {
      log.warn('回复预算已耗尽（排队耗时过长），直接发送兜底文案', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        budget_ms: account.replyTimeoutMs,
        remaining_ms: Math.round(remainingMs)
      });
      await sendReply(sessionId, msgId, account.fallbackReply, 1, hardDeadline);
      return;
    }

    const route = rt.routing.resolveAgentRoute({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      peer: { kind: 'direct', id: sessionId }
    });

    // 上一轮 dispatch 超时后可能仍在后台运行：同一会话再来消息时直接兜底，
    // 保证同一个 sessionKey 不会并发跑两轮 Agent。
    if (staleDispatches.has(route.sessionKey)) {
      stats.degraded += 1;
      log.warn('上一轮 Agent 仍未结束，本轮直接发送兜底文案', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        stale_sessions: staleDispatches.size
      });
      await sendReply(sessionId, msgId, account.fallbackReply, 1, hardDeadline);
      return;
    }
    // 全局悬挂轮次过多时暂停调用 Agent，避免模型配额与内存无界增长
    if (staleDispatches.size >= maxStaleDispatches) {
      stats.degraded += 1;
      log.error('悬挂的 Agent 轮次过多，暂停调用 Agent', {
        stale_sessions: staleDispatches.size,
        max_stale: maxStaleDispatches
      });
      await sendReply(sessionId, msgId, account.fallbackReply, 1, hardDeadline);
      return;
    }

    const storePath = rt.session.resolveStorePath?.(cfg.session?.store, {
      agentId: route.agentId
    });

    const senderId = visitorId || sessionId;
    const conversationLabel = `${visitorName || '访客'} (${sessionId})`;
    // 企业资料（企业名等）用于自我介绍：按 token 绑定的租户查询并缓存；
    // 查询失败时传 null，正文会回退成中性称呼，绝不使用平台名。
    const tenant = await loadTenant(sessionId, { stage: 'dispatch' });
    // 访客消息属于不可信外部输入：默认在正文上标注来源并附只读问答约束，
    // 同时把开头斜杠转义，避免访客消息被宿主当成斜杠命令执行。
    const guarded = account.guardAgentNotice !== false;

    // 知识库检索：服务端知识库是次优先来源（本地知识库优先）；
    // 同时记录命中情况，由出站侧根据 Agent 声明的来源决定是否追加说明。
    // 纯问候必然未命中，跳过检索可省掉最长 3s 的串行等待；
    // 此时也不记录知识库状态，出站不会给「你好」追加「知识库未收录」。
    // （仅关闭 greetingFastReply、问候仍交给模型时才会走到这里）
    const greetingOnly = greeting && account.skipKnowledgeForGreeting !== false;
    let knowledge = greetingOnly ? { matched: false, skipped: true } : null;
    if (typeof searchKnowledge === 'function' && !greetingOnly) {
      try {
        knowledge = await searchKnowledge(safeText);
      } catch (err) {
        // 检索失败 ≠ 未命中：标记为不可用，出站只说「AI 生成」
        knowledge = { matched: false, unavailable: true };
        log.warn('知识库检索失败，按不可用处理', {
          session_id: maskId(sessionId),
          error: err?.message
        });
      }
      recordKnowledge(sessionId, knowledge?.matched !== true, knowledge?.unavailable === true);
    }

    const tenantLabel = String(tenant?.tenant_name || '').trim() || '在线客服';
    const body = guarded
      ? buildGuardedBody({ visitorName, senderId, sessionId, text: safeText, tenant, knowledge })
      : `[${tenantLabel}] ${visitorName || '访客'} (visitor=${senderId}, session=${sessionId}):\n${GROUNDING_RULES}\n${buildKnowledgeNote(knowledge)}\n${safeText}`;

    const inboundCtx = rt.reply.finalizeInboundContext({
      Body: body,
      RawBody: text,
      // 注意：OpenClaw 2026.10.6 的模型输入取自 agentText/CommandBody（Body 会被覆盖），
      // 带标注的正文必须放在 CommandBody，否则「不可信输入 + 只读约束」等于没生效。
      CommandBody: body,
      From: sessionId,
      To: sessionId,
      SessionKey: route.sessionKey,
      AccountId: account.accountId,
      ChatType: 'direct',
      ConversationLabel: conversationLabel,
      SenderName: visitorName || '访客',
      SenderId: senderId,
      Provider: CHANNEL_ID,
      Surface: CHANNEL_ID,
      MessageSid: msgId,
      Timestamp: toTimestamp(data.send_time),
      OriginatingChannel: CHANNEL_ID,
      OriginatingTo: sessionId
    });

    // 先启动窗口计时器：即使会话存储或 Agent 卡住，也要在预算内结束本轮并释放队列。
    const graceMs = Math.max(0, Number(account.lateReplyGraceMs) || 0);
    const allowLateReply = graceMs > 0;
    let finalCount = 0;
    let timedOut = false;
    let lateSent = false;
    // 兜底发送的 Promise：迟到补发必须先等它落地，否则「补充：」可能抢在「抱歉」前面
    let fallbackDone = Promise.resolve();
    let stopped = false;
    let timer = null;
    let rejectDeadline;
    let released = false;
    const deadlinePromise = new Promise((_, reject) => {
      rejectDeadline = reject;
    });
    // 提前返回时也要消费超时 rejection，避免 unhandledRejection
    deadlinePromise.catch(() => {});

    // 登记本轮释放函数：dispose 时立即结束，避免停止账号后任务仍占住队列
    const release = (err) => {
      if (released) return;
      released = true;
      activeReleases.delete(release);
      rejectDeadline(err);
    };
    activeReleases.add(release);

    const clearReplyTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    timer = setTimeout(() => {
      if (stopped || released) return;
      timedOut = true;
      if (finalCount === 0) {
        log.warn('等待 Agent 回复超时，发送兜底文案', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          timeout_ms: account.replyTimeoutMs
        });
        // 兜底发送完成后再释放队列，保证同会话回复顺序；
        // 发送失败也必须释放，不能把队列卡死。
        fallbackDone = sendReply(
          sessionId,
          msgId,
          account.fallbackReply,
          1,
          hardDeadline
        )
          .then(
            () => release(new Error('Agent 回复超时')),
            (err) => {
              log.error('发送超时兜底失败', { session_id: maskId(sessionId), err });
              release(new Error('Agent 回复超时'));
            }
          )
          .catch(() => {});
      } else {
        log.warn('Agent 已回复但未结束，提前释放会话队列', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId)
        });
        release(new Error('Agent 回复超时'));
      }
    }, Math.max(1, remainingMs));
    timer.unref?.();

    if (typeof rt.session.recordInboundSession === 'function') {
      try {
        const recordPromise = Promise.resolve(
          rt.session.recordInboundSession({
            storePath,
            sessionKey: inboundCtx.SessionKey || route.sessionKey,
            ctx: inboundCtx,
            updateLastRoute: route.mainSessionKey
              ? {
                  sessionKey: route.mainSessionKey,
                  channel: CHANNEL_ID,
                  to: sessionId,
                  accountId: account.accountId
                }
              : undefined,
            onRecordError: (err) => {
              log.error('记录入站会话失败', { session_id: maskId(sessionId), err });
            }
          })
        );
        // 存储挂起时也要在窗口内结束，不能永久占住会话队列
        recordPromise.catch(() => {});
        await Promise.race([recordPromise, deadlinePromise]);
      } catch (err) {
        // dispose 也会 reject deadlinePromise，不能误判为“存储失败”继续调 Agent
        if (disposed) {
          clearReplyTimer();
          return;
        }
        if (timedOut) {
          clearReplyTimer();
          return;
        }
        // 会话存储失败不应阻断本轮 Agent 处理
        log.error('记录入站会话失败', { session_id: maskId(sessionId), err });
      }
    } else {
      log.warn('当前 OpenClaw 版本缺少 recordInboundSession，会话上下文可能不连续');
    }

    if (timedOut || disposed) {
      clearReplyTimer();
      return;
    }

    // 出站定稿：剥除来源标记，并按「本地 > 服务端 > 通用」的声明决定是否加说明。
    // 知识库状态只在首次出站时消费，多分块/多段回复不会重复追加。
    let knowledgeState;
    let knowledgeStateLoaded = false;
    const finalizeOutbound = (text) => {
      // 先解析并剥离来源标记，再做内部提示/执行痕迹过滤：
      // 否则只剩标记行的回复会被当成有效内容发出去。
      const parsed = extractReplySource(text);
      const filtered = filterReply(parsed.text, sessionId, msgId);
      // 兜底文案不是模型回答，不做知识库标注
      if (filtered === account.fallbackReply || filtered === DEFAULT_OUTPUT_BLOCK_REPLY) {
        return filtered;
      }
      if (!knowledgeStateLoaded) {
        knowledgeState = consumeKnowledge(sessionId);
        knowledgeStateLoaded = true;
      }
      // 主动消息（无入站记录）不标注
      if (!knowledgeState) return filtered;
      return finalizeReply(filtered, {
        serverMatched: knowledgeState.miss !== true,
        requireSource: account.knowledgeRequireSource !== false,
        unavailable: knowledgeState.unavailable === true,
        source: parsed.source
      });
    };

    const deliver = async (payload, info) => {
      if (disposed || stopped) return;
      if (!payload || payload.isReasoning === true) return;
      // tool / block 都是中间产物，只发最终回复，避免访客收到多段碎片
      if (info?.kind && info.kind !== 'final') return;

      const replyText = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!replyText) return;

      const text = finalizeOutbound(replyText);
      // 超时后到达的答案：宽限期内且访客没再追问时才补发，
      // 并加「补充：」前缀，避免看起来像答非所问。
      if (timedOut) {
        // 已经发过部分答案的，不再补发：访客已经看到一条，再补会变成碎片
        if (!allowLateReply || finalCount > 0) {
          if (!allowLateReply && finalCount === 0) {
            // 超时即弃：访客已收到兜底文案，这条答案没送达
            stats.expired += 1;
            log.warn('回复已超时，迟到答案未发送', {
              session_id: maskId(sessionId),
              msg_id: maskId(msgId)
            });
          } else {
            log.debug('迟到回复已有部分答案，丢弃', {
              session_id: maskId(sessionId),
              msg_id: maskId(msgId)
            });
          }
          return;
        }
        // 先等兜底落地：保证访客看到的顺序是「抱歉…」在前、「补充：…」在后
        await fallbackDone;
        if (lateSent || latestMsgBySession.get(sessionId) !== msgId) {
          stats.expired += 1;
          log.info('迟到回复已有更新消息，丢弃', {
            session_id: maskId(sessionId),
            msg_id: maskId(msgId),
            latest_msg_id: maskId(latestMsgBySession.get(sessionId))
          });
          return;
        }
        const lateOk = await sendReply(
          sessionId,
          msgId,
          `${LATE_REPLY_PREFIX}${text}`,
          1,
          hardDeadline,
          '-late'
        );
        if (!lateOk) {
          // 窗口已过/会话已转人工：sendReply 内部已计入 expired，不能记成“已补发”
          log.warn('迟到回复未送达', {
            session_id: maskId(sessionId),
            msg_id: maskId(msgId)
          });
          return;
        }
        lateSent = true;
        stats.lateReply += 1;
        log.info('Agent 迟到回复已补发', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          grace_ms: graceMs
        });
        return;
      }

      finalCount += 1;
      // 不在这里取消截止计时器：dispatch 可能在 final 之后继续挂起，
      // 仍需由计时器释放会话队列；正常结束时由 finally 清理。
      await sendReply(sessionId, msgId, text, finalCount, hardDeadline);
    };

    let dispatchResult;
    try {
      const dispatchPromise = Promise.resolve(
        rt.reply.dispatchReplyWithBufferedBlockDispatcher({
          ctx: inboundCtx,
          cfg,
          dispatcherOptions: {
            responsePrefix: '',
            deliver
          },
          replyOptions: { disableBlockStreaming: true }
        })
      );
      // 超时后 dispatch 仍可能继续运行并在之后 reject，提前消费避免 unhandledRejection
      dispatchPromise.catch(() => {});
      // 登记未结束的 dispatch：超时释放队列后，同会话新消息据此降级，不并发调用 Agent
      staleDispatches.set(route.sessionKey, dispatchPromise);
      const clearStale = () => {
        if (staleDispatches.get(route.sessionKey) === dispatchPromise) {
          staleDispatches.delete(route.sessionKey);
        }
        // 本轮 dispatch 彻底结束：迟到补发窗口随之关闭（宽限期内 deliver 已在结算前完成）
        if (latestMsgBySession.get(sessionId) === msgId) latestMsgBySession.delete(sessionId);
      };
      dispatchPromise.then(clearStale, clearStale);
      dispatchResult = await Promise.race([dispatchPromise, deadlinePromise]);
    } catch (err) {
      if (disposed) return;
      if (timedOut) {
        log.warn('Agent 处理超时，本轮已提前结束', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId)
        });
        return;
      }
      stopped = true;
      stats.failed += 1;
      log.error('Agent 处理失败', { session_id: maskId(sessionId), err });
      if (finalCount === 0) {
        await sendReply(sessionId, msgId, account.fallbackReply, 1, hardDeadline).catch(() => {});
      }
      return;
    } finally {
      clearReplyTimer();
      activeReleases.delete(release);
    }

    stopped = true;
    if (timedOut || finalCount > 0) return;

    // 某些版本只通过 queuedFinal 返回最终文本，deliver 不会收到 final
    const queued = normalizeQueuedFinal(dispatchResult?.queuedFinal);
    if (queued) {
      await sendReply(sessionId, msgId, finalizeOutbound(queued), 1, hardDeadline).catch(
        (err) => log.error('发送 queuedFinal 失败', { session_id: maskId(sessionId), err })
      );
      return;
    }

    if (account.fallbackOnEmpty) {
      log.warn('Agent 返回空回复，发送兜底文案', { session_id: maskId(sessionId) });
      await sendReply(sessionId, msgId, account.fallbackReply, 1, hardDeadline).catch((err) =>
        log.error('发送兜底文案失败', { session_id: maskId(sessionId), err })
      );
    }
  }

  async function processMessage(data, deadline, hardDeadline) {
    if (disposed) return;
    const msgId = String(data?.msg_id || '');
    const sessionId = String(data?.session_id || '');
    if (!msgId || !sessionId) {
      stats.ignored += 1;
      log.warn('收到缺少 msg_id/session_id 的事件，已忽略');
      return;
    }

    // 已收到会话事件（坐席接入/会话关闭）：排队中的旧消息不再进入 Agent
    if (isMuted(sessionId)) {
      stats.muted += 1;
      log.debug('会话已转人工或已关闭，跳过排队消息', { session_id: maskId(sessionId) });
      return;
    }

    // 只处理机器人阶段：已转人工/已关闭的会话不再由 Bot 接管
    const serveStatus = Number(data.serve_status ?? 0);
    const serveType = Number(data.serve_type ?? 0);
    if (serveStatus !== 0 || serveType === 2) {
      stats.ignored += 1;
      log.debug('非机器人阶段消息已忽略', {
        session_id: maskId(sessionId),
        serve_status: serveStatus,
        serve_type: serveType
      });
      return;
    }

    if (!isAllowed(data)) {
      stats.ignored += 1;
      log.info('访客不在 allowlist 中，已忽略', { session_id: maskId(sessionId) });
      return;
    }

    stats.received += 1;
    const msgType = Number(data.msg_type || 1);
    const text = String(data.content || '').trim();
    const visitorName = String(data.visitor_name || '访客');
    const visitorId = String(data.visitor_id || '');

    // 非文本消息：给出提示并按配置转人工
    if (msgType !== 1 && msgType !== 6) {
      await sendReply(sessionId, msgId, UNSUPPORTED_MESSAGE_HINT, 1, hardDeadline).catch(
        () => {}
      );
      if (account.transferOnUnsupported) {
        await transfer(sessionId, 'unsupported_message_type');
      }
      return;
    }

    if (!text) {
      stats.ignored += 1;
      return;
    }

    const keyword = matchTransferKeyword(text, account.autoTransferKeywords);
    if (keyword) {
      await transfer(sessionId, `keyword:${keyword}`);
      return;
    }

    // 访客输入护栏：命令执行、敏感路径、提示注入等命中后不交给 Agent，
    // 只回一句固定话术（Agent 连读都读不到，从源头断掉“执行命令”的可能）。
    if (account.blockCommandInput !== false) {
      const verdict = inspectVisitorText(text);
      if (verdict.blocked) {
        stats.blocked += 1;
        log.warn('访客消息命中命令/注入拦截，不进入 Agent', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          rule: verdict.ruleId,
          reason: verdict.reason
        });
        await sendReply(sessionId, msgId, account.commandBlockReply, 1, hardDeadline).catch(
          (err) =>
            log.error('发送拦截话术失败', { session_id: maskId(sessionId), err })
        );
        return;
      }
    }

    if (!allowRate(sessionId)) {
      stats.ignored += 1;
      log.warn('访客消息触发限流，未进入 Agent', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId)
      });
      await sendReply(sessionId, msgId, account.rateLimitReply, 1, hardDeadline).catch(() => {});
      return;
    }

    await dispatchToAgent(
      data,
      sessionId,
      msgId,
      text,
      visitorName,
      visitorId,
      deadline,
      hardDeadline
    );
  }

  function handle(data) {
    if (disposed) return;
    const msgId = String(data?.msg_id || '');
    const sessionId = String(data?.session_id || '');
    if (!msgId || !sessionId) {
      stats.ignored += 1;
      log.warn('收到缺少 msg_id/session_id 的事件，已忽略');
      return;
    }

    if (isDuplicate(msgId)) {
      stats.duplicates += 1;
      log.info('重复推送已忽略', { msg_id: maskId(msgId), session_id: maskId(sessionId) });
      return;
    }

    // 截止时间从消息到达时开始计算，排队等待不能顺延服务端 60s 回复窗口；
    // hardDeadline 是发送阶段也不能越过的硬限制。
    const deadline = Date.now() + account.replyTimeoutMs;
    // 开启宽限后，发送硬闸顺延到「预算 + 宽限」：兜底已经先发，
    // 迟到的答案作为「补充：」再发一条；关闭宽限时仍卡服务端窗口上沿。
    const graceMs = Math.max(0, Number(account.lateReplyGraceMs) || 0);
    const hardDeadline =
      graceMs > 0
        ? deadline + graceMs
        : deadline - account.replyTimeoutMs + HARD_REPLY_WINDOW_MS - WINDOW_SAFETY_MS;
    // 记录本会话最新消息：迟到的旧答案不能插到新问题后面
    // 先删再写：Map.set 不刷新插入顺序，活跃会话会一直停在“最老”而被误删
    latestMsgBySession.delete(sessionId);
    latestMsgBySession.set(sessionId, msgId);
    // 超出上限时删最久未活动的会话（Map 迭代顺序即插入顺序）
    if (latestMsgBySession.size > MAX_LATEST_SESSIONS) {
      const oldest = latestMsgBySession.keys().next().value;
      if (oldest !== undefined) latestMsgBySession.delete(oldest);
    }
    queue
      .run(sessionId, () => processMessage(data, deadline, hardDeadline))
      .catch((err) => {
        if (disposed) return;
        // 处理异常时回滚去重标记，允许服务端重推后重新处理
        seen.delete(msgId);
        stats.failed += 1;
        log.error('处理访客消息失败', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          err
        });
      });
  }

  return { handle, handleSessionEvent, stats, snapshot, queue, dispose };
}
