/**
 * 远程订阅拉取与定时自动更新调度模块
 * 安全与稳定性保障：
 * 1. 手动处理重定向（最多 5 跳），每一跳均校验协议、主机名与解析后的目标 IP，防 SSRF 与 DNS 重绑定；
 * 2. 将实际 TCP/TLS 连接固定到校验通过的 IP（同时保留原始 Host 与 TLS SNI）；
 * 3. 按解压后的真实流式字节数严格限制 10 MB 上限，超限立即断开连接防止内存耗尽；
 * 4. 限制最大并发拉取数，并按刷新序号与 URL 版本防止过期响应覆盖新缓存；
 * 5. 日志仅记录订阅 ID 与 URL origin，严禁输出路径/查询参数中的订阅令牌。
 */

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { filterProxiesByKeywords, parseRemoteSubscriptionContent } from '../parsers/subscription.js';
import { redactUrl, safeLog } from '../utils/redact.js';

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;
const MAX_CONCURRENT_FETCHES = 3;
const SCHEDULER_TICK_MS = 60 * 1000;
const STASH_PROFILE_CACHE_MS = 5 * 60 * 1000;
const STASH_PROFILE_RETRY_MS = 30 * 1000;
const STASH_PROFILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let activeFetchCount = 0;
const pendingRefreshes = new WeakMap();

/**
 * 读取显式允许访问的私网主机名白名单（环境变量 PROXY_HUB_ALLOWED_PRIVATE_HOSTS，逗号分隔）
 * @returns {Set<string>}
 */
function getAllowedPrivateHosts() {
  const raw = String(process.env.PROXY_HUB_ALLOWED_PRIVATE_HOSTS ?? '').trim();
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * 判断 IPv4 地址是否属于回环、内网、链路本地或保留网段
 * @param {string} ip IPv4 地址
 * @param {boolean} allowFakeIp 是否允许来自真实公网域名 DNS 解析的 Clash Fake-IP (198.18.0.0/15)
 * @returns {boolean} true 表示禁止访问
 */
export function isBlockedIpv4(ip, allowFakeIp = false) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  // 0.0.0.0/8 与 127.0.0.0/8 回环
  if (a === 0 || a === 127) {
    return true;
  }
  // 10.0.0.0/8 私网
  if (a === 10) {
    return true;
  }
  // 100.64.0.0/10 运营商级 NAT
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  // 169.254.0.0/16 链路本地 / 云元数据地址
  if (a === 169 && b === 254) {
    return true;
  }
  // 172.16.0.0/12 私网
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  // 192.168.0.0/16 私网
  if (a === 192 && b === 168) {
    return true;
  }
  // 198.18.0.0/15（直接访问 IP 字面量时禁止；若本机 Clash TUN Fake-IP 解析公网域名则按参数放行）
  if (a === 198 && (b === 18 || b === 19)) {
    return !allowFakeIp;
  }
  // 组播与保留地址 224.0.0.0+
  if (a >= 224) {
    return true;
  }
  return false;
}

/**
 * 判断 IPv6 地址是否属于回环、链路本地、唯一本地或映射私网 IPv4
 * @param {string} rawIp IPv6 地址
 * @param {boolean} allowFakeIp 是否允许 Fake-IP
 * @returns {boolean} true 表示禁止访问
 */
export function isBlockedIpv6(rawIp, allowFakeIp = false) {
  const ip = rawIp.toLowerCase();
  if (ip === '::' || ip === '::1') {
    return true;
  }
  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const mappedPrefix = '::ffff:';
  if (ip.startsWith(mappedPrefix)) {
    const rest = ip.slice(mappedPrefix.length);
    if (net.isIPv4(rest)) {
      return isBlockedIpv4(rest, allowFakeIp);
    }
    const hexParts = rest.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedIpv4(ipv4, allowFakeIp);
      }
    }
    return true;
  }
  // fc00::/7 (ULA 私网) 与 fe80::/10 (链路本地) 与 ff00::/8 (组播)
  if (
    ip.startsWith('fc')
    || ip.startsWith('fd')
    || ip.startsWith('fe8')
    || ip.startsWith('fe9')
    || ip.startsWith('fea')
    || ip.startsWith('feb')
    || ip.startsWith('ff')
  ) {
    return true;
  }
  return false;
}

