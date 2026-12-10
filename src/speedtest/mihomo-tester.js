/**
 * 完全隔离的 Mihomo 测速引擎
 * 核心隔离原则：
 * 1. 每次测速使用独立临时目录（0700）与临时配置文件（0600），用完立即彻底删除；
 * 2. 随机分配本机 127.0.0.1 空闲端口（external-controller 与 mixed-port），关闭 TUN 与局域网监听；
 * 3. 绝不接管系统代理，绝不干扰本机正在运行的 Clash Verge；
 * 4. 严格限制并发数与超时回收子进程，严禁在日志中输出节点凭据。
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import yaml from 'js-yaml';
import { safeLog } from '../utils/redact.js';

const execFileAsync = promisify(execFile);

const DEFAULT_DELAY_URL = 'https://www.gstatic.com/generate_204';
const DEFAULT_SPEED_HOST = 'speed.cloudflare.com';
const DEFAULT_UPSTREAM_DOWNLOAD_BYTES = 5_000_000;
const DEFAULT_CHAIN_DOWNLOAD_BYTES = 2_000_000;
const DEFAULT_LATENCY_TIMEOUT_MS = 5000;
const DEFAULT_CHAIN_LATENCY_TIMEOUT_MS = 8000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10000;
const DEFAULT_IP_TIMEOUT_MS = 8000;
const CONTROLLER_BOOT_TIMEOUT_MS = 6000;
const MAX_CONCURRENT_SESSIONS = 2;
const BATCH_DELAY_CONCURRENCY = 6;

const DEFAULT_BINARY_CANDIDATES = [
  '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo',
  '/usr/local/bin/mihomo',
  '/opt/homebrew/bin/mihomo',
];

let cachedBinaryPath = null;
let activeSessionCount = 0;
let isShuttingDown = false;
const activeSessions = new Set();

/**
 * 供测试重置停机状态标志（生产环境仅停机时置 true）
 */
export function resetSpeedtestShutdownForTest() {
  isShuttingDown = false;
}

/**
 * 探测并缓存本机可执行的 Mihomo 内核绝对路径（自动跳过不兼容 CPU 架构的二进制）
 * @param {string[]} [candidates] 可选候选路径列表
 * @returns {Promise<string>} 可用的 Mihomo 二进制路径
 */
