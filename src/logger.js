/**
 * 把日志写入 OpenClaw 宿主提供的 logger。
 *
 * 宿主 ctx.log 只接受字符串（与官方/社区渠道插件保持一致），
 * 所以结构化字段在这里序列化成一行 JSON，并统一做敏感字段脱敏。
 */
import { stringifyLogFields } from './util.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createChannelLogger(base, { accountId = '', level = 'info', scope = '' } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const tags = ['guoway'];
  if (scope) tags.push(scope);
  if (accountId) tags.push(accountId);
  const prefix = `[${tags.join('][')}]`;

  const write = (name, msg, fields) => {
    if (LEVELS[name] < threshold) return;
    const suffix = fields && typeof fields === 'object' ? stringifyLogFields(fields) : '';
    const line = suffix ? `${prefix} ${msg} ${suffix}` : `${prefix} ${msg}`;
    const hostFn = base?.[name];
    if (typeof hostFn === 'function') {
      hostFn.call(base, line);
      return;
    }
    if (name === 'error' || name === 'warn') console.error(line);
    else console.log(line);
  };

  return {
    level,
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    child(childScope) {
      return createChannelLogger(base, { accountId, level, scope: childScope });
    }
  };
}
