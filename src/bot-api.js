/**
 * 果唯云客服 Bot HTTP 协议客户端。
 *
 * 只负责 HTTP：换取 token、发送消息、转人工、拉取历史、健康探测。
 * WebSocket 连接由 ImClient 负责，出站场景（没有运行中的 Gateway）也能独立使用。
 */
import { chunkText, maskId } from './util.js';

export class ApiError extends Error {
  constructor(message, { status = 0, code = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export class BotApi {
  constructor({ baseUrl, botId, botSecret, log, timeoutMs = 15000, chunkLimit = 2000 }) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.botId = String(botId || '');
    this.botSecret = String(botSecret || '');
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.chunkLimit = chunkLimit;
    this.token = '';
    this.tenant = null;
    this.tenantFetchedAt = 0;
    this.knowledgeDisabledUntil = 0;
  }

  async fetchToken({ timeoutMs = this.timeoutMs } = {}) {
    const data = await this.request('/api/v1/bot/token', {
      method: 'POST',
      auth: false,
      body: { bot_id: this.botId, bot_secret: this.botSecret },
      timeoutMs
    });
    if (!data?.token) throw new ApiError('token 接口未返回 token');
    this.token = data.token;
    this.log?.info?.('已获取 Bot token', { bot_id: maskId(this.botId) });
    return this.token;
  }

  /**
   * 获取 Bot 所属企业资料（企业名、机器人名、欢迎语、工作时间），供自我介绍使用。
   * 按 TTL 缓存；失败时返回 null，调用方用中性称呼兜底，且不会每条消息都重试。
   */
  async ensureTenant({ ttlMs = 10 * 60 * 1000, timeoutMs = 5000 } = {}) {
    // 失败时 tenant 为 null，但 tenantFetchedAt 已写入：同样在 TTL 内不再重试
    if (this.tenantFetchedAt && Date.now() - this.tenantFetchedAt < ttlMs) return this.tenant;
    try {
      const data = await this.request('/api/v1/bot/tenant', { timeoutMs });
      this.tenant = data && typeof data === 'object' ? data : null;
    } catch (err) {
      // 服务端未升级或临时故障时不能阻塞访客消息
      this.tenant = null;
      this.log?.warn?.('获取企业信息失败，自我介绍使用中性称呼', { error: err?.message });
    } finally {
      this.tenantFetchedAt = Date.now();
    }
    return this.tenant;
  }

  /**
   * 按访客问题检索企业知识库（FAQ）。
   * 命中返回 { matched: true, match_type, faq }；真未命中返回 { matched: false }；
   * 接口不可用（旧服务端/网络故障/熔断中）返回 { matched: false, unavailable: true }，
   * 出站侧会只说「AI 生成」，不谎称“知识库未收录”。
   */
  async searchKnowledge(text, { timeoutMs = 3000 } = {}) {
    const q = String(text ?? '').trim();
    if (!q) return { matched: false, unavailable: true };
    // 服务端未升级时避免每条消息都重试
    if (this.knowledgeDisabledUntil && Date.now() < this.knowledgeDisabledUntil) {
      return { matched: false, unavailable: true };
    }
    try {
      const data = await this.request(
        `/api/v1/bot/knowledge/search?q=${encodeURIComponent(q.slice(0, 500))}`,
        { timeoutMs }
      );
      if (!data || typeof data !== 'object') return { matched: false, unavailable: true };
      return data;
    } catch (err) {
      this.knowledgeDisabledUntil = Date.now() + 5 * 60 * 1000;
      this.log?.warn?.('知识库检索不可用，5 分钟内按不可用处理', { error: err?.message });
      return { matched: false, unavailable: true };
    }
  }

  async request(path, { method = 'GET', body, auth = true, timeoutMs = this.timeoutMs } = {}) {
    // token 在计时器启动前获取，避免换 token 的耗时挤占业务请求的超时预算；
    // 发送阶段换 token 同样受剩余窗口约束。
    if (auth && !this.token) await this.fetchToken({ timeoutMs });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (auth) headers.Authorization = `Bearer ${this.token}`;

      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });

      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new ApiError(`接口返回非 JSON（HTTP ${res.status}）`, { status: res.status });
      }