export async function resolveMihomoBinary(candidates) {
  const envBin = process.env.MIHOMO_BIN ? String(process.env.MIHOMO_BIN).trim() : '';
  if (!candidates && cachedBinaryPath && !envBin) {
    return cachedBinaryPath;
  }

  let list;
  if (candidates) {
    list = [...candidates];
  } else if (envBin) {
    list = [envBin, ...DEFAULT_BINARY_CANDIDATES];
  } else {
    list = [...DEFAULT_BINARY_CANDIDATES];
  }

  const errors = [];
  for (const binPath of list) {
    if (!binPath) {
      continue;
    }
    try {
      await fs.access(binPath);
      await execFileAsync(binPath, ['-v'], { timeout: 2500 });
      if (!candidates && !envBin) {
        cachedBinaryPath = binPath;
      }
      return binPath;
    } catch (err) {
      errors.push(`${binPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`未找到可在本机运行的 Mihomo 内核（已检查候选路径，请确认 Clash Verge 或 mihomo 已安装）`);
}

/**
 * 分配一个本机 127.0.0.1 上的随机空闲 TCP 端口
 * @returns {Promise<number>} 可用端口号
 */
export function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

/**
 * 生成严格隔离的 Mihomo 测速配置对象
 * @param {object} params 配置参数
 * @param {number} params.mixedPort 本地混合代理端口
 * @param {number} params.controllerPort 本地控制器端口
 * @param {string} params.secret 控制器随机鉴权密钥
 * @param {Array<object>} params.proxies 参与测速的节点列表
 * @param {string} params.targetProxyName 路由出口指向的节点名称
 * @returns {object} Mihomo 配置对象
 */
export function buildIsolatedMihomoConfig({
  mixedPort,
  controllerPort,
  secret,
  proxies,
  targetProxyName,
}) {
  return {
    'mixed-port': mixedPort,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    mode: 'rule',
    'log-level': 'silent',
    ipv6: false,
    'unified-delay': true,
    'tcp-concurrent': true,
    'external-controller': `127.0.0.1:${controllerPort}`,
    secret,
    tun: {
      enable: false,
    },
    proxies,
    'proxy-groups': [
      {
        name: 'TEST_OUT',
        type: 'select',
        proxies: [targetProxyName],
      },
    ],
    rules: ['MATCH,TEST_OUT'],
  };
}

/**
 * 构建单个住宅节点的 Clash 代理对象（可选择是否链式绑定前置节点）
 * @param {object} residentialItem 住宅代理记录
 * @param {string} proxyName 隔离实例中的节点名
 * @param {string|null} dialerProxyName 链式前置节点名（null 表示直连）
 * @returns {object} Clash 代理对象
 */
export function buildResidentialProxyForTest(residentialItem, proxyName, dialerProxyName) {
  const proxy = {
    name: proxyName,
    type: residentialItem.protocol === 'http' ? 'http' : 'socks5',
    server: residentialItem.server,
    port: Number(residentialItem.port),
    udp: residentialItem.udp !== false,
  };
  if (proxy.type === 'http' && residentialItem.tls === true) {
    proxy.tls = true;
  }
  if (residentialItem.username) {
    proxy.username = residentialItem.username;
  }
  if (residentialItem.password) {
    proxy.password = residentialItem.password;
  }
  if (dialerProxyName) {
    proxy['dialer-proxy'] = dialerProxyName;
  }
  return proxy;
}

/**
 * 克隆并清理前置节点配置用于隔离测速
 * @param {object} rawConfig 原始节点配置
 * @param {string} proxyName 隔离实例中的节点名
 * @returns {object} 清理后的节点配置
 */
export function buildUpstreamProxyForTest(rawConfig, proxyName) {
  const cloned = JSON.parse(JSON.stringify(rawConfig));
  cloned.name = proxyName;
  if (cloned['dialer-proxy']) {
    delete cloned['dialer-proxy'];
  }
  return cloned;
}

/**
 * 等待隔离 Mihomo 控制器就绪
 * @param {number} controllerPort 控制器端口
 * @param {string} secret 控制器密钥
 * @param {import('node:child_process').ChildProcess} child 子进程
 * @param {() => string} getStderr 获取 stderr 摘要
 */
async function waitForControllerReady(
  controllerPort,
  secret,
  child,
  getStderr,
  getSpawnError,
  isAborted,
) {
  const deadline = Date.now() + CONTROLLER_BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isAborted()) {
      throw new Error('服务正在停机，已取消测速');
    }
    const spawnErr = getSpawnError();
    if (spawnErr) {
      throw new Error(`Mihomo 测速进程启动异常：${spawnErr.message}`);
    }
    if (child.exitCode !== null) {
      const detail = getStderr().trim();
      throw new Error(`Mihomo 测速进程启动失败${detail ? `：${detail.slice(0, 200)}` : ''}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${controllerPort}/version`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(800),
      });
      if (res.ok) {
        return;
      }
    } catch {
      // 进程仍在启动中，继续等待
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error('Mihomo 测速进程启动超时');
}

/**
 * 彻底终止子进程并等待退出，避免僵尸进程残留
 * @param {import('node:child_process').ChildProcess} child 子进程
 */
async function terminateChildProcess(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // 忽略已退出进程
      }
      finish();
    }, 1500);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }
  });
}

/**
 * 在服务优雅停机时停止接收新测速任务，取消所有活动会话并等待其完整终止子进程和删除临时目录
 * @returns {Promise<void>}
 */
export async function shutdownAllSpeedtests() {
  isShuttingDown = true;
  const sessions = Array.from(activeSessions);
  if (sessions.length === 0) {
    return;
  }
  safeLog('info', '正在停止并回收所有活动测速会话', { count: sessions.length });
  const forceKillTasks = sessions.map((session) => {
    session.aborted = true;
    // 立刻中断该会话中所有正在进行的网络请求与延迟探测
    session.abortController.abort();
    // 独立触发带 SIGKILL 升级的限时终止，防止子进程忽略 SIGTERM 拖过停机窗口
    return terminateChildProcess(session.child);
  });
  await Promise.allSettled([
    ...forceKillTasks,
    ...sessions.map((session) => session.donePromise),
  ]);
}

/**
 * 校验当前会话是否已被停机流程取消
 * @param {{ aborted: boolean }} session 会话对象
 */
function assertSessionNotAborted(session) {
  if (isShuttingDown || session.aborted) {
    const err = new Error('服务正在停机，已取消测速');
    err.statusCode = 503;
    throw err;
  }
}

/**
 * 在并发限制与严格资源回收保护下运行一个隔离 Mihomo 会话
 * @param {object} params 会话参数
 * @param {Array<object>} params.proxies 节点列表
 * @param {string} params.targetProxyName 出口节点名
 * @param {(ctx: { mixedPort: number, controllerPort: number, secret: string }) => Promise<T>} taskFn 测速任务回调
 * @returns {Promise<T>}
 * @template T
 */
async function withIsolatedMihomo({ proxies, targetProxyName }, taskFn) {
  if (isShuttingDown) {
    const err = new Error('服务正在停机，暂不接受新的测速请求');
    err.statusCode = 503;
    throw err;
  }
  if (activeSessionCount >= MAX_CONCURRENT_SESSIONS) {
    const err = new Error('当前正在进行其他测速任务，请稍候片刻再试');
    err.statusCode = 429;
    throw err;
  }

  activeSessionCount += 1;
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const session = {
    aborted: false,
    abortController: new AbortController(),
    child: null,
    tempDir: null,
    donePromise,
  };
  activeSessions.add(session);

  try {
    const binPath = await resolveMihomoBinary();
    assertSessionNotAborted(session);

    const [mixedPort, controllerPort] = await Promise.all([
      allocateFreePort(),
      allocateFreePort(),
    ]);
    assertSessionNotAborted(session);

    const secret = crypto.randomBytes(16).toString('hex');

    session.tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-mihomo-'));
    await fs.chmod(session.tempDir, 0o700);
    assertSessionNotAborted(session);

    const configObj = buildIsolatedMihomoConfig({
      mixedPort,
      controllerPort,
      secret,
      proxies,
      targetProxyName,
    });
    const configPath = path.join(session.tempDir, 'config.yaml');
    const configYaml = yaml.dump(configObj, { noRefs: true, lineWidth: -1 });
    await fs.writeFile(configPath, configYaml, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(configPath, 0o600);
    assertSessionNotAborted(session);

    let stderrBuf = '';
    let spawnError = null;
    const child = spawn(binPath, ['-d', session.tempDir, '-f', configPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    session.child = child;
    // 必须立刻监听异步 error 事件，防止二进制执行失败引发未捕获异常导致主进程崩溃
    child.on('error', (err) => {
      spawnError = err;
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 1024) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    await waitForControllerReady(
      controllerPort,
      secret,
      child,
      () => stderrBuf,
      () => spawnError,
      () => isShuttingDown || session.aborted,
    );
    assertSessionNotAborted(session);

    return await taskFn({
      mixedPort,
      controllerPort,
      secret,
      signal: session.abortController.signal,
    });
  } finally {
    try {
      await terminateChildProcess(session.child);
    } finally {
      if (session.tempDir) {
        await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
        session.tempDir = null;
      }
      activeSessions.delete(session);
      activeSessionCount = Math.max(0, activeSessionCount - 1);
      resolveDone();
    }
  }
}

/**
 * 调用 Mihomo 控制器原生测延迟 API 获取单个节点的 RTT（毫秒）
 * @param {number} controllerPort 控制器端口
 * @param {string} secret 控制器密钥
 * @param {string} proxyName 节点名称
 * @param {number} [timeoutMs=5000] 超时毫秒数
 * @returns {Promise<{ ok: boolean, latencyMs: number|null, error: string }>}
 */
async function queryMihomoDelay(
  controllerPort,
  secret,
  proxyName,
  timeoutMs = DEFAULT_LATENCY_TIMEOUT_MS,
  signal,
) {
  const url = `http://127.0.0.1:${controllerPort}/proxies/${encodeURIComponent(proxyName)}/delay`
    + `?url=${encodeURIComponent(DEFAULT_DELAY_URL)}&timeout=${timeoutMs}`;
  const timeoutSignal = AbortSignal.timeout(timeoutMs + 2500);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: combinedSignal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.delay !== 'number') {
      return {
        ok: false,
        latencyMs: null,
        error: body.message || `延迟测试失败 (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      latencyMs: Math.round(body.delay),
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: null,
      error: err instanceof Error ? err.message : '延迟测试超时',
    };
  }
}

/**
 * 通过隔离 Mihomo 的本地 HTTP 代理发起 HTTPS GET 请求（采用标准 CONNECT 隧道）
 * @param {object} params 请求参数
 * @param {number} params.proxyPort 本地代理端口
 * @param {string} params.hostname 目标主机名
 * @param {string} params.requestPath 请求路径（含查询串）
 * @param {number} params.timeoutMs 超时毫秒数
 * @param {boolean} [params.streamDownload=false] 是否流式计速模式（超时时若已下载足够字节则按已下载量计速）
 * @returns {Promise<{ statusCode: number, bodyText: string, totalBytes: number, elapsedMs: number }>}
 */
function httpsGetViaLocalProxy({
  proxyPort,
  hostname,
  requestPath,
  timeoutMs,
  streamDownload = false,
  signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('测速会话已取消'));
      return;
    }
    let settled = false;
    let connectReq = null;
    let tlsSocket = null;
    let httpsReq = null;
    let totalBytes = 0;
    let startedAt = 0;
    const textChunks = [];

    const onAbort = () => {
      finishReject(new Error('测速会话已取消'));
    };

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        httpsReq?.destroy();
      } catch {
        // 忽略清理错误
      }
      try {
        tlsSocket?.destroy();
      } catch {
        // 忽略清理错误
      }
      try {
        connectReq?.destroy();
      } catch {
        // 忽略清理错误
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const finishResolve = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const finishReject = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      // 流式下载模式下，若已在超时窗口内收到超过 16KB 数据，则用实际下载量计算真实速率
      if (streamDownload && startedAt > 0 && totalBytes >= 16_384) {
        const elapsedMs = Math.max(1, performance.now() - startedAt);
        finishResolve({
          statusCode: 200,
          bodyText: '',
          totalBytes,
          elapsedMs,
        });
        return;
      }
      finishReject(new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    connectReq = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${hostname}:443`,
    });

    connectReq.on('error', (err) => {
      finishReject(new Error(`代理隧道连接失败：${err.message}`));
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finishReject(new Error(`代理 CONNECT 握手失败 (HTTP ${res.statusCode})`));
        return;
      }

      tlsSocket = tls.connect({
        socket,
        servername: hostname,
      });

      tlsSocket.on('error', (err) => {
        finishReject(new Error(`TLS 握手失败：${err.message}`));
      });

      httpsReq = https.request(
        {
          hostname,
          port: 443,
          path: requestPath,
          method: 'GET',
          createConnection: () => tlsSocket,
          headers: {
            Host: hostname,
            'User-Agent': 'ProxyHub/1.0',
            Connection: 'close',
          },
        },
        (httpsRes) => {
          const statusCode = httpsRes.statusCode || 0;
          if (statusCode < 200 || statusCode >= 300) {
            finishReject(new Error(`目标站点返回 HTTP ${statusCode}`));
            return;
          }
          startedAt = performance.now();
          httpsRes.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (!streamDownload && totalBytes <= 65_536) {
              textChunks.push(chunk);
            }
          });
          httpsRes.on('end', () => {
            const elapsedMs = Math.max(1, performance.now() - startedAt);
            const bodyText = streamDownload ? '' : Buffer.concat(textChunks).toString('utf8');
            finishResolve({
              statusCode,
              bodyText,
              totalBytes,
              elapsedMs,
            });
          });
          httpsRes.on('error', (err) => {
            finishReject(new Error(`响应读取失败：${err.message}`));
          });
        },
      );

      httpsReq.on('error', (err) => {
        finishReject(new Error(`HTTPS 请求失败：${err.message}`));
      });

      httpsReq.end();
    });

    connectReq.end();
  });
}

