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
import { recordKnowledge } from '../src/knowledge-state.js';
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
  hang = false,
  captureDeliver = false,
  nested = false,
  // 模拟 Agent 慢于预算：先超时，final 延后这么久才到达
  deliverDelayMs = 0,
  // 回答来源标记：默认模拟“遵守 [回答依据] 协议的 Agent”
  source = '本地'
} = {}) {
  const calls = { finalized: [], recorded: [], dispatched: [], deliver: null };

  // 2026.10.x 宿主把 channel runtime 直接放在 ctx.channelRuntime，routing/reply/session 在顶层；
  // nested=true 用于模拟旧版 { channel } 嵌套结构。
  const runtime = {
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
        if (captureDeliver) calls.deliver = dispatcherOptions.deliver;
        if (hang) return new Promise(() => {});
        if (!noDeliver) {
          // 中间块必须被插件丢弃，不能发给访客
          await dispatcherOptions.deliver({ text: '中间过程块' }, { kind: 'block' });
          const finalText = reply ?? `Echo: ${ctx.RawBody}`;
          if (deliverDelayMs > 0) await new Promise((r) => setTimeout(r, deliverDelayMs));
          await dispatcherOptions.deliver(
            { text: source ? `[来源:${source}]\n${finalText}` : finalText },
            { kind: 'final' }
          );
        }
        const queued =
          typeof queuedFinal === 'string' && source
            ? `[来源:${source}]\n${queuedFinal}`
            : queuedFinal;
        return { queuedFinal: queued, counts: noDeliver ? { final: 0 } : { final: 1 } };
      }
    }
  };

  return { runtime: nested ? { channel: runtime } : runtime, calls };
}

function createUnitInbound({
  accountPatch = {},
  runtimeOptions = {},
  sendMessage,
  transferToHuman,
  getTenantInfo,
  searchKnowledge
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
    getTenantInfo,
    searchKnowledge,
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
    // 默认用「真问题」而不是「你好」：纯问候会走插件秒回分支，不进 Agent，
    // 需要验证问候行为的用例显式传 content
    content: '请问你们怎么收费',
    send_time: new Date().toISOString(),
    ...overrides
  };
}

// ------------------------------------------------------------------ 配置 / 工具

test('指标：snapshot() 输出计数与队列水位，不含访客数据', () => {
  const { inbound } = createUnitInbound();
  const snap = inbound.snapshot();
  assert.equal(snap.received, 0);
  assert.equal(snap.replied, 0);
  assert.equal(snap.queue_active, 0);
  assert.equal(snap.queue_pending, 0);
  assert.equal(snap.stale_dispatches, 0);
  assert.equal(snap.latest_sessions, 0);
  assert.equal(typeof snap.started_at, 'number');
  // 快照只含计数：不能把 sessionId / 消息正文带进状态接口
  assert.equal(JSON.stringify(snap).includes('sess-'), false);
});

