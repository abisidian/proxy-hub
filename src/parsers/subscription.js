/**
 * 远程订阅内容解析与关键词过滤模块
 * 兼容 Clash/Mihomo YAML 订阅、Base64 编码节点列表以及纯文本分享链接列表。
 */

import yaml from 'js-yaml';
import {
  decodeBase64Flexible,
  isShareLink,
  normalizeClashProxy,
  parseShareLink,
} from './share-links.js';

const MAX_NETWORK_SETTINGS_DEPTH = 24;
const MAX_NETWORK_SETTINGS_ENTRIES = 4096;
const MAX_NETWORK_SETTINGS_TEXT_BYTES = 128 * 1024;

/**
 * 将用户输入的关键词（字符串或数组）规范化为去重小写关键词数组
 * @param {string|string[]} rawKeywords 原始关键词配置
 * @returns {string[]} 关键词数组
 */
export function normalizeKeywords(rawKeywords) {
  if (Array.isArray(rawKeywords)) {
    return rawKeywords
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
  }
  return String(rawKeywords ?? '')
    .split(/[,，\n|]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 按包含关键词与排除关键词过滤节点列表（大小写不敏感）
 * @param {Array<object>} proxies 节点列表
 * @param {string|string[]} includeKeywords 包含关键词（非空时至少命中一个）
 * @param {string|string[]} excludeKeywords 排除关键词（命中任一即排除）
 * @returns {Array<object>} 过滤后的节点列表
 */
export function filterProxiesByKeywords(proxies, includeKeywords, excludeKeywords) {
  const list = Array.isArray(proxies) ? proxies : [];
  const includes = normalizeKeywords(includeKeywords).map((kw) => kw.toLowerCase());
  const excludes = normalizeKeywords(excludeKeywords).map((kw) => kw.toLowerCase());

  return list.filter((proxy) => {
    const nameLower = String(proxy?.name ?? '').toLowerCase();
    if (includes.length > 0) {
      const matchedInclude = includes.some((kw) => nameLower.includes(kw));
      if (!matchedInclude) {
        return false;
      }
    }
    if (excludes.length > 0) {
      const matchedExclude = excludes.some((kw) => nameLower.includes(kw));
      if (matchedExclude) {
        return false;
      }
    }
    return true;
  });
}

/**
 * 尝试将文本按多行分享链接解析为节点列表
 * @param {string} text 多行文本
 * @returns {Array<object>} 成功解析的节点列表
 */
function parseShareLinkLines(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const proxies = [];
  for (const line of lines) {
    if (!isShareLink(line)) {
      continue;
    }
    try {
      proxies.push(parseShareLink(line));
    } catch {
      // 单条异常节点跳过，避免影响整个机场订阅导入
    }
  }
  return proxies;
}

/** 检查 DNS 和 hosts 在无别名输出时的规模，重复引用的内容按每次展开计入限制。 */
function validateNetworkSettings(settings) {
  const ancestors = new Set();
  let entries = 0;
  let textBytes = 0;

  /** 累计包含键名的 UTF-8 字节数。 */
  function countText(text) {
    textBytes += Buffer.byteLength(text);
    if (textBytes > MAX_NETWORK_SETTINGS_TEXT_BYTES) {
      throw new Error('Stash 网络设置展开后的字符串过大');
    }
  }

  /** 只在当前路径查找循环，允许可安全展开的重复引用。 */
  function visit(value, depth) {
    if (depth > MAX_NETWORK_SETTINGS_DEPTH) throw new Error('Stash 网络设置层级过深');
    entries += 1;
    if (entries > MAX_NETWORK_SETTINGS_ENTRIES) throw new Error('Stash 网络设置展开后的条目过多');
    if (typeof value === 'string') countText(value);
    if (!value || typeof value !== 'object') return;
    if (ancestors.has(value)) throw new Error('Stash 网络设置存在循环引用');
    const array = Array.isArray(value);
    if (!array && Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error('Stash 网络设置包含不支持的 YAML 数据类型');
    }

    ancestors.add(value);
    for (const key of Object.keys(value)) {
      if (!array) countText(key);
      visit(value[key], depth + 1);
    }
    ancestors.delete(value);
  }

  visit(settings, 0);
}

/** 解析 YAML 节点；仅为原生客户端提取并校验 DNS 和 hosts。 */
function parseYamlProfile(text, includeNetworkSettings) {
  let doc;
  let proxies;
  try {
    doc = yaml.load(text);
    if (!Array.isArray(doc?.proxies)) return null;
    proxies = doc.proxies.map(normalizeClashProxy).filter(Boolean);
  } catch {
    return null;
  }
  if (!proxies.length) return null;

  const result = { format: 'clash-yaml', proxies };
  if (includeNetworkSettings) {
    result.networkSettings = {};
    for (const key of ['dns', 'hosts']) {
      const value = doc[key];
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        result.networkSettings[key] = value;
      }
    }
    validateNetworkSettings(result.networkSettings);
  }
  return result;
}

/**
 * 解析远程订阅返回的原始内容（支持 Clash YAML / Base64 节点列表 / 纯文本分享链接）
 * @param {string} rawContent 订阅响应正文
 * @param {boolean} [includeNetworkSettings=false] 是否保留原生客户端的网络配置
 * @returns {{ format: 'clash-yaml'|'base64'|'plain-links', proxies: Array<object>, networkSettings?: object }}
 */
export function parseRemoteSubscriptionContent(rawContent, includeNetworkSettings = false) {
  const text = String(rawContent ?? '').trim();
  if (!text) {
    throw new Error('订阅响应内容为空');
  }

  // 1. 尝试解析为 Clash/Mihomo YAML 订阅
  const profile = parseYamlProfile(text, includeNetworkSettings);
  if (profile) return profile;

  // 2. 尝试解析为纯文本分享链接列表
  const plainProxies = parseShareLinkLines(text);
  if (plainProxies.length > 0) {
    return { format: 'plain-links', proxies: plainProxies };
  }

  // 3. 尝试 Base64 解码后再解析（兼容嵌套 YAML 或分享链接列表）
  const decoded = decodeBase64Flexible(text);
  if (decoded) {
    const base64LinkProxies = parseShareLinkLines(decoded);
    if (base64LinkProxies.length > 0) {
      return { format: 'base64', proxies: base64LinkProxies };
    }
    const decodedProfile = parseYamlProfile(decoded, includeNetworkSettings);
    if (decodedProfile) return decodedProfile;
  }

  throw new Error('未能从订阅内容中解析出有效节点（支持 Clash YAML 与 Base64 节点列表）');
}
