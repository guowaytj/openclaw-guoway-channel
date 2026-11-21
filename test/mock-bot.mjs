/**
 * 本地 Mock 果唯云 Bot 服务（HTTP + WebSocket），只实现插件用到的协议：
 *   - POST /api/v1/bot/token
 *   - GET  /api/v1/bot/ping
 *   - GET  /api/v1/bot/tenant（企业资料，供自我介绍）
 *   - GET  /api/v1/bot/knowledge/search（企业知识库检索）
 *   - POST /api/v1/bot/messages（支持 client_msg_id 幂等）
 *   - POST /api/v1/bot/sessions/:id/transfer
 *   - GET  /api/v1/bot/sessions/:id/messages
 *   - WS   /ws（首帧 Bearer 认证，推送 bot_message_receive / session_transfer /
 *           session_closed / bot_auth_revoked）
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

export async function startMockBot({
  botId = 'bot-mock',
  botSecret = 'secret-mock',
  tenant = {
    tenant_id: 'tenant-mock',
    tenant_name: '示例科技',
    bot: { bot_id: 'bot-mock', name: '小唯', description: '', avatar: '' },
    robot: { enabled: true, welcome_msg: '欢迎咨询', work_time: '周一至周五 9:00-18:00' }
  },
  // 知识库：默认 q 含“退款”命中，其余未命中；也可传函数自定义
  knowledge = null
} = {}) {
  const state = {
    tokenRequests: 0,
    tenantRequests: 0,
    knowledgeRequests: 0,
    sends: [],
    transfers: [],
    connections: 0,
    rejectNextSendStatus: 0
  };
  const sockets = new Set();
  const waiters = new Set();
  const issuedTokens = new Set();
  const msgIdByClientId = new Map();
  let msgSeq = 0;

  const notifyWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.check()) waiter.resolve();
    }
  };

  const waitFor = (check, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      let timer;
      const waiter = {
        check,
        resolve: () => {
          waiters.delete(waiter);
          clearTimeout(timer);
          resolve();
        }
      };
      timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('mock-bot waitFor 超时'));
      }, timeoutMs);
      waiters.add(waiter);
      if (check()) waiter.resolve();
    });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'POST' && url.pathname === '/api/v1/bot/token') {
        const body = await readBody(req);
        state.tokenRequests += 1;
        if (body.bot_id !== botId || body.bot_secret !== botSecret) {
          return sendJson(res, 401, { code: 401, message: 'invalid bot credentials' });
        }
        const token = `mock-token-${state.tokenRequests}`;
        issuedTokens.add(token);
        return sendJson(res, 200, { code: 0, data: { token, expires_in: 7200 } });
      }

      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!issuedTokens.has(token)) {
        return sendJson(res, 401, { code: 401, message: 'unauthorized' });
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/bot/ping') {
        return sendJson(res, 200, {
          code: 0,
          data: {
            bot_id: botId,
            name: 'Mock Bot',
            online: sockets.size > 0,
            server_time: new Date().toISOString()
          }
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/bot/tenant') {
        state.tenantRequests += 1;
        return sendJson(res, 200, { code: 0, data: tenant });
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/bot/knowledge/search') {
        state.knowledgeRequests += 1;
        const q = String(url.searchParams.get('q') || '');
        const data =
          typeof knowledge === 'function'
            ? knowledge(q)
            : knowledge ?? {
                matched: q.includes('退款'),
                match_type: q.includes('退款') ? 2 : 0,
                faq: q.includes('退款')
                  ? { id: 1, keyword: '退款', answer: '退款将在 1-3 个工作日原路退回。', format: 'text' }
                  : null
              };
        return sendJson(res, 200, { code: 0, data });
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/bot/messages') {
        const body = await readBody(req);
        if (state.rejectNextSendStatus) {
          const status = state.rejectNextSendStatus;
          state.rejectNextSendStatus = 0;
          return sendJson(res, status, { code: status, message: 'session already transferred' });
        }

        const clientMsgId = String(body.client_msg_id || '');
        let msgId = clientMsgId ? msgIdByClientId.get(clientMsgId) : undefined;
        if (!msgId) {
          msgSeq += 1;
          msgId = `srv-${msgSeq}`;
          if (clientMsgId) msgIdByClientId.set(clientMsgId, msgId);
        }

        state.sends.push({
          msg_id: msgId,
          session_id: String(body.session_id || ''),
          content: String(body.content || ''),
          msg_type: Number(body.msg_type || 1),
          client_msg_id: clientMsgId
        });
        notifyWaiters();
        return sendJson(res, 200, { code: 0, data: { msg_id: msgId, session_id: body.session_id } });
      }

      const transferMatch = url.pathname.match(/^\/api\/v1\/bot\/sessions\/([^/]+)\/transfer$/);
      if (req.method === 'POST' && transferMatch) {
        const sessionId = decodeURIComponent(transferMatch[1]);
        state.transfers.push(sessionId);
        notifyWaiters();
        return sendJson(res, 200, {
          code: 0,
          data: {
            session_id: sessionId,
            status: 'transferred',
            already_human: false,
            // 排队态势：真实服务端返回在线坐席数与排队位次
            queue: { online_agents: 2, queued: true, queue_position: 1, waiting_count: 1 }
          }
        });
      }

      const messagesMatch = url.pathname.match(/^\/api\/v1\/bot\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'GET' && messagesMatch) {
        const sessionId = decodeURIComponent(messagesMatch[1]);
        const list = state.sends.filter((item) => item.session_id === sessionId);
        return sendJson(res, 200, { code: 0, data: { list } });
      }

      return sendJson(res, 404, { code: 404, message: 'not found' });
    } catch (err) {
      return sendJson(res, 500, { code: 500, message: err?.message || 'mock error' });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    let authenticated = false;

    socket.on('message', (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (authenticated) return;

      const requestId = frame.headers?.['X-Request-ID'];
      const token = String(frame.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
      if (!issuedTokens.has(token)) {
        socket.send(
          JSON.stringify({
            type: 'resp',
            headers: { 'X-Request-ID': requestId, 'X-Code': 401, 'X-Msg': 'unauthorized' }
          })
        );
        return;
      }

      authenticated = true;
      sockets.add(socket);
      state.connections += 1;
      socket.send(
        JSON.stringify({
          type: 'resp',
          headers: { 'X-Request-ID': requestId, 'X-Code': 0, 'X-Msg': 'ok' }
        })
      );
      notifyWaiters();
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  return {
    botId,
    botSecret,
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    waitForConnection: () => waitFor(() => sockets.size > 0),
    waitForReconnect: (count = 2) => waitFor(() => state.connections >= count),
    waitForSends: (count = 1) => waitFor(() => state.sends.length >= count),
    waitForTransfers: (count = 1) => waitFor(() => state.transfers.length >= count),
    pushMessage: (data) => {
      const frame = JSON.stringify({ type: 'notify', event: 'bot_message_receive', data });
      for (const socket of sockets) socket.send(frame);
    },
    pushSessionEvent: (event, data) => {
      const frame = JSON.stringify({ type: 'notify', event, data });
      for (const socket of sockets) socket.send(frame);
    },
    pushAuthRevoked: () => {
      const frame = JSON.stringify({ type: 'notify', event: 'bot_auth_revoked', data: {} });
      for (const socket of sockets) socket.send(frame);
    },
    // 模拟另一个实例连上来把当前连接踢下线
    kickAll: () => {
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          /* 忽略 */
        }
      }
      sockets.clear();
    },
    close: async () => {
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          /* 忽略 */
        }
      }
      sockets.clear();
      await new Promise((resolve) => wss.close(() => resolve()));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