/**
 * 测量通过隔离代理通道的真实下载吞吐速率（Mbps）
 * @param {number} proxyPort 隔离代理端口
 * @param {number} downloadBytes 下载测试字节数
 * @returns {Promise<{ ok: boolean, speedMbps: number|null, error: string }>}
 */
async function measureDownloadSpeed(proxyPort, downloadBytes, signal) {
  try {
    const result = await httpsGetViaLocalProxy({
      proxyPort,
      hostname: DEFAULT_SPEED_HOST,
      requestPath: `/__down?bytes=${downloadBytes}`,
      timeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
      streamDownload: true,
      signal,
    });
    if (result.totalBytes <= 0) {
      return { ok: false, speedMbps: null, error: '未收到有效测速数据' };
    }
    const seconds = result.elapsedMs / 1000;
    const mbps = (result.totalBytes * 8) / (seconds * 1_000_000);
    return {
      ok: true,
      speedMbps: Math.round(mbps * 100) / 100,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      speedMbps: null,
      error: err instanceof Error ? err.message : '吞吐测速失败',
    };
  }
}

/**
 * 通过隔离代理通道探测实际落地出口 IP（优先 api.ipify.org，失败时回退 ifconfig.me）
 * @param {number} proxyPort 隔离代理端口
 * @returns {Promise<{ ok: boolean, exitIp: string, error: string }>}
 */