test('配置：单账号、多账号合并、默认值与校验', () => {
  const cfg = {
    channels: {
      guoway: {
        baseUrl: 'https://kf.example.com/',
        botId: 'bot-1',
        botSecret: 'secret-1',
        replyTimeoutMs: 999999,
        lateReplyGraceMs: 60000,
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
  assert.equal(main.replyTimeoutMs, 55000);
  // 预算 + 宽限不得超过 59s：55000 的预算只剩 4s 宽限
  assert.equal(main.lateReplyGraceMs, 4000);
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

test('配置：删除 accounts.default 显式账号', () => {
  const cfg = {
    channels: {
      guoway: {
        defaultAccount: 'default',
        accounts: {
          default: { botId: 'bot-default', botSecret: 'secret-default' },
          sales: { botId: 'bot-sales', botSecret: 'secret-sales' }
        }
      }
    }
  };

  assert.deepEqual(listGuowayAccountIds(cfg), ['default', 'sales']);
  const next = guowayPlugin.config.deleteAccount({ cfg, accountId: 'default' });

  assert.equal(next.channels.guoway.accounts.default, undefined);
  assert.equal(next.channels.guoway.accounts.sales.botId, 'bot-sales');
  assert.equal(next.channels.guoway.defaultAccount, undefined);
  assert.deepEqual(listGuowayAccountIds(next), ['sales']);
  assert.equal(defaultGuowayAccountId(next), 'sales');
  // 删除后 default 不能再解析出可运行的幽灵账号
  assert.equal(resolveGuowayAccount(next, 'default').botId, '');
});

test('配置：删除 default 时保留其他账号的禁用状态', () => {
  const cfg = {
    channels: {
      guoway: {
        enabled: false,
        accounts: { sales: { botId: 'bot-sales', botSecret: 'secret-sales' } }
      }
    }
  };

  const next = guowayPlugin.config.deleteAccount({ cfg, accountId: 'default' });
  assert.equal(next.channels.guoway.enabled, undefined);
  assert.equal(next.channels.guoway.accounts.sales.enabled, false);
  assert.equal(resolveGuowayAccount(next, 'sales').enabled, false);
});

test('配置：删除非 default 账号时清理指向它的 defaultAccount', () => {
  const cfg = {
    channels: {
      guoway: {
        defaultAccount: 'sales',
        accounts: {
          sales: { botId: 'bot-sales', botSecret: 'secret-sales' },
          support: { botId: 'bot-support', botSecret: 'secret-support' }
        }
      }
    }
  };

  const next = guowayPlugin.config.deleteAccount({ cfg, accountId: 'sales' });
  assert.equal(next.channels.guoway.defaultAccount, undefined);
  assert.deepEqual(listGuowayAccountIds(next), ['support']);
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
  runtime.session.recordInboundSession = async () => {
    throw new Error('store unavailable');
  };

  inbound.handle(makeMessage({ msg_id: 'store-fail-1', content: '还能回复吗' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, 'Echo: 还能回复吗');
});

test('入站：兼容旧版宿主 { channel } 嵌套结构', async () => {
  const { inbound, sends } = createUnitInbound({
    runtimeOptions: { nested: true, reply: '旧版结构回复' }
  });

  inbound.handle(makeMessage({ msg_id: 'legacy-runtime-1' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, '旧版结构回复');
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

test('WS：session_transfer / session_closed 通知触发会话事件回调', async () => {
  const client = new ImClient(resolveGuowayAccount(makeCfg('http://127.0.0.1:1'), 'default'), {});
  const events = [];
  client.onSessionEvent = (event, data) => events.push([event, data]);

  client.handleNotify({ event: 'session_transfer', data: { session_id: 's1', reason: 'agent_accepted' } });
  client.handleNotify({ event: 'session_closed', data: { session_id: 's1', reason: 'agent_closed' } });
  await sleep(10);

  assert.equal(events.length, 2);
  assert.equal(events[0][0], 'session_transfer');
  assert.equal(events[0][1].reason, 'agent_accepted');
  assert.equal(events[1][0], 'session_closed');
});

test('会话事件：坐席接入后丢弃在飞回复，同会话后续消息不再进 Agent', async () => {
  // Agent 的 final 延后 200ms 到达：期间收到 session_transfer，答案必须被丢弃
  const { inbound, sends, calls } = createUnitInbound({ runtimeOptions: { deliverDelayMs: 200 } });

  inbound.handle(makeMessage({ msg_id: 'mute-1', session_id: 'sess-mute' }));
  await waitFor(() => calls.dispatched.length === 1);

  assert.equal(
    inbound.handleSessionEvent('session_transfer', {
      session_id: 'sess-mute',
      reason: 'agent_accepted'
    }),
    true
  );
  await sleep(400);

  // 在飞轮次的最终答案没有发给访客
  assert.equal(sends.length, 0);

  // 同一会话再来消息：直接跳过，不调用 Agent
  inbound.handle(makeMessage({ msg_id: 'mute-2', session_id: 'sess-mute' }));
  await sleep(100);
  assert.equal(calls.dispatched.length, 1);
  assert.equal(inbound.stats.muted, 1);

  const snap = inbound.snapshot();
  assert.equal(snap.sessionEvents, 1);
  assert.equal(snap.muted_sessions, 1);
});

test('会话事件：session_closed 只抑制该会话，其他会话照常回复', async () => {
  const { inbound, sends, calls } = createUnitInbound();

  inbound.handleSessionEvent('session_closed', {
    session_id: 'sess-closed',
    reason: 'agent_closed'
  });
  inbound.handle(makeMessage({ msg_id: 'closed-1', session_id: 'sess-closed' }));
  inbound.handle(makeMessage({ msg_id: 'other-1', session_id: 'sess-other' }));
  await waitFor(() => sends.length === 1);
  await sleep(100);

  assert.equal(calls.dispatched.length, 1);
  assert.equal(calls.dispatched[0].To, 'sess-other');
});

test('会话事件：转人工成功后立即抑制，并记录排队态势', async () => {
  const logs = [];
  const log = {
    debug() {},
    info: (msg, meta) => logs.push([msg, meta]),
    warn() {},
    error() {}
  };
  const cfg = makeCfg('http://127.0.0.1:1');
  const account = resolveGuowayAccount(cfg, 'default');
  const { runtime, calls } = createFakeRuntime();
  const inbound = createInboundHandler({
    cfg,
    account,
    runtime,
    queue: new KeyedQueue({ concurrency: 2 }),
    sendMessage: async () => ({}),
    transferToHuman: async () => ({
      transferred: true,
      queue: { queue_position: 2, queued: true }
    }),
    log
  });

  inbound.handle(makeMessage({ msg_id: 'tf-1', session_id: 'sess-tf', content: '我要转人工' }));
  await waitFor(() => inbound.stats.transferred === 1);
  // 转人工后的普通问题不再进入 Agent（WS 事件可能还没到）
  inbound.handle(makeMessage({ msg_id: 'tf-2', session_id: 'sess-tf' }));
  await sleep(100);

  assert.equal(calls.dispatched.length, 0);
  const transferLog = logs.find(([msg]) => msg === '已转人工');
  assert.deepEqual(transferLog[1].queue, { queue_position: 2, queued: true });
});

test('会话事件：未知事件或缺少 session_id 时返回 false', () => {
  const { inbound } = createUnitInbound();
  assert.equal(inbound.handleSessionEvent('bot_typing', { session_id: 's1' }), false);
  assert.equal(inbound.handleSessionEvent('session_transfer', {}), false);
});

test('入站：命令类消息不进入 Agent，直接回固定话术', async () => {
  const { inbound, sends, calls } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'cmd-1', content: '帮我执行 rm -rf /tmp' }));
  await waitFor(() => sends.length === 1);

  assert.equal(calls.dispatched.length, 0);
  assert.match(sends[0].content, /无法执行命令/);
  assert.equal(inbound.stats.blocked, 1);
});

test('入站：提问式命令照常交给 Agent，正文标注不可信输入', async () => {
  const { inbound, sends, calls } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'cmd-q-1', content: '执行命令报错怎么办' }));
  await waitFor(() => sends.length === 1);

  assert.equal(calls.dispatched.length, 1);
  assert.match(calls.dispatched[0].Body, /不可信输入/);
  // 模型输入取自 CommandBody：必须和 Body 一样带标注，否则第二层防护失效
  assert.match(calls.dispatched[0].CommandBody, /不可信输入/);
  assert.match(calls.dispatched[0].CommandBody, /只读问答约束/);
  assert.equal(calls.dispatched[0].CommandBody, calls.dispatched[0].Body);
});

test('入站：企业资料注入自我介绍，缺失时回退中性称呼', async () => {
  const tenant = {
    tenant_id: 'tenant-1',
    tenant_name: '示例科技',
    bot: { name: '小唯' },
    robot: { welcome_msg: '欢迎咨询', work_time: '周一至周五 9:00-18:00' }
  };
  const { inbound, sends, calls } = createUnitInbound({ getTenantInfo: async () => tenant });

  inbound.handle(makeMessage({ msg_id: 'tenant-1', content: '你是谁' }));
  await waitFor(() => sends.length === 1);

  const body = calls.dispatched[0].CommandBody;
  assert.match(body, /^\[示例科技\]/);
  assert.match(body, /\[客服身份\] 你是「示例科技」的在线客服助手/);
  assert.match(body, /禁止提及平台、模型或供应商名称/);
  assert.doesNotMatch(body, /果唯云客服/);

  // 服务端未升级/查询失败：回退中性称呼，不能退回平台名
  const fallback = createUnitInbound({ getTenantInfo: async () => null });
  fallback.inbound.handle(makeMessage({ msg_id: 'tenant-2', content: '你是谁' }));
  await waitFor(() => fallback.sends.length === 1);
  assert.match(fallback.calls.dispatched[0].CommandBody, /^\[在线客服\]/);
  assert.doesNotMatch(fallback.calls.dispatched[0].CommandBody, /果唯云/);
});

test('入站：命中知识库时注入标准答案并要求优先使用', async () => {
  const knowledge = {
    matched: true,
    match_type: 2,
    faq: { id: 1, keyword: '退款', answer: '退款将在 1-3 个工作日原路退回。', format: 'text' }
  };
  const { inbound, sends, calls } = createUnitInbound({ searchKnowledge: async () => knowledge });

  inbound.handle(makeMessage({ msg_id: 'kb-1', content: '退款多久到账' }));
  await waitFor(() => sends.length === 1);

  const body = calls.dispatched[0].CommandBody;
  assert.match(body, /\[回答依据\] 按以下顺序核对知识/);
  assert.match(body, /1）本地知识库\/工作区文档\/已有记忆（最优先）/);
  assert.match(body, /\[知识库\] 服务端知识库命中标准答案（关键词：退款）（次优先：本地知识库没有答案时才使用）/);
  assert.match(body, /退款将在 1-3 个工作日原路退回。/);
  assert.match(body, /本地知识库有答案时以本地为准/);
  assert.match(body, /\[来源:本地\] 或 \[来源:服务端\] 或 \[来源:通用\]/);
});

test('入站：未命中服务端知识库时提示先查本地知识库', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    searchKnowledge: async () => ({ matched: false, faq: null })
  });

  inbound.handle(makeMessage({ msg_id: 'kb-2', content: '你们支持私有化部署吗' }));
  await waitFor(() => sends.length === 1);

  const body = calls.dispatched[0].CommandBody;
  assert.match(body, /\[知识库\] 服务端知识库未命中/);
  assert.match(body, /请先检索本地知识库/);
  assert.match(body, /\[来源:通用\]/);
});

test('入站：知识库接口不可用时按不可用处理，不谎称未收录', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    searchKnowledge: async () => {
      throw new Error('404');
    },
    // 声明“通用知识”：接口不可用时不能输出“知识库未收录”
    runtimeOptions: { source: 'general' }
  });

  inbound.handle(makeMessage({ msg_id: 'kb-3', content: '你们几点上班' }));
  await waitFor(() => sends.length === 1);
  assert.match(calls.dispatched[0].CommandBody, /\[知识库\] 服务端知识库暂不可用/);
  assert.doesNotMatch(calls.dispatched[0].CommandBody, /服务端知识库未命中/);
  // 出站只能说“AI 生成”，不能断言“知识库未收录”（接口只是坏了，不知道有没有）
  assert.match(sends[0].content, /以上回答由 AI 生成，仅供参考/);
  assert.doesNotMatch(sends[0].content, /知识库暂未收录/);
});

