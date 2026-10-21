import test from 'node:test';
import assert from 'node:assert/strict';

import register, { guowayPlugin } from '../index.js';
import { BotApi } from '../src/bot-api.js';
import { ImClient } from '../src/im-client.js';
import { createInboundHandler } from '../src/inbound.js';
import { KeyedQueue } from '../src/queue.js';
import {
  defaultGuowayAccountId,
  inspectGuowayAccount,
  listGuowayAccountIds,
  resolveGuowayAccount
} from '../src/config.js';
import {
  getBotApi,
  registerRuntimeClient,
  unregisterRuntimeClient
} from '../src/runtime-registry.js';
import { chunkText, maskId, normalizeTarget } from '../src/util.js';
import { startMockBot } from './mock-bot.mjs';

// 避免开发者本机环境变量干扰配置断言
delete process.env.GUOWAY_BASE_URL;
delete process.env.GUOWAY_BOT_ID;
delete process.env.GUOWAY_BOT_SECRET;

const silentLog = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeout = 5000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(interval);
  }
  throw new Error('waitFor 超时');
}

function makeCfg(baseUrl, overrides = {}) {
  return {
    channels: {
      guoway: {
        baseUrl,
        botId: 'bot-mock',
        botSecret: 'secret-mock',
        replyTimeoutMs: 5000,
        fallbackOnEmpty: false,
        autoTransferKeywords: ['转人工'],
        ...overrides
      }
    }
  };
}

function createFakeRuntime({
  reply = null,
  noDeliver = false,
  queuedFinal,
  hang = false
} = {}) {
  const calls = { finalized: [], recorded: [], dispatched: [] };

  const runtime = {
    channel: {
      routing: {
        resolveAgentRoute: ({ channel, peer }) => ({
          agentId: 'main',
          sessionKey: `agent:main:${channel}:direct:${peer.id}`,
          mainSessionKey: 'agent:main:main'
        })
      },
      session: {
        resolveStorePath: () => '/tmp/guoway-test-sessions.json',
        recordInboundSession: async (args) => {
          calls.recorded.push(args);
        }
      },
      reply: {
        finalizeInboundContext: (ctx) => {
          calls.finalized.push(ctx);
          return { ...ctx };
        },
        dispatchReplyWithBufferedBlockDispatcher: async ({ ctx, dispatcherOptions }) => {
          calls.dispatched.push(ctx);
          if (hang) return new Promise(() => {});
          if (!noDeliver) {
            // 中间块必须被插件丢弃，不能发给访客
            await dispatcherOptions.deliver({ text: '中间过程块' }, { kind: 'block' });
            await dispatcherOptions.deliver(
              { text: reply ?? `Echo: ${ctx.RawBody}` },
              { kind: 'final' }
            );
          }
          return { queuedFinal, counts: noDeliver ? { final: 0 } : { final: 1 } };
        }
      }
    }
  };

  return { runtime, calls };
}

function createUnitInbound({
  accountPatch = {},
  runtimeOptions = {},
  sendMessage,
  transferToHuman
} = {}) {
  const cfg = makeCfg('http://127.0.0.1:1', accountPatch);
  const account = { ...resolveGuowayAccount(cfg, 'default'), ...accountPatch };
  const queue = new KeyedQueue({ concurrency: 2 });
  const sends = [];
  const transfers = [];
  const { runtime, calls } = createFakeRuntime(runtimeOptions);

  const inbound = createInboundHandler({
    cfg,
    account,
    runtime,
    queue,
    sendMessage:
      sendMessage ||
      (async (params) => {
        sends.push(params);
        return { msg_id: 'srv-unit' };
      }),
    transferToHuman:
      transferToHuman ||
      (async (sessionId) => {
        transfers.push(sessionId);
        return {};
      }),
    log: silentLog
  });

  return { inbound, sends, transfers, calls, account, cfg, runtime };
}

