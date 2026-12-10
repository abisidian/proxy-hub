/**
 * HTTP 应用服务与 REST API 路由模块
 * 提供：
 * 1. 静态前端页面与本地离线二维码库托管
 * 2. 管理面板 JSON API（前置节点、远程订阅、住宅代理、网站分流、Token 与备份）
 * 3. Token 鉴权保护的三端订阅分发接口（Clash YAML / Provider YAML / Stash Override）
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeResidentialProtocol,
  parsePort,
  parseResidentialBatch,
  sanitizeHost,
} from './parsers/residential.js';
import {
  ALLOWED_ROUTING_TARGETS,
  BUILTIN_ROUTING_PRESETS,
  mergeRoutingPresets,
  normalizeRoutingTarget,
  parseCustomRoutingBatch,
  parseCustomRoutingLine,
} from './parsers/routing.js';
import { normalizeClashProxy, parseUpstreamInput } from './parsers/share-links.js';
import { filterProxiesByKeywords } from './parsers/subscription.js';
import { createKiwiVmMonitor, publicKiwiVmUsage } from './kiwivm.js';
import { ADMIN_USER_ID, DEFAULT_PROFILE_ID, generateId } from './store.js';
import {
  createStashProfileLoader,
  refreshSubscriptionById,
  validateRemoteSubscriptionUrl,
} from './subscription/fetcher.js';
import {
  buildResolvedNodes,
  generateClashYaml,
  generateResidentialProviderYaml,
  generateStashOverrideYaml,
  GROUP_NAMES,
} from './subscription/generator.js';
import {
  testChainedResidentialSpeed,
  testSingleUpstreamSpeed,
  testUpstreamsLatencyBatch,
} from './speedtest/mihomo-tester.js';
import { safeLog } from './utils/redact.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const DIST_ASSETS_DIR = path.join(DIST_DIR, 'assets');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const QRCODE_SCRIPT_PATH = path.join(PROJECT_ROOT, 'node_modules', 'qrcode-generator', 'qrcode.js');
const SAFE_ASSET_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_COOKIE_NAME = 'proxy_hub_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const REMOTE_HTTP_SESSION_TTL_SECONDS = 12 * 60 * 60;
const LOGIN_RATE_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

const VALID_HOST_HEADER_REGEX = /^[a-z0-9.\-:\[\]]+$/i;

/**
 * 将 IPv4 字符串转为 32 位无符号整数，非法地址返回 null
 * @param {string} ip IPv4 字符串
 * @returns {number|null}
 */
