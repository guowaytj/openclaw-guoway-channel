/**
 * 出站适配器：OpenClaw 主动发消息 / Agent 回复统一走这里。
 *
 * deliveryMode=direct 表示 `to` 就是平台会话 ID（果唯云 session_id）。
 */
import { CHANNEL_ID, defaultGuowayAccountId, resolveGuowayAccount } from './config.js';
import { getBotApi } from './runtime-registry.js';
import { normalizeTarget } from './util.js';
import { uuidv7 } from './uuid.js';

export const guowayOutbound = {
  deliveryMode: 'direct',
  textChunkLimit: 2000,
  chunkerMode: 'markdown',

  sendText: async ({ cfg, to, text, accountId }) => {
    const sessionId = normalizeTarget(to);
    if (!sessionId) {
      throw new Error('guoway: 缺少发送目标（会话 ID）');
    }
    if (!String(text ?? '').trim()) {
      throw new Error('guoway: 消息内容为空');
    }

    const account = resolveGuowayAccount(cfg, accountId || defaultGuowayAccountId(cfg));
    if (!account.configured) {
      throw new Error(`guoway[${account.accountId}] 配置不完整：${account.configError}`);
    }

    const api = getBotApi(account);
    const clientMsgId = `oc-${uuidv7()}`;
    const result = await api.sendMessage({
      sessionId,
      content: String(text),
      msgType: account.msgType ?? 1,
      clientMsgId
    });

    return {
      channel: CHANNEL_ID,
      messageId: String(result?.msg_id || clientMsgId),
      meta: { sessionId, chunks: result?.chunks ?? 1 },
      target: { kind: 'conversation', id: sessionId }
    };
  }
};