let msgSeq = 0;
function makeMessage(overrides = {}) {
  msgSeq += 1;
  return {
    msg_id: `msg-${msgSeq}`,
    session_id: 'sess-1',
    visitor_id: 'visitor-1',
    visitor_name: '访客',
    serve_status: 0,
    serve_type: 0,
    msg_type: 1,
    content: '你好',
    send_time: new Date().toISOString(),
    ...overrides
  };
}

// ------------------------------------------------------------------ 配置 / 工具

test('配置：单账号、多账号合并、默认值与校验', () => {
  const cfg = {
    channels: {
      guoway: {
        baseUrl: 'https://kf.example.com/',
        botId: 'bot-1',
        botSecret: 'secret-1',
        replyTimeoutMs: 999999,
        autoTransferKeywords: '转人工, 人工',
        accounts: {
          sales: {
            botId: 'bot-2',
            botSecret: 'secret-2',
            dmPolicy: 'allowlist',
            allowFrom: ['v1']
          }
        }
      }
    }
  };

  const main = resolveGuowayAccount(cfg, 'default');
  assert.equal(main.baseUrl, 'https://kf.example.com');
  assert.equal(main.wsUrl, 'wss://kf.example.com/ws');
  assert.equal(main.replyTimeoutMs, 43000);
  assert.deepEqual(main.autoTransferKeywords, ['转人工', '人工']);
  assert.equal(main.configured, true);

  const sales = resolveGuowayAccount(cfg, 'sales');
  assert.equal(sales.botId, 'bot-2');
  assert.equal(sales.dmPolicy, 'allowlist');
  assert.deepEqual(sales.allowFrom, ['v1']);
  assert.equal(sales.baseUrl, 'https://kf.example.com');

  assert.deepEqual(listGuowayAccountIds(cfg), ['sales']);
  assert.equal(defaultGuowayAccountId(cfg), 'sales');
  assert.equal(inspectGuowayAccount(cfg, 'sales').botSecret, undefined);

  assert.deepEqual(
    listGuowayAccountIds({ channels: { guoway: { botId: 'b', botSecret: 's' } } }),
    ['default']
  );

  const bad = resolveGuowayAccount(
    { channels: { guoway: { baseUrl: 'ftp://example.com' } } },
    'default'
  );
  assert.equal(bad.configured, false);
  assert.match(bad.configError, /http:\/\/ 或 https:\/\//);
  assert.match(bad.configError, /缺少 botId/);

  // 大写 scheme 也必须生成合法的 wss://，不能变成 wsS://
  const upper = resolveGuowayAccount(
    {
      channels: {
        guoway: { baseUrl: 'HTTPS://KF.EXAMPLE.COM', botId: 'b', botSecret: 's' }
      }
    },
    'default'
  );
  assert.equal(upper.wsUrl, 'wss://KF.EXAMPLE.COM/ws');

  // defaultAccount 指向不存在的账号时回退到真实账号，不能解析出幽灵账号
  const ghost = {
    channels: {
      guoway: {
        defaultAccount: 'ghost',
        accounts: { sales: { botId: 'bot-2', botSecret: 'secret-2' } }
      }
    }
  };
  assert.equal(defaultGuowayAccountId(ghost), 'sales');
});

test('配置：删除 default 账号保留 accounts 下的其他账号', () => {
  const cfg = {
    channels: {
      guoway: {
        baseUrl: 'https://kf.example.com',
        botId: 'bot-default',
        botSecret: 'secret-default',
        defaultAccount: 'default',
        accounts: {
          sales: { botId: 'bot-sales', botSecret: 'secret-sales' }
        }
      }
    }
  };

  const next = guowayPlugin.config.deleteAccount({ cfg, accountId: 'default' });
  assert.equal(next.channels.guoway.accounts.sales.botId, 'bot-sales');
  assert.equal(next.channels.guoway.botId, undefined);
  assert.equal(next.channels.guoway.botSecret, undefined);
  assert.equal(next.channels.guoway.defaultAccount, undefined);
  assert.deepEqual(listGuowayAccountIds(next), ['sales']);

  const cleaned = guowayPlugin.config.deleteAccount({ cfg: next, accountId: 'sales' });
  assert.equal(cleaned.channels?.guoway, undefined);
});

test('工具：目标规范化、长文本分块与日志脱敏', () => {
  assert.equal(normalizeTarget(' guoway:abc '), 'abc');
  assert.equal(normalizeTarget('SESSION:xyz'), 'xyz');
  assert.equal(normalizeTarget('plain'), 'plain');

  const text = 'a'.repeat(2500);
  const chunks = chunkText(text, 2000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length + chunks[1].length, 2500);

  assert.equal(maskId('1234567890abcdef'), '1234…cdef');
  assert.equal(maskId('short'), 'short');
});

// ------------------------------------------------------------------ 入口

test('入口：注册 ChannelPlugin，tool-discovery 模式跳过', () => {
  const registered = [];
  register({
    registerChannel: (arg) => registered.push(arg),
    logger: { info() {} }
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].plugin.id, 'guoway');
  assert.equal(registered[0].plugin.gateway.startAccount instanceof Function, true);

  const skipped = [];
  register({
    registerChannel: (arg) => skipped.push(arg),
    registrationMode: 'tool-discovery'
  });
  assert.equal(skipped.length, 0);

  assert.throws(() => register({}), /registerChannel/);
});

// ------------------------------------------------------------------ 入站

test('入站：只发送 final，并用访客 msg_id 作为 client_msg_id', async () => {
  const { inbound, sends, calls } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'msg-final-1', content: '你们支持试用吗' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, 'Echo: 你们支持试用吗');
  assert.equal(sends[0].clientMsgId, 'msg-final-1');
  assert.equal(sends[0].sessionId, 'sess-1');
  assert.equal(calls.finalized[0].MessageSid, 'msg-final-1');
  assert.equal(calls.finalized[0].Provider, 'guoway');
  assert.equal(calls.finalized[0].ChatType, 'direct');
  assert.equal(calls.recorded.length, 1);
  assert.equal(inbound.stats.replied, 1);
});