async function detectExitIp(proxyPort, signal) {
  try {
    const res = await httpsGetViaLocalProxy({
      proxyPort,
      hostname: 'api.ipify.org',
      requestPath: '/?format=json',
      timeoutMs: DEFAULT_IP_TIMEOUT_MS,
      streamDownload: false,
      signal,
    });
    const parsed = JSON.parse(res.bodyText);
    if (parsed && typeof parsed.ip === 'string' && parsed.ip.trim()) {
      return { ok: true, exitIp: parsed.ip.trim(), error: '' };
    }
  } catch {
    if (signal?.aborted) {
      return { ok: false, exitIp: '', error: '测速会话已取消' };
    }
    // 主探测站失败时自动回退备用站
  }

  try {
    const fallback = await httpsGetViaLocalProxy({
      proxyPort,
      hostname: 'ifconfig.me',
      requestPath: '/ip',
      timeoutMs: DEFAULT_IP_TIMEOUT_MS,
      streamDownload: false,
      signal,
    });
    const ip = fallback.bodyText.trim();
    if (ip && ip.length <= 64 && !/\s/.test(ip)) {
      return { ok: true, exitIp: ip, error: '' };
    }
    return { ok: false, exitIp: '', error: '出口 IP 解析异常' };
  } catch (err) {
    return {
      ok: false,
      exitIp: '',
      error: err instanceof Error ? err.message : '出口 IP 探测失败',
    };
  }
}