/**
 * 校验远程订阅 URL 语法与主机名基本合法性（仅允许 http / https）
 * @param {string} rawUrl 原始 URL
 * @returns {string} 规范化后的 URL 字符串
 */
export function validateRemoteSubscriptionUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error('订阅链接不能为空');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('订阅链接格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('订阅链接仅支持 http:// 或 https:// 协议');
  }
  if (!parsed.hostname) {
    throw new Error('订阅链接缺少有效主机名');
  }
  return parsed.toString();
}

/**
 * 判断是否显式启用了本机 Clash TUN Fake-IP 兼容模式（默认关闭，需通过 PROXY_HUB_ALLOW_FAKE_IP=1 显式开启）
 * @returns {boolean}
 */
function isFakeIpAllowed() {
  const raw = String(process.env.PROXY_HUB_ALLOW_FAKE_IP ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * 校验目标主机名并解析固定连接 IP，防御针对本机/内网/链路本地的 SSRF 与 DNS 重绑定
 * @param {string} rawHostname URL 中的 hostname
 * @returns {Promise<{ address: string, family: 4|6 }>} 校验通过的固定目标 IP
 */
export async function resolveAndValidateTarget(rawHostname, allowPrivateOverrides = true) {
  const hostname = String(rawHostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('订阅目标主机名为空');
  }

  const allowlist = getAllowedPrivateHosts();
  const isExplicitlyAllowed = allowPrivateOverrides && allowlist.has(hostname);
  const allowFakeIp = allowPrivateOverrides && isFakeIpAllowed();

  if (!isExplicitlyAllowed) {
    if (
      hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname.endsWith('.local')
      || hostname.endsWith('.internal')
    ) {
      throw new Error('出于安全限制，不允许拉取本机或局域网主机订阅');
    }
  }

  const ipType = net.isIP(hostname);
  if (ipType === 4) {
    if (!isExplicitlyAllowed && isBlockedIpv4(hostname, false)) {
      throw new Error('出于安全限制，不允许拉取回环或内网 IP 订阅');
    }
    return { address: hostname, family: 4 };
  }
  if (ipType === 6) {
    if (!isExplicitlyAllowed && isBlockedIpv6(hostname, false)) {
      throw new Error('出于安全限制，不允许拉取回环或内网 IPv6 订阅');
    }
    return { address: hostname, family: 6 };
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: false });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('无法解析订阅域名 DNS 记录');
  }

  if (!isExplicitlyAllowed) {
    for (const rec of records) {
      if (rec.family === 4 && isBlockedIpv4(rec.address, allowFakeIp)) {
        throw new Error('出于安全限制，订阅域名解析到了内网或回环地址');
      }
      if (rec.family === 6 && isBlockedIpv6(rec.address, allowFakeIp)) {
        throw new Error('出于安全限制，订阅域名解析到了内网或回环 IPv6 地址');
      }
    }
  }

  return {
    address: records[0].address,
    family: records[0].family === 6 ? 6 : 4,
  };
}

/**
 * 以流式解压方式安全读取 HTTP 响应，按解压后字节数严格执行 10MB 上限
 * @param {http.IncomingMessage} res Node HTTP 响应流
 * @param {number} maxBytes 最大允许解压字节数
 * @param {() => void} abortFn 超限时立即中止底层连接的函数
 * @returns {Promise<string>} UTF-8 正文文本
 */