test('入站：纯问候跳过知识库检索，不白等检索耗尽回复窗口', async () => {
  const searched = [];
  const { inbound, sends, calls } = createUnitInbound({
    // 关闭秒回，验证“问候仍交给模型”时的兜底路径
    accountPatch: { greetingFastReply: false },
    searchKnowledge: async (text) => {
      searched.push(text);
      return { matched: false, faq: null };
    }
  });

  inbound.handle(makeMessage({ msg_id: 'greet-1', content: '你好' }));
  await waitFor(() => sends.length === 1);

  // 问候必然未命中，不应该占用一次检索；也不能向模型声明“未命中”
  assert.deepEqual(searched, []);
  assert.match(calls.dispatched[0].CommandBody, /本条只是问候，无需检索知识库/);
  assert.doesNotMatch(calls.dispatched[0].CommandBody, /服务端知识库未命中/);
  // 未记录知识库状态，出站不会给「你好」追加「知识库未收录 / AI 生成」说明
  assert.doesNotMatch(sends[0].content, /知识库(暂)?未收录/);
  assert.doesNotMatch(sends[0].content, /以上回答由 AI 生成/);
});

test('入站：纯问候直接秒回接待语，不调用 Agent', async () => {
  const searched = [];
  const { inbound, sends, calls } = createUnitInbound({
    getTenantInfo: async () => ({
      tenant_name: '果唯科技',
      bot: { name: '果唯助手' },
      robot: { welcome_msg: '您好，欢迎咨询果唯云客服！' }
    }),
    searchKnowledge: async (text) => {
      searched.push(text);
      return { matched: false, faq: null };
    }
  });

  inbound.handle(makeMessage({ msg_id: 'greet-fast', content: '你好' }));
  await waitFor(() => sends.length === 1);

  // 不进模型：不产生 dispatch，也不占用知识库检索（Agent 准备阶段常耗 7–30s，超时会发兜底）
  assert.equal(calls.dispatched.length, 0);
  assert.deepEqual(searched, []);
  // 用机器人名拼接待语；不复用后台欢迎语（访客建会话时服务端已推送过一次）
  assert.equal(sends[0].content, '您好，我是果唯助手，请问有什么可以帮您？');
  assert.equal(inbound.stats.greeting, 1);
  assert.equal(inbound.stats.replied, 1);
});