/**
 * 批量测试多个前置节点的延迟（单实例复用，并发可控）
 * @param {Array<{ key: string, displayName: string, config: object }>} entries 待测前置节点列表
 * @returns {Promise<Array<{ key: string, name: string, ok: boolean, latencyMs: number|null, error: string, testedAt: string }>>}
 */
export async function testUpstreamsLatencyBatch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  const prepared = entries.map((entry, idx) => {
    const internalName = `UP_${idx}`;
    return {
      key: entry.key,
      displayName: entry.displayName,
      internalName,
      proxy: buildUpstreamProxyForTest(entry.config, internalName),
    };
  });

  safeLog('info', '启动前置节点批量延迟测试', { count: prepared.length });

  return withIsolatedMihomo(
    {
      proxies: prepared.map((item) => item.proxy),
      targetProxyName: prepared[0].internalName,
    },
    async ({ controllerPort, secret, signal }) => {
      const results = new Array(prepared.length);
      let cursor = 0;

      const worker = async () => {
        while (cursor < prepared.length && !signal.aborted) {
          const currentIdx = cursor;
          cursor += 1;
          const item = prepared[currentIdx];
          const delayRes = await queryMihomoDelay(
            controllerPort,
            secret,
            item.internalName,
            DEFAULT_LATENCY_TIMEOUT_MS,
            signal,
          );
          results[currentIdx] = {
            key: item.key,
            name: item.displayName,
            ok: delayRes.ok,
            latencyMs: delayRes.latencyMs,
            error: delayRes.error,
            testedAt: new Date().toISOString(),
          };
        }
      };

      const workerCount = Math.min(BATCH_DELAY_CONCURRENCY, prepared.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return results;
    },
  );
}

/**
 * 对单个前置节点执行完整测速（延迟 + 真实下载吞吐速率）
 * @param {object} nodeConfig 前置节点 Clash 配置
 * @param {string} displayName 展示名称
 * @returns {Promise<{ ok: boolean, name: string, latencyMs: number|null, speedMbps: number|null, error: string, testedAt: string }>}
 */
