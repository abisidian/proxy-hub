/**
 * Proxy Hub 服务启动入口
 * 支持原生 HTTPS/TLS（通过 TLS_CERT_PATH 与 TLS_KEY_PATH 启用）或 HTTP 监听（默认 0.0.0.0:3801）。
 * 优雅停机时会等待清理全部活动 Mihomo 测速子进程与临时目录，防止残留凭据与僵尸进程。
 */

import fs from 'node:fs/promises';
import { createApp, getLocalLanIps } from './app.js';
import { shutdownAllSpeedtests } from './speedtest/mihomo-tester.js';
import { ConfigStore } from './store.js';
import { createKiwiVmMonitor } from './kiwivm.js';
import { startAutoRefreshScheduler } from './subscription/fetcher.js';
import { safeLog } from './utils/redact.js';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3801);

/**
 * 读取可选 TLS 证书配置（配置了 TLS_CERT_PATH 与 TLS_KEY_PATH 时自动启用原生 HTTPS）
 * @returns {Promise<{ cert: Buffer, key: Buffer } | null>}
 */
async function loadTlsOptions() {
  const certPath = String(process.env.TLS_CERT_PATH ?? '').trim();
  const keyPath = String(process.env.TLS_KEY_PATH ?? '').trim();
  if (!certPath && !keyPath) {
    return null;
  }
  if (!certPath || !keyPath) {
    throw new Error('启用 TLS 需要同时配置 TLS_CERT_PATH 与 TLS_KEY_PATH');
  }
  const [cert, key] = await Promise.all([
    fs.readFile(certPath),
    fs.readFile(keyPath),
  ]);
  return { cert, key };
}

/**
 * 启动服务主流程
 */
async function main() {
  const store = new ConfigStore();
  await store.init();
  const tlsOptions = await loadTlsOptions();

  const kiwiVmMonitor = createKiwiVmMonitor(store);
  const server = createApp({ store, tlsOptions, kiwiVmMonitor });
  const scheduler = startAutoRefreshScheduler(store);
  const bandwidthScheduler = kiwiVmMonitor.start();
  const protocol = tlsOptions ? 'https' : 'http';

  server.listen(PORT, HOST, () => {
    const lanIps = getLocalLanIps();
    safeLog('info', 'Proxy Hub 服务已启动', {
      host: HOST,
      port: PORT,
      tls: Boolean(tlsOptions),
      localUrl: `${protocol}://127.0.0.1:${PORT}`,
      lanUrls: lanIps.map((ip) => `${protocol}://${ip}:${PORT}`),
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    safeLog('info', '收到退出信号，正在优雅关闭服务与清理测速会话', { signal });
    scheduler.stop();
    bandwidthScheduler.stop();

    const forceTimer = setTimeout(() => {
      safeLog('warn', '停机超时，强制退出进程');
      process.exit(1);
    }, 8000);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    try {
      await Promise.allSettled([
        shutdownAllSpeedtests(),
        new Promise((resolve) => server.close(() => resolve())),
      ]);
    } finally {
      clearTimeout(forceTimer);
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

main().catch((err) => {
  safeLog('error', 'Proxy Hub 启动失败', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
