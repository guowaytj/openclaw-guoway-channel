/**
 * 果唯云客服 Bot WebSocket 客户端。
 *
 * 协议要点（服务端 handlers/bot、common/websocket）：
 *   - 同一 Bot 只保留最新一条 WebSocket，重复连接会踢掉旧连接；
 *   - 建连后首帧发送 GET /api/v1/bot/ping 完成认证，X-Request-ID 必须是合法 UUID；
 *   - 服务端每 60s 发 ping 保活，读超时 150s；ws 库会自动回 pong；
 *   - 通知事件：bot_message_receive（访客消息）、session_transfer（坐席接入）、
 *     session_closed（会话关闭）、bot_auth_revoked（授权吊销）。
 */
import WebSocket from 'ws';
import { ApiError, BotApi } from './bot-api.js';
import { maskId, sleep } from './util.js';
import { uuidv7 } from './uuid.js';

// 连续多次“连上就被踢”视为多实例占用同一 Bot，熔断后不再无休止互踢
const MAX_REPLACED_RETRIES = 5;

export class ImClient {
  constructor(
    account,
    { onMessage, onConnect, onDisconnect, onAuthRevoked, onBlocked, onSessionEvent, log } = {}
  ) {
    this.cfg = account;
    this.log = log;
    this.onMessage = onMessage;
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.onAuthRevoked = onAuthRevoked;
    this.onBlocked = onBlocked;
    this.onSessionEvent = onSessionEvent;

    this.http = new BotApi({
      baseUrl: account.baseUrl,
      botId: account.botId,
      botSecret: account.botSecret,
      log
    });
    this.ws = null;
    this.connected = false;
    this.stopping = false;
    this.loopPromise = null;
    // 每次 start 递增，用来让 stop 后残留的旧循环自动失效
    this.runId = 0;
    // 主动重建连接（如授权吊销）不算被其他实例抢占
    this.expectedClose = false;
    this.reconnectWake = null;
    this.reconnectDelay = account.reconnectMinMs;
    // 连续被其他实例抢占的次数
    this.replacedCount = 0;

    this.stats = {
      connects: 0,
      disconnects: 0,
      messages: 0,
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null
    };
  }

  get api() {
    return this.http;
  }

  start() {
    if (this.loopPromise) return this.loopPromise;
    this.stopping = false;
    // 运维重启（stop 后 start）要从最短退避重新开始，并重置互踢计数
    this.reconnectDelay = this.cfg.reconnectMinMs;
    this.replacedCount = 0;
    const runId = ++this.runId;
    const loop = this.runLoop(runId);
    this.loopPromise = loop;
    loop.then(
      () => {
        if (this.loopPromise === loop) this.loopPromise = null;
      },
      () => {
        if (this.loopPromise === loop) this.loopPromise = null;
      }
    );
    return loop;
  }

  async stop() {
    this.stopping = true;
    this.runId += 1;
    const loop = this.loopPromise;
    // 立即解绑，允许 stop 超时后重新 start；旧循环会因 runId 不匹配自行退出
    this.loopPromise = null;
    this.reconnectWake?.();
    if (this.ws) {
      try {
        this.ws.close(1000, 'channel shutdown');
      } catch {
        /* 忽略关闭异常 */
      }
    }
    if (loop) {
      await Promise.race([loop, sleep(3000, { unref: true })]).catch(() => {});
    }
    this.connected = false;
  }

  getStatus() {
    return {
      connected: this.connected,
      bot_id: maskId(this.cfg.botId),
      ws_url: this.cfg.wsUrl,
      ...this.stats
    };
  }

  // ---------------------------------------------------------------- 主循环