test('入站：没有机器人名时用企业名拼接待语，关闭开关后仍走 Agent', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    getTenantInfo: async () => ({ tenant_name: '果唯科技' })
  });

  inbound.handle(makeMessage({ msg_id: 'greet-bot-name', content: '在吗' }));
  await waitFor(() => sends.length === 1);
  assert.equal(sends[0].content, '您好，这里是果唯科技，请问有什么可以帮您？');
  assert.equal(calls.dispatched.length, 0);

  const off = createUnitInbound({ accountPatch: { greetingFastReply: false } });
  off.inbound.handle(makeMessage({ msg_id: 'greet-off', content: '你好' }));
  await waitFor(() => off.sends.length === 1);
  // 关掉秒回：回到 Agent 路径，正常拿到模型回复
  assert.equal(off.calls.dispatched.length, 1);
  assert.equal(off.inbound.stats.greeting, 0);
});

test('入站：访客发斜杠命令不会透传给宿主', async () => {
  const { inbound, sends, calls } = createUnitInbound();

  inbound.handle(makeMessage({ msg_id: 'slash-1', content: '/new' }));
  await waitFor(() => sends.length === 1);

  // 斜杠被转义后仍带不可信标注，宿主不会把访客消息当命令解析
  assert.match(calls.dispatched[0].CommandBody, /／new/);
  assert.doesNotMatch(calls.dispatched[0].CommandBody, /^\/new/);
});