test('入站：会话存储失败不阻断 Agent 回复', async () => {
  const { inbound, sends, runtime } = createUnitInbound();
  runtime.channel.session.recordInboundSession = async () => {
    throw new Error('store unavailable');
  };

  inbound.handle(makeMessage({ msg_id: 'store-fail-1', content: '还能回复吗' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, 'Echo: 还能回复吗');
});

test('入站：重复 msg_id 与非机器人阶段消息被忽略', async () => {
  const { inbound, sends } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'dup-1' }));
  await waitFor(() => sends.length === 1);

  inbound.handle(makeMessage({ msg_id: 'dup-1' }));
  inbound.handle(makeMessage({ msg_id: 'dup-2', serve_status: 1 }));
  inbound.handle(makeMessage({ msg_id: 'dup-3', serve_type: 2 }));
  await sleep(150);

  assert.equal(sends.length, 1);
  assert.equal(inbound.stats.duplicates, 1);
  assert.equal(inbound.stats.ignored, 2);
});

test('入站：命中关键词直接转人工，不进入 Agent', async () => {
  const { inbound, sends, transfers } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'kw-1', content: '麻烦帮我转人工，谢谢' }));
  await waitFor(() => transfers.length === 1);

  assert.equal(transfers[0], 'sess-1');
  assert.equal(sends.length, 0);
  assert.equal(inbound.stats.transferred, 1);
});

test('入站：非文本消息先提示，再按配置转人工', async () => {
  const { inbound, sends, transfers } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'media-1', msg_type: 3, content: '' }));
  await waitFor(() => transfers.length === 1);

  assert.equal(sends.length, 1);
  assert.match(sends[0].content, /转接人工/);
});

