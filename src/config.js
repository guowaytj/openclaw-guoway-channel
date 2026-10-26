/**
 * 解析 OpenClaw 配置中的 `channels.guoway`。
 *
 * 支持两种形态：
 *   1. 单账号：channels.guoway.{baseUrl, botId, botSecret}
 *   2. 多账号：channels.guoway.accounts.<accountId>.{...}，顶层字段作为默认值
 *
 * 环境变量（GUOWAY_BASE_URL / GUOWAY_BOT_ID / GUOWAY_BOT_SECRET）只在配置缺失时兜底，
 * 方便本地开发与自动化测试；生产环境应写在 openclaw.json 中。
 */
import {
  isPlainObject,
  pickBoolean,
  pickInteger,
  pickList,
  pickString
} from './util.js';
import { DEFAULT_COMMAND_BLOCK_REPLY } from './guard.js';

export const CHANNEL_ID = 'guoway';
export const DEFAULT_ACCOUNT_ID = 'default';

const DEFAULT_BASE_URL = 'https://kf.guoway.net';
const DEFAULT_KEYWORDS = ['转人工', '人工客服', '找人工', '人工'];
const DEFAULT_FALLBACK =
  '抱歉，智能助手暂时无法响应，已为您记录，请稍后再试或联系人工客服。';
const DM_POLICIES = new Set(['open', 'allowlist', 'closed']);
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

function envString(name) {
  return pickString(process.env?.[name]);
}

function readSection(cfg) {
  const section = cfg?.channels?.[CHANNEL_ID];
  return isPlainObject(section) ? section : {};
}

function readAccounts(section) {
  return isPlainObject(section.accounts) ? section.accounts : {};
}

/** 合并顶层默认值与账号覆盖值；accounts 字段本身不参与合并。 */
function mergeAccountConfig(section, accountId) {
  const base = { ...section };
  delete base.accounts;
  delete base.defaultAccount;

  const accounts = readAccounts(section);
  const overlay = accounts[accountId];
  if (isPlainObject(overlay)) return { ...base, ...overlay };

  // accountId=default 时允许显式配置 accounts.default
  if (accountId === DEFAULT_ACCOUNT_ID && isPlainObject(accounts.default)) {
    return { ...base, ...accounts.default };
  }
  return base;
}

function normalizeBaseUrl(raw) {
  const baseUrl = pickString(raw, DEFAULT_BASE_URL).replace(/\/+$/, '') || DEFAULT_BASE_URL;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { baseUrl, error: 'baseUrl 必须以 http:// 或 https:// 开头' };
    }
    return { baseUrl, error: '' };
  } catch {
    return { baseUrl, error: `baseUrl 不是合法 URL：${baseUrl}` };
  }
}

/**
 * @returns {{
 *   accountId: string, name: string, enabled: boolean, configured: boolean,
 *   configError: string, baseUrl: string, wsUrl: string, botId: string, botSecret: string,
 *   dmPolicy: string, allowFrom: string[],
 *   autoTransferKeywords: string[], transferOnUnsupported: boolean,
 *   fallbackReply: string, fallbackOnEmpty: boolean, replyTimeoutMs: number,
 *   lateReplyGraceMs: number,
 *   greetingFastReply: boolean,
 *   skipKnowledgeForGreeting: boolean,
 *   maxConcurrency: number, logLevel: string,
 *   blockCommandInput: boolean, commandBlockReply: string,
 *   guardAgentNotice: boolean, sanitizeAgentOutput: boolean,
 *   knowledgeRequireSource: boolean,
 *   reconnectMinMs: number, reconnectMaxMs: number
 * }}
 */
