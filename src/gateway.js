/**
 * Gateway 生命周期：每个账号启动一条 Bot WebSocket，收到消息后交给 inbound 处理。
 *
 * 说明：startAccount 不等待“连接成功”再返回，避免果唯云服务端不可用时阻塞整个
 * Gateway 启动；连接失败会写状态并按指数退避重试，可通过 channels status --probe 诊断。
 */
import { defaultGuowayAccountId, resolveGuowayAccount } from './config.js';
import { createInboundHandler } from './inbound.js';
import { ImClient } from './im-client.js';
import { createChannelLogger } from './logger.js';
import { KeyedQueue } from './queue.js';
import { registerRuntimeClient, unregisterRuntimeClient } from './runtime-registry.js';
import { maskId } from './util.js';

// ChannelAccountSnapshot 的时间字段是毫秒时间戳，不是 ISO 字符串
function now() {
  return Date.now();
}

export function createGuowayGateway() {
  return {
    startAccount: async (ctx) => {
      // 宿主已按 config.resolveAccount 解析过账号时直接复用，避免重复合并配置
      const account =
        ctx.account ||
        resolveGuowayAccount(ctx.cfg, ctx.accountId || defaultGuowayAccountId(ctx.cfg));
      const log = createChannelLogger(ctx.log, {
        accountId: account.accountId,
        level: account.logLevel
      });

      if (!account.enabled) {
        log.info('账号已禁用，跳过启动');
        return { stop: async () => {} };
      }
      if (!account.configured) {
        throw new Error(`guoway[${account.accountId}] 配置不完整：${account.configError}`);
      }

      const runtime = ctx.channelRuntime;
      if (!runtime?.channel?.routing || !runtime?.channel?.reply) {
        throw new Error(
          'OpenClaw channel runtime 不可用：请确认 OpenClaw 版本 >= 2026.8.1，且插件通过 api.registerChannel 注册'
        );
      }

      const patchStatus = (patch) => {
        if (typeof ctx.setStatus !== 'function') return;
        const current = typeof ctx.getStatus === 'function' ? ctx.getStatus() || {} : {};
        ctx.setStatus({ ...current, ...patch, accountId: account.accountId });
      };

      const queue = new KeyedQueue({ concurrency: account.maxConcurrency });
      let client;
      let stopped = false;

      const inbound = createInboundHandler({
        cfg: ctx.cfg,
        account,
        runtime,
        queue,
        sendMessage: (params) => client.api.sendMessage(params),
        transferToHuman: (sessionId) => client.api.transferToHuman(sessionId),
        log
      });

      client = new ImClient(account, {
        log,
        onMessage: (data) => {
          if (stopped) return;
          patchStatus({ lastInboundAt: now() });
          inbound.handle(data);
        },
        onConnect: () => {
          if (stopped) return;
          patchStatus({
            running: true,
            connected: true,
            lifecycle: 'ready',
            lastConnectedAt: now(),
            lastError: null
          });
          log.info('Bot 已连接', { ws_url: account.wsUrl });
        },
        onDisconnect: () => {
          if (stopped) return;
          // 授权吊销后的 close 不能把 blocked 覆盖成 recovering
          const current = typeof ctx.getStatus === 'function' ? ctx.getStatus() || {} : {};
          if (current.lifecycle === 'blocked') return;
          patchStatus({ connected: false, lifecycle: 'recovering' });
        },
        onAuthRevoked: () => {
          if (stopped) return;
          patchStatus({
            connected: false,
            lifecycle: 'blocked',
            lastError: 'Bot 授权已被吊销（禁用/删除/重置密钥）'
          });
        }
      });

      registerRuntimeClient(account.accountId, client);

      patchStatus({
        accountId: account.accountId,
        running: true,
        connected: false,
        lifecycle: 'starting',
        lastStartAt: now(),
        lastError: null,
        baseUrl: account.baseUrl,
        botId: maskId(account.botId),
        dmPolicy: account.dmPolicy
      });

      log.info('启动 Bot WebSocket 客户端', {
        base_url: account.baseUrl,
        ws_url: account.wsUrl,
        bot_id: maskId(account.botId),
        dm_policy: account.dmPolicy,
        reply_timeout_ms: account.replyTimeoutMs,
        max_concurrency: account.maxConcurrency
      });

      client.start().catch((err) => {
        if (stopped) return;
        log.error('Bot 客户端主循环异常退出', { err });
        patchStatus({
          running: false,
          connected: false,
          lifecycle: 'blocked',
          lastError: err?.message || String(err)
        });
      });

      const stop = async () => {
        if (stopped) return;
        stopped = true;
        log.info('正在停止 Bot 客户端');
        unregisterRuntimeClient(account.accountId, client);
        try {
          await client.stop();
        } finally {
          patchStatus({
            running: false,
            connected: false,
            lifecycle: 'stopped',
            lastStopAt: now()
          });
          log.info('Bot 客户端已停止');
        }
      };

      if (ctx.abortSignal) {
        if (ctx.abortSignal.aborted) {
          await stop();
          return { stop };
        }
        ctx.abortSignal.addEventListener('abort', () => void stop(), { once: true });
      }

      return { stop };
    }
  };
}