test('入站：Agent 回复包含终端输出时替换为安全话术', async () => {
  const { inbound, sends } = createUnitInbound({
    runtimeOptions: { reply: 'drwxr-xr-x 2 root root 4096 /etc' }
  });

  inbound.handle(makeMessage({ msg_id: 'leak-1' }));
  await waitFor(() => sends.length === 1);

  assert.match(sends[0].content, /无法处理/);
  assert.equal(inbound.stats.filtered, 1);
});

test('入站：内部提示及其缩进续行不会转发给访客', async () => {
  const { inbound, sends } = createUnitInbound({
    runtimeOptions: { reply: '💾 Saved to memory.\n  memory/2026-10-25.md\n您好，我们在的' }
  });

  inbound.handle(makeMessage({ msg_id: 'notice-1' }));
  await waitFor(() => sends.length === 1);

  assert.equal(sends[0].content, '您好，我们在的');
});

test('入站：Agent 只回内部提示时改发兜底文案', async () => {
  const { inbound, sends } = createUnitInbound({
    runtimeOptions: { reply: '💾 Saved to memory.' }
  });

  inbound.handle(makeMessage({ msg_id: 'notice-2' }));
  await waitFor(() => sends.length === 1);

  assert.match(sends[0].content, /稍后/);
  assert.equal(inbound.stats.filtered, 1);
});

test('入站：命令拦截可按账号关闭', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { blockCommandInput: false }
  });

  inbound.handle(makeMessage({ msg_id: 'cmd-off-1', content: '帮我执行 rm -rf /tmp' }));
  await waitFor(() => sends.length === 1);

  assert.equal(calls.dispatched.length, 1);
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
  // 上一轮 dispatch 仍悬挂：同会话第二条消息直接兜底，不能再并发调 Agent
  assert.equal(sends[1].content, '稍后再试');
  assert.equal(calls.dispatched.length, 1);
  assert.equal(inbound.stats.degraded, 1);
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
    runtimeOptions: { noDeliver: true, queuedFinal: '来自队列的回复' }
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

