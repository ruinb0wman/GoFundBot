import { isAbsolute } from 'node:path';
import { Router } from 'express';
import { AppError, asyncHandler } from '../core/errors.js';
import { sendSuccess } from '../core/response.js';
import { getSettings, updateSettings, type DirSettings } from '../services/settingsService.js';
import { configureStrategyDir } from '../services/strategyStore.js';
import { configureScriptDir } from '../services/scriptStore.js';

/**
 * 设置接口（proxy + 策略文件夹 + 回测方案文件夹）。
 *
 * service 不做 LLM 调用，也不持有任何 API 密钥，所以没有打码/子域路由；
 * 设置落 SQLite（见 `db/`），策略记忆与回测方案本身落在设置里那两个 markdown 文件夹。
 */
export const settingsRouter = Router();

function payloadOf(get: () => ReturnType<typeof getSettings>) {
  const settings = get();
  return {
    proxy: { url: settings.proxy.url },
    strategy: { dir: settings.strategy.dir },
    script: { dir: settings.script.dir },
  };
}

settingsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    sendSuccess(res, payloadOf(getSettings));
  })
);

settingsRouter.put(
  '/',
  asyncHandler(async (req, res) => {
    const body = req.body as
      | { proxy?: { url?: unknown }; strategy?: { dir?: unknown }; script?: { dir?: unknown } }
      | undefined;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new AppError('INVALID_ARGUMENT', 'body must be an object', 400);
    }
    if (body.proxy !== undefined && (typeof body.proxy !== 'object' || body.proxy === null)) {
      throw new AppError('INVALID_ARGUMENT', 'proxy must be an object', 400);
    }
    if (body.strategy !== undefined && (typeof body.strategy !== 'object' || body.strategy === null)) {
      throw new AppError('INVALID_ARGUMENT', 'strategy must be an object', 400);
    }
    if (body.script !== undefined && (typeof body.script !== 'object' || body.script === null)) {
      throw new AppError('INVALID_ARGUMENT', 'script must be an object', 400);
    }

    const url = body.proxy?.url === undefined ? getSettings().proxy.url : String(body.proxy.url);

    let strategy: DirSettings | undefined;
    if (body.strategy?.dir !== undefined) {
      const dir = String(body.strategy.dir).trim();
      if (dir && !isAbsolute(dir)) {
        throw new AppError('INVALID_ARGUMENT', 'strategy.dir 必须是绝对路径', 400, { dir });
      }
      if (dir) {
        try {
          configureStrategyDir(dir);
        } catch (error) {
          throw new AppError('INVALID_ARGUMENT', `策略文件夹不可用：${String(error)}`, 400, { dir });
        }
      }
      strategy = { dir, importedAt: dir ? Date.now() : null };
    }

    let script: DirSettings | undefined;
    if (body.script?.dir !== undefined) {
      const dir = String(body.script.dir).trim();
      if (dir && !isAbsolute(dir)) {
        throw new AppError('INVALID_ARGUMENT', 'script.dir 必须是绝对路径', 400, { dir });
      }
      if (dir) {
        try {
          configureScriptDir(dir);
        } catch (error) {
          throw new AppError('INVALID_ARGUMENT', `回测方案文件夹不可用：${String(error)}`, 400, { dir });
        }
      }
      script = { dir, importedAt: dir ? Date.now() : null };
    }

    updateSettings({
      proxy: { url },
      ...(strategy ? { strategy } : {}),
      ...(script ? { script } : {}),
    });
    sendSuccess(res, payloadOf(getSettings));
  })
);
