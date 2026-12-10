/**
 * 前置代理分享链接与 Clash YAML 节点解析模块
 * 支持协议：vless / vmess / ss / trojan / hysteria2 (hy2) / tuic / socks5 / http
 * 以及 Clash/Mihomo YAML 单节点或节点列表片段。
 */

import yaml from 'js-yaml';
import { parsePort, sanitizeHost } from './residential.js';

const SHARE_LINK_PREFIXES = [
  'vless://',
  'vmess://',
  'ss://',
  'trojan://',
  'hysteria2://',
  'hy2://',
  'tuic://',
  'socks5://',
  'socks5h://',
  'socks://',
  'http://',
  'https://',
];

/**
 * 安全解码 Base64 字符串（兼容 URL-safe 字符集与省略等号补位）
 * @param {string} raw 原始 Base64 文本
 * @returns {string} UTF-8 解码结果
 */
export function decodeBase64Flexible(raw) {
  const cleaned = String(raw ?? '').trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned) {
    return '';
  }
  const padLength = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + '='.repeat(padLength);
  return Buffer.from(padded, 'base64').toString('utf8');
}

/**
 * 安全 URL 解码
 * @param {string} value 待解码字符串
 * @returns {string} 解码后字符串
 */
function safeDecode(value) {
  if (!value) {
    return '';
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 判断查询参数是否表达布尔真值
 * @param {string|null} val 参数值
 * @returns {boolean}
 */
function isTruthyParam(val) {
  if (!val) {
    return false;
  }
  const lower = String(val).trim().toLowerCase();
  return lower === '1' || lower === 'true' || lower === 'yes';
}

/**
 * 判断一行文本是否为支持的分享链接
 * @param {string} line 单行文本
 * @returns {boolean}
 */
export function isShareLink(line) {
  const lower = String(line ?? '').trim().toLowerCase();
  return SHARE_LINK_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * 解析逗号分隔的 ALPN 字符串
 * @param {string|null} alpnParam alpn 查询参数
 * @returns {string[]|null}
 */
function parseAlpnList(alpnParam) {
  if (!alpnParam) {
    return null;
  }
  const list = alpnParam
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

/**
 * 为 VLESS / Trojan 注入通用传输层选项（ws / grpc / h2 / httpupgrade）
 * @param {object} node 目标节点对象
 * @param {string} network 传输类型
 * @param {URLSearchParams} params URL 查询参数
 */
function applyTransportOptions(node, network, params) {
  const net = String(network || 'tcp').toLowerCase();
  if (net === 'ws' || net === 'httpupgrade') {
    node.network = 'ws';
    const wsOpts = {};
    const path = params.get('path') || '/';
    wsOpts.path = path;
    const host = params.get('host');
    if (host) {
      wsOpts.headers = { Host: host };
    }
    if (net === 'httpupgrade') {
      wsOpts['v2ray-http-upgrade'] = true;
    }
    node['ws-opts'] = wsOpts;
    return;
  }
  if (net === 'grpc') {
    node.network = 'grpc';
    const serviceName = params.get('serviceName') || params.get('path') || '';
    node['grpc-opts'] = { 'grpc-service-name': serviceName };
    return;
  }
  if (net === 'h2') {
    node.network = 'h2';
    const h2Opts = {};
    const path = params.get('path');
    if (path) {
      h2Opts.path = path;
    }
    const host = params.get('host');
    if (host) {
      h2Opts.host = host.split(',').map((h) => h.trim()).filter(Boolean);
    }
    node['h2-opts'] = h2Opts;
  }
}

/**
 * 解析 VLESS 分享链接
 * @param {string} link vless:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseVless(link) {
  const parsed = new URL(link);
  const server = sanitizeHost(parsed.hostname);
  const port = parsePort(parsed.port);
  const uuid = safeDecode(parsed.username);
  if (!server || !port || !uuid) {
    throw new Error('VLESS 链接缺少有效的 UUID、服务器或端口');
  }
  const params = parsed.searchParams;
  const name = safeDecode(parsed.hash.slice(1)).trim() || `VLESS-${server}`;
  const security = (params.get('security') || 'none').toLowerCase();
  const network = (params.get('type') || params.get('net') || 'tcp').toLowerCase();

  const node = {
    name,
    type: 'vless',
    server,
    port,
    uuid,
    udp: true,
    tls: security === 'tls' || security === 'reality',
  };

  const flow = params.get('flow');
  if (flow) {
    node.flow = flow;
  }

  const sni = params.get('sni') || params.get('peer');
  if (sni) {
    node.servername = sni;
  }

  const fp = params.get('fp');
  if (fp) {
    node['client-fingerprint'] = fp;
  }

  const alpn = parseAlpnList(params.get('alpn'));
  if (alpn) {
    node.alpn = alpn;
  }

  if (isTruthyParam(params.get('allowInsecure')) || isTruthyParam(params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }

  if (security === 'reality') {
    const realityOpts = {};
    const pbk = params.get('pbk');
    if (pbk) {
      realityOpts['public-key'] = pbk;
    }
    const sid = params.get('sid');
    if (sid) {
      realityOpts['short-id'] = sid;
    }
    if (Object.keys(realityOpts).length > 0) {
      node['reality-opts'] = realityOpts;
    }
  }

  const packetEncoding = params.get('packetEncoding');
  if (packetEncoding) {
    node['packet-encoding'] = packetEncoding;
  }

  applyTransportOptions(node, network, params);
  return node;
}

/**
 * 解析 VMess 分享链接（标准 v2rayN Base64 JSON 格式）
 * @param {string} link vmess:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseVmess(link) {
  const payload = link.slice('vmess://'.length).trim();
  const decoded = decodeBase64Flexible(payload);
  let data;
  try {
    data = JSON.parse(decoded);
  } catch {
    throw new Error('VMess Base64 JSON 解析失败');
  }

  const server = sanitizeHost(data.add);
  const port = parsePort(data.port);
  const uuid = String(data.id ?? '').trim();
  if (!server || !port || !uuid) {
    throw new Error('VMess 节点缺少有效的服务器、端口或 UUID');
  }

  const alterId = Number.isFinite(Number(data.aid)) ? Number(data.aid) : 0;
  const cipher = String(data.scy || 'auto').trim();
  const name = String(data.ps || `VMess-${server}`).trim();
  const tlsEnabled = String(data.tls || '').toLowerCase() === 'tls' || data.tls === true;

  const node = {
    name,
    type: 'vmess',
    server,
    port,
    uuid,
    alterId,
    cipher,
    udp: true,
    tls: tlsEnabled,
  };

  if (data.sni) {
    node.servername = String(data.sni).trim();
  } else if (tlsEnabled && data.host) {
    node.servername = String(data.host).trim();
  }

  if (data.fp) {
    node['client-fingerprint'] = String(data.fp).trim();
  }

  if (data.alpn) {
    const alpnList = parseAlpnList(String(data.alpn));
    if (alpnList) {
      node.alpn = alpnList;
    }
  }

  if (data.skipCertVerify === true || isTruthyParam(data['skip-cert-verify'])) {
    node['skip-cert-verify'] = true;
  }

  const net = String(data.net || 'tcp').toLowerCase();
  if (net === 'ws') {
    node.network = 'ws';
    const wsOpts = { path: String(data.path || '/') };
    if (data.host) {
      wsOpts.headers = { Host: String(data.host).trim() };
    }
    node['ws-opts'] = wsOpts;
  } else if (net === 'grpc') {
    node.network = 'grpc';
    node['grpc-opts'] = { 'grpc-service-name': String(data.path || '') };
  } else if (net === 'h2') {
    node.network = 'h2';
    const h2Opts = {};
    if (data.path) {
      h2Opts.path = String(data.path);
    }
    if (data.host) {
      h2Opts.host = String(data.host).split(',').map((h) => h.trim()).filter(Boolean);
    }
    node['h2-opts'] = h2Opts;
  }

  return node;
}

/**
 * 解析 Shadowsocks (ss://) 分享链接，兼容 SIP002 与传统全 Base64 格式
 * @param {string} link ss:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseShadowsocks(link) {
  const withoutScheme = link.slice('ss://'.length);
  const hashIndex = withoutScheme.indexOf('#');
  const rawMain = hashIndex === -1 ? withoutScheme : withoutScheme.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : safeDecode(withoutScheme.slice(hashIndex + 1)).trim();

  const queryIndex = rawMain.indexOf('?');
  const bodyPart = queryIndex === -1 ? rawMain : rawMain.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? '' : rawMain.slice(queryIndex + 1);
  const params = new URLSearchParams(queryPart);

  let cipher = '';
  let password = '';
  let server = '';
  let port = 0;

  if (bodyPart.includes('@')) {
    const atIndex = bodyPart.lastIndexOf('@');
    const userInfoRaw = safeDecode(bodyPart.slice(0, atIndex));
    const hostPortRaw = bodyPart.slice(atIndex + 1);

    let decodedUserInfo = userInfoRaw;
    if (!userInfoRaw.includes(':')) {
      decodedUserInfo = decodeBase64Flexible(userInfoRaw);
    }
    const colonIdx = decodedUserInfo.indexOf(':');
    if (colonIdx === -1) {
      throw new Error('SS 链接加密方式与密码格式无效');
    }
    cipher = decodedUserInfo.slice(0, colonIdx);
    password = decodedUserInfo.slice(colonIdx + 1);

    const parsedHost = new URL(`http://${hostPortRaw}`);
    const cleanHost = sanitizeHost(parsedHost.hostname);
    const cleanPort = parsePort(parsedHost.port);
    if (!cleanHost || !cleanPort) {
      throw new Error('SS 链接服务器或端口无效');
    }
    server = cleanHost;
    port = cleanPort;
  } else {
    // 传统全 Base64 格式：base64(method:password@host:port)
    const decoded = decodeBase64Flexible(bodyPart);
    const atIndex = decoded.lastIndexOf('@');
    if (atIndex === -1) {
      throw new Error('传统 SS 链接 Base64 解码格式无效');
    }
    const authPart = decoded.slice(0, atIndex);
    const hostPortPart = decoded.slice(atIndex + 1);
    const colonIdx = authPart.indexOf(':');
    if (colonIdx === -1) {
      throw new Error('SS 链接缺少加密算法或密码');
    }
    cipher = authPart.slice(0, colonIdx);
    password = authPart.slice(colonIdx + 1);

    const parsedHost = new URL(`http://${hostPortPart}`);
    const cleanHost = sanitizeHost(parsedHost.hostname);
    const cleanPort = parsePort(parsedHost.port);
    if (!cleanHost || !cleanPort) {
      throw new Error('SS 链接服务器或端口无效');
    }
    server = cleanHost;
    port = cleanPort;
  }

  const node = {
    name: fragment || `SS-${server}`,
    type: 'ss',
    server,
    port,
    cipher,
    password,
    udp: true,
  };

  const pluginParam = params.get('plugin');
  if (pluginParam) {
    const segments = pluginParam.split(';').filter(Boolean);
    const pluginName = segments[0];
    const opts = {};
    for (let i = 1; i < segments.length; i += 1) {
      const eqIdx = segments[i].indexOf('=');
      if (eqIdx === -1) {
        opts[segments[i]] = true;
      } else {
        opts[segments[i].slice(0, eqIdx)] = segments[i].slice(eqIdx + 1);
      }
    }
    if (pluginName === 'obfs-local' || pluginName === 'simple-obfs') {
      node.plugin = 'obfs';
      node['plugin-opts'] = {
        mode: opts.obfs || 'http',
        ...(opts['obfs-host'] ? { host: opts['obfs-host'] } : {}),
      };
    } else if (pluginName === 'v2ray-plugin') {
      node.plugin = 'v2ray-plugin';
      node['plugin-opts'] = {
        mode: opts.mode || 'websocket',
        tls: Boolean(opts.tls),
        ...(opts.host ? { host: opts.host } : {}),
        ...(opts.path ? { path: opts.path } : {}),
      };
    }
  }

  return node;
}

/**
 * 解析 Trojan 分享链接
 * @param {string} link trojan:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseTrojan(link) {
  const parsed = new URL(link);
  const server = sanitizeHost(parsed.hostname);
  const port = parsePort(parsed.port);
  const password = safeDecode(parsed.username);
  if (!server || !port || !password) {
    throw new Error('Trojan 链接缺少有效的密码、服务器或端口');
  }
  const params = parsed.searchParams;
  const name = safeDecode(parsed.hash.slice(1)).trim() || `Trojan-${server}`;

  const node = {
    name,
    type: 'trojan',
    server,
    port,
    password,
    udp: true,
  };

  const sni = params.get('sni') || params.get('peer');
  if (sni) {
    node.sni = sni;
  }

  if (isTruthyParam(params.get('allowInsecure')) || isTruthyParam(params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }

  const fp = params.get('fp');
  if (fp) {
    node['client-fingerprint'] = fp;
  }

  const alpn = parseAlpnList(params.get('alpn'));
  if (alpn) {
    node.alpn = alpn;
  }

  const network = (params.get('type') || 'tcp').toLowerCase();
  applyTransportOptions(node, network, params);
  return node;
}

/**
 * 解析 Hysteria2 (hysteria2:// / hy2://) 分享链接
 * @param {string} link hysteria2:// 或 hy2:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseHysteria2(link) {
  const normalizedLink = link.replace(/^hy2:\/\//i, 'hysteria2://');
  const parsed = new URL(normalizedLink);
  const server = sanitizeHost(parsed.hostname);
  const port = parsePort(parsed.port) || 443;
  // Hysteria2 允许 auth 为 user:pass 形式，需要完整保留
  let password = safeDecode(parsed.username);
  if (parsed.password) {
    password = `${password}:${safeDecode(parsed.password)}`;
  }
  if (!server || !password) {
    throw new Error('Hysteria2 链接缺少有效的服务器或密码');
  }

  const params = parsed.searchParams;
  const name = safeDecode(parsed.hash.slice(1)).trim() || `HY2-${server}`;

  const node = {
    name,
    type: 'hysteria2',
    server,
    port,
    password,
  };

  const sni = params.get('sni');
  if (sni) {
    node.sni = sni;
  }

  if (isTruthyParam(params.get('insecure')) || isTruthyParam(params.get('allowInsecure'))) {
    node['skip-cert-verify'] = true;
  }

  const obfs = params.get('obfs');
  if (obfs && obfs.toLowerCase() !== 'none') {
    node.obfs = obfs;
    const obfsPassword = params.get('obfs-password');
    if (obfsPassword) {
      node['obfs-password'] = obfsPassword;
    }
  }

  const alpn = parseAlpnList(params.get('alpn'));
  if (alpn) {
    node.alpn = alpn;
  }

  const pinSHA256 = params.get('pinSHA256');
  if (pinSHA256) {
    node.fingerprint = pinSHA256;
  }

  const mport = params.get('mport');
  if (mport) {
    node.ports = mport;
  }

  const up = params.get('up');
  if (up) {
    node.up = up;
  }
  const down = params.get('down');
  if (down) {
    node.down = down;
  }

  return node;
}

/**
 * 解析 TUIC 分享链接
 * @param {string} link tuic:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseTuic(link) {
  const parsed = new URL(link);
  const server = sanitizeHost(parsed.hostname);
  const port = parsePort(parsed.port);
  const uuid = safeDecode(parsed.username);
  const password = safeDecode(parsed.password);
  if (!server || !port || !uuid) {
    throw new Error('TUIC 链接缺少有效的 UUID、服务器或端口');
  }

  const params = parsed.searchParams;
  const name = safeDecode(parsed.hash.slice(1)).trim() || `TUIC-${server}`;

  const node = {
    name,
    type: 'tuic',
    server,
    port,
    uuid,
    password,
  };

  const sni = params.get('sni');
  if (sni) {
    node.sni = sni;
  }

  const alpn = parseAlpnList(params.get('alpn'));
  if (alpn) {
    node.alpn = alpn;
  }

  const congestion = params.get('congestion_control');
  if (congestion) {
    node['congestion-controller'] = congestion;
  }

  const udpRelayMode = params.get('udp_relay_mode');
  if (udpRelayMode) {
    node['udp-relay-mode'] = udpRelayMode;
  }

  if (isTruthyParam(params.get('allow_insecure')) || isTruthyParam(params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }

  if (isTruthyParam(params.get('disable_sni'))) {
    node['disable-sni'] = true;
  }

  if (isTruthyParam(params.get('reduce_rtt'))) {
    node['reduce-rtt'] = true;
  }

  return node;
}

/**
 * 解析 SOCKS5 / HTTP 代理链接作为前置节点
 * @param {string} link socks5:// 或 http:// 链接
 * @returns {object} Clash/Mihomo 节点对象
 */
function parseBasicProxyLink(link) {
  const parsed = new URL(link);
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  const server = sanitizeHost(parsed.hostname);
  const port = parsePort(parsed.port);
  if (!server || !port) {
    throw new Error('代理链接缺少有效的服务器或端口');
  }

  let type = 'socks5';
  if (scheme === 'http' || scheme === 'https') {
    type = 'http';
  }

  const name = safeDecode(parsed.hash.slice(1)).trim() || `${type.toUpperCase()}-${server}`;
  const node = {
    name,
    type,
    server,
    port,
    udp: true,
  };

  if (parsed.username) {
    node.username = safeDecode(parsed.username);
  }
  if (parsed.password) {
    node.password = safeDecode(parsed.password);
  }
  if (scheme === 'https') {
    node.tls = true;
  }
  return node;
}

/**
 * 解析单条分享链接为 Clash/Mihomo 标准节点对象
 * @param {string} rawLink 原始分享链接
 * @returns {object} 节点配置对象
 */
export function parseShareLink(rawLink) {
  const link = String(rawLink ?? '').trim();
  if (!link) {
    throw new Error('分享链接为空');
  }
  const lower = link.toLowerCase();
  if (lower.startsWith('vless://')) {
    return parseVless(link);
  }
  if (lower.startsWith('vmess://')) {
    return parseVmess(link);
  }
  if (lower.startsWith('ss://')) {
    return parseShadowsocks(link);
  }
  if (lower.startsWith('trojan://')) {
    return parseTrojan(link);
  }
  if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) {
    return parseHysteria2(link);
  }
  if (lower.startsWith('tuic://')) {
    return parseTuic(link);
  }
  if (
    lower.startsWith('socks5://')
    || lower.startsWith('socks5h://')
    || lower.startsWith('socks://')
    || lower.startsWith('http://')
    || lower.startsWith('https://')
  ) {
    return parseBasicProxyLink(link);
  }
  throw new Error('不支持的节点分享协议');
}

/**
 * 校验并规范化 Clash YAML 节点对象
 * @param {unknown} rawProxy 原始节点对象
 * @returns {object|null} 合法节点副本或 null
 */
export function normalizeClashProxy(rawProxy) {
  if (!rawProxy || typeof rawProxy !== 'object' || Array.isArray(rawProxy)) {
    return null;
  }
  const type = String(rawProxy.type ?? '').trim().toLowerCase();
  const server = sanitizeHost(rawProxy.server);
  const port = parsePort(rawProxy.port);
  const name = String(rawProxy.name ?? '').trim();
  if (!type || !server || !port || !name) {
    return null;
  }

  // 深拷贝普通 JSON 安全字段，避免共享引用
  const cloned = JSON.parse(JSON.stringify(rawProxy));
  cloned.name = name;
  cloned.type = type;
  cloned.server = server;
  cloned.port = port;
  return cloned;
}

/**
 * 解析前置节点批量输入（同时兼容多条分享链接、Base64 分享列表、Clash YAML 节点片段）
 * @param {string} rawText 用户粘贴的原始文本
 * @returns {{ proxies: Array<object>, errors: Array<{ line: number, message: string }> }}
 */
export function parseUpstreamInput(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { proxies: [], errors: [{ line: 1, message: '输入内容为空' }] };
  }

  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hasShareLinks = lines.some((line) => isShareLink(line));

  // 1. 优先识别显式分享链接列表
  if (hasShareLinks) {
    const proxies = [];
    const errors = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('#')) {
        continue;
      }
      try {
        proxies.push(parseShareLink(line));
      } catch (err) {
        errors.push({
          line: i + 1,
          message: err instanceof Error ? err.message : '链接解析失败',
        });
      }
    }
    return { proxies, errors };
  }

  // 2. 尝试作为 Clash YAML 片段解析（支持单节点对象、节点数组、或包含 proxies 字段的对象）
  try {
    const doc = yaml.load(trimmed);
    if (doc && typeof doc === 'object') {
      let candidates = [];
      if (Array.isArray(doc)) {
        candidates = doc;
      } else if (Array.isArray(doc.proxies)) {
        candidates = doc.proxies;
      } else if (doc.type && doc.server) {
        candidates = [doc];
      }

      if (candidates.length > 0) {
        const proxies = [];
        const errors = [];
        for (let i = 0; i < candidates.length; i += 1) {
          const normalized = normalizeClashProxy(candidates[i]);
          if (normalized) {
            proxies.push(normalized);
          } else {
            errors.push({ line: i + 1, message: 'YAML 节点缺少 name、type、server 或合法 port' });
          }
        }
        return { proxies, errors };
      }
    }
  } catch {
    // 非法 YAML 时继续尝试 Base64 解析
  }

  // 3. 尝试 Base64 解码为分享链接列表
  const decoded = decodeBase64Flexible(trimmed);
  if (decoded) {
    const decodedLines = decoded.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (decodedLines.some((line) => isShareLink(line))) {
      const proxies = [];
      const errors = [];
      for (let i = 0; i < decodedLines.length; i += 1) {
        if (!isShareLink(decodedLines[i])) {
          continue;
        }
        try {
          proxies.push(parseShareLink(decodedLines[i]));
        } catch (err) {
          errors.push({
            line: i + 1,
            message: err instanceof Error ? err.message : 'Base64 节点解析失败',
          });
        }
      }
      return { proxies, errors };
    }
  }

  return {
    proxies: [],
    errors: [{ line: 1, message: '未能识别为支持的分享链接或 Clash YAML 节点格式' }],
  };
}
