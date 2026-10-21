/**
 * ChannelPlugin 定义。
 *
 * 这里使用原始适配器对象（而不是 createChatChannelPlugin 构建器），
 * 原因：插件保持纯 JavaScript、零 OpenClaw SDK 导入，避免安装到
 * ~/.openclaw/extensions 时因 ESM 解析不到 openclaw 而启动失败。
 */
import {
  CHANNEL_ID,
  DEFAULT_ACCOUNT_ID,
  defaultGuowayAccountId,
  inspectGuowayAccount,
  listGuowayAccountIds,
  resolveGuowayAccount
} from './config.js';
import { createGuowayGateway } from './gateway.js';
import { guowayOutbound } from './outbound.js';
import { getBotApi } from './runtime-registry.js';
import { isPlainObject, maskId, normalizeTarget } from './util.js';

const meta = {
  id: CHANNEL_ID,
  label: 'Guoway IM',
  selectionLabel: 'Guoway IM (果唯云客服)',
  docsPath: `/channels/${CHANNEL_ID}`,
  docsLabel: CHANNEL_ID,
  blurb: '果唯云客服访客消息渠道，通过 Bot WebSocket 接入，由 OpenClaw Agent 自动回复。',
  aliases: ['guoway-kf'],
  order: 80,
  quickstartAllowFrom: true
};

function updateChannelSection(cfg, section) {
  const channels = { ...(cfg.channels || {}) };
  if (section === null) delete channels[CHANNEL_ID];
  else channels[CHANNEL_ID] = section;

  const next = { ...cfg };
  if (Object.keys(channels).length > 0) next.channels = channels;
  else delete next.channels;
  return next;
}

const guowayConfig = {
  listAccountIds: (cfg) => listGuowayAccountIds(cfg),
  resolveAccount: (cfg, accountId) => resolveGuowayAccount(cfg, accountId),
  defaultAccountId: (cfg) => defaultGuowayAccountId(cfg),
  inspectAccount: (cfg, accountId) => inspectGuowayAccount(cfg, accountId),
  isConfigured: (account) => Boolean(account?.configured),
  describeAccount: (account) => ({
    accountId: account?.accountId || DEFAULT_ACCOUNT_ID,
    name: account?.name || 'Guoway IM',
    enabled: account?.enabled !== false,
    configured: Boolean(account?.configured),
    baseUrl: account?.baseUrl || null,
    botId: account?.botId ? maskId(account.botId) : null,
    dmPolicy: account?.dmPolicy || 'open'
  }),
  setAccountEnabled: ({ cfg, accountId, enabled }) => {
    const section = { ...(cfg.channels?.[CHANNEL_ID] || {}) };
    if (!accountId || accountId === DEFAULT_ACCOUNT_ID) {
      section.enabled = enabled;
    } else {
      const accounts = { ...(section.accounts || {}) };
      accounts[accountId] = { ...(accounts[accountId] || {}), enabled };
      section.accounts = accounts;
    }
    return updateChannelSection(cfg, section);
  },
  deleteAccount: ({ cfg, accountId }) => {
    const section = cfg.channels?.[CHANNEL_ID];
    if (!section) return cfg;

    const accounts = isPlainObject(section.accounts) ? { ...section.accounts } : {};

    if (!accountId || accountId === DEFAULT_ACCOUNT_ID) {
      // 多账号配置下顶层 default 只是共享默认值，删除时不能连带删除 accounts
      if (Object.keys(accounts).length === 0) return updateChannelSection(cfg, null);

      const nextSection = { ...section };
      delete nextSection.botId;
      delete nextSection.botSecret;
      if (nextSection.defaultAccount === DEFAULT_ACCOUNT_ID) delete nextSection.defaultAccount;
      return updateChannelSection(cfg, nextSection);
    }

    delete accounts[accountId];
    const nextSection = { ...section };
    if (Object.keys(accounts).length > 0) {
      nextSection.accounts = accounts;
      return updateChannelSection(cfg, nextSection);
    }

    delete nextSection.accounts;
    // 没有其它账号，且顶层也没有独立凭证时，整段配置可以删除
    if (!nextSection.botId && !nextSection.botSecret) return updateChannelSection(cfg, null);
    return updateChannelSection(cfg, nextSection);
  },
  // DM 白名单由 security.dm + inbound 自己处理；这里返回空列表，避免框架层做全局过滤。
  resolveAllowFrom: () => [],
  formatAllowFrom: ({ allowFrom }) =>
    (allowFrom || []).map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
};

