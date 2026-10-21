/**
 * 运行中账号的客户端注册表。
 *
 * 出站发送必须复用 Gateway 已建立的 ImClient：
 *   - 果唯云同一 Bot 只允许一条 WebSocket，新建 ImClient 会踢掉正在收消息的连接；
 *   - 复用同一个 BotApi 还能共享 token，避免每条消息都去换 token。
 */
import { BotApi } from './bot-api.js';

const clients = new Map();
const idleApis = new Map();

function apiKey(account) {
  return `${account.accountId}\u0000${account.baseUrl}\u0000${account.botId}`;
}

function dropIdleApis(accountId) {
  const prefix = `${accountId}\u0000`;
  for (const key of idleApis.keys()) {
    if (key.startsWith(prefix)) idleApis.delete(key);
  }
}

export function registerRuntimeClient(accountId, client) {
  clients.set(accountId, client);
  // Gateway 启动后一律走运行中的 client，清掉可能残留的独立 HTTP 客户端
  dropIdleApis(accountId);
}

export function unregisterRuntimeClient(accountId, client) {
  if (clients.get(accountId) === client) clients.delete(accountId);
  dropIdleApis(accountId);
}

export function getRuntimeClient(accountId) {
  return clients.get(accountId);
}

/**
 * 获取可用的 BotApi：优先运行中的 ImClient，其次按账号缓存一个 HTTP-only 客户端。
 * HTTP-only 客户端不会建立 WebSocket，不会影响正在收消息的连接。
 */
export function getBotApi(account) {
  const running = clients.get(account.accountId);
  if (running) return running.api;

  const key = apiKey(account);
  let api = idleApis.get(key);
  // 密钥轮换后必须重新换 token，否则会一直用旧凭证
  if (api && api.botSecret !== account.botSecret) {
    idleApis.delete(key);
    api = undefined;
  }
  if (!api) {
    api = new BotApi({
      baseUrl: account.baseUrl,
      botId: account.botId,
      botSecret: account.botSecret,
      log: null
    });
    idleApis.set(key, api);
  }
  return api;
}