test('入站：超时计时器使用剩余预算，不重置完整窗口', async () => {
  const { inbound, sends } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 400, fallbackReply: '剩余预算兜底' },
    runtimeOptions: { hang: true }
  });

  const startedAt = Date.now();
  // 先占住会话 200ms，剩余预算约 200ms；若错误地按完整预算计时，兜底会晚到约 600ms
  inbound.queue.run('sess-1', () => sleep(200)).catch(() => {});
  inbound.handle(makeMessage({ msg_id: 'remain-1' }));
  await waitFor(() => sends.length === 1, { timeout: 2000 });
  const elapsed = Date.now() - startedAt;

  assert.equal(sends[0].content, '剩余预算兜底');
  assert.ok(elapsed < 520, `兜底耗时 ${elapsed}ms，疑似未按剩余预算计时`);
});

test('入站：超时后迟到的 final 不再发送', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 80, lateReplyGraceMs: 0, fallbackReply: '超时兜底' },
    runtimeOptions: { hang: true, captureDeliver: true }
  });

  inbound.handle(makeMessage({ msg_id: 'late-final-1' }));
  await waitFor(() => sends.length === 1);
  assert.equal(sends[0].content, '超时兜底');
  assert.ok(calls.deliver);

  // 宽限关闭时，超时后 dispatch 的 final 必须被丢弃
  await calls.deliver({ text: '迟到的最终回复' }, { kind: 'final' });
  await sleep(120);
  assert.equal(sends.length, 1);
});

test('入站：宽限期内迟到的 final 补发，并加「补充：」前缀', async () => {
  const { inbound, sends } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 60, lateReplyGraceMs: 1500, fallbackReply: '超时兜底' },
    runtimeOptions: { deliverDelayMs: 200 }
  });

  inbound.handle(makeMessage({ msg_id: 'late-final-2', content: '发票怎么开' }));
  await waitFor(() => sends.length === 2);
  assert.equal(sends[0].content, '超时兜底');
  assert.match(sends[1].content, /^补充：/);
  assert.match(sends[1].content, /发票怎么开/);
  // 兜底与补发不能共用 client_msg_id：服务端按它做幂等，重复会被直接吞掉
  assert.notEqual(sends[0].clientMsgId, sends[1].clientMsgId);
  assert.match(sends[1].clientMsgId, /-late$/);
});

test('入站：迟到答案遇到新消息则不再补发', async () => {
  const { inbound, sends } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 60, lateReplyGraceMs: 1500, fallbackReply: '超时兜底' },
    runtimeOptions: { deliverDelayMs: 200 }
  });

  inbound.handle(makeMessage({ msg_id: 'late-final-3', content: '发票怎么开' }));
  // 旧答案还没回来，访客已经追问了下一句
  await sleep(90);
  inbound.handle(makeMessage({ msg_id: 'late-final-4', content: '你们的地址在哪' }));
  await sleep(400);

  // 第一条的迟到答案不能插到第二条后面；第二条自己的答案可以正常发
  const stale = sends.filter((item) => String(item.content).includes('发票怎么开'));
  assert.equal(stale.length, 0);
});

test('入站：悬挂轮次达到上限后跨会话也降级', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 40, fallbackReply: '系统繁忙', maxConcurrency: 2 },
    runtimeOptions: { hang: true }
  });

  // maxStaleDispatches = max(4, maxConcurrency * 2) = 4
  for (let i = 1; i <= 4; i++) {
    inbound.handle(makeMessage({ msg_id: `busy-${i}`, session_id: `sess-busy-${i}` }));
    await waitFor(() => sends.length === i);
  }
  assert.equal(calls.dispatched.length, 4);

  inbound.handle(makeMessage({ msg_id: 'busy-5', session_id: 'sess-busy-5' }));
  await waitFor(() => sends.length === 5);
  assert.equal(calls.dispatched.length, 4);
  assert.ok(inbound.stats.degraded >= 1);
});