      if (!res.ok) {
        throw new ApiError(json.message || `HTTP ${res.status}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      if (json.code !== 0 && json.code !== 200) {
        throw new ApiError(json.message || `业务错误 code=${json.code}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      return json.data ?? {};
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new ApiError(`请求超时：${path}`, { status: 0 });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 发送文本回复。长文本自动分块，每块使用独立的 client_msg_id 保证幂等。
   * timeoutMs/deadline 用于把发送阶段控制在服务端回复窗口内。
   * @returns {Promise<{ msg_id?: string, session_id?: string, chunks: number }>}
   */
  async sendMessage({
    sessionId,
    content,
    msgType = 1,
    clientMsgId,
    timeoutMs = this.timeoutMs,
    deadline
  }) {
    const text = String(content ?? '');
    if (!text.trim()) throw new ApiError('回复内容为空');

    const chunks = chunkText(text, this.chunkLimit);
    const rawId = clientMsgId ? String(clientMsgId) : '';
    // 预留 -c<N> 后缀空间；服务端限制 client_msg_id 最长 64 字符
    const baseId = rawId.slice(0, 56);
    const usedIds = new Set();
    const makeClientMsgId = (candidate) => {
      let id = candidate.slice(0, 64);
      let suffix = 1;
      // 兜底去重：极端情况下原始 ID 可能与分块 ID 撞车
      while (usedIds.has(id)) {
        const tag = `-${suffix}`;
        id = `${candidate.slice(0, 64 - tag.length)}${tag}`;
        suffix += 1;
      }
      usedIds.add(id);
      return id;
    };

    let first = null;
    for (let i = 0; i < chunks.length; i++) {
      // 越过硬窗口后不再发送剩余分块：服务端内置兜底已经生效，继续发只会造成双重答案
      if (Number.isFinite(deadline) && Date.now() >= deadline) {
        const err = new ApiError('已超过回复窗口，停止发送剩余分块', { status: 0 });
        err.windowExpired = true;
        throw err;
      }
      // 分块各自使用独立 ID 保证幂等，且不会因截断退化成同一个 ID
      const id = rawId
        ? makeClientMsgId(i === 0 ? (rawId.length <= 64 ? rawId : baseId) : `${baseId}-c${i + 1}`)
        : undefined;
      // 每块都按当前剩余窗口重新计算超时，避免多块叠加把总耗时推过硬窗口
      const chunkTimeoutMs = Number.isFinite(deadline)
        ? Math.max(1, Math.min(timeoutMs, deadline - Date.now()))
        : timeoutMs;
      const data = await this.#sendOnce({
        sessionId,
        content: chunks[i],
        msgType,
        clientMsgId: id,
        timeoutMs: chunkTimeoutMs
      });
      if (!first) first = data;
    }
    return { ...(first || {}), chunks: chunks.length };
  }

  async #sendOnce({ sessionId, content, msgType, clientMsgId, timeoutMs }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request('/api/v1/bot/messages', {
          method: 'POST',
          body: {
            session_id: sessionId,
            content,
            msg_type: msgType,
            client_msg_id: clientMsgId
          },
          timeoutMs
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.log?.warn?.('发送消息遇到 401，刷新 token 后重试', {
            session_id: maskId(sessionId)
          });
          this.token = '';
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('发送消息失败：重试后仍未成功');
  }

  async transferToHuman(sessionId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request(
          `/api/v1/bot/sessions/${encodeURIComponent(sessionId)}/transfer`,
          { method: 'POST', body: {} }
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.token = '';
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('转人工失败：重试后仍未成功');
  }

  async getMessages(sessionId, { page = 1, pageSize = 20 } = {}) {
    const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    const data = await this.request(
      `/api/v1/bot/sessions/${encodeURIComponent(sessionId)}/messages?${qs.toString()}`
    );
    return Array.isArray(data.list) ? data.list : [];
  }

  /** 健康检查：验证凭证并返回 Bot 在线状态；token 失效时自动刷新重试一次。 */
  async ping({ timeoutMs } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request('/api/v1/bot/ping', { timeoutMs });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.token = '';
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('ping 失败：重试后仍未成功');
  }
}