test('入站：Agent 悬挂超时后释放会话队列', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 60, fallbackReply: '稍后再试' },
    runtimeOptions: { hang: true }
  });

  inbound.handle(makeMessage({ msg_id: 'timeout-1' }));
  await waitFor(() => sends.length === 1);
  assert.equal(sends[0].content, '稍后再试');

  // 超时不仅发兜底，还必须结束 dispatch 等待，释放并发槽与会话链
  await waitFor(() => inbound.queue.status.active === 0);
  assert.equal(inbound.queue.status.sessions, 0);

  inbound.handle(makeMessage({ msg_id: 'timeout-2' }));
  await waitFor(() => sends.length === 2);
  assert.equal(calls.dispatched.length, 2);
  await waitFor(() => inbound.queue.status.active === 0);
});

test('入站：排队耗尽回复预算时直接兜底，不再调用 Agent', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 50, fallbackReply: '排队超时' }
  });

  // 占住同一会话的处理链，模拟前一条消息仍在处理；后一条消息排队超过 50ms
  inbound.queue.run('sess-1', () => sleep(200)).catch(() => {});
  inbound.handle(makeMessage({ msg_id: 'deadline-1' }));
  await waitFor(() => sends.length === 1, { timeout: 2000 });

  assert.equal(sends[0].content, '排队超时');
  assert.equal(calls.dispatched.length, 0);
  assert.equal(inbound.stats.failed, 0);
});

test('入站：deliver 没有 final 时使用 queuedFinal', async () => {
  const { inbound, sends } = createUnitInbound({
    runtimeOptions: { noDeliver: true, queuedFinal: { text: '来自队列的回复' } }
  });

  inbound.handle(makeMessage({ msg_id: 'queued-1' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, '来自队列的回复');
});

test('入站：会话已转人工（409）时静默停止，不记为失败', async () => {
  const { inbound } = createUnitInbound({
    sendMessage: async () => {
      throw Object.assign(new Error('session already transferred'), { status: 409 });
    }
  });

  inbound.handle(makeMessage({ msg_id: 'conflict-1' }));
  await sleep(150);

  assert.equal(inbound.stats.failed, 0);
  assert.equal(inbound.stats.replied, 0);
});

test('入站：dmPolicy=allowlist 只放行白名单访客', async () => {
  const { inbound, sends } = createUnitInbound({
    accountPatch: { dmPolicy: 'allowlist', allowFrom: ['visitor-ok'] }
  });

  inbound.handle(makeMessage({ msg_id: 'allow-1', visitor_id: 'visitor-bad' }));
  await sleep(80);
  assert.equal(sends.length, 0);
  assert.equal(inbound.stats.ignored, 1);

  inbound.handle(makeMessage({ msg_id: 'allow-2', visitor_id: 'visitor-ok' }));
  await waitFor(() => sends.length === 1);
});

// ------------------------------------------------------------------ 端到端

test('端到端：Gateway 连接 mock Bot，收访客消息并由 Agent 回复', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const cfg = makeCfg(bot.baseUrl);
  const { runtime } = createFakeRuntime({ reply: '您好，果唯云客服为您服务。' });
  const status = {};

  const handle = await guowayPlugin.gateway.startAccount({
    cfg,
    accountId: 'default',
    channelRuntime: runtime,
    setStatus: (patch) => Object.assign(status, patch),
    getStatus: () => status,
    log: silentLog
  });
  t.after(() => handle.stop());

  await bot.waitForConnection();
  await waitFor(() => status.connected === true);

  bot.pushMessage(makeMessage({ msg_id: 'e2e-1', content: '你们支持私有化部署吗' }));
  await bot.waitForSends(1);
  assert.equal(bot.state.sends[0].content, '您好，果唯云客服为您服务。');
  assert.equal(bot.state.sends[0].client_msg_id, 'e2e-1');
  assert.equal(bot.state.sends[0].session_id, 'sess-1');

  // 重复推送不重复回复
  bot.pushMessage(makeMessage({ msg_id: 'e2e-1', content: '你们支持私有化部署吗' }));
  await sleep(150);
  assert.equal(bot.state.sends.length, 1);

  // 已转人工（serve_type=2）的会话不再回复
  bot.pushMessage(makeMessage({ msg_id: 'e2e-2', serve_type: 2 }));
  await sleep(150);
  assert.equal(bot.state.sends.length, 1);

  // 命中关键词直接转人工
  bot.pushMessage(makeMessage({ msg_id: 'e2e-3', content: '请帮我转人工' }));
  await bot.waitForTransfers(1);
  assert.equal(bot.state.transfers[0], 'sess-1');
  assert.equal(bot.state.sends.length, 1);

  await handle.stop();
  assert.equal(status.running, false);
  assert.equal(status.connected, false);
  assert.equal(status.lifecycle, 'stopped');
});

test('端到端：Bot 授权吊销后自动重连', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const cfg = makeCfg(bot.baseUrl);
  const { runtime } = createFakeRuntime();
  const status = {};

  const handle = await guowayPlugin.gateway.startAccount({
    cfg,
    accountId: 'default',
    channelRuntime: runtime,
    setStatus: (patch) => Object.assign(status, patch),
    getStatus: () => status,
    log: silentLog
  });
  t.after(() => handle.stop());

  await bot.waitForConnection();
  bot.pushAuthRevoked();
  // 吊销后先保持 blocked，不能被 close 回调覆盖成 recovering
  await waitFor(() => status.lifecycle === 'blocked');
  await bot.waitForReconnect(2);
  await waitFor(() => status.connected === true);
  assert.equal(bot.state.connections >= 2, true);
});