export async function testSingleUpstreamSpeed(nodeConfig, displayName) {
  const internalName = 'UP_TARGET';
  const proxy = buildUpstreamProxyForTest(nodeConfig, internalName);

  safeLog('info', '启动单前置节点延迟与速率测试', { name: displayName });

  return withIsolatedMihomo(
    {
      proxies: [proxy],
      targetProxyName: internalName,
    },
    async ({ mixedPort, controllerPort, secret, signal }) => {
      const testedAt = new Date().toISOString();
      const delayRes = await queryMihomoDelay(
        controllerPort,
        secret,
        internalName,
        DEFAULT_LATENCY_TIMEOUT_MS,
        signal,
      );
      if (!delayRes.ok) {
        return {
          ok: false,
          name: displayName,
          latencyMs: null,
          speedMbps: null,
          error: delayRes.error || '节点不可达',
          testedAt,
        };
      }

      const speedRes = await measureDownloadSpeed(mixedPort, DEFAULT_UPSTREAM_DOWNLOAD_BYTES, signal);
      return {
        ok: true,
        name: displayName,
        latencyMs: delayRes.latencyMs,
        speedMbps: speedRes.speedMbps,
        error: speedRes.ok ? '' : speedRes.error,
        testedAt: new Date().toISOString(),
      };
    },
  );
}

/**
 * 对住宅代理执行链式组合测速（可选前置节点 + 住宅 IP -> 延迟 + 下载速率 + 实际落地出口 IP）
 * @param {object} params 测速参数
 * @param {object} params.residentialItem 住宅代理记录
 * @param {object|null} params.upstreamConfig 前置节点配置（null 表示直连测试）
 * @param {string} params.upstreamDisplayName 前置展示名（如「搬瓦工 DC6」或「直连」）
 * @returns {Promise<{
 *   ok: boolean,
 *   latencyMs: number|null,
 *   speedMbps: number|null,
 *   exitIp: string,
 *   upstreamName: string,
 *   error: string,
 *   testedAt: string,
 * }>}
 */
export async function testChainedResidentialSpeed({
  residentialItem,
  upstreamConfig,
  upstreamDisplayName,
}) {
  const resInternalName = 'RES_TARGET';
  const proxies = [];

  if (upstreamConfig) {
    const upInternalName = 'UP_HOP';
    proxies.push(buildUpstreamProxyForTest(upstreamConfig, upInternalName));
    proxies.push(buildResidentialProxyForTest(residentialItem, resInternalName, upInternalName));
  } else {
    proxies.push(buildResidentialProxyForTest(residentialItem, resInternalName, null));
  }

  safeLog('info', '启动住宅代理链式组合测速', {
    residentialName: residentialItem.name,
    upstreamName: upstreamDisplayName,
  });

  return withIsolatedMihomo(
    {
      proxies,
      targetProxyName: resInternalName,
    },
    async ({ mixedPort, controllerPort, secret, signal }) => {
      const delayRes = await queryMihomoDelay(
        controllerPort,
        secret,
        resInternalName,
        DEFAULT_CHAIN_LATENCY_TIMEOUT_MS,
        signal,
      );

      // 即便 gstatic 延迟测试超时，仍尝试探测出口 IP 以给出更精确的诊断原因
      const ipRes = await detectExitIp(mixedPort, signal);
      if (!delayRes.ok && !ipRes.ok) {
        return {
          ok: false,
          latencyMs: null,
          speedMbps: null,
          exitIp: '',
          upstreamName: upstreamDisplayName,
          error: ipRes.error || delayRes.error || '链式通道连接失败，请核对前置状态或住宅账密',
          testedAt: new Date().toISOString(),
        };
      }

      const speedRes = await measureDownloadSpeed(mixedPort, DEFAULT_CHAIN_DOWNLOAD_BYTES, signal);
      const errors = [];
      if (!delayRes.ok && delayRes.error) {
        errors.push(`延迟探测：${delayRes.error}`);
      }
      if (!ipRes.ok && ipRes.error) {
        errors.push(`出口 IP：${ipRes.error}`);
      }
      if (!speedRes.ok && speedRes.error) {
        errors.push(`测速：${speedRes.error}`);
      }

      return {
        ok: delayRes.ok || ipRes.ok,
        latencyMs: delayRes.latencyMs,
        speedMbps: speedRes.speedMbps,
        exitIp: ipRes.exitIp,
        upstreamName: upstreamDisplayName,
        error: errors.join('；'),
        testedAt: new Date().toISOString(),
      };
    },
  );
}
