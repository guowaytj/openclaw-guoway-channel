import crypto from 'node:crypto';

/** 生成 UUID v7（服务端 WS 首帧要求 X-Request-ID 为合法 UUID）。 */
export function uuidv7() {
  const buf = crypto.randomBytes(16);
  let ts = BigInt(Date.now());
  for (let i = 5; i >= 0; i--) {
    buf[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }
  buf[6] = (buf[6] & 0x0f) | 0x70; // version 7
  buf[8] = (buf[8] & 0x3f) | 0x80; // variant 10
  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
