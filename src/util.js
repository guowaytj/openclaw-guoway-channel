/** 通用小工具：配置解析、日志脱敏、目标规范化、文本分块。 */

export const sleep = (ms, { unref = false } = {}) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (unref) timer.unref?.();
  });

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function pickString(value, fallback = '') {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function pickBoolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

export function pickInteger(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 支持数组或逗号分隔字符串；返回去空后的字符串数组。 */
export function pickList(value, fallback = []) {
  if (Array.isArray(value)) {
    return value.map((item) => pickString(item)).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [...fallback];
}

/** 只保留首尾各 4 位，用于日志里展示 bot_id / session_id。 */
export function maskId(id) {
  const s = String(id ?? '');
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * 出站目标规范化：兼容 `session:<uuid>` / `guoway:<uuid>` 写法。
 * OpenClaw 的 message 工具允许用户显式指定 target，这里统一剥掉渠道前缀。
 */
export function normalizeTarget(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^(guoway|guoway-kf|session):/i, '')
    .trim();
}

/** 按字符数切分长回复，优先在换行处断开，避免超过平台单条消息限制。 */
export function chunkText(text, limit = 2000) {
  const value = String(text ?? '');
  const size = Math.max(200, Number(limit) || 2000);
  if (value.length <= size) return value ? [value] : [];

  const chunks = [];
  let rest = value;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < Math.floor(size / 2)) cut = size;
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest.trim());
  return chunks;
}

/**
 * 对日志字段做一次安全序列化：
 *   - Error 只保留 message/status/code，避免输出堆栈里的敏感路径；
 *   - secret/token/authorization/password 一律脱敏。
 */
export function stringifyLogFields(fields) {
  if (!fields || typeof fields !== 'object') return '';
  try {
    return JSON.stringify(fields, (key, value) => {
      if (/secret|token|authorization|password/i.test(key)) return '***';
      if (value instanceof Error) {
        return { message: value.message, status: value.status, code: value.code };
      }
      if (typeof value === 'bigint') return value.toString();
      return value;
    });
  } catch {
    return '';
  }
}
