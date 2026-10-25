/**
 * 会话级知识库状态：入站时记录服务端知识库命中情况，出站时读取一次。
 *
 * 出站侧据此区分三件事：
 *   - 有入站记录：这是对某条访客提问的回复，需要按来源标注；
 *   - 无入站记录：Agent 主动发消息 / cron 通知，不做知识库标注；
 *   - 记录已过期：同样按“无记录”处理，避免很久以后误标。
 */
const TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 1000;

const entries = new Map(); // sessionId -> { miss: boolean, unavailable: boolean, expireAt: number }

/** 记录本次入站消息的服务端知识库结果（未命中 / 接口不可用）。 */
export function recordKnowledge(sessionId, miss, unavailable) {
  const key = String(sessionId ?? '');
  if (!key) return;
  entries.set(key, {
    miss: miss === true,
    unavailable: unavailable === true,
    expireAt: Date.now() + TTL_MS
  });
  if (entries.size <= MAX_SESSIONS) return;
  const now = Date.now();
  for (const [id, entry] of entries) {
    if (entry.expireAt <= now) entries.delete(id);
  }
  while (entries.size > MAX_SESSIONS) {
    entries.delete(entries.keys().next().value);
  }
}

/**
 * 读取并消费状态；没有入站记录（主动消息、cron）时返回 null。
 * @returns {{ miss: boolean, unavailable: boolean } | null}
 */
export function consumeKnowledge(sessionId) {
  const key = String(sessionId ?? '');
  if (!key) return null;
  const entry = entries.get(key);
  if (!entry) return null;
  entries.delete(key);
  if (entry.expireAt <= Date.now()) return null;
  return { miss: entry.miss, unavailable: entry.unavailable === true };
}

/** 仅供测试：清空状态。 */
export function resetKnowledgeState() {
  entries.clear();
}