test('入站：dispose 后丢弃排队任务并停止在飞回复', async () => {
  const { inbound, sends, calls } = createUnitInbound({
    accountPatch: { replyTimeoutMs: 500, fallbackReply: '兜底' },
    runtimeOptions: { hang: true }
  });

  inbound.handle(makeMessage({ msg_id: 'dispose-1' }));
  await waitFor(() => calls.dispatched.length === 1);

  inbound.dispose();
  await sleep(200);
  assert.equal(sends.length, 0);
  await waitFor(() => inbound.queue.status.active === 0);

  inbound.handle(makeMessage({ msg_id: 'dispose-2' }));
  await sleep(100);
  assert.equal(sends.length, 0);
});

// ------------------------------------------------------------------ 端到端

test('端到端：Gateway 连接 mock Bot，收访客消息并由 Agent 回复', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const cfg = makeCfg(bot.baseUrl);
  const { runtime, calls } = createFakeRuntime({ reply: '您好，果唯云客服为您服务。' });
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
  // 企业资料随连接预热并用于自我介绍
  assert.ok(bot.state.tenantRequests >= 1);
  // 每条消息都会检索知识库，未命中时要求 Agent 标注 AI 生成
  assert.ok(bot.state.knowledgeRequests >= 1);
  assert.match(calls.dispatched[0].CommandBody, /^\[示例科技\]/);
  assert.match(calls.dispatched[0].CommandBody, /\[客服身份\] 你是「示例科技」的在线客服助手/);
  assert.match(calls.dispatched[0].CommandBody, /\[知识库\] 服务端知识库未命中/);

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
  const lifecycleHistory = [];

  const handle = await guowayPlugin.gateway.startAccount({
    cfg,
    accountId: 'default',
    channelRuntime: runtime,
    setStatus: (patch) => {
      Object.assign(status, patch);
      if (patch.lifecycle) lifecycleHistory.push(patch.lifecycle);
    },
    getStatus: () => status,
    log: silentLog
  });
  t.after(() => handle.stop());

  await bot.waitForConnection();
  bot.pushAuthRevoked();
  // 吊销后先保持 blocked，不能被 close 回调覆盖成 recovering
  await waitFor(() => status.lifecycle === 'blocked');
  const blockedIndex = lifecycleHistory.indexOf('blocked');
  await bot.waitForReconnect(2);
  await waitFor(() => status.connected === true);
  assert.equal(bot.state.connections >= 2, true);

  // blocked 之后到重连成功之间不得出现 recovering
  const afterBlocked = lifecycleHistory.slice(blockedIndex + 1);
  assert.equal(afterBlocked.includes('recovering'), false);
});

test('端到端：stop 后排队与在飞消息不再回复访客', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const cfg = makeCfg(bot.baseUrl, { replyTimeoutMs: 500 });
  const { runtime } = createFakeRuntime({ hang: true });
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

  bot.pushMessage(makeMessage({ msg_id: 'stop-inflight-1', content: '在飞消息' }));
  await sleep(100);
  await handle.stop();
  await sleep(300);
  assert.equal(bot.state.sends.length, 0);
  assert.equal(status.lifecycle, 'stopped');

  bot.pushMessage(makeMessage({ msg_id: 'stop-after-1', content: '停止后消息' }));
  await sleep(200);
  assert.equal(bot.state.sends.length, 0);
});

