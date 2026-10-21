/**
 * 入站处理：把果唯云 Bot 推送的访客消息转成 OpenClaw 的入站上下文，交给 Agent 处理，
 * 再把 Agent 的最终回复通过 Bot HTTP 接口发回访客。
 *
 * 关键约束：
 *   - 服务端只给 Bot 45s 的回复窗口，超时会回退内置机器人/兜底提示；
 *   - 同一会话串行处理，避免回复乱序；
 *   - 只处理机器人阶段（serve_status=0 且 serve_type!=2）的消息；
 *   - client_msg_id 使用访客 msg_id，网络重试不会重复发消息。
 */
import { CHANNEL_ID } from './config.js';
import { maskId } from './util.js';

const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX = 5000;
const UNSUPPORTED_MESSAGE_HINT = '已收到您的文件/图片，正在为您转接人工客服，请稍候。';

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
  log
}) {
  const seen = new Map();
  const stats = {
    received: 0,
    ignored: 0,
    duplicates: 0,
    replied: 0,
    failed: 0,
    transferred: 0
  };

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
      await transferToHuman(sessionId);
      stats.transferred += 1;
      log.info('已转人工', { session_id: maskId(sessionId), reason });
      return true;
    } catch (err) {
      log.error('转人工失败', { session_id: maskId(sessionId), reason, err });
      return false;
    }
  }

  async function sendReply(sessionId, msgId, text, index) {
    const content = String(text || '').trim();
    if (!content) return false;

    const clientMsgId = index <= 1 ? msgId : `${msgId}-f${index}`;
    try {
      await sendMessage({ sessionId, content, msgType: 1, clientMsgId });
      stats.replied += 1;
      log.info('已回复访客', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        part: index,
        reply_len: content.length
      });
      return true;
    } catch (err) {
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

  async function dispatchToAgent(
    data,
    sessionId,
    msgId,
    text,
    visitorName,
    visitorId,
    deadline
  ) {
    const rt = runtime;
    if (!rt?.channel?.routing || !rt?.channel?.reply || !rt?.channel?.session) {
      throw new Error('OpenClaw channel runtime 不可用（缺少 routing/reply/session 适配器）');
    }
    if (typeof rt.channel.reply.dispatchReplyWithBufferedBlockDispatcher !== 'function') {
      throw new Error(
        '当前 OpenClaw 版本缺少 dispatchReplyWithBufferedBlockDispatcher，请升级 OpenClaw'
      );
    }

    // 45s 窗口从消息到达服务端开始计时，排队等待也消耗预算。
    // 排队已耗尽预算时不再调用 Agent，避免服务端已用兜底 FAQ 回复后又出现第二个答案。
    const remainingMs = Number.isFinite(deadline)
      ? deadline - Date.now()
      : account.replyTimeoutMs;
    if (remainingMs <= 0) {
      log.warn('消息排队已超过回复窗口，直接发送兜底文案', {
        session_id: maskId(sessionId),
        msg_id: maskId(msgId),
        reply_timeout_ms: account.replyTimeoutMs
      });
      await sendReply(sessionId, msgId, account.fallbackReply, 1).catch((err) =>
        log.error('发送兜底文案失败', { session_id: maskId(sessionId), err })
      );
      return;
    }

    const route = rt.channel.routing.resolveAgentRoute({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      peer: { kind: 'direct', id: sessionId }
    });

    const storePath = rt.channel.session.resolveStorePath?.(cfg.session?.store, {
      agentId: route.agentId
    });

    const senderId = visitorId || sessionId;
    const conversationLabel = `${visitorName || '访客'} (${sessionId})`;
    const body = `[果唯云客服] ${visitorName || '访客'} (visitor=${senderId}, session=${sessionId}):\n${text}`;

    const inboundCtx = rt.channel.reply.finalizeInboundContext({
      Body: body,
      RawBody: text,
      CommandBody: text,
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
    let finalCount = 0;
    let timedOut = false;
    let stopped = false;
    let timer = null;
    let rejectDeadline;
    const deadlinePromise = new Promise((_, reject) => {
      rejectDeadline = reject;
    });
    // 提前返回时也要消费超时 rejection，避免 unhandledRejection
    deadlinePromise.catch(() => {});

    const clearReplyTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    timer = setTimeout(() => {
      if (stopped) return;
      timedOut = true;
      if (finalCount === 0) {
        log.warn('等待 Agent 回复超时，发送兜底文案', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          timeout_ms: account.replyTimeoutMs
        });
        void sendReply(sessionId, msgId, account.fallbackReply, 1).catch(() => {});
      } else {
        log.warn('Agent 已回复但未结束，提前释放会话队列', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId)
        });
      }
      rejectDeadline(new Error('Agent 回复超时'));
    }, Math.max(1, remainingMs));
    timer.unref?.();

    if (typeof rt.channel.session.recordInboundSession === 'function') {
      try {
        const recordPromise = Promise.resolve(
          rt.channel.session.recordInboundSession({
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

    if (timedOut) {
      clearReplyTimer();
      return;
    }

    const deliver = async (payload, info) => {
      if (stopped || timedOut) return;
      if (!payload || payload.isReasoning === true) return;
      // tool / block 都是中间产物，只发最终回复，避免访客收到多段碎片
      if (info?.kind && info.kind !== 'final') return;

      const replyText = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!replyText) return;

      finalCount += 1;
      // 不在这里取消截止计时器：dispatch 可能在 final 之后继续挂起，
      // 仍需由计时器释放会话队列；正常结束时由 finally 清理。
      await sendReply(sessionId, msgId, replyText, finalCount);
    };

    let dispatchResult;
    try {
      const dispatchPromise = Promise.resolve(
        rt.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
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
      dispatchResult = await Promise.race([dispatchPromise, deadlinePromise]);
    } catch (err) {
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
        await sendReply(sessionId, msgId, account.fallbackReply, 1).catch(() => {});
      }
      return;
    } finally {
      clearReplyTimer();
    }

    stopped = true;
    if (timedOut || finalCount > 0) return;

    // 某些版本只通过 queuedFinal 返回最终文本，deliver 不会收到 final
    const queued = normalizeQueuedFinal(dispatchResult?.queuedFinal);
    if (queued) {
      await sendReply(sessionId, msgId, queued, 1).catch((err) =>
        log.error('发送 queuedFinal 失败', { session_id: maskId(sessionId), err })
      );
      return;
    }

    if (account.fallbackOnEmpty) {
      log.warn('Agent 返回空回复，发送兜底文案', { session_id: maskId(sessionId) });
      await sendReply(sessionId, msgId, account.fallbackReply, 1).catch((err) =>
        log.error('发送兜底文案失败', { session_id: maskId(sessionId), err })
      );
    }
  }

  async function processMessage(data, deadline) {
    const msgId = String(data?.msg_id || '');
    const sessionId = String(data?.session_id || '');
    if (!msgId || !sessionId) {
      stats.ignored += 1;
      log.warn('收到缺少 msg_id/session_id 的事件，已忽略');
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
      await sendReply(sessionId, msgId, UNSUPPORTED_MESSAGE_HINT, 1).catch(() => {});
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

    await dispatchToAgent(data, sessionId, msgId, text, visitorName, visitorId, deadline);
  }

  function handle(data) {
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

    // 截止时间从消息到达时开始计算，排队等待不能顺延服务端 45s 回复窗口
    const deadline = Date.now() + account.replyTimeoutMs;
    queue
      .run(sessionId, () => processMessage(data, deadline))
      .catch((err) => {
        stats.failed += 1;
        log.error('处理访客消息失败', {
          session_id: maskId(sessionId),
          msg_id: maskId(msgId),
          err
        });
      });
  }

  return { handle, stats, queue };
}