  async runLoop(runId = this.runId) {
    while (!this.stopping && runId === this.runId) {
      let result;
      try {
        if (!this.http.token) await this.http.fetchToken();
        result = await this.connectOnce(runId);
      } catch (err) {
        this.stats.lastError = err?.message || String(err);
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          // 凭证错误 / Bot 被禁用 / 密钥已重置：清空 token，按退避继续尝试（便于密钥轮换后自愈）
          this.http.token = '';
          this.log?.warn?.('Bot 凭证无效或已失效，稍后重试', {
            status: err.status,
            message: err.message
          });
        } else {
          this.log?.warn?.('WebSocket 连接异常，稍后重试', { err });
        }
      }
      if (this.stopping || runId !== this.runId) break;

      let delay;
      if (result?.likelyReplaced) {
        this.replacedCount += 1;
        if (this.replacedCount >= MAX_REPLACED_RETRIES) {
          this.log?.error?.('检测到多个实例占用同一 Bot，停止自动重连', {
            attempts: this.replacedCount
          });
          this.stopping = true;
          try {
            this.onBlocked?.('检测到多个实例占用同一 Bot，已停止自动重连');
          } catch (err) {
            this.log?.warn?.('onBlocked 回调异常', { err });
          }
          break;
        }
        // 两个实例同时连同一个 Bot 会互相踢下线；长退避 + 抖动，避免周期稳定的互踢
        this.reconnectDelay = this.cfg.reconnectMaxMs;
        delay = Math.round(this.cfg.reconnectMaxMs * (0.8 + Math.random() * 0.4));
        this.log?.warn?.('连接建立后立即被关闭，疑似其他实例占用同一 Bot，延长重连', {
          delay_ms: delay,
          consecutive: this.replacedCount
        });
      } else {
        this.replacedCount = 0;
        if (result && (result.durationMs >= 5000 || result.hadMessages)) {
          this.reconnectDelay = this.cfg.reconnectMinMs;
        }
        delay = this.nextDelay();
      }
      this.log?.info?.('准备重连', { delay_ms: delay });
      await this.waitBeforeReconnect(delay);
    }
  }

  /** 可被 stop() 立即唤醒的重连等待，避免停止后仍残留 30s 定时器。 */
  waitBeforeReconnect(ms) {
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.reconnectWake === finish) this.reconnectWake = null;
        resolve();
      };
      timer = setTimeout(finish, ms);
      this.reconnectWake = finish;
    });
  }

  nextDelay() {
    const { reconnectMinMs, reconnectMaxMs } = this.cfg;
    const base = Math.min(this.reconnectDelay, reconnectMaxMs);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, reconnectMaxMs);
    // ±20% 抖动，避免多实例同时重连
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  reconnectNow(reason) {
    if (!this.ws) return;
    this.expectedClose = true;
    this.log?.info?.('主动重建连接', { reason });
    try {
      this.ws.close(4001, reason);
    } catch {
      /* 忽略关闭异常 */
    }
  }

  // ---------------------------------------------------------------- WebSocket

  async connectOnce(runId = this.runId) {
    if (this.stopping || runId !== this.runId) return;
    // 每次连接独立记录主动关闭标记，避免上一次连接的标记污染本次连接
    this.expectedClose = false;

    const ws = new WebSocket(this.cfg.wsUrl, { handshakeTimeout: 15000 });
    this.ws = ws;
    let wasConnected = false;
    const messagesBefore = this.stats.messages;
    let expectedClose = false;

    const closed = new Promise((resolve) => {
      ws.once('close', (code, reason) => {
        const firstClose = this.ws === ws;
        if (firstClose) {
          expectedClose = this.expectedClose;
          this.expectedClose = false;
          this.ws = null;
          this.connected = false;
          this.stats.disconnects += 1;
          // 旧连接在新连接建立后才关闭时，不能把新连接的状态改成断开
          if (wasConnected && this.onDisconnect) {
            try {
              this.onDisconnect({ code, reason: String(reason || '') });
            } catch (err) {
              this.log?.warn?.('onDisconnect 回调异常', { err });
            }
          }
        }
        this.log?.info?.('WebSocket 已断开', { code, reason: String(reason || '') });
        resolve();
      });
    });

    const auth = new Promise((resolve, reject) => {
      const authReqId = uuidv7();
      let settled = false;

      const timer = setTimeout(() => {
        fail(new ApiError('WebSocket 认证超时'));
      }, 15000);

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new ApiError(String(err)));
      };

      ws.once('open', () => {
        try {
          ws.send(
            JSON.stringify({
              method: 'GET',
              path: '/api/v1/bot/ping',
              headers: {
                Authorization: `Bearer ${this.http.token}`,
                'X-Request-ID': authReqId
              }
            })
          );
        } catch (err) {
          fail(err);
        }
      });

      ws.on('message', (raw) => {
        let frame;
        try {
          frame = JSON.parse(raw.toString());
        } catch {
          return;
        }

        if (frame.type === 'resp') {
          const id = frame.headers?.['X-Request-ID'];
          if (id !== authReqId) return;
          const code = Number(frame.headers?.['X-Code'] ?? 0);
          if (code === 0 || code === 200) {
            succeed();
          } else {
            fail(
              new ApiError(`WebSocket 认证失败：${frame.headers?.['X-Msg'] || code}`, {
                status: code || 401
              })
            );
          }
          return;
        }

        // 旧连接在 stop/restart 后可能还有残留帧，不能影响新连接
        if (frame.type === 'notify' && !this.stopping && runId === this.runId) {
          this.handleNotify(frame);
        }
      });

      // 常驻 error 监听：认证阶段失败会中断本次连接；认证后仅记录，避免未处理的 error 事件导致进程退出
      ws.on('error', (err) => {
        this.stats.lastError = err?.message || String(err);
        if (!settled) {
          fail(new ApiError(`WebSocket 错误：${err?.message || err}`));
          return;
        }
        this.log?.warn?.('WebSocket 异常', { err });
      });

      ws.once('close', (code) => {
        if (!settled) {
          fail(new ApiError(`WebSocket 在认证前关闭（code=${code}）`));
        }
      });
    });

    try {
      await auth;
    } catch (err) {
      try {
        ws.terminate();
      } catch {
        /* 忽略 */
      }
      await closed;
      throw err;
    }

    // 认证响应与 bot_auth_revoked 通知可能同批到达：通知已请求重建时，
    // 不能再把状态改成 ready，否则会覆盖 blocked。
    if (this.stopping || runId !== this.runId || this.expectedClose) {
      try {
        ws.close(1000, 'channel shutdown');
      } catch {
        /* 忽略 */
      }
      await closed;
      return { durationMs: 0, hadMessages: false, likelyReplaced: false };
    }

    wasConnected = true;
    this.connected = true;
    const connectedAt = Date.now();
    this.stats.connects += 1;
    this.stats.lastConnectedAt = new Date().toISOString();
    this.stats.lastError = null;
    this.log?.info?.('WebSocket 已认证', { bot_id: maskId(this.cfg.botId) });
    try {
      this.onConnect?.();
    } catch (err) {
      this.log?.warn?.('onConnect 回调异常', { err });
    }

    await closed;

    const durationMs = Date.now() - connectedAt;
    const hadMessages = this.stats.messages > messagesBefore;
    return {
      durationMs,
      hadMessages,
      // 极短、没收到消息、也不是主动重建，通常是同一 Bot 被另一个实例抢占
      likelyReplaced: durationMs < 5000 && !hadMessages && !expectedClose
    };
  }

  handleNotify(frame) {
    if (frame.event === 'bot_auth_revoked') {
      this.log?.warn?.('Bot 授权已被吊销（禁用/删除/重置密钥），等待配置更新');
      try {
        this.onAuthRevoked?.();
      } catch (err) {
        this.log?.warn?.('onAuthRevoked 回调异常', { err });
      }
      // 清空 token 并断开，下一轮重新换 token；若 Bot 仍被禁用会按退避重试
      this.http.token = '';
      this.reconnectNow('bot auth revoked');
      return;
    }

    // 会话状态事件：坐席已接管或会话已关闭，Bot 应立刻停止接管该会话。
    // 这是加速通道：漏收也不会错发（发送接口本身会拒绝非机器人阶段的消息）。
    if (frame.event === 'session_transfer' || frame.event === 'session_closed') {
      const data = frame.data || {};
      Promise.resolve()
        .then(() => this.onSessionEvent?.(frame.event, data))
        .catch((err) => this.log?.error?.('会话事件回调异常', { err }));
      return;
    }

    if (frame.event !== 'bot_message_receive') {
      this.log?.debug?.('忽略通知事件', { event: frame.event });
      return;
    }

    this.stats.messages += 1;
    this.stats.lastMessageAt = new Date().toISOString();
    const data = frame.data || {};
    Promise.resolve()
      .then(() => this.onMessage?.(data))
      .catch((err) => this.log?.error?.('消息处理回调异常', { err }));
  }
}