function ipv4ToUint32(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

/**
 * 规范化对端 IP（剥离 IPv4-mapped IPv6 前缀 ::ffff:）
 * @param {string|undefined} remoteAddress TCP 对端地址
 * @returns {string}
 */
function normalizeRemoteIp(remoteAddress) {
  const addr = String(remoteAddress ?? '').trim().toLowerCase();
  if (addr.startsWith('::ffff:')) {
    return addr.slice('::ffff:'.length);
  }
  return addr;
}

/**
 * 判断对端来源 IP 是否落入明确配置的可信局域网 CIDR 白名单（PROXY_HUB_TRUSTED_LAN_CIDRS）
 * @param {string|undefined} remoteAddress TCP 对端地址
 * @returns {boolean}
 */
function isTrustedLanSourceIp(remoteAddress) {
  const rawCidrs = String(process.env.PROXY_HUB_TRUSTED_LAN_CIDRS ?? '').trim();
  if (!rawCidrs) {
    return false;
  }
  const ip = normalizeRemoteIp(remoteAddress);
  const ipNum = ipv4ToUint32(ip);
  if (ipNum === null) {
    return false;
  }
  for (const entry of rawCidrs.split(',')) {
    const cidr = entry.trim();
    if (!cidr) {
      continue;
    }
    const [baseIp, prefixStr] = cidr.split('/');
    const baseNum = ipv4ToUint32(baseIp || '');
    const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
    if (baseNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      continue;
    }
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((ipNum & mask) === (baseNum & mask)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断客户端远程地址是否为本机直接回环访问（若启用 TRUST_PROXY 且含转发头，则视为经反代的远程流量而非本机）
 * @param {http.IncomingMessage} req 请求对象
 * @returns {boolean}
 */
function isDirectLoopbackRequest(req) {
  const addr = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
  const isLoopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (!isLoopback) {
    return false;
  }
  const trustProxy = String(process.env.TRUST_PROXY ?? '').trim() === '1';
  if (trustProxy && (req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'])) {
    return false;
  }
  return true;
}

/** 识别 Mac 通过自身网卡 IP 发起的直连请求，不能靠 Host 或转发头认定本机来源。 */
function isDirectHostRequest(req) {
  if (isDirectLoopbackRequest(req)) return true;
  if (['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']
    .some((header) => req.headers[header] !== undefined)) return false;

  const source = normalizeRemoteIp(req.socket?.remoteAddress);
  const destination = normalizeRemoteIp(req.socket?.localAddress);
  const hostname = extractHostnameFromHostHeader(req.headers.host || '');
  return source === destination && hostname === destination && getLocalLanIps().includes(destination);
}

/**
 * 判断当前请求是否处于加密传输（原生 HTTPS，或在 TRUST_PROXY=1 且来自本机反代时由反代确认 HTTPS）
 * @param {http.IncomingMessage} req 请求对象
 * @returns {boolean}
 */
function isSecureRequest(req) {
  if (req.socket?.encrypted) {
    return true;
  }
  const trustProxy = String(process.env.TRUST_PROXY ?? '').trim() === '1';
  const addr = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
  const isLoopbackSocket = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (trustProxy && isLoopbackSocket) {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }
  return false;
}

/**
 * 判断来源请求是否允许通过明文局域网 HTTP 访问管理面（必须显式开启且来源 IP 位于可信 CIDR 白名单）
 * @param {http.IncomingMessage} req 请求对象
 * @returns {boolean}
 */
function isAllowedTrustedLanHttpAdmin(req) {
  const raw = String(process.env.PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN ?? '').trim().toLowerCase();
  if (raw !== '1' && raw !== 'true') {
    return false;
  }
  return isTrustedLanSourceIp(req.socket?.remoteAddress);
}

/**
 * 构建当前允许访问的 Host 主机名白名单（回环 + 本机活跃局域网 IP + 环境变量扩展）
 * @returns {Set<string>}
 */
function buildAllowedHostnames() {
  const set = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  for (const ip of getLocalLanIps()) {
    set.add(ip.toLowerCase());
  }
  const extra = String(process.env.PROXY_HUB_ALLOWED_HOSTS ?? '').trim();
  if (extra) {
    for (const item of extra.split(',')) {
      const clean = item.trim().toLowerCase();
      if (clean) {
        set.add(clean);
      }
    }
  }
  return set;
}

/**
 * 从 Host 请求头中提取不含端口的规范主机名
 * @param {string} hostHeader 原始 Host 头
 * @returns {string}
 */
function extractHostnameFromHostHeader(hostHeader) {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 0) {
      return trimmed.slice(0, closeIdx + 1);
    }
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

/**
 * 检查与记录客户端认证失败频次（统一覆盖登录接口与请求头认证）
 * @param {Map<string, { count: number, firstFailAt: number }>} failureMap 失败计数表
 * @param {string} clientIp 客户端 IP
 * @returns {boolean} true 表示已触发限流
 */
function isAuthRateLimited(failureMap, clientIp) {
  const nowMs = Date.now();
  const record = failureMap.get(clientIp);
  if (!record) {
    return false;
  }
  if (nowMs - record.firstFailAt >= LOGIN_RATE_WINDOW_MS) {
    failureMap.delete(clientIp);
    return false;
  }
  return record.count >= LOGIN_MAX_FAILURES;
}

/**
 * 记录一次认证失败并定期清理过期条目防止内存累积
 * @param {Map<string, { count: number, firstFailAt: number }>} failureMap 失败计数表
 * @param {string} clientIp 客户端 IP
 */
function recordAuthFailure(failureMap, clientIp) {
  const nowMs = Date.now();
  if (failureMap.size > 200) {
    for (const [ip, rec] of failureMap.entries()) {
      if (nowMs - rec.firstFailAt >= LOGIN_RATE_WINDOW_MS) {
        failureMap.delete(ip);
      }
    }
  }
  const record = failureMap.get(clientIp);
  if (!record || nowMs - record.firstFailAt >= LOGIN_RATE_WINDOW_MS) {
    failureMap.set(clientIp, { count: 1, firstFailAt: nowMs });
  } else {
    record.count += 1;
  }
}

/** 清除当前浏览器的会话 Cookie，沿用登录时的路径及安全属性。 */
function clearSessionCookie(res, secure) {
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Strict'];
  if (secure) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

/**
 * 解析 HTTP 请求头中的 Cookie 键值对
 * @param {string|undefined} cookieHeader 原始 Cookie 请求头
 * @returns {Record<string, string>}
 */
function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return result;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

/**
 * 签发带有过期时间的 HMAC-SHA256 会话令牌
 * @param {string} secret 服务端会话签名密钥
 * @param {number} ttlSeconds 有效期秒数
 * @returns {string} 会话令牌
 */
function signSessionToken(secret, ttlSeconds) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * 校验 HMAC-SHA256 会话令牌的完整性与有效期
 * @param {string} token 待校验会话令牌
 * @param {string} secret 服务端会话签名密钥
 * @returns {boolean}
 */
function verifySessionToken(token, secret) {
  if (typeof token !== 'string' || !token) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return false;
  }
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000) || !nonce || !sig) {
    return false;
  }
  const payload = `${expStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

/**
 * 统一校验管理面身份认证（支持 HttpOnly 会话 Cookie 或异步限流的 X-Admin-Key / Bearer 请求头）
 * @param {http.IncomingMessage} req 请求对象
 * @param {import('./store.js').ConfigStore} store 存储实例
 * @param {Map<string, { count: number, firstFailAt: number }>} authFailures 统一认证失败限流表
 * @returns {Promise<{ authenticated: boolean, rateLimited?: boolean }>}
 */
async function authenticateAdminRequest(req, store, authFailures) {
  const cookies = parseCookies(req.headers.cookie);
  const sessionCookie = cookies[SESSION_COOKIE_NAME];
  if (sessionCookie) {
    // 旧版 Cookie 没有账号前缀，只能作为原有管理员会话使用。
    const separator = sessionCookie.indexOf('~');
    const accountId = separator < 0 ? ADMIN_USER_ID : sessionCookie.slice(0, separator);
    const signedToken = sessionCookie.slice(separator + 1);
    const secret = store.getSessionSecret(accountId);
    if (secret && verifySessionToken(signedToken, secret)) {
      return { authenticated: true, account: store.getAccount(accountId) };
    }
  }

  let candidateKey = '';
  if (typeof req.headers['x-admin-key'] === 'string' && req.headers['x-admin-key'].trim()) {
    candidateKey = req.headers['x-admin-key'].trim();
  } else if (typeof req.headers.authorization === 'string') {
    const authHeader = req.headers.authorization.trim();
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      candidateKey = authHeader.slice(7).trim();
    }
  }

  if (!candidateKey) {
    return { authenticated: false };
  }

  const clientIp = req.socket?.remoteAddress || 'unknown';
  if (isAuthRateLimited(authFailures, clientIp)) {
    return { authenticated: false, rateLimited: true };
  }

  const matched = await store.verifyAdminKey(candidateKey);
  if (matched) {
    authFailures.delete(clientIp);
    return { authenticated: true, account: store.getAccount(ADMIN_USER_ID) };
  }

  recordAuthFailure(authFailures, clientIp);
  return { authenticated: false };
}

/**
 * 校验 Host 白名单与浏览器 Origin 完整协议+主机同源性，防御 DNS 重绑定与 CSRF 跨站写入
 * @param {http.IncomingMessage} req 请求对象
 * @param {string} method HTTP 方法
 * @param {boolean} secure 是否 HTTPS 请求
 * @returns {{ ok: boolean, error?: string, statusCode?: number }}
 */
function verifyHostAndOrigin(req, method, secure) {
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (!hostHeader || hostHeader.length > 255 || !VALID_HOST_HEADER_REGEX.test(hostHeader)) {
    return { ok: false, statusCode: 400, error: '非法的 Host 请求头' };
  }

  const hostname = extractHostnameFromHostHeader(hostHeader);
  const allowedHosts = buildAllowedHostnames();
  if (!allowedHosts.has(hostname)) {
    return { ok: false, statusCode: 403, error: '拒绝未授权的 Host 访问' };
  }

  // 对状态变更请求强制按完整 origin（协议 + 主机端口）校验同源性
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      try {
        const originUrl = new URL(originHeader);
        const expectedProtocol = secure ? 'https:' : 'http:';
        if (
          originUrl.protocol !== expectedProtocol
          || originUrl.host.toLowerCase() !== hostHeader.toLowerCase()
        ) {
          return { ok: false, statusCode: 403, error: '拒绝跨站或跨协议来源请求 (Origin mismatch)' };
        }
      } catch {
        return { ok: false, statusCode: 403, error: '非法的 Origin 请求头' };
      }
    }
  }

  return { ok: true };
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

/**
 * 收集本机活跃的局域网 IPv4 地址，方便前端展示手机扫码访问地址
 * @returns {string[]} 局域网 IPv4 列表
 */
export function getLocalLanIps() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) {
        continue;
      }
      // 排除 Clash/TUN 虚拟网卡（198.18.x.x）与链路本地地址（169.254.x.x）
      if (entry.address.startsWith('198.18.') || entry.address.startsWith('169.254.')) {
        continue;
      }
      ips.push(entry.address);
    }
  }
  return ips;
}

/**
 * 为所有响应附加基础安全响应头
 * @param {http.ServerResponse} res HTTP 响应对象
 */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

/**
 * 发送 JSON 响应
 * @param {http.ServerResponse} res 响应对象
 * @param {number} statusCode HTTP 状态码
 * @param {unknown} payload 响应内容
 */
function sendJson(res, statusCode, payload) {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

/**
 * 发送纯文本或 YAML 响应
 * @param {http.ServerResponse} res 响应对象
 * @param {number} statusCode HTTP 状态码
 * @param {string} body 响应文本
 * @param {Record<string, string>} [extraHeaders] 附加响应头
 */
function sendText(res, statusCode, body, extraHeaders = {}) {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * 读取并解析 JSON 请求体，内置 2MB 体积上限保护
 * @param {http.IncomingMessage} req 请求对象
 * @returns {Promise<object>} 解析后的对象
 */
async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      const err = new Error('请求体过大（超过 2MB 限制）');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      const err = new Error('请求体必须是 JSON 对象');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) {
      throw err;
    }
    const parseErr = new Error('JSON 请求体格式无效');
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

/**
 * 构造返回给前端管理面板的聚合视图状态
 * @param {import('./store.js').ConfigStore} store 存储实例
 * @returns {object} 前端展示状态
 */
function buildClientState(store) {
  const state = store.getState();
  const effectiveState = typeof store.getEffectiveState === 'function'
    ? store.getEffectiveState()
    : state;
  const resolved = buildResolvedNodes(effectiveState);

  const remoteSubscriptions = state.remoteSubscriptions.map((sub) => {
    const rawNodes = Array.isArray(sub.cachedNodes) ? sub.cachedNodes : [];
    const matchedNodes = filterProxiesByKeywords(rawNodes, sub.includeKeywords, sub.excludeKeywords);
    const nodeTests = sub.nodeTests && typeof sub.nodeTests === 'object' ? sub.nodeTests : {};
    return {
      ...sub,
      totalCount: rawNodes.length,
      matchedCount: matchedNodes.length,
      previewNodes: matchedNodes.map((node) => ({
        name: node.name,
        type: node.type,
        server: node.server,
        port: node.port,
        lastTest: nodeTests[node.name] || null,
      })),
    };
  });

  const effectiveSubIds = new Set(effectiveState.remoteSubscriptions.map((sub) => sub.id));
  const effectiveRemoteSubs = remoteSubscriptions.filter((sub) => effectiveSubIds.has(sub.id));

  // 汇总可供住宅链式测速下拉选择的全部前置节点（账号共享池中已启用的自建 VPS + 已拉取远程节点）
  const selectableUpstreams = [];
  for (const item of state.manualUpstreams) {
    if (!item || item.enabled === false || !item.config) {
      continue;
    }
    selectableUpstreams.push({
      key: `manual:${item.id}`,
      label: `${item.name}（自建）`,
      source: 'manual',
      id: item.id,
      name: item.name,
    });
  }
  for (const sub of remoteSubscriptions) {
    if (!sub || sub.enabled === false) {
      continue;
    }
    for (const node of sub.previewNodes) {
      selectableUpstreams.push({
        key: `remote:${sub.id}:${node.name}`,
        label: `${node.name}（${sub.name}）`,
        source: 'remote',
        subId: sub.id,
        name: node.name,
      });
    }
  }

  const mergedPresets = mergeRoutingPresets(state.routing?.presets).map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    enabled: preset.enabled,
    target: preset.target,
    ruleCount: preset.ruleCount,
    sampleDomains: preset.rules.slice(0, 4).map((r) => (
      r.ruleType === 'DOMAIN-KEYWORD' ? `关键词:${r.pattern}` : r.pattern
    )),
  }));

  return {
    version: state.version,
    token: state.token,
    updatedAt: state.updatedAt,
    selection: state.selection || {
      mode: 'all',
      residentialIds: [],
      manualUpstreamIds: [],
      remoteSubscriptionIds: [],
    },
    profileMeta: state.profileMeta || {
      name: '默认配置',
      description: '',
      tag: '',
    },
    lanIps: getLocalLanIps(),
    dataPathDisplay: '~/.config/proxy-hub/data.json',
    groupNames: GROUP_NAMES,
    routingTargets: ALLOWED_ROUTING_TARGETS,
    selectableUpstreams,
    summary: {
      upstreamTotal: resolved.upstreamProxies.length,
      residentialTotal: resolved.residentialProxies.length,
      manualUpstreamEnabled: effectiveState.manualUpstreams.filter((item) => item.enabled !== false).length,
      remoteSubEnabled: effectiveState.remoteSubscriptions.filter((item) => item.enabled !== false).length,
      remoteNodesMatched: effectiveRemoteSubs
        .filter((sub) => sub.enabled !== false)
        .reduce((acc, sub) => acc + sub.matchedCount, 0),
      customRulesEnabled: (state.routing?.customRules || []).filter((item) => item.enabled !== false).length,
      presetsEnabled: mergedPresets.filter((item) => item.enabled).length,
    },
    remoteSubscriptions,
    manualUpstreams: state.manualUpstreams.map(({ kiwiVm, ...node }) => ({
      ...node,
      bandwidth: publicKiwiVmUsage(kiwiVm),
    })),
    residentialProxies: state.residentialProxies,
    routing: {
      presets: mergedPresets,
      customRules: state.routing?.customRules || [],
    },
  };
}

/**
 * 托管静态文件（优先托管 Vite 构建产物 dist/，兼容 /vendor/qrcode.js 与未构建时的 public/ 回退）
 * @param {string} pathname 请求路径
 * @param {http.ServerResponse} res 响应对象
 * @returns {Promise<boolean>} 是否命中静态资源
 */
async function serveStaticFile(pathname, res) {
  const candidates = [];
  let cacheControl = 'no-cache';

  if (pathname === '/' || pathname === '/index.html') {
    candidates.push(path.join(DIST_DIR, 'index.html'));
    candidates.push(path.join(PUBLIC_DIR, 'index.html'));
  } else if (pathname.startsWith('/assets/')) {
    const assetName = pathname.slice('/assets/'.length);
    if (
      !assetName
      || assetName === '.'
      || assetName === '..'
      || !SAFE_ASSET_NAME_REGEX.test(assetName)
    ) {
      return false;
    }
    candidates.push(path.join(DIST_ASSETS_DIR, assetName));
    cacheControl = 'public, max-age=31536000, immutable';
  } else if (pathname === '/styles.css') {
    candidates.push(path.join(PUBLIC_DIR, 'styles.css'));
  } else if (pathname === '/app.js') {
    candidates.push(path.join(PUBLIC_DIR, 'app.js'));
  } else if (pathname === '/vendor/qrcode.js') {
    candidates.push(QRCODE_SCRIPT_PATH);
    cacheControl = 'public, max-age=86400';
  }

  for (const filePath of candidates) {
    try {
      const content = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      applySecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
        'Cache-Control': cacheControl,
      });
      res.end(content);
      return true;
    } catch {
      // 尝试下一个候选路径
    }
  }

  return false;
}

/**
 * 构建并校验手动前置节点对象（来自表单提交）
 * @param {object} body 请求体
 * @returns {{ name: string, remark: string, enabled: boolean, config: object }}
 */
function buildManualUpstreamFromForm(body) {
  if (body.config && typeof body.config === 'object') {
    const merged = {
      ...body.config,
      name: String(body.name || body.config.name || '').trim(),
    };
    const normalized = normalizeClashProxy(merged);
    if (!normalized) {
      throw new Error('节点配置缺少有效的 name、type、server 或 port');
    }
    return {
      name: normalized.name,
      remark: String(body.remark ?? '').trim(),
      enabled: body.enabled !== false,
      config: normalized,
    };
  }

  const name = String(body.name ?? '').trim();
  const type = String(body.type ?? 'socks5').trim().toLowerCase();
  const server = sanitizeHost(body.server);
  const port = parsePort(body.port);
  if (!name || !server || !port) {
    throw new Error('请填写有效的节点名称、服务器地址与端口号');
  }

  const config = {
    name,
    type,
    server,
    port,
    udp: body.udp !== false,
  };

  if (body.username) {
    config.username = String(body.username);
  }
  if (body.password) {
    config.password = String(body.password);
  }
  if (body.uuid) {
    config.uuid = String(body.uuid).trim();
  }
  if (body.cipher) {
    config.cipher = String(body.cipher).trim();
  }
  if (body.sni) {
    if (type === 'vless' || type === 'vmess') {
      config.servername = String(body.sni).trim();
    } else {
      config.sni = String(body.sni).trim();
    }
  }
  if (body.tls === true) {
    config.tls = true;
  }
  if (body.flow) {
    config.flow = String(body.flow).trim();
  }

  return {
    name,
    remark: String(body.remark ?? '').trim(),
    enabled: body.enabled !== false,
    config,
  };
}

/**
 * 根据前端传入的 upstreamKey 解析对应的前置节点配置（支持手动节点、远程订阅节点与直连）
 * @param {object} state 当前存储状态
 * @param {string} upstreamKey 前置标识键（manual:<id> / remote:<subId>:<nodeName> / direct）
 * @param {object} residentialItem 住宅代理记录
 * @returns {{ config: object|null, displayName: string }}
 */
function resolveUpstreamForChainTest(state, upstreamKey, residentialItem) {
  const key = String(upstreamKey ?? '').trim();

  if (key === 'direct') {
    return { config: null, displayName: '直连（无前置）' };
  }

  if (key.startsWith('manual:')) {
    const manualId = key.slice('manual:'.length);
    const manual = state.manualUpstreams.find((item) => item.id === manualId && item.config);
    if (!manual) {
      throw new Error('所选手动前置节点不存在');
    }
    return { config: manual.config, displayName: manual.name };
  }

  if (key.startsWith('remote:')) {
    const rest = key.slice('remote:'.length);
    const sepIdx = rest.indexOf(':');
    if (sepIdx <= 0) {
      throw new Error('所选远程前置节点标识无效');
    }
    const subId = rest.slice(0, sepIdx);
    const nodeName = rest.slice(sepIdx + 1);
    const sub = state.remoteSubscriptions.find((item) => item.id === subId);
    const node = sub?.cachedNodes?.find((entry) => entry.name === nodeName);
    if (!sub || !node) {
      throw new Error('所选远程前置节点不存在，请先刷新订阅');
    }
    return { config: node, displayName: `${node.name}（${sub.name}）` };
  }

  // 未显式指定时，按住宅节点的默认链式绑定自动选择（仅选取已启用节点，与订阅导出回退逻辑完全一致）
  if (residentialItem.dialerMode === 'direct') {
    return { config: null, displayName: '直连（无前置）' };
  }
  if (residentialItem.dialerMode === 'node' && residentialItem.dialerTargetId) {
    const bound = state.manualUpstreams.find(
      (item) => item.id === residentialItem.dialerTargetId && item.enabled !== false && item.config,
    );
    if (bound) {
      return { config: bound.config, displayName: bound.name };
    }
  }

  // 默认回退到第一个启用的手动前置节点，其次第一个启用的远程匹配节点
  const firstManual = state.manualUpstreams.find((item) => item.enabled !== false && item.config);
  if (firstManual) {
    return { config: firstManual.config, displayName: firstManual.name };
  }
  for (const sub of state.remoteSubscriptions) {
    if (!sub || sub.enabled === false) {
      continue;
    }
    const matched = filterProxiesByKeywords(sub.cachedNodes || [], sub.includeKeywords, sub.excludeKeywords);
    if (matched.length > 0) {
      return { config: matched[0], displayName: `${matched[0].name}（${sub.name}）` };
    }
  }

  throw new Error('暂无可用的前置节点，请先添加前置节点或在下拉框选择「直连」测试');
}

/**
 * 创建 HTTP 应用实例（便于生产启动与自动化测试复用）
 * @param {object} deps 依赖注入对象
 * @param {import('./store.js').ConfigStore} deps.store 配置存储实例
 * @param {typeof fetch} [deps.fetchImpl=fetch] 远程拉取函数
 * @param {object} [deps.speedTester] 可注入的隔离测速器（便于单元测试）
 * @param {object} [deps.kiwiVmMonitor] KiWiVM 流量监控实例
 * @returns {http.Server} HTTP Server 实例
 */
export function createApp({
  store: rootStore, fetchImpl, speedTester, tlsOptions,
  kiwiVmMonitor = createKiwiVmMonitor(rootStore),
} = {}) {
  const tester = speedTester || {
    testUpstreamsLatencyBatch,
    testSingleUpstreamSpeed,
    testChainedResidentialSpeed,
  };
  const authFailures = new Map();
  const passwordChangeFailures = new Map();
  const stashLoaders = new WeakMap();

  /** 为每套配置分别缓存 Stash 上游，避免导入相同源 ID 时互相影响。 */
  function loadStashProfile(store, state) {
    if (!stashLoaders.has(store)) {
      stashLoaders.set(store, createStashProfileLoader(fetchImpl, store.ownerId === ADMIN_USER_ID));
    }
    return stashLoaders.get(store)(state);
  }

  /** 在现有配置响应中附加当前身份和账号自己的配置列表。 */
  function buildScopedState(store, account) {
    const profiles = rootStore.listProfiles(account.id);
    return {
      ...buildClientState(store),
      account,
      profiles,
      profileId: store.profileId,
    };
  }

  const requestHandler = async (req, res) => {
    const method = req.method || 'GET';
    const rawUrl = req.url || '/';
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
    } catch {
      sendJson(res, 400, { error: '无效的请求路径' });
      return;
    }

    const pathname = parsedUrl.pathname;
    const secure = isSecureRequest(req);

    try {
      // 校验 Host 白名单与写请求的完整 Origin（协议 + 主机端口）同源性
      const hostCheck = verifyHostAndOrigin(req, method, secure);
      if (!hostCheck.ok) {
        sendJson(res, hostCheck.statusCode || 403, { error: hostCheck.error });
        return;
      }

      // ==================== 1. 订阅分发接口（独立订阅 Token 鉴权） ====================
      const subMatch = pathname.match(/^\/sub\/(?:(cfg_[a-f0-9]{12})\/)?([A-Za-z0-9_-]{16,256})\/(clash\.yaml|residential-provider\.yaml|stash\.stoverride)$/);
      if (method === 'GET' && subMatch) {
        const [, profileId = DEFAULT_PROFILE_ID, candidateToken, targetFile] = subMatch;
        const store = rootStore.getProfileStore(profileId);
        if (!store?.verifyToken(candidateToken)) {
          safeLog('warn', '拒绝未授权的订阅访问', { path: `/sub/***/${targetFile}` });
          sendText(res, 401, 'Unauthorized');
          return;
        }

        const state = typeof store.getEffectiveState === 'function'
          ? store.getEffectiveState()
          : store.getState();
        let yamlOutput = '';
        let filename = targetFile;
        if (targetFile === 'clash.yaml') {
          // 同一个正式 URL 按客户端返回相应格式，也允许 Stash 显式指定格式。
          res.setHeader('Vary', 'User-Agent');
          const isStash = parsedUrl.searchParams.get('client') === 'stash'
            || /\bStash(?:[\/\s]|$)/i.test(req.headers['user-agent'] ?? '');
          if (isStash) {
            try {
              const profile = await loadStashProfile(store, state);
              if (!store.verifyToken(candidateToken)) {
                sendText(res, 401, 'Unauthorized');
                return;
              }
              yamlOutput = generateClashYaml(profile.state, profile.networkSettings);
            } catch {
              if (!store.verifyToken(candidateToken)) {
                sendText(res, 401, 'Unauthorized');
                return;
              }
              safeLog('warn', '原生 Stash 聚合订阅生成失败');
              sendText(res, 502, 'Stash 订阅源暂时无法获取，请稍后更新');
              return;
            }
          } else {
            yamlOutput = generateClashYaml(state);
          }
          filename = 'proxy-hub.yaml';
        } else if (targetFile === 'residential-provider.yaml') {
          yamlOutput = generateResidentialProviderYaml(state);
          filename = 'proxy-hub-residential.yaml';
        } else {
          yamlOutput = generateStashOverrideYaml(state);
          filename = 'proxy-hub.stoverride';
        }

        safeLog('info', '分发订阅配置成功', { targetFile });
        sendText(res, 200, yamlOutput, {
          'Content-Type': 'text/yaml; charset=utf-8',
          'Content-Disposition': `inline; filename="${filename}"`,
          'profile-update-interval': '24',
        });
        return;
      }

      // 其他非法 /sub/* 路径统一鉴权拒绝
      if (pathname.startsWith('/sub/')) {
        sendText(res, 401, 'Unauthorized');
        return;
      }

      // ==================== 2. 静态页面与离线资源 ====================
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const served = await serveStaticFile(pathname, res);
        if (served) {
          return;
        }
        sendText(res, 404, 'Not Found');
        return;
      }

      // ==================== 3. 管理面板公开接口与传输安全检查 ====================
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, version: '1.0.0', authRequired: true });
        return;
      }

      // 允许 HTTPS、本机直连，或显式配置的可信局域网明文管理访问。
      const fromDirectHost = isDirectHostRequest(req);
      if (!secure && !fromDirectHost && !isAllowedTrustedLanHttpAdmin(req)) {
        sendJson(res, 403, {
          error: '远程管理访问需启用 HTTPS/TLS（或在受信任局域网显式配置可信来源网段 PROXY_HUB_TRUSTED_LAN_CIDRS）',
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/status') {
        const authRes = await authenticateAdminRequest(req, rootStore, authFailures);
        if (authRes.rateLimited) {
          sendJson(res, 429, { error: '登录失败次数过多，请 5 分钟后再试' });
          return;
        }
        sendJson(res, 200, { authenticated: authRes.authenticated, account: authRes.account });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const clientIp = req.socket?.remoteAddress || 'unknown';
        if (isAuthRateLimited(authFailures, clientIp)) {
          sendJson(res, 429, { error: '登录失败次数过多，请 5 分钟后再试' });
          return;
        }

        const body = await readJsonBody(req);
        // 兼容已有管理接口，用户名登录则使用对应账号的密码记录。
        let account;
        let verified;
        if (body.username === undefined && typeof body.adminKey === 'string') {
          account = rootStore.getAccount(ADMIN_USER_ID);
          verified = await rootStore.verifyAdminKey(body.adminKey.trim());
        } else {
          const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
          account = rootStore.findAccount(username);
          verified = await rootStore.verifyAccountPassword(account, body.password);
        }
        if (!verified) {
          recordAuthFailure(authFailures, clientIp);
          safeLog('warn', '管理面板登录失败', { clientIp });
          sendJson(res, 401, { error: '用户名或密码不正确' });
          return;
        }

        authFailures.delete(clientIp);
        const ttlSeconds = !secure && !fromDirectHost
          ? REMOTE_HTTP_SESSION_TTL_SECONDS
          : SESSION_TTL_SECONDS;
        const signedToken = signSessionToken(rootStore.getSessionSecret(account.id), ttlSeconds);
        const sessionVal = `${account.id}~${signedToken}`;
        const defaultProfile = rootStore.getProfileStore(rootStore.listProfiles(account.id)[0].id);
        const cookieParts = [
          `${SESSION_COOKIE_NAME}=${sessionVal}`,
          'Path=/',
          `Max-Age=${ttlSeconds}`,
          'HttpOnly',
          'SameSite=Strict',
        ];
        if (secure) {
          cookieParts.push('Secure');
        }
        res.setHeader('Set-Cookie', cookieParts.join('; '));
        safeLog('info', '管理面板登录成功', { clientIp, secure });
        sendJson(res, 200, {
          authenticated: true,
          sessionTtlHours: Math.round(ttlSeconds / 3600),
          state: buildScopedState(defaultProfile, account),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        clearSessionCookie(res, secure);
        sendJson(res, 200, { authenticated: false });
        return;
      }

      // 所有其余 /api/* 管理接口必须通过独立管理密钥/会话鉴权（统一受限流与异步 scrypt 保护）
      const adminAuthResult = await authenticateAdminRequest(req, rootStore, authFailures);
      if (adminAuthResult.rateLimited) {
        sendJson(res, 429, { error: '登录失败次数过多，请 5 分钟后再试' });
        return;
      }
      if (!adminAuthResult.authenticated) {
        sendJson(res, 401, { error: '请先登录管理面板', code: 'AUTH_REQUIRED' });
        return;
      }

      const { account } = adminAuthResult;
      if (method === 'POST' && pathname === '/api/auth/password') {
        const clientIp = req.socket?.remoteAddress || 'unknown';
        const failureKey = `${account.id}~${clientIp}`;
        if (isAuthRateLimited(passwordChangeFailures, failureKey)) {
          sendJson(res, 429, { error: '当前密码验证失败次数过多，请 5 分钟后再试' });
          return;
        }
        const { currentPassword, newPassword } = await readJsonBody(req);
        const changed = await rootStore.changeAccountPassword(account, currentPassword, newPassword);
        if (!changed) {
          recordAuthFailure(passwordChangeFailures, failureKey);
          sendJson(res, 400, { error: '当前密码不正确' });
          return;
        }
        passwordChangeFailures.delete(failureKey);
        clearSessionCookie(res, secure);
        sendJson(res, 200, { authenticated: false });
        return;
      }

      if (pathname === '/api/accounts') {
        if (!account.isAdmin) {
          sendJson(res, 403, { error: '只有管理员可以管理账号' });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, { accounts: rootStore.listAccounts() });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const created = await rootStore.createAccount(body.username, body.password);
          sendJson(res, 201, { account: created });
          return;
        }
      }

      const profiles = rootStore.listProfiles(account.id);
      if (pathname === '/api/profiles') {
        if (method === 'GET') {
          sendJson(res, 200, { profiles });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const profile = await rootStore.createProfile(account.id, {
            name: body.name,
            description: body.description,
            tag: body.tag,
            sourceProfileId: body.sourceProfileId,
            copyRouting: body.copyRouting,
            copySelection: body.copySelection,
          });
          sendJson(res, 201, { profile, profiles: rootStore.listProfiles(account.id) });
          return;
        }
      }

      const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
      if (profileMatch && (method === 'PUT' || method === 'DELETE')) {
        const id = profileMatch[1];
        if (!profiles.some((profile) => profile.id === id)) {
          sendJson(res, 404, { error: '未找到此配置' });
          return;
        }
        if (method === 'DELETE') {
          await rootStore.changeProfile(account.id, id, { remove: true });
          sendJson(res, 200, { profiles: rootStore.listProfiles(account.id) });
          return;
        }
        const body = await readJsonBody(req);
        await rootStore.changeProfile(account.id, id, {
          name: body.name,
          description: body.description,
          tag: body.tag,
          selection: body.selection,
        });
        const updatedStore = rootStore.getProfileStore(id);
        sendJson(res, 200, {
          profiles: rootStore.listProfiles(account.id),
          state: updatedStore ? buildScopedState(updatedStore, account) : undefined,
        });
        return;
      }

      // 每次请求固定到一套配置，找不到时拒绝，防止误修改另一套配置。
      const profileId = parsedUrl.searchParams.get('profile') ?? profiles[0]?.id;
      const store = profiles.some(({ id }) => id === profileId) && rootStore.getProfileStore(profileId);
      if (!store) {
        sendJson(res, 404, { error: '未找到此配置', code: 'PROFILE_NOT_FOUND' });
        return;
      }
      // 服务端测速由管理员发起，避免普通账号指挥部署机直接连接任意代理地址。
      if (pathname.startsWith('/api/speedtest/') && !account.isAdmin) {
        sendJson(res, 403, { error: '服务端测速仅限管理员使用' });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (method === 'POST' && pathname === '/api/token/reset') {
        await store.resetToken();
        safeLog('info', '订阅 Token 已重置');
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // YAML 预览接口（供前端弹窗实时查看，无需把 Token 放进 query）
      const previewMatch = pathname.match(/^\/api\/preview\/(clash|residential-provider|stash-override)$/);
      if (method === 'GET' && previewMatch) {
        const kind = previewMatch[1];
        const state = typeof store.getEffectiveState === 'function'
          ? store.getEffectiveState()
          : store.getState();
        if (kind === 'clash') {
          sendJson(res, 200, { filename: 'proxy-hub.yaml', yaml: generateClashYaml(state) });
          return;
        }
        if (kind === 'residential-provider') {
          sendJson(res, 200, {
            filename: 'proxy-hub-residential.yaml',
            yaml: generateResidentialProviderYaml(state),
          });
          return;
        }
        sendJson(res, 200, { filename: 'proxy-hub.stoverride', yaml: generateStashOverrideYaml(state) });
        return;
      }

      // 备份导出与导入（导出不包含内部 adminAuth 哈希，导入做整包强校验）
      if (method === 'GET' && pathname === '/api/backup') {
        const backup = store.exportBackup();
        const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        applySecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="proxy-hub-backup-${dateTag}.json"`,
          'Cache-Control': 'no-store',
        });
        res.end(`${JSON.stringify(backup, null, 2)}\n`);
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/import') {
        const body = await readJsonBody(req);
        const payload = body.data && typeof body.data === 'object' ? body.data : body;
        await store.importBackup(payload);
        safeLog('info', '配置备份导入完成');
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // -------------------- 住宅代理 API --------------------
      if (method === 'POST' && pathname === '/api/residential/parse-preview') {
        const body = await readJsonBody(req);
        const parsed = parseResidentialBatch(body.text || '', {
          defaultProtocol: body.protocol,
          customName: body.name,
          remark: body.remark,
          udp: body.udp !== false,
          dialerMode: body.dialerMode,
          dialerTargetId: body.dialerTargetId,
        });
        sendJson(res, 200, {
          count: parsed.items.length,
          items: parsed.items.map((item) => ({
            name: item.name,
            protocol: item.protocol,
            server: item.server,
            port: item.port,
            hasAuth: Boolean(item.username || item.password),
          })),
          errors: parsed.errors,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/residential/batch') {
        const body = await readJsonBody(req);
        const parsed = parseResidentialBatch(body.text || '', {
          defaultProtocol: body.protocol,
          customName: body.name,
          remark: body.remark,
          udp: body.udp !== false,
          dialerMode: body.dialerMode,
          dialerTargetId: body.dialerTargetId,
        });
        if (parsed.items.length === 0) {
          sendJson(res, 400, {
            error: parsed.errors[0]?.message || '未识别到有效的住宅代理记录',
            errors: parsed.errors,
          });
          return;
        }
        const now = new Date().toISOString();
        await store.update((draft) => {
          for (const item of parsed.items) {
            draft.residentialProxies.unshift({
              id: generateId('res'),
              ...item,
              createdAt: now,
              updatedAt: now,
            });
          }
        });
        safeLog('info', '批量添加住宅代理成功', { addedCount: parsed.items.length });
        sendJson(res, 201, {
          addedCount: parsed.items.length,
          errors: parsed.errors,
          state: buildScopedState(store, account),
        });
        return;
      }

      const residentialIdMatch = pathname.match(/^\/api\/residential\/([^/]+)$/);
      if (residentialIdMatch && method === 'PUT') {
        const targetId = decodeURIComponent(residentialIdMatch[1]);
        const body = await readJsonBody(req);
        const { result: found } = await store.update((draft) => {
          const item = draft.residentialProxies.find((entry) => entry.id === targetId);
          if (!item) {
            return false;
          }
          if (body.name !== undefined) {
            const cleanName = String(body.name).trim();
            if (!cleanName) {
              throw new Error('节点名称不能为空');
            }
            item.name = cleanName;
          }
          if (body.protocol !== undefined) {
            const rawProto = String(body.protocol).trim().toLowerCase();
            item.protocol = normalizeResidentialProtocol(rawProto);
            if (rawProto === 'https') {
              item.tls = true;
            } else if (item.protocol !== 'http') {
              item.tls = false;
            }
          }
          if (body.tls !== undefined) {
            item.tls = item.protocol === 'http' && Boolean(body.tls);
          }
          if (body.server !== undefined) {
            const cleanHost = sanitizeHost(body.server);
            if (!cleanHost) {
              throw new Error('服务器地址无效');
            }
            item.server = cleanHost;
          }
          if (body.port !== undefined) {
            const cleanPort = parsePort(body.port);
            if (!cleanPort) {
              throw new Error('端口号必须在 1-65535 之间');
            }
            item.port = cleanPort;
          }
          if (body.username !== undefined) {
            item.username = String(body.username);
          }
          if (body.password !== undefined) {
            item.password = String(body.password);
          }
          if (body.udp !== undefined) {
            item.udp = Boolean(body.udp);
          }
          if (body.remark !== undefined) {
            item.remark = String(body.remark).trim();
          }
          if (body.dialerMode !== undefined) {
            if (!['group', 'node', 'direct'].includes(body.dialerMode)) {
              throw new Error('不支持的链式代理模式');
            }
            item.dialerMode = body.dialerMode;
          }
          if (body.dialerTargetId !== undefined) {
            item.dialerTargetId = item.dialerMode === 'node' ? String(body.dialerTargetId).trim() : '';
          }
          if (body.enabled !== undefined) {
            item.enabled = Boolean(body.enabled);
          }
          item.updatedAt = new Date().toISOString();
          return true;
        });
        if (!found) {
          sendJson(res, 404, { error: '未找到指定住宅代理' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (residentialIdMatch && method === 'DELETE') {
        const targetId = decodeURIComponent(residentialIdMatch[1]);
        const { result: deleted } = await store.update((draft) => {
          const prevLen = draft.residentialProxies.length;
          draft.residentialProxies = draft.residentialProxies.filter((entry) => entry.id !== targetId);
          return draft.residentialProxies.length !== prevLen;
        });
        if (!deleted) {
          sendJson(res, 404, { error: '未找到指定住宅代理' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // -------------------- 手动前置节点 API --------------------
      if (method === 'POST' && pathname === '/api/upstreams/manual/import') {
        const body = await readJsonBody(req);
        const parsed = parseUpstreamInput(body.text || '');
        if (parsed.proxies.length === 0) {
          sendJson(res, 400, {
            error: parsed.errors[0]?.message || '未识别到有效的前置节点',
            errors: parsed.errors,
          });
          return;
        }
        const remark = String(body.remark ?? '').trim();
        const now = new Date().toISOString();
        await store.update((draft) => {
          for (const proxy of parsed.proxies) {
            draft.manualUpstreams.push({
              id: generateId('up'),
              name: proxy.name,
              remark,
              enabled: true,
              config: proxy,
              createdAt: now,
              updatedAt: now,
            });
          }
        });
        safeLog('info', '导入手动前置节点成功', { addedCount: parsed.proxies.length });
        sendJson(res, 201, {
          addedCount: parsed.proxies.length,
          errors: parsed.errors,
          state: buildScopedState(store, account),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/upstreams/manual') {
        const body = await readJsonBody(req);
        const built = buildManualUpstreamFromForm(body);
        const now = new Date().toISOString();
        await store.update((draft) => {
          draft.manualUpstreams.push({
            id: generateId('up'),
            ...built,
            createdAt: now,
            updatedAt: now,
          });
        });
        sendJson(res, 201, buildScopedState(store, account));
        return;
      }

      const manualIdMatch = pathname.match(/^\/api\/upstreams\/manual\/([^/]+)$/);
      if (manualIdMatch && method === 'PUT') {
        const targetId = decodeURIComponent(manualIdMatch[1]);
        const body = await readJsonBody(req);
        const { result: found } = await store.update((draft) => {
          const item = draft.manualUpstreams.find((entry) => entry.id === targetId);
          if (!item) {
            return false;
          }
          if (body.name !== undefined) {
            const cleanName = String(body.name).trim();
            if (!cleanName) {
              throw new Error('节点名称不能为空');
            }
            item.name = cleanName;
            if (item.config) {
              item.config.name = cleanName;
            }
          }
          if (body.remark !== undefined) {
            item.remark = String(body.remark).trim();
          }
          if (body.enabled !== undefined) {
            item.enabled = Boolean(body.enabled);
          }
          if (body.config !== undefined) {
            const normalized = normalizeClashProxy({
              ...body.config,
              name: item.name || body.config?.name,
            });
            if (!normalized) {
              throw new Error('节点 YAML 配置无效');
            }
            item.config = normalized;
            item.name = normalized.name;
          }
          item.updatedAt = new Date().toISOString();
          return true;
        });
        if (!found) {
          sendJson(res, 404, { error: '未找到指定前置节点' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (manualIdMatch && method === 'DELETE') {
        const targetId = decodeURIComponent(manualIdMatch[1]);
        const { result: deleted } = await store.update((draft) => {
          const prevLen = draft.manualUpstreams.length;
          draft.manualUpstreams = draft.manualUpstreams.filter((entry) => entry.id !== targetId);
          // 清理引用了该固定前置节点的住宅代理绑定，平滑回退到统一前置中转组
          for (const resNode of draft.residentialProxies) {
            if (resNode.dialerMode === 'node' && resNode.dialerTargetId === targetId) {
              resNode.dialerMode = 'group';
              resNode.dialerTargetId = '';
            }
          }
          return draft.manualUpstreams.length !== prevLen;
        });
        if (!deleted) {
          sendJson(res, 404, { error: '未找到指定前置节点' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // 流量面板只轮询展示数据，配置凭据需要 HTTPS 或 Mac 本机直连。
      if (method === 'GET' && pathname === '/api/upstreams/kiwivm') {
        const bandwidth = store.getState().manualUpstreams
          .filter((node) => node.kiwiVm)
          .map((node) => ({ id: node.id, bandwidth: publicKiwiVmUsage(node.kiwiVm) }));
        sendJson(res, 200, bandwidth);
        return;
      }

      const kiwiVmMatch = pathname.match(/^\/api\/upstreams\/manual\/([^/]+)\/kiwivm$/);
      if (kiwiVmMatch && method === 'GET') {
        sendJson(res, 200, { canBind: secure || fromDirectHost });
        return;
      }
      if (kiwiVmMatch && (method === 'PUT' || method === 'DELETE')) {
        const targetId = decodeURIComponent(kiwiVmMatch[1]);
        if (method === 'PUT') {
          if (!secure && !fromDirectHost) {
            sendJson(res, 403, { error: '请从 Mac 本机或 HTTPS 管理页面配置 KiwiVM 凭据。' });
            return;
          }
          await kiwiVmMonitor.bind(targetId, await readJsonBody(req), store);
        } else {
          await kiwiVmMonitor.unbind(targetId, store);
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // -------------------- 远程订阅源 API --------------------
      if (method === 'POST' && pathname === '/api/upstreams/subscriptions') {
        const body = await readJsonBody(req);
        const name = String(body.name ?? '').trim();
        if (!name) {
          sendJson(res, 400, { error: '请填写订阅名称' });
          return;
        }
        const url = validateRemoteSubscriptionUrl(body.url);
        const refreshIntervalMinutes = Math.max(0, Math.min(10080, Number(body.refreshIntervalMinutes ?? 360) || 0));
        const now = new Date().toISOString();
        const subId = generateId('sub');

        await store.update((draft) => {
          draft.remoteSubscriptions.push({
            id: subId,
            name,
            url,
            includeKeywords: String(body.includeKeywords ?? '').trim(),
            excludeKeywords: String(body.excludeKeywords ?? '').trim(),
            refreshIntervalMinutes,
            enabled: body.enabled !== false,
            cachedNodes: [],
            lastFetchedAt: null,
            lastFormat: null,
            lastStatus: 'idle',
            lastError: '',
            createdAt: now,
            updatedAt: now,
          });
        });

        if (body.fetchNow !== false) {
          await refreshSubscriptionById(store, subId, fetchImpl);
        }

        sendJson(res, 201, buildScopedState(store, account));
        return;
      }

      if (method === 'POST' && pathname === '/api/upstreams/subscriptions/refresh-all') {
        const current = store.getState();
        const enabledSubs = current.remoteSubscriptions.filter((sub) => sub && sub.enabled !== false);
        for (const sub of enabledSubs) {
          await refreshSubscriptionById(store, sub.id, fetchImpl);
        }
        sendJson(res, 200, {
          refreshedCount: enabledSubs.length,
          state: buildScopedState(store, account),
        });
        return;
      }

      const subRefreshMatch = pathname.match(/^\/api\/upstreams\/subscriptions\/([^/]+)\/refresh$/);
      if (subRefreshMatch && method === 'POST') {
        const subId = decodeURIComponent(subRefreshMatch[1]);
        await refreshSubscriptionById(store, subId, fetchImpl);
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      const subIdMatch = pathname.match(/^\/api\/upstreams\/subscriptions\/([^/]+)$/);
      if (subIdMatch && method === 'PUT') {
        const subId = decodeURIComponent(subIdMatch[1]);
        const body = await readJsonBody(req);
        const { result: found } = await store.update((draft) => {
          const sub = draft.remoteSubscriptions.find((entry) => entry.id === subId);
          if (!sub) {
            return false;
          }
          if (body.name !== undefined) {
            const cleanName = String(body.name).trim();
            if (!cleanName) {
              throw new Error('订阅名称不能为空');
            }
            sub.name = cleanName;
          }
          if (body.url !== undefined) {
            sub.url = validateRemoteSubscriptionUrl(body.url);
          }
          if (body.includeKeywords !== undefined) {
            sub.includeKeywords = String(body.includeKeywords).trim();
          }
          if (body.excludeKeywords !== undefined) {
            sub.excludeKeywords = String(body.excludeKeywords).trim();
          }
          if (body.refreshIntervalMinutes !== undefined) {
            sub.refreshIntervalMinutes = Math.max(0, Math.min(10080, Number(body.refreshIntervalMinutes) || 0));
          }
          if (body.enabled !== undefined) {
            sub.enabled = Boolean(body.enabled);
          }
          sub.updatedAt = new Date().toISOString();
          return true;
        });
        if (!found) {
          sendJson(res, 404, { error: '未找到指定远程订阅源' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (subIdMatch && method === 'DELETE') {
        const subId = decodeURIComponent(subIdMatch[1]);
        const { result: deleted } = await store.update((draft) => {
          const prevLen = draft.remoteSubscriptions.length;
          draft.remoteSubscriptions = draft.remoteSubscriptions.filter((entry) => entry.id !== subId);
          return draft.remoteSubscriptions.length !== prevLen;
        });
        if (!deleted) {
          sendJson(res, 404, { error: '未找到指定远程订阅源' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // -------------------- 网站分流 API（快捷预设 + 自定义网站） --------------------
      const presetMatch = pathname.match(/^\/api\/routing\/presets\/([^/]+)$/);
      if (presetMatch && method === 'PUT') {
        const presetId = decodeURIComponent(presetMatch[1]);
        const presetDef = BUILTIN_ROUTING_PRESETS.find((item) => item.id === presetId);
        if (!presetDef) {
          sendJson(res, 404, { error: '未找到指定的分流场景预设' });
          return;
        }
        const body = await readJsonBody(req);
        await store.update((draft) => {
          if (!draft.routing) {
            draft.routing = { presets: [], customRules: [] };
          }
          const existingIdx = draft.routing.presets.findIndex((item) => item.id === presetId);
          const current = existingIdx >= 0
            ? draft.routing.presets[existingIdx]
            : { id: presetId, enabled: presetDef.defaultEnabled, target: presetDef.defaultTarget };
          const next = {
            id: presetId,
            enabled: body.enabled !== undefined ? Boolean(body.enabled) : current.enabled,
            target: body.target !== undefined
              ? normalizeRoutingTarget(body.target, current.target)
              : current.target,
          };
          if (existingIdx >= 0) {
            draft.routing.presets[existingIdx] = next;
          } else {
            draft.routing.presets.push(next);
          }
        });
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (method === 'POST' && pathname === '/api/routing/custom/parse-preview') {
        const body = await readJsonBody(req);
        const parsed = parseCustomRoutingBatch(body.text || '', {
          target: body.target,
          remark: body.remark,
        });
        sendJson(res, 200, {
          count: parsed.items.length,
          items: parsed.items,
          errors: parsed.errors,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/routing/custom/batch') {
        const body = await readJsonBody(req);
        const parsed = parseCustomRoutingBatch(body.text || '', {
          target: body.target,
          remark: body.remark,
          matchMode: body.matchMode,
        });
        if (parsed.items.length === 0) {
          sendJson(res, 400, {
            error: parsed.errors[0]?.message || '未识别到有效的网站或规则',
            errors: parsed.errors,
          });
          return;
        }
        const now = new Date().toISOString();
        await store.update((draft) => {
          if (!draft.routing) {
            draft.routing = { presets: [], customRules: [] };
          }
          // 批量按输入顺序置顶插入，已存在同类型同匹配项则更新目标与备注
          const toInsert = [];
          for (const item of parsed.items) {
            const existing = draft.routing.customRules.find(
              (rule) => rule.ruleType === item.ruleType
                && rule.pattern.toLowerCase() === item.pattern.toLowerCase(),
            );
            if (existing) {
              existing.target = item.target;
              existing.enabled = true;
              existing.input = item.input;
              if (item.remark) {
                existing.remark = item.remark;
              }
              existing.updatedAt = now;
            } else {
              toInsert.push({
                id: generateId('rule'),
                ...item,
                createdAt: now,
                updatedAt: now,
              });
            }
          }
          if (toInsert.length > 0) {
            draft.routing.customRules.unshift(...toInsert);
          }
        });
        sendJson(res, 201, {
          addedCount: parsed.items.length,
          errors: parsed.errors,
          state: buildScopedState(store, account),
        });
        return;
      }

      const customRuleMatch = pathname.match(/^\/api\/routing\/custom\/([^/]+)$/);
      if (customRuleMatch && method === 'PUT') {
        const ruleId = decodeURIComponent(customRuleMatch[1]);
        const body = await readJsonBody(req);
        const { result: found } = await store.update((draft) => {
          const list = draft.routing?.customRules || [];
          const rule = list.find((entry) => entry.id === ruleId);
          if (!rule) {
            return false;
          }
          if (body.input !== undefined) {
            const reparsed = parseCustomRoutingLine(body.input, {
              target: body.target !== undefined ? body.target : rule.target,
              remark: body.remark !== undefined ? body.remark : rule.remark,
            });
            rule.input = reparsed.input;
            rule.ruleType = reparsed.ruleType;
            rule.pattern = reparsed.pattern;
            rule.noResolve = reparsed.noResolve;
          }
          if (body.target !== undefined) {
            rule.target = normalizeRoutingTarget(body.target, rule.target);
          }
          if (body.remark !== undefined) {
            rule.remark = String(body.remark).trim();
          }
          if (body.enabled !== undefined) {
            rule.enabled = Boolean(body.enabled);
          }
          rule.updatedAt = new Date().toISOString();
          return true;
        });
        if (!found) {
          sendJson(res, 404, { error: '未找到指定自定义规则' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      if (customRuleMatch && method === 'DELETE') {
        const ruleId = decodeURIComponent(customRuleMatch[1]);
        const { result: deleted } = await store.update((draft) => {
          if (!draft.routing || !Array.isArray(draft.routing.customRules)) {
            return false;
          }
          const prevLen = draft.routing.customRules.length;
          draft.routing.customRules = draft.routing.customRules.filter((entry) => entry.id !== ruleId);
          return draft.routing.customRules.length !== prevLen;
        });
        if (!deleted) {
          sendJson(res, 404, { error: '未找到指定自定义规则' });
          return;
        }
        sendJson(res, 200, buildScopedState(store, account));
        return;
      }

      // -------------------- 隔离 Mihomo 测速 API --------------------
      if (method === 'POST' && pathname === '/api/speedtest/upstreams/latency') {
        const body = await readJsonBody(req);
        const targetSubId = typeof body.subId === 'string' ? body.subId.trim() : '';
        const state = store.getState();
        const entries = [];

        if (!targetSubId) {
          for (const manual of state.manualUpstreams) {
            if (!manual || manual.enabled === false || !manual.config) {
              continue;
            }
            entries.push({
              key: `manual:${manual.id}`,
              source: 'manual',
              id: manual.id,
              displayName: manual.name,
              config: manual.config,
            });
          }
        }

        for (const sub of state.remoteSubscriptions) {
          if (!sub || sub.enabled === false) {
            continue;
          }
          if (targetSubId && sub.id !== targetSubId) {
            continue;
          }
          const matched = filterProxiesByKeywords(sub.cachedNodes || [], sub.includeKeywords, sub.excludeKeywords);
          for (const node of matched) {
            entries.push({
              key: `remote:${sub.id}:${node.name}`,
              source: 'remote',
              subId: sub.id,
              nodeName: node.name,
              displayName: node.name,
              config: node,
            });
          }
        }

        if (entries.length === 0) {
          sendJson(res, 400, { error: '暂无可测试的已启用前置节点' });
          return;
        }

        const cappedEntries = entries.slice(0, 60);
        const results = await tester.testUpstreamsLatencyBatch(cappedEntries);
        const entryMap = new Map(cappedEntries.map((item) => [item.key, item]));

        await store.update((draft) => {
          for (const resItem of results) {
            const meta = entryMap.get(resItem.key);
            if (!meta) {
              continue;
            }
            if (meta.source === 'manual') {
              const target = draft.manualUpstreams.find((entry) => entry.id === meta.id);
              if (target) {
                target.lastTest = {
                  ...(target.lastTest || {}),
                  ok: resItem.ok,
                  latencyMs: resItem.latencyMs,
                  error: resItem.error,
                  testedAt: resItem.testedAt,
                };
              }
            } else if (meta.source === 'remote') {
              const sub = draft.remoteSubscriptions.find((entry) => entry.id === meta.subId);
              if (sub) {
                if (!sub.nodeTests || typeof sub.nodeTests !== 'object') {
                  sub.nodeTests = {};
                }
                sub.nodeTests[meta.nodeName] = {
                  ...(sub.nodeTests[meta.nodeName] || {}),
                  ok: resItem.ok,
                  latencyMs: resItem.latencyMs,
                  error: resItem.error,
                  testedAt: resItem.testedAt,
                };
              }
            }
          }
        });

        sendJson(res, 200, {
          testedCount: results.length,
          results,
          state: buildScopedState(store, account),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/speedtest/upstream') {
        const body = await readJsonBody(req);
        const source = String(body.source ?? '').trim();
        const state = store.getState();

        if (source === 'manual') {
          const manualId = String(body.id ?? '').trim();
          const manual = state.manualUpstreams.find((item) => item.id === manualId && item.config);
          if (!manual) {
            sendJson(res, 404, { error: '未找到指定的手动前置节点' });
            return;
          }
          const result = await tester.testSingleUpstreamSpeed(manual.config, manual.name);
          await store.update((draft) => {
            const target = draft.manualUpstreams.find((entry) => entry.id === manualId);
            if (target) {
              target.lastTest = result;
            }
          });
          sendJson(res, 200, { result, state: buildScopedState(store, account) });
          return;
        }

        if (source === 'remote') {
          const subId = String(body.subId ?? '').trim();
          const nodeName = String(body.nodeName ?? '').trim();
          const sub = state.remoteSubscriptions.find((item) => item.id === subId);
          const node = sub?.cachedNodes?.find((entry) => entry.name === nodeName);
          if (!sub || !node) {
            sendJson(res, 404, { error: '未找到指定的远程前置节点' });
            return;
          }
          const result = await tester.testSingleUpstreamSpeed(node, node.name);
          await store.update((draft) => {
            const targetSub = draft.remoteSubscriptions.find((entry) => entry.id === subId);
            if (targetSub) {
              if (!targetSub.nodeTests || typeof targetSub.nodeTests !== 'object') {
                targetSub.nodeTests = {};
              }
              targetSub.nodeTests[nodeName] = result;
            }
          });
          sendJson(res, 200, { result, state: buildScopedState(store, account) });
          return;
        }

        sendJson(res, 400, { error: '参数 source 必须为 manual 或 remote' });
        return;
      }

      if (method === 'POST' && pathname === '/api/speedtest/residential') {
        const body = await readJsonBody(req);
        const residentialId = String(body.residentialId ?? '').trim();
        const upstreamKey = String(body.upstreamKey ?? '').trim();
        const state = store.getState();

        const residentialItem = state.residentialProxies.find((item) => item.id === residentialId);
        if (!residentialItem) {
          sendJson(res, 404, { error: '未找到指定的住宅代理节点' });
          return;
        }

        const resolvedUpstream = resolveUpstreamForChainTest(state, upstreamKey, residentialItem);
        const result = await tester.testChainedResidentialSpeed({
          residentialItem,
          upstreamConfig: resolvedUpstream.config,
          upstreamDisplayName: resolvedUpstream.displayName,
        });

        await store.update((draft) => {
          const target = draft.residentialProxies.find((entry) => entry.id === residentialId);
          if (target) {
            target.lastTest = result;
          }
        });

        sendJson(res, 200, { result, state: buildScopedState(store, account) });
        return;
      }

      sendJson(res, 404, { error: '接口不存在' });
    } catch (err) {
      const statusCode = err && Number.isInteger(err.statusCode) ? err.statusCode : 400;
      const message = err instanceof Error ? err.message : '服务内部错误';
      safeLog('error', '请求处理异常', { method, pathname, statusCode, error: message });
      sendJson(res, statusCode, { error: message });
    }
  };

  if (tlsOptions && tlsOptions.cert && tlsOptions.key) {
    return https.createServer(tlsOptions, requestHandler);
  }
  return http.createServer(requestHandler);
}