function readDecompressedStreamWithLimit(res, maxBytes, abortFn) {
  return new Promise((resolve, reject) => {
    const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
    let stream = res;
    if (encoding === 'gzip') {
      stream = res.pipe(zlib.createGunzip());
    } else if (encoding === 'deflate') {
      stream = res.pipe(zlib.createInflate());
    } else if (encoding === 'br') {
      stream = res.pipe(zlib.createBrotliDecompress());
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      abortFn();
      stream.destroy();
      res.destroy();
      reject(err);
    };

    res.on('error', fail);
    stream.on('error', fail);
    stream.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(new Error('订阅响应体积超过 10MB 限制'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

/**
 * 发起单跳 IP 固定的 HTTP/HTTPS GET 请求（不自动跟随重定向）
 * @param {URL} parsedUrl 目标 URL
 * @param {{ address: string, family: 4|6 }} pinnedTarget 校验通过的固定目标 IP
 * @param {number} timeoutMs 剩余超时毫秒数
 * @param {string} userAgent 上游请求客户端标识
 * @returns {Promise<{ statusCode: number, location: string, bodyText: string }>}
 */
function requestPinnedOnce(parsedUrl, pinnedTarget, timeoutMs, userAgent) {
  return new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;

    let targetPort = 80;
    if (parsedUrl.port) {
      targetPort = Number(parsedUrl.port);
    } else if (isHttps) {
      targetPort = 443;
    }

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: targetPort,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'GET',
        // 强制连接到已校验的固定 IP，同时兼容 Node v22 autoSelectFamily 的 opts.all 回调格式
        lookup: (_host, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [{ address: pinnedTarget.address, family: pinnedTarget.family }]);
            return;
          }
          cb(null, pinnedTarget.address, pinnedTarget.family);
        },
        servername: isHttps ? parsedUrl.hostname : undefined,
        headers: {
          Host: parsedUrl.host,
          'User-Agent': userAgent,
          Accept: 'text/yaml, text/plain, */*',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : '';
        if (statusCode >= 300 && statusCode < 400 && location) {
          // 无需读取重定向正文，立即销毁响应与连接释放资源
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ statusCode, location, bodyText: '' });
          }
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`远端返回 HTTP ${statusCode}`));
          }
          return;
        }

        readDecompressedStreamWithLimit(res, MAX_RESPONSE_BYTES, () => req.destroy())
          .then((bodyText) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve({ statusCode, location: '', bodyText });
            }
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err);
            }
          });
      },
    );

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error(`拉取超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
      }
    }, Math.max(1000, timeoutMs));

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(err.message || '网络请求失败'));
      }
    });

    req.end();
  });
}

/**
 * 使用可注入的自定义 fetchImpl 执行带手动重定向和流式上限校验的拉取（主要用于单元测试）
 * @param {string} initialUrl 初始 URL
 * @param {typeof fetch} fetchImpl 自定义 fetch 实现
 * @param {number} timeoutMs 超时毫秒数
 * @param {string} userAgent 上游请求客户端标识
 * @returns {Promise<string>} 响应正文
 */
async function fetchViaInjectedImpl(initialUrl, fetchImpl, timeoutMs, userAgent) {
  let currentUrl = validateRemoteSubscriptionUrl(initialUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/yaml, text/plain, */*',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers?.get?.('location');
        if (!loc) {
          throw new Error(`远端重定向缺少目标地址 (HTTP ${response.status})`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error('订阅链接重定向次数过多');
        }
        currentUrl = validateRemoteSubscriptionUrl(new URL(loc, currentUrl).toString());
        continue;
      }

      if (!response.ok) {
        throw new Error(`远端返回 HTTP ${response.status}`);
      }

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          totalBytes += value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('订阅响应体积超过 10MB 限制');
          }
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks).toString('utf8');
      }

      const rawText = await response.text();
      if (Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new Error('订阅响应体积超过 10MB 限制');
      }
      return rawText;
    }
    throw new Error('订阅链接重定向次数过多');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉取并解析远程订阅内容（默认使用防 SSRF / 流式限容的固定 IP 客户端）
 * @param {string} url 订阅链接
 * @param {typeof fetch} [fetchImpl] 可注入的 fetch 实现（未传入时使用内置安全客户端）
 * @param {number} [timeoutMs=15000] 总超时毫秒数
 * @param {{ client?: 'clash'|'stash', allowPrivateOverrides?: boolean }} [options] 上游订阅使用的客户端格式
 * @returns {Promise<{ format: string, proxies: Array<object>, networkSettings?: object }>}
 */
export async function fetchRemoteSubscription(url, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, {
  client = 'clash', allowPrivateOverrides = true,
} = {}) {
  if (activeFetchCount >= MAX_CONCURRENT_FETCHES) {
    const err = new Error('当前远程订阅拉取并发数已达上限，请稍后再试');
    err.statusCode = 429;
    throw err;
  }

  activeFetchCount += 1;
  const isStash = client === 'stash';
  const userAgent = isStash ? 'Stash/3.4.0' : 'clash.meta/1.18.0';
  try {
    let rawText = '';

    if (typeof fetchImpl === 'function') {
      rawText = await fetchViaInjectedImpl(url, fetchImpl, timeoutMs, userAgent);
    } else {
      let currentUrl = validateRemoteSubscriptionUrl(url);
      const deadline = Date.now() + timeoutMs;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`拉取超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
        }
        const parsed = new URL(currentUrl);
        const pinnedTarget = await resolveAndValidateTarget(parsed.hostname, allowPrivateOverrides);
        const res = await requestPinnedOnce(parsed, pinnedTarget, remainingMs, userAgent);

        if (res.statusCode >= 300 && res.statusCode < 400 && res.location) {
          if (hop === MAX_REDIRECTS) {
            throw new Error('订阅链接重定向次数过多');
          }
          currentUrl = validateRemoteSubscriptionUrl(new URL(res.location, currentUrl).toString());
          continue;
        }

        rawText = res.bodyText;
        break;
      }
    }

    return parseRemoteSubscriptionContent(rawText, isStash);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`拉取超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
    }
    if (err instanceof Error) {
      throw err;
    }
    throw new Error('网络请求失败');
  } finally {
    activeFetchCount = Math.max(0, activeFetchCount - 1);
  }
}

/** 创建 Stash 原生加载器，按源缓存结果并合并同一源的并发更新。 */
export function createStashProfileLoader(fetchImpl, allowPrivateOverrides = true) {
  const cache = new Map();

  /** 加载单个源；上游短暂失败时复用同一 URL 最近成功的原生配置。 */
  async function loadProfile(sub) {
    let entry = cache.get(sub.id);
    if (!entry || entry.url !== sub.url) {
      entry = { url: sub.url, version: sub.lastFetchedAt, expires: 0 };
      cache.set(sub.id, entry);
    }
    if (entry.pending) return entry.pending;
    if (entry.version === sub.lastFetchedAt && Date.now() < entry.expires) {
      if (entry.profile) return entry.profile;
      throw new Error('Stash 订阅源暂时无法获取');
    }
    entry.version = sub.lastFetchedAt;
    entry.pending = fetchRemoteSubscription(sub.url, fetchImpl, DEFAULT_TIMEOUT_MS, { client: 'stash', allowPrivateOverrides })
      .then((profile) => {
        entry.profile = profile;
        entry.fetchedAt = Date.now();
        entry.expires = entry.fetchedAt + STASH_PROFILE_CACHE_MS;
        return profile;
      })
      .catch(() => {
        const now = Date.now();
        const staleUntil = entry.fetchedAt + STASH_PROFILE_MAX_AGE_MS;
        entry.expires = now + STASH_PROFILE_RETRY_MS;
        if (entry.profile && now < staleUntil) {
          entry.expires = Math.min(entry.expires, staleUntil);
          return entry.profile;
        }
        entry.profile = null;
        throw new Error('Stash 订阅源暂时无法获取');
      })
      .finally(() => { entry.pending = null; });
    return entry.pending;
  }

  /** 载入原生节点，按源顺序选用第一份有匹配节点的原生网络配置。 */
  return async function loadStashProfile(state) {
    const sources = state.remoteSubscriptions.filter((sub) => sub.enabled !== false);
    const activeIds = new Set(sources.map((sub) => sub.id));
    for (const id of cache.keys()) {
      if (!activeIds.has(id)) cache.delete(id);
    }

    const remoteSubscriptions = [];
    let networkSettings;
    for (const sub of sources) {
      const profile = await loadProfile(sub);
      const matched = filterProxiesByKeywords(profile.proxies, sub.includeKeywords, sub.excludeKeywords);
      if (!networkSettings && matched.length && Object.keys(profile.networkSettings ?? {}).length) {
        networkSettings = profile.networkSettings;
      }
      remoteSubscriptions.push({ ...sub, cachedNodes: profile.proxies });
    }
    return { state: { ...state, remoteSubscriptions }, networkSettings };
  };
}

/**
 * 刷新指定 ID 的远程订阅源并将结果写回持久化存储（带刷新序号与 URL 一致性防竞态保护）
 * @param {import('../store.js').ConfigStore} store 存储实例
 * @param {string} subId 远程订阅源 ID
 * @param {typeof fetch} [fetchImpl] 可注入的 fetch 实现
 * @returns {Promise<object|null>} 更新后的订阅源记录
 */
export async function refreshSubscriptionById(store, subId, fetchImpl) {
  const snapshot = store.getState();
  const target = snapshot.remoteSubscriptions.find((item) => item.id === subId);
  if (!target) {
    throw new Error('未找到指定的远程订阅源');
  }

  const targetUrl = target.url;
  // 备份可能在多套配置中包含相同的源 ID，刷新标识按配置隔离。
  if (!pendingRefreshes.has(store)) pendingRefreshes.set(store, new Map());
  const pending = pendingRefreshes.get(store);
  const request = Symbol();
  pending.set(subId, request);

  try {
    const { format, proxies } = await fetchRemoteSubscription(targetUrl, fetchImpl, DEFAULT_TIMEOUT_MS, {
      allowPrivateOverrides: store.ownerId === 'admin',
    });
    const now = new Date().toISOString();

    const { result } = await store.update((draft) => {
      const sub = draft.remoteSubscriptions.find((item) => item.id === subId);
      // 若期间发生较新的刷新请求或订阅 URL 已被修改，放弃写入过期结果
      if (!sub || sub.url !== targetUrl || pending.get(subId) !== request) {
        return null;
      }
      sub.cachedNodes = proxies;
      sub.lastFetchedAt = now;
      sub.lastFormat = format;
      sub.lastStatus = 'ok';
      sub.lastError = '';
      sub.updatedAt = now;
      return sub;
    });

    safeLog('info', '远程订阅刷新成功', {
      subId,
      name: target.name,
      origin: redactUrl(targetUrl),
      nodeCount: proxies.length,
      format,
    });
    return result;
  } catch (err) {
    if (err?.statusCode === 404) throw err;
    const errorMessage = err instanceof Error ? err.message : '拉取失败';
    const now = new Date().toISOString();

    const { result } = await store.update((draft) => {
      const sub = draft.remoteSubscriptions.find((item) => item.id === subId);
      if (!sub || sub.url !== targetUrl || pending.get(subId) !== request) {
        return null;
      }
      sub.lastStatus = 'error';
      sub.lastError = errorMessage;
      sub.updatedAt = now;
      return sub;
    });

    safeLog('warn', '远程订阅刷新失败', {
      subId,
      name: target.name,
      origin: redactUrl(targetUrl),
      error: errorMessage,
    });
    return result;
  } finally {
    if (pending.get(subId) === request) pending.delete(subId);
  }
}

/**
 * 启动远程订阅后台自动刷新定时器
 * @param {import('../store.js').ConfigStore} store 存储实例
 * @param {typeof fetch} [fetchImpl] 可注入的 fetch 实现
 * @returns {{ stop: () => void }} 停止调度句柄
 */
export function startAutoRefreshScheduler(store, fetchImpl) {
  let running = false;

  const tick = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      const nowMs = Date.now();
      const poolStores = typeof store.poolStores === 'function' ? store.poolStores() : store.profileStores();
      for (const profile of poolStores) {
        try {
          const config = profile.readConfig();
          for (const sub of config?.remoteSubscriptions ?? []) {
            if (!sub || sub.enabled === false) continue;
            const intervalMin = Number(sub.refreshIntervalMinutes || 0);
            if (!Number.isFinite(intervalMin) || intervalMin <= 0) continue;
            const lastMs = sub.lastFetchedAt ? Date.parse(sub.lastFetchedAt) : 0;
            if (!lastMs || nowMs - lastMs >= intervalMin * 60 * 1000) {
              await refreshSubscriptionById(profile, sub.id, fetchImpl);
            }
          }
        } catch (err) {
          if (err?.statusCode !== 404) {
            safeLog('error', '定时刷新调度异常', {
              error: err instanceof Error ? err.message : '未知错误',
            });
          }
        }
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, SCHEDULER_TICK_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