export function resolveGuowayAccount(cfg, accountId = DEFAULT_ACCOUNT_ID) {
  const normalizedId = pickString(accountId) || DEFAULT_ACCOUNT_ID;
  const section = readSection(cfg);
  const raw = mergeAccountConfig(section, normalizedId);

  const { baseUrl, error: baseUrlError } = normalizeBaseUrl(
    raw.baseUrl ?? envString('GUOWAY_BASE_URL')
  );
  const botId = pickString(raw.botId) || envString('GUOWAY_BOT_ID');
  const botSecret = pickString(raw.botSecret) || envString('GUOWAY_BOT_SECRET');

  const errors = [];
  if (baseUrlError) errors.push(baseUrlError);
  if (!botId) {
    errors.push('缺少 botId（管理后台「AI 机器人」页面创建 Bot 后获取）');
  }
  if (!botSecret) {
    errors.push('缺少 botSecret（创建 Bot 时仅展示一次，可在后台重置）');
  }
  if (raw.botSecret && typeof raw.botSecret !== 'string') {
    errors.push('botSecret 目前仅支持字符串，请直接填写密钥或使用 GUOWAY_BOT_SECRET');
  }

  const policyRaw = pickString(raw.dmPolicy, 'open').toLowerCase();
  const dmPolicy = DM_POLICIES.has(policyRaw) ? policyRaw : 'open';
  const logLevelRaw = pickString(raw.logLevel, 'info').toLowerCase();
  const logLevel = LOG_LEVELS.has(logLevelRaw) ? logLevelRaw : 'info';

  const keywordsRaw = raw.autoTransferKeywords;
  const autoTransferKeywords =
    keywordsRaw === undefined
      ? [...DEFAULT_KEYWORDS]
      : pickList(keywordsRaw, []);

  // 服务端 60s 硬窗口内留出 10s 给超时提示的发送：50s 时 Agent 首轮常压线，
  // 留足余量可减少「明明能回复却被判超时」
  const replyTimeoutMs = pickInteger(raw.replyTimeoutMs, 50000, 5000, 55000);
  // 超时后再给 Agent 一段宽限期：迟到答案仍补发（带「补充：」前缀）。
  // 默认 0 = 超时即弃（与访客看到的兜底文案保持一致）；上限同时受限与服务端窗口，
  // 预算 + 宽限不得超过 59s，否则插件补发会晚于服务端回退，变成第三条消息
  const lateReplyGraceMs = Math.min(
    pickInteger(raw.lateReplyGraceMs, 0, 0, 60000),
    Math.max(0, 59000 - replyTimeoutMs)
  );

  return {
    accountId: normalizedId,
    name: pickString(raw.name, 'Guoway IM') || 'Guoway IM',
    enabled: pickBoolean(raw.enabled, true),
    configured: errors.length === 0,
    configError: errors.join('；'),
    baseUrl,
    // 同时兼容 HTTPS:// 这类大写 scheme，避免生成非法的 wsS://
    wsUrl: `${baseUrl.replace(/^http(s?):/i, (_, secure) => (secure ? 'wss:' : 'ws:'))}/ws`,
    botId,
    botSecret,
    dmPolicy,
    allowFrom: pickList(raw.allowFrom, []),
    autoTransferKeywords,
    transferOnUnsupported: pickBoolean(raw.transferOnUnsupported, true),
    fallbackReply: pickString(raw.fallbackReply, DEFAULT_FALLBACK) || DEFAULT_FALLBACK,
    fallbackOnEmpty: pickBoolean(raw.fallbackOnEmpty, true),
    // 服务端 60s 硬窗口内留出 10s 给超时提示的发送：50s 时 Agent 首轮常压线，
    // 留足余量可减少「明明能回复却被判超时」
    replyTimeoutMs,
    // 超时后再给 Agent 一段宽限期：迟到答案仍补发（带「补充：」前缀）。
    // 默认 0 = 超时即弃（与访客看到的兜底文案保持一致）；想救回 50–70s 的答案再设正数
    lateReplyGraceMs,
    // 纯问候由插件直接秒回，不调用模型：Agent 每轮准备上下文常耗 7–30s，
    // 问候走模型是「你好」被误判超时的主要原因
    greetingFastReply: pickBoolean(raw.greetingFastReply, true),
    // 纯问候不检索知识库：必然未命中，白等最长 3s 检索会吃掉回复窗口
    // （仅在关闭 greetingFastReply、问候仍交给模型时生效）
    skipKnowledgeForGreeting: pickBoolean(raw.skipKnowledgeForGreeting, true),
    // 访客输入护栏：命令类消息不进 Agent，正文标注不可信来源，回复侧过滤执行痕迹
    blockCommandInput: pickBoolean(raw.blockCommandInput, true),
    commandBlockReply:
      pickString(raw.commandBlockReply, DEFAULT_COMMAND_BLOCK_REPLY) || DEFAULT_COMMAND_BLOCK_REPLY,
    guardAgentNotice: pickBoolean(raw.guardAgentNotice, true),
    sanitizeAgentOutput: pickBoolean(raw.sanitizeAgentOutput, true),
    // 严格模式：Agent 未声明回答来源时，一律追加「AI 生成」说明（严谨优先）；
    // 宿主 Agent 无法遵守来源标记协议时可关闭，改为按服务端命中情况判定。
    knowledgeRequireSource: pickBoolean(raw.knowledgeRequireSource, true),
    maxConcurrency: pickInteger(raw.maxConcurrency, 8, 1, 64),
    logLevel,
    // 平台消息类型：1=纯文本；若服务端用其他值渲染 markdown，可在 channels.guoway.msgType 覆盖
    msgType: pickInteger(raw.msgType, 1, 1, 99),
    // 同一访客每分钟最多消息数（0=关闭限流）
    rateLimitPerMinute: pickInteger(raw.rateLimitPerMinute, 20, 0, 600),
    rateLimitReply:
      pickString(raw.rateLimitReply, '消息太频繁了，请稍后再试。') || '消息太频繁了，请稍后再试。',
    reconnectMinMs: 1000,
    reconnectMaxMs: 30000
  };
}

/**
 * 列出账号 ID。
 *
 * 与官方渠道插件保持一致：
 *   - 配了 accounts 时只返回 accounts 中的 ID（顶层字段只是默认值，不算独立账号）；
 *   - 没配 accounts 时返回 default；
 *   - 完全没配置但存在环境变量凭证时也返回 default，方便本地纯环境变量运行。
 */
export function listGuowayAccountIds(cfg) {
  const section = cfg?.channels?.[CHANNEL_ID];
  if (!isPlainObject(section)) {
    return envString('GUOWAY_BOT_ID') && envString('GUOWAY_BOT_SECRET')
      ? [DEFAULT_ACCOUNT_ID]
      : [];
  }

  const ids = Object.keys(readAccounts(section)).filter(Boolean);
  if (ids.length === 0) return [DEFAULT_ACCOUNT_ID];
  return ids.sort((a, b) => a.localeCompare(b));
}

export function defaultGuowayAccountId(cfg) {
  const preferred = pickString(readSection(cfg).defaultAccount);
  const ids = listGuowayAccountIds(cfg);
  // 忽略指向已删除/拼错账号的 defaultAccount，避免解析出“幽灵账号”
  if (preferred && ids.includes(preferred)) return preferred;

  return ids.includes(DEFAULT_ACCOUNT_ID) ? DEFAULT_ACCOUNT_ID : ids[0] || DEFAULT_ACCOUNT_ID;
}

/** 状态/配置检查用：不返回 botSecret。 */
export function inspectGuowayAccount(cfg, accountId) {
  const account = resolveGuowayAccount(cfg, accountId);
  return {
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: account.configured,
    botId: account.botId,
    baseUrl: account.baseUrl,
    dmPolicy: account.dmPolicy,
    configError: account.configError || null
  };
}