const guowayGateway = createGuowayGateway();

const guowayStatus = {
  defaultRuntime: {
    accountId: DEFAULT_ACCOUNT_ID,
    running: false,
    connected: false,
    lifecycle: 'stopped',
    lastStartAt: null,
    lastStopAt: null,
    lastConnectedAt: null,
    lastInboundAt: null,
    lastError: null,
    baseUrl: null,
    botId: null
  },
  // 只返回 probe 相关字段：运行中状态由框架从 store.runtimes 维护，
  // 这里透传 running/connected 会在 probe 流程（runtime 为 undefined）覆盖真实状态。
  buildChannelSummary: ({ snapshot }) => ({
    configured: snapshot.configured ?? false,
    baseUrl: snapshot.baseUrl ?? null,
    botId: snapshot.botId ?? null,
    probe: snapshot.probe,
    lastProbeAt: snapshot.lastProbeAt ?? null
  }),
  probeAccount: async ({ account, timeoutMs }) => {
    const api = getBotApi(account);
    const data = await api.ping({ timeoutMs });
    return {
      ok: true,
      botId: data?.bot_id ?? account.botId,
      name: data?.name ?? account.name,
      online: data?.online ?? null,
      serverTime: data?.server_time ?? null
    };
  },
  buildAccountSnapshot: ({ account, runtime, probe }) => ({
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: account.configured,
    baseUrl: account.baseUrl,
    botId: account.botId ? maskId(account.botId) : null,
    dmPolicy: account.dmPolicy,
    running: runtime?.running ?? false,
    connected: runtime?.connected ?? false,
    lifecycle: runtime?.lifecycle,
    lastStartAt: runtime?.lastStartAt ?? null,
    lastStopAt: runtime?.lastStopAt ?? null,
    lastConnectedAt: runtime?.lastConnectedAt ?? null,
    lastInboundAt: runtime?.lastInboundAt ?? null,
    lastError: runtime?.lastError ?? null,
    probe
  })
};

export const guowayPlugin = {
  id: CHANNEL_ID,
  meta,
  capabilities: {
    chatTypes: ['direct'],
    media: false,
    polls: false,
    reactions: false,
    edit: false,
    reply: false,
    threads: false
  },
  config: guowayConfig,
  security: {
    // 原始 ChannelPlugin 的 security 契约是 resolveDmPolicy（不是构建器的 security.dm）
    resolveDmPolicy: ({ account }) => ({
      // 宿主不认识 closed；映射成空 allowlist，效果等价且不会触发配对流程
      policy: account?.dmPolicy === 'closed' ? 'allowlist' : account?.dmPolicy || 'open',
      allowFrom: account?.dmPolicy === 'closed' ? [] : account?.allowFrom || [],
      policyPath: `channels.${CHANNEL_ID}.dmPolicy`,
      allowFromPath: `channels.${CHANNEL_ID}.allowFrom`,
      approveHint: `将访客 ID 加入 channels.${CHANNEL_ID}.allowFrom，或把 dmPolicy 改为 open`,
      normalizeEntry: (raw) => String(raw).trim().toLowerCase()
    })
  },
  messaging: {
    // 显式 target 允许 guoway:<sessionId> / guoway-kf:<sessionId>
    targetPrefixes: [CHANNEL_ID, 'guoway-kf'],
    normalizeTarget: (raw) => normalizeTarget(raw) || undefined,
    targetResolver: {
      looksLikeId: (raw) => {
        const target = normalizeTarget(raw);
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target);
      },
      hint: '<sessionId>'
    }
  },
  agentPrompt: {
    messageToolHints: () => [
      '- Guoway IM targeting: omit `target` to reply to the current visitor; explicit targets are raw session UUIDs.',
      '- Guoway IM only supports plain text replies (no media, polls, reactions or edits).'
    ]
  },
  reload: {
    configPrefixes: [`channels.${CHANNEL_ID}`]
  },
  status: guowayStatus,
  gateway: guowayGateway,
  outbound: guowayOutbound
};