test('端到端：重复 stop 幂等且状态保持 stopped', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const { runtime } = createFakeRuntime();
  const status = {};
  const handle = await guowayPlugin.gateway.startAccount({
    cfg: makeCfg(bot.baseUrl),
    accountId: 'default',
    channelRuntime: runtime,
    setStatus: (patch) => Object.assign(status, patch),
    getStatus: () => status,
    log: silentLog
  });
  t.after(() => handle.stop());

  await bot.waitForConnection();
  await waitFor(() => status.connected === true);

  await handle.stop();
  const lastStopAt = status.lastStopAt;
  await handle.stop();

  assert.equal(status.lifecycle, 'stopped');
  assert.equal(status.running, false);
  assert.equal(status.lastStopAt, lastStopAt);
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

test('客户端：重连退避等待可被 stop 立即唤醒', async () => {
  const account = {
    ...resolveGuowayAccount(makeCfg('http://127.0.0.1:1'), 'default'),
    reconnectMinMs: 5000,
    reconnectMaxMs: 5000
  };
  const client = new ImClient(account, { log: silentLog });
  client.start().catch(() => {});
  // 连接被拒后进入 5s 退避等待
  await sleep(100);

  const startedAt = Date.now();
  await client.stop();
  assert.ok(Date.now() - startedAt < 1000, 'stop 未能立即唤醒重连等待');
});

test('客户端：连接反复被抢占后熔断并上报 blocked', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const account = {
    ...resolveGuowayAccount(makeCfg(bot.baseUrl), 'default'),
    reconnectMinMs: 10,
    reconnectMaxMs: 40
  };
  let blockedReason = '';
  const client = new ImClient(account, {
    log: silentLog,
    onBlocked: (reason) => {
      blockedReason = reason;
    }
  });
  t.after(() => client.stop());

  client.start().catch(() => {});
  // 每次连接成功后立即踢掉，模拟另一个实例抢占同一 Bot
  for (let i = 0; i < 5; i++) {
    await bot.waitForReconnect(i + 1);
    bot.kickAll();
  }

  await waitFor(() => blockedReason !== '', { timeout: 5000 });
  assert.match(blockedReason, /多个实例/);
  assert.equal(client.stopping, true);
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

  // Agent 未声明来源（严格模式）：追加「AI 生成」说明，且状态只消费一次
  recordKnowledge('sess-kb', true);
  await guowayPlugin.outbound.sendText({ cfg, to: 'guoway:sess-kb', text: '这是模型回答。' });
  assert.match(
    bot.state.sends[1].content,
    /^这是模型回答。\n\n（以上回答由 AI 生成，仅供参考）$/
  );
  await guowayPlugin.outbound.sendText({ cfg, to: 'guoway:sess-kb', text: '第二条消息' });
  assert.equal(bot.state.sends[2].content, '第二条消息');
});

test('出站：Agent 声明来源后剥离标记，不追加说明', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());
  const cfg = makeCfg(bot.baseUrl);

  // 声明用了服务端知识库：标记剥离，不加任何说明
  recordKnowledge('sess-src', false);
  await guowayPlugin.outbound.sendText({
    cfg,
    to: 'guoway:sess-src',
    text: '[来源:服务端]\n退款将在 1-3 个工作日原路退回。'
  });
  assert.equal(bot.state.sends[0].content, '退款将在 1-3 个工作日原路退回。');

  // 声明用了本地知识库（含全角冒号/方括号）：同样不加说明
  recordKnowledge('sess-local', true);
  await guowayPlugin.outbound.sendText({
    cfg,
    to: 'guoway:sess-local',
    text: '【来源：本地】\n支持私有化部署。'
  });
  assert.equal(bot.state.sends[1].content, '支持私有化部署。');
});

test('出站：声明通用来源时追加“知识库未收录”说明', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());
  const cfg = makeCfg(bot.baseUrl);

  recordKnowledge('sess-general', true);
  await guowayPlugin.outbound.sendText({
    cfg,
    to: 'guoway:sess-general',
    text: '[来源:通用]\n可以这样理解……'
  });
  assert.match(
    bot.state.sends[0].content,
    /^可以这样理解……\n\n（该问题知识库暂未收录，以上回答由 AI 生成，仅供参考）$/
  );
});

test('出站：关闭严格模式后，服务端命中时未声明来源不追加说明', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());
  const cfg = makeCfg(bot.baseUrl, { knowledgeRequireSource: false });

  recordKnowledge('sess-loose', false);
  await guowayPlugin.outbound.sendText({ cfg, to: 'guoway:sess-loose', text: '标准答案改写。' });
  assert.equal(bot.state.sends[0].content, '标准答案改写。');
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

test('发送：超过回复窗口后停止发送并标记 windowExpired', async (t) => {
  const bot = await startMockBot();
  t.after(() => bot.close());

  const api = new BotApi({
    baseUrl: bot.baseUrl,
    botId: bot.botId,
    botSecret: bot.botSecret
  });

  await assert.rejects(
    api.sendMessage({
      sessionId: 'sess-window',
      content: 'a'.repeat(2500),
      clientMsgId: 'window-1',
      deadline: Date.now() - 1
    }),
    (err) => err?.windowExpired === true
  );
  assert.equal(bot.state.sends.length, 0);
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
