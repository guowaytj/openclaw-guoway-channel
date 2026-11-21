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

// 指标快照写入账号状态的间隔：一分钟一次，既不丢可观测性，也不会把状态写刷爆
const METRICS_INTERVAL_MS = 60000;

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

      // 2026.10.x 起 ctx.channelRuntime 直接是 channel runtime（routing/reply/session 在顶层）；
      // 旧版宿主在外面包了一层 { channel }，这里统一归一化，两种结构都能跑。
      const runtime = ctx.channelRuntime?.channel ?? ctx.channelRuntime;
      if (!runtime?.routing || !runtime?.reply || !runtime?.session) {
        throw new Error(
          'OpenClaw channel runtime 不可用：宿主未注入 channelRuntime（需要 OpenClaw >= 2026.8.1，且插件通过 api.registerChannel 注册）'
        );
      }

      const patchStatus = (patch) => {
        // 本地快照是唯一权威状态：不依赖宿主 getStatus 的同步性（异步写入时
        // 会把 blocked 误判成 ready，进而被 close 回调改回 recovering）
        statusCache = { ...statusCache, ...patch, accountId: account.accountId };
        if (typeof ctx.setStatus === 'function') ctx.setStatus({ ...statusCache });
      };

      const queue = new KeyedQueue({ concurrency: account.maxConcurrency });
      let client;
      let stopped = false;
      // 授权吊销后直到重连成功前，close 回调不得改写 lifecycle
      let authBlocked = false;
      // 保留宿主启动时已有的字段，后续以本地快照为准
      let statusCache = typeof ctx.getStatus === 'function' ? { ...(ctx.getStatus() || {}) } : {};

      const inbound = createInboundHandler({
        cfg: ctx.cfg,
        account,
        runtime,
        queue,
        sendMessage: (params) => client.api.sendMessage(params),
        transferToHuman: (sessionId) => client.api.transferToHuman(sessionId),
        // 企业资料用于自我介绍；client 在下方创建，闭包在收到消息时求值
        getTenantInfo: () => client?.api?.ensureTenant?.() ?? null,
        // 知识库检索：命中时交给 Agent 优先作答，未命中由出站侧追加 AI 生成说明
        searchKnowledge: (text) => client?.api?.searchKnowledge?.(text) ?? null,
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
          authBlocked = false;
          patchStatus({
            running: true,
            connected: true,
            lifecycle: 'ready',
            lastConnectedAt: now(),
            lastError: null
          });
          log.info('Bot 已连接', { ws_url: account.wsUrl });
          // 预热企业资料：首条消息的自我介绍需要，失败不阻塞连接
          client.api.ensureTenant().catch(() => {});
        },
        onDisconnect: () => {
          if (stopped) return;
          // 授权吊销后的 close 不能把 blocked 覆盖成 recovering
          if (authBlocked) return;
          patchStatus({ connected: false, lifecycle: 'recovering' });
        },
        onSessionEvent: (event, data) => {
          if (stopped) return;
          inbound.handleSessionEvent(event, data);
        },
        onAuthRevoked: () => {
          if (stopped) return;
          authBlocked = true;
          patchStatus({
            connected: false,
            lifecycle: 'blocked',
            lastError: 'Bot 授权已被吊销（禁用/删除/重置密钥）'
          });
        },
        onBlocked: (reason) => {
          if (stopped) return;
          authBlocked = true;
          patchStatus({
            connected: false,
            lifecycle: 'blocked',
            lastError: reason
          });
        }
      });

      registerRuntimeClient(account.accountId, client);

      // 指标快照：每分钟把 inbound 计数写进账号状态，
      // `openclaw channels status --json` / 宿主状态接口可直接采集
      const metricsTimer = setInterval(() => {
        if (stopped) return;
        patchStatus({ metrics: inbound.snapshot() });
      }, METRICS_INTERVAL_MS);
      metricsTimer.unref?.();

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

      // 防御性兜底：runLoop 内部自愈，正常不会 reject；blocked 状态由
      // onAuthRevoked / onBlocked 上报，这里只处理意外的循环崩溃。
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
        // 先落一次最终快照，再静默入站（停止后的计数不会再变化）
        clearInterval(metricsTimer);
        patchStatus({ metrics: inbound.snapshot() });
        // 先静默入站：丢弃排队任务，并阻止在飞轮次继续回复访客
        inbound.dispose();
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
        // 2026.10.x 起，宿主把 startAccount 的“返回”当作账号生命周期的结束：
        // 立刻 return 会被判定为 “channel exited without an error”，进而进入
        // 自动重启循环，WebSocket 每轮都被拆掉，消息永远发不出去。
        // 因此这里挂起到 abort（宿主停止/重启账号时触发）再返回。
        await new Promise((resolve) => {
          ctx.abortSignal.addEventListener('abort', resolve, { once: true });
        });
      }

      return { stop };
    }
  };
}