test('客户端：stop 后可以重新 start', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const account = resolveGuowayAccount(makeCfg(bot.baseUrl), 'default');
  const client = new ImClient(account, { log: silentLog });
  t.after(() => client.stop());

  client.start().catch(() => {});
  await bot.waitForConnection();

  await client.stop();
  client.start().catch(() => {});
  await bot.waitForReconnect(2);

  assert.equal(bot.state.connections >= 2, true);
  await client.stop();
});

// ------------------------------------------------------------------ 出站 / 状态

test('出站：sendText 主动发消息并返回 conversation target', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const cfg = makeCfg(bot.baseUrl);
  const result = await guowayPlugin.outbound.sendText({
    cfg,
    to: 'guoway:sess-out',
    text: '主动通知'
  });

  assert.equal(result.channel, 'guoway');
  assert.equal(result.target.kind, 'conversation');
  assert.equal(result.target.id, 'sess-out');
  assert.match(result.messageId, /^srv-/);
  assert.equal(result.meta.chunks, 1);
  assert.equal(bot.state.sends[0].content, '主动通知');
  assert.match(bot.state.sends[0].client_msg_id, /^oc-/);
});

test('分块：64 字符 client_msg_id 不会因截断产生重复', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const api = new BotApi({
    baseUrl: bot.baseUrl,
    botId: bot.botId,
    botSecret: bot.botSecret
  });
  const clientMsgId = 'x'.repeat(64);
  const result = await api.sendMessage({
    sessionId: 'sess-chunk',
    content: 'a'.repeat(4500),
    clientMsgId
  });

  assert.equal(result.chunks, 3);
  assert.equal(bot.state.sends.length, 3);

  const ids = bot.state.sends.map((item) => item.client_msg_id);
  assert.equal(ids[0], clientMsgId);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(id.length <= 64);
});

test('运行时：注册/注销运行客户端会清理独立 HTTP 客户端缓存', () => {
  const account = {
    accountId: 'cache-test',
    baseUrl: 'http://127.0.0.1:1',
    botId: 'bot-cache',
    botSecret: 'secret-cache'
  };

  const first = getBotApi(account);
  const client = { api: first };
  registerRuntimeClient(account.accountId, client);
  unregisterRuntimeClient(account.accountId, client);

  const second = getBotApi(account);
  assert.notEqual(second, first);
});

test('状态：probeAccount 返回 Bot 在线信息', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const account = guowayPlugin.config.resolveAccount(makeCfg(bot.baseUrl), 'default');
  const probe = await guowayPlugin.status.probeAccount({ account });

  assert.equal(probe.ok, true);
  assert.equal(probe.botId, bot.botId);
  assert.equal(probe.name, 'Mock Bot');
});
