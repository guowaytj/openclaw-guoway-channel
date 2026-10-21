/**
 * OpenClaw 插件入口。
 *
 * 使用最原始的注册方式（与官方钉钉渠道插件一致）：
 *   export default function register(api) { api.registerChannel({ plugin }) }
 *
 * 这样插件不依赖 openclaw/plugin-sdk 的编译产物，纯 ESM + ws 即可运行，
 * 也能避免安装到 ~/.openclaw/extensions 后出现 "Cannot find package 'openclaw'"。
 */
import { guowayPlugin } from './src/channel.js';

export { guowayPlugin } from './src/channel.js';

export default function register(api) {
  if (!api || typeof api.registerChannel !== 'function') {
    throw new Error('guoway: 当前 OpenClaw 版本不支持 api.registerChannel，请升级到 2026.8.1+');
  }
  // 工具发现模式只需要注册工具；本插件没有工具，直接跳过。
  if (api.registrationMode === 'tool-discovery') return;

  api.registerChannel({ plugin: guowayPlugin });
  api.logger?.info?.('[guoway] channel registered');
}
