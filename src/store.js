/**
 * 持久化存储模块
 * 将全部敏感配置（订阅 Token、管理员认证哈希、前置节点、远程订阅链接、住宅代理凭据、网站分流规则）
 * 保存在 ~/.config/proxy-hub/data.json（目录权限 0700，文件权限 0600），与代码仓库完全隔离。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeResidentialProtocol,
  parsePort,
  sanitizeHost,
} from './parsers/residential.js';
import {
  ALLOWED_ROUTING_TARGETS,
  BUILTIN_ROUTING_PRESETS,
  createDefaultPresetStates,
  mergeRoutingPresets,
} from './parsers/routing.js';
import { normalizeClashProxy } from './parsers/share-links.js';
import { filterProxiesByKeywords } from './parsers/subscription.js';
import { validateRemoteSubscriptionUrl } from './subscription/fetcher.js';

export const DEFAULT_DATA_PATH = path.join(os.homedir(), '.config', 'proxy-hub', 'data.json');

export const ADMIN_USER_ID = 'admin';
export const DEFAULT_PROFILE_ID = 'default';

const VALID_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,256}$/;
const VALID_RULE_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'IP-CIDR',
  'IP-CIDR6',
  'GEOIP',
]);
const VALID_PRESET_IDS = new Set(BUILTIN_ROUTING_PRESETS.map((item) => item.id));

/**
 * 生成加密安全的随机订阅 Token（32 字符 URL-safe 字符串）
 * @returns {string} 随机 Token
 */
export function generateSubscriptionToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * 生成独立管理员访问密钥（32 字符 URL-safe 字符串，与订阅 Token 完全隔离）
 * @returns {string} 管理密钥
 */
export function generateAdminKey() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * 使用 scrypt + 随机盐对管理密钥进行不可逆哈希
 * @param {string} plainKey 明文管理密钥
 * @returns {{ salt: string, hash: string, sessionSecret: string }}
 */
export function createAdminAuthRecord(plainKey) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(plainKey, salt, 32).toString('hex');
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  return { salt, hash, sessionSecret };
}

const MAX_CONCURRENT_SCRYPT = 4;
let activeScryptCount = 0;

/**
 * 异步常量时间比对明文管理密钥与存储哈希（不阻塞主事件循环，并限制最大并发数）
 * @param {string} candidate 待校验密钥
 * @param {{ salt: string, hash: string }} record 哈希记录
 * @returns {Promise<boolean>}
 */
export function verifyAdminKeyHashAsync(candidate, record) {
  if (typeof candidate !== 'string' || !candidate || !record?.salt || !record?.hash) {
    return Promise.resolve(false);
  }
  if (activeScryptCount >= MAX_CONCURRENT_SCRYPT) {
    const err = new Error('认证请求过于频繁，请稍后再试');
    err.statusCode = 429;
    return Promise.reject(err);
  }
  activeScryptCount += 1;
  return new Promise((resolve, reject) => {
    crypto.scrypt(candidate, record.salt, 32, (err, derived) => {
      activeScryptCount = Math.max(0, activeScryptCount - 1);
      if (err) {
        reject(err);
        return;
      }
      const expected = Buffer.from(record.hash, 'hex');
      if (derived.length !== expected.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(derived, expected));
    });
  });
}

/**
 * 生成带前缀的唯一实体 ID
 * @param {string} prefix ID 前缀（如 res / up / sub / rule）
 * @returns {string} 唯一 ID
 */
export function generateId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/** 创建空的账号共享节点池结构 */
function createEmptyPool() {
  return {
    remoteSubscriptions: [],
    manualUpstreams: [],
    residentialProxies: [],
  };
}

/** 创建默认的配置节点编排选择（默认全量共享账号节点池） */
function createDefaultSelection() {
  return {
    mode: 'all',
    residentialIds: [],
    manualUpstreamIds: [],
    remoteSubscriptionIds: [],
  };
}

/**
 * 规范化配置编排选择对象，并可选按账号池有效 ID 过滤悬空引用
 * @param {unknown} raw 原始选择对象
 * @param {{ residentialProxies: Array<{id:string}>, manualUpstreams: Array<{id:string}>, remoteSubscriptions: Array<{id:string}> }|null} [pool]
 * @returns {{ mode: 'all'|'custom', residentialIds: string[], manualUpstreamIds: string[], remoteSubscriptionIds: string[] }}
 */
function normalizeProfileSelection(raw, pool = null) {
  const mode = raw && typeof raw === 'object' && raw.mode === 'custom' ? 'custom' : 'all';
  const toUniqueIds = (list, validSet) => {
    if (!Array.isArray(list)) {
      return [];
    }
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item.trim() : '';
      if (!id || seen.has(id)) {
        continue;
      }
      if (validSet && !validSet.has(id)) {
        continue;
      }
      seen.add(id);
      out.push(id);
    }
    return out;
  };

  const resSet = pool ? new Set(pool.residentialProxies.map((item) => item.id)) : null;
  const manSet = pool ? new Set(pool.manualUpstreams.map((item) => item.id)) : null;
  const subSet = pool ? new Set(pool.remoteSubscriptions.map((item) => item.id)) : null;

  return {
    mode,
    residentialIds: toUniqueIds(raw?.residentialIds, resSet),
    manualUpstreamIds: toUniqueIds(raw?.manualUpstreamIds, manSet),
    remoteSubscriptionIds: toUniqueIds(raw?.remoteSubscriptionIds, subSet),
  };
}

/**
 * 按 ID 合并节点数组到共享池中（不覆盖已存在的同 ID 节点）
 * @param {Array<{id:string}>} target 目标池数组
 * @param {unknown} incoming 待合并数组
 */
function mergeUniqueById(target, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return;
  }
  const existing = new Set(target.map((item) => item?.id).filter(Boolean));
  for (const item of incoming) {
    if (item && typeof item === 'object' && item.id && !existing.has(item.id)) {
      existing.add(item.id);
      target.push(item);
    }
  }
}

/** 创建独立的配置内容（分流规则、订阅密钥与节点编排选择）。 */
function createProfileConfig(overrides = {}) {
  const now = new Date().toISOString();
  return {
    version: 1,
    token: generateSubscriptionToken(),
    createdAt: now,
    updatedAt: now,
    remoteSubscriptions: [],
    manualUpstreams: [],
    residentialProxies: [],
    routing: overrides.routing
      ? structuredClone(overrides.routing)
      : { presets: createDefaultPresetStates(), customRules: [] },
    selection: normalizeProfileSelection(overrides.selection),
  };
}

/** 初始化管理员认证、默认配置与账号共享池。 */
export function createDefaultState(initialAdminKey) {
  const plainAdminKey = initialAdminKey || generateAdminKey();
  return {
    state: {
      ...createProfileConfig(),
      adminAuth: createAdminAuthRecord(plainAdminKey),
      defaultProfileName: '默认配置',
      defaultProfileDescription: '',
      defaultProfileTag: '',
      defaultProfileSelection: createDefaultSelection(),
      accountPools: {},
      users: [],
      profiles: [],
    },
    generatedAdminKey: initialAdminKey ? null : plainAdminKey,
  };
}

/**
 * 规范化并修补从磁盘加载的状态结构，兼容旧版数据无缝补齐 adminAuth 与预设
 * @param {unknown} raw 原始磁盘状态
 * @returns {{ state: object, generatedAdminKey: string|null, needsPersist: boolean }}
 */
export function normalizeLoadedState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const created = createDefaultState();
    return { state: created.state, generatedAdminKey: created.generatedAdminKey, needsPersist: true };
  }

  let needsPersist = !Array.isArray(raw.users)
    || !Array.isArray(raw.profiles)
    || typeof raw.defaultProfileName !== 'string'
    || typeof raw.defaultProfileDescription !== 'string'
    || typeof raw.defaultProfileTag !== 'string'
    || !raw.defaultProfileSelection
    || !raw.accountPools
    || typeof raw.accountPools !== 'object';
  let generatedAdminKey = null;
  let adminAuth = raw.adminAuth;

  if (!adminAuth || typeof adminAuth.salt !== 'string' || typeof adminAuth.hash !== 'string' || typeof adminAuth.sessionSecret !== 'string') {
    const envKey = String(process.env.PROXY_HUB_ADMIN_KEY ?? '').trim();
    const plainKey = envKey || generateAdminKey();
    adminAuth = createAdminAuthRecord(plainKey);
    generatedAdminKey = envKey ? null : plainKey;
    needsPersist = true;
  }

  const token = typeof raw.token === 'string' && VALID_TOKEN_REGEX.test(raw.token.trim())
    ? raw.token.trim()
    : generateSubscriptionToken();
  if (token !== raw.token) {
    needsPersist = true;
  }

  const mergedPresets = mergeRoutingPresets(raw.routing?.presets).map((item) => ({
    id: item.id,
    enabled: item.enabled,
    target: item.target,
  }));

  const customRules = Array.isArray(raw.routing?.customRules)
    ? raw.routing.customRules.filter((item) => item && typeof item === 'object' && item.pattern)
    : [];

  const adminPool = {
    remoteSubscriptions: Array.isArray(raw.remoteSubscriptions) ? [...raw.remoteSubscriptions] : [],
    manualUpstreams: Array.isArray(raw.manualUpstreams) ? [...raw.manualUpstreams] : [],
    residentialProxies: Array.isArray(raw.residentialProxies) ? [...raw.residentialProxies] : [],
  };
  const adminOriginalIds = {
    remoteSubscriptionIds: adminPool.remoteSubscriptions.map((item) => item?.id).filter(Boolean),
    manualUpstreamIds: adminPool.manualUpstreams.map((item) => item?.id).filter(Boolean),
    residentialIds: adminPool.residentialProxies.map((item) => item?.id).filter(Boolean),
  };

  const accountPools = {};
  if (raw.accountPools && typeof raw.accountPools === 'object' && !Array.isArray(raw.accountPools)) {
    for (const [ownerId, pool] of Object.entries(raw.accountPools)) {
      if (ownerId === ADMIN_USER_ID || !pool || typeof pool !== 'object') {
        continue;
      }
      accountPools[ownerId] = {
        remoteSubscriptions: Array.isArray(pool.remoteSubscriptions) ? [...pool.remoteSubscriptions] : [],
        manualUpstreams: Array.isArray(pool.manualUpstreams) ? [...pool.manualUpstreams] : [],
        residentialProxies: Array.isArray(pool.residentialProxies) ? [...pool.residentialProxies] : [],
      };
    }
  }

  const users = Array.isArray(raw.users) ? raw.users : [];
  for (const user of users) {
    if (user?.id && !accountPools[user.id]) {
      accountPools[user.id] = createEmptyPool();
      needsPersist = true;
    }
  }

  // 迁移旧版 profile 内嵌节点到所属账号共享池，并记录发生过合入的账号以避免旧配置节点串流
  const rawProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
  const validRawProfiles = rawProfiles.filter((entry) => entry && typeof entry === 'object' && entry.id && entry.config);
  const mergedLegacyOwners = new Set();
  const legacyProfileNodeMap = new Map();

  for (const entry of validRawProfiles) {
    const ownerId = entry.ownerId || ADMIN_USER_ID;
    let targetPool = adminPool;
    if (ownerId !== ADMIN_USER_ID) {
      if (!accountPools[ownerId]) {
        accountPools[ownerId] = createEmptyPool();
      }
      targetPool = accountPools[ownerId];
    }

    const legacySubs = Array.isArray(entry.config.remoteSubscriptions) ? entry.config.remoteSubscriptions : [];
    const legacyManuals = Array.isArray(entry.config.manualUpstreams) ? entry.config.manualUpstreams : [];
    const legacyRes = Array.isArray(entry.config.residentialProxies) ? entry.config.residentialProxies : [];
    const hadLegacyNodes = legacySubs.length > 0 || legacyManuals.length > 0 || legacyRes.length > 0;
    legacyProfileNodeMap.set(entry.id, {
      remoteSubscriptionIds: legacySubs.map((item) => item?.id).filter(Boolean),
      manualUpstreamIds: legacyManuals.map((item) => item?.id).filter(Boolean),
      residentialIds: legacyRes.map((item) => item?.id).filter(Boolean),
    });

    if (hadLegacyNodes) {
      mergeUniqueById(targetPool.remoteSubscriptions, legacySubs);
      mergeUniqueById(targetPool.manualUpstreams, legacyManuals);
      mergeUniqueById(targetPool.residentialProxies, legacyRes);
      mergedLegacyOwners.add(ownerId);
      needsPersist = true;
    }
  }

  const normalizedProfiles = validRawProfiles.map((entry) => {
    const ownerId = entry.ownerId || ADMIN_USER_ID;
    const targetPool = ownerId === ADMIN_USER_ID ? adminPool : accountPools[ownerId];
    let selectionInput = entry.config.selection;
    if (!selectionInput && mergedLegacyOwners.has(ownerId)) {
      const legacyIds = legacyProfileNodeMap.get(entry.id);
      selectionInput = {
        mode: 'custom',
        residentialIds: legacyIds?.residentialIds || [],
        manualUpstreamIds: legacyIds?.manualUpstreamIds || [],
        remoteSubscriptionIds: legacyIds?.remoteSubscriptionIds || [],
      };
    }

    const nextConfig = {
      ...entry.config,
      remoteSubscriptions: [],
      manualUpstreams: [],
      residentialProxies: [],
      selection: normalizeProfileSelection(selectionInput, targetPool),
    };

    return {
      id: entry.id,
      ownerId,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '未命名配置',
      description: typeof entry.description === 'string' ? entry.description.trim() : '',
      tag: typeof entry.tag === 'string' ? entry.tag.trim() : '',
      config: nextConfig,
    };
  });

  let defaultSelectionInput = raw.defaultProfileSelection;
  if (!defaultSelectionInput && mergedLegacyOwners.has(ADMIN_USER_ID)) {
    defaultSelectionInput = {
      mode: 'custom',
      residentialIds: adminOriginalIds.residentialIds,
      manualUpstreamIds: adminOriginalIds.manualUpstreamIds,
      remoteSubscriptionIds: adminOriginalIds.remoteSubscriptionIds,
    };
  }

  const now = new Date().toISOString();
  return {
    state: {
      version: 1,
      token,
      adminAuth,
      defaultProfileName: raw.defaultProfileName || '默认配置',
      defaultProfileDescription: typeof raw.defaultProfileDescription === 'string' ? raw.defaultProfileDescription.trim() : '',
      defaultProfileTag: typeof raw.defaultProfileTag === 'string' ? raw.defaultProfileTag.trim() : '',
      defaultProfileSelection: normalizeProfileSelection(defaultSelectionInput, adminPool),
      accountPools,
      users,
      profiles: normalizedProfiles,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
      remoteSubscriptions: adminPool.remoteSubscriptions,
      manualUpstreams: adminPool.manualUpstreams,
      residentialProxies: adminPool.residentialProxies,
      routing: {
        presets: mergedPresets,
        customRules,
      },
    },
    generatedAdminKey,
    needsPersist,
  };
}

/**
 * 严格校验待导入的完整备份 JSON，任何结构、字段或引用异常都会整包拒绝，避免损坏现有配置
 * @param {unknown} payload 待导入备份对象
 * @returns {object} 校验并清洗后的完整备份状态（不含 adminAuth，保留本机既有管理密钥）
 */
export function validateBackupPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('备份文件必须是合法的 JSON 对象');
  }
  if (payload.version !== 1) {
    throw new Error('备份文件缺少或包含不支持的 version（仅支持 version: 1）');
  }
  if (typeof payload.token !== 'string' || !VALID_TOKEN_REGEX.test(payload.token.trim())) {
    throw new Error('备份文件缺少合法的订阅 token（需 16-256 位 URL 安全字符）');
  }
  if (!Array.isArray(payload.remoteSubscriptions)) {
    throw new Error('备份文件缺少 remoteSubscriptions 数组');
  }
  if (!Array.isArray(payload.manualUpstreams)) {
    throw new Error('备份文件缺少 manualUpstreams 数组');
  }
  if (!Array.isArray(payload.residentialProxies)) {
    throw new Error('备份文件缺少 residentialProxies 数组');
  }
  if (!payload.routing || typeof payload.routing !== 'object' || Array.isArray(payload.routing)) {
    throw new Error('备份文件缺少 routing 配置对象');
  }
  if (!Array.isArray(payload.routing.presets) || !Array.isArray(payload.routing.customRules)) {
    throw new Error('备份文件 routing 中必须包含 presets 与 customRules 数组');
  }

  const now = new Date().toISOString();

  // 1. 校验手动前置节点并收集有效 ID 集合
  const manualIds = new Set();
  const manualUpstreams = payload.manualUpstreams.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`manualUpstreams[${idx}] 格式无效`);
    }
    const id = String(item.id ?? '').trim();
    const name = String(item.name ?? '').trim();
    if (!id || manualIds.has(id)) {
      throw new Error(`manualUpstreams[${idx}] 缺少唯一 id`);
    }
    if (!name) {
      throw new Error(`manualUpstreams[${idx}] 缺少节点名称`);
    }
    const normalizedConfig = normalizeClashProxy({ ...(item.config || {}), name });
    if (!normalizedConfig) {
      throw new Error(`manualUpstreams[${idx}] 节点配置 config 无效`);
    }
    manualIds.add(id);
    return {
      id,
      name,
      remark: String(item.remark ?? '').trim(),
      enabled: item.enabled !== false,
      config: normalizedConfig,
      lastTest: item.lastTest && typeof item.lastTest === 'object' ? item.lastTest : undefined,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    };
  });

  // 2. 校验远程订阅源
  const subIds = new Set();
  const remoteSubscriptions = payload.remoteSubscriptions.map((sub, idx) => {
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
      throw new Error(`remoteSubscriptions[${idx}] 格式无效`);
    }
    const id = String(sub.id ?? '').trim();
    const name = String(sub.name ?? '').trim();
    if (!id || subIds.has(id)) {
      throw new Error(`remoteSubscriptions[${idx}] 缺少唯一 id`);
    }
    if (!name) {
      throw new Error(`remoteSubscriptions[${idx}] 缺少订阅名称`);
    }
    const validUrl = validateRemoteSubscriptionUrl(sub.url);
    if (sub.cachedNodes !== undefined && !Array.isArray(sub.cachedNodes)) {
      throw new Error(`remoteSubscriptions[${idx}].cachedNodes 必须是数组`);
    }
    const cachedNodes = (sub.cachedNodes || []).map((node, nIdx) => {
      const normalized = normalizeClashProxy(node);
      if (!normalized) {
        throw new Error(`remoteSubscriptions[${idx}].cachedNodes[${nIdx}] 节点配置无效`);
      }
      return normalized;
    });
    subIds.add(id);
    const interval = Number(sub.refreshIntervalMinutes ?? 360);
    if (!Number.isFinite(interval) || interval < 0 || interval > 10080) {
      throw new Error(`remoteSubscriptions[${idx}] 自动更新间隔无效`);
    }
    return {
      id,
      name,
      url: validUrl,
      includeKeywords: String(sub.includeKeywords ?? '').trim(),
      excludeKeywords: String(sub.excludeKeywords ?? '').trim(),
      refreshIntervalMinutes: Math.round(interval),
      enabled: sub.enabled !== false,
      cachedNodes,
      nodeTests: sub.nodeTests && typeof sub.nodeTests === 'object' && !Array.isArray(sub.nodeTests)
        ? sub.nodeTests
        : {},
      lastFetchedAt: typeof sub.lastFetchedAt === 'string' ? sub.lastFetchedAt : null,
      lastFormat: typeof sub.lastFormat === 'string' ? sub.lastFormat : null,
      lastStatus: typeof sub.lastStatus === 'string' ? sub.lastStatus : 'idle',
      lastError: String(sub.lastError ?? ''),
      createdAt: typeof sub.createdAt === 'string' ? sub.createdAt : now,
      updatedAt: typeof sub.updatedAt === 'string' ? sub.updatedAt : now,
    };
  });

  // 3. 校验住宅代理与链式引用完整性
  const resIds = new Set();
  const residentialProxies = payload.residentialProxies.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`residentialProxies[${idx}] 格式无效`);
    }
    const id = String(item.id ?? '').trim();
    const name = String(item.name ?? '').trim();
    const server = sanitizeHost(item.server);
    const port = parsePort(item.port);
    if (!id || resIds.has(id)) {
      throw new Error(`residentialProxies[${idx}] 缺少唯一 id`);
    }
    if (!name || !server || !port) {
      throw new Error(`residentialProxies[${idx}] 缺少合法名称、服务器或端口`);
    }
    const rawProto = String(item.protocol ?? 'socks5').trim().toLowerCase();
    if (rawProto !== 'socks5' && rawProto !== 'http' && rawProto !== 'https') {
      throw new Error(`residentialProxies[${idx}] 不支持的协议类型`);
    }
    const protocol = normalizeResidentialProtocol(rawProto);
    const tls = protocol === 'http' && (item.tls === true || rawProto === 'https');
    const dialerMode = item.dialerMode || 'group';
    if (!['group', 'node', 'direct'].includes(dialerMode)) {
      throw new Error(`residentialProxies[${idx}] 不支持的 dialerMode`);
    }
    const dialerTargetId = dialerMode === 'node' ? String(item.dialerTargetId ?? '').trim() : '';
    if (dialerMode === 'node' && !manualIds.has(dialerTargetId)) {
      throw new Error(`residentialProxies[${idx}] 绑定的固定前置节点 ${dialerTargetId || '(空)'} 不存在`);
    }
    resIds.add(id);
    return {
      id,
      name,
      protocol,
      tls,
      server,
      port,
      username: String(item.username ?? ''),
      password: String(item.password ?? ''),
      udp: item.udp !== false,
      remark: String(item.remark ?? '').trim(),
      dialerMode,
      dialerTargetId,
      enabled: item.enabled !== false,
      lastTest: item.lastTest && typeof item.lastTest === 'object' ? item.lastTest : undefined,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    };
  });

  // 4. 校验网站分流预设与自定义规则
  const seenPresetIds = new Set();
  for (let i = 0; i < payload.routing.presets.length; i += 1) {
    const preset = payload.routing.presets[i];
    if (!preset || typeof preset !== 'object' || !VALID_PRESET_IDS.has(preset.id)) {
      throw new Error(`routing.presets[${i}] 包含未知预设 ID`);
    }
    if (seenPresetIds.has(preset.id)) {
      throw new Error(`routing.presets[${i}] 存在重复预设 ID`);
    }
    if (typeof preset.enabled !== 'boolean') {
      throw new Error(`routing.presets[${i}].enabled 必须是布尔值`);
    }
    if (!ALLOWED_ROUTING_TARGETS.includes(preset.target)) {
      throw new Error(`routing.presets[${i}].target 无效`);
    }
    seenPresetIds.add(preset.id);
  }
  const normalizedPresets = mergeRoutingPresets(payload.routing.presets).map((item) => ({
    id: item.id,
    enabled: item.enabled,
    target: item.target,
  }));

  const ruleIds = new Set();
  const customRules = payload.routing.customRules.map((rule, idx) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new Error(`routing.customRules[${idx}] 格式无效`);
    }
    const id = String(rule.id ?? '').trim();
    const ruleType = String(rule.ruleType ?? '').trim().toUpperCase();
    const pattern = String(rule.pattern ?? '').trim();
    if (!id || ruleIds.has(id)) {
      throw new Error(`routing.customRules[${idx}] 缺少唯一 id`);
    }
    if (!VALID_RULE_TYPES.has(ruleType) || !pattern || /\s/.test(pattern)) {
      throw new Error(`routing.customRules[${idx}] 规则类型或匹配内容无效`);
    }
    if (!ALLOWED_ROUTING_TARGETS.includes(rule.target)) {
      throw new Error(`routing.customRules[${idx}] 出口目标无效`);
    }
    ruleIds.add(id);
    return {
      id,
      input: String(rule.input ?? pattern).trim(),
      ruleType,
      pattern,
      noResolve: Boolean(rule.noResolve),
      target: rule.target,
      remark: String(rule.remark ?? '').trim(),
      enabled: rule.enabled !== false,
      createdAt: typeof rule.createdAt === 'string' ? rule.createdAt : now,
      updatedAt: typeof rule.updatedAt === 'string' ? rule.updatedAt : now,
    };
  });

  return {
    version: 1,
    token: payload.token.trim(),
    remoteSubscriptions,
    manualUpstreams,
    residentialProxies,
    routing: {
      presets: normalizedPresets,
      customRules,
    },
  };
}

/** 构造可转为 HTTP 响应的配置错误。 */
function storeError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

/** 校验配置名称，供创建和重命名共用。 */
function normalizeProfileName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 60) throw storeError('配置名称需为 1 至 60 个字符', 400);
  return name;
}

/** 规范化配置备注（最多 120 字符） */
function normalizeProfileDescription(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > 120) throw storeError('配置备注不能超过 120 个字符', 400);
  return text;
}

/** 规范化配置场景标签（最多 24 字符） */
function normalizeProfileTag(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > 24) throw storeError('场景标签不能超过 24 个字符', 400);
  return text;
}

/**
 * 读取指定账号的共享节点池引用
 * @param {object} rootState 根存储对象
 * @param {string} ownerId 账号 ID
 * @returns {{ remoteSubscriptions: Array, manualUpstreams: Array, residentialProxies: Array }}
 */
function getOwnerPool(rootState, ownerId) {
  if (ownerId === ADMIN_USER_ID) {
    return {
      remoteSubscriptions: rootState.remoteSubscriptions,
      manualUpstreams: rootState.manualUpstreams,
      residentialProxies: rootState.residentialProxies,
    };
  }
  if (!rootState.accountPools) {
    rootState.accountPools = {};
  }
  if (!rootState.accountPools[ownerId]) {
    rootState.accountPools[ownerId] = createEmptyPool();
  }
  return rootState.accountPools[ownerId];
}

/**
 * 根据配置的 selection 规则从共享节点池解析出实际生效的节点子集
 * @param {object} fullConfig 包含完整共享池与 selection 的配置视图
 * @returns {object} 仅包含该配置实际生效节点的配置副本
 */
export function resolveEffectiveProfileConfig(fullConfig) {
  const selection = normalizeProfileSelection(fullConfig.selection);
  if (selection.mode !== 'custom') {
    return fullConfig;
  }

  const resSet = new Set(selection.residentialIds);
  const manSet = new Set(selection.manualUpstreamIds);
  const subSet = new Set(selection.remoteSubscriptionIds);

  const manualUpstreams = (fullConfig.manualUpstreams || []).filter((item) => manSet.has(item.id));
  const activeManualIds = new Set(manualUpstreams.map((item) => item.id));
  const remoteSubscriptions = (fullConfig.remoteSubscriptions || []).filter((item) => subSet.has(item.id));
  const residentialProxies = (fullConfig.residentialProxies || [])
    .filter((item) => resSet.has(item.id))
    .map((item) => {
      if (item.dialerMode === 'node' && item.dialerTargetId && !activeManualIds.has(item.dialerTargetId)) {
        return { ...item, dialerMode: 'group', dialerTargetId: '' };
      }
      return item;
    });

  return {
    ...fullConfig,
    manualUpstreams,
    remoteSubscriptions,
    residentialProxies,
  };
}

/** 单套配置的操作视图，所有写入共享根存储的串行队列。 */
class ProfileStore {
  /** 固定配置标识，供 HTTP 请求和后台任务共享同一个配置视图。 */
  constructor(root, id, ownerId) {
    this.root = root;
    this.profileId = id;
    this.ownerId = ownerId;
  }

  /** 读取视图绑定的完整配置（含账号级共享节点池与本配置编排选择），已删除时返回空值。 */
  readConfig() {
    return this.root.readProfileConfig(this.profileId);
  }

  /** 读取配置副本（含共享池全量节点），拒绝使用已经删除的配置。 */
  getState() {
    const config = this.readConfig();
    if (!config) throw storeError('未找到此配置', 404);
    return structuredClone(config);
  }

  /** 读取当前配置按 selection 过滤后的实际生效配置（供订阅分发、YAML 预览与备份导出使用）。 */
  getEffectiveState() {
    return resolveEffectiveProfileConfig(this.getState());
  }

  /** 只更新当前配置与所属账号共享池，异步任务无法写入已删除的配置。 */
  update(mutator) {
    return this.root.updateProfileConfig(this.profileId, mutator);
  }

  /**
   * 导出备份（按当前配置实际生效节点导出），管理密钥哈希和 KiwiVM 凭据留在本机。
   * @returns {object}
   */
  exportBackup() {
    const snapshot = this.getEffectiveState();
    delete snapshot.selection;
    delete snapshot.profileMeta;
    for (const node of snapshot.manualUpstreams) delete node.kiwiVm;
    return snapshot;
  }

  /**
   * 使用常量时间比较校验订阅 Token，防止时序侧信道攻击
   * @param {string} candidate 待校验 Token
   * @returns {boolean} 是否合法
   */
  verifyToken(candidate) {
    if (typeof candidate !== 'string' || !VALID_TOKEN_REGEX.test(candidate)) {
      return false;
    }
    const config = this.readConfig();
    if (!config) return false;
    const expectedBuf = Buffer.from(config.token, 'utf8');
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (expectedBuf.length !== candidateBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, candidateBuf);
  }

  /**
   * 重置订阅 Token
   * @returns {Promise<string>} 新生成的 Token
   */
  async resetToken() {
    const { result } = await this.update((draft) => {
      draft.token = generateSubscriptionToken();
      return draft.token;
    });
    return String(result);
  }

  /**
   * 导入节点和规则，沿用备份格式并保留目标配置的订阅密钥。
   * 单配置账号全量替换节点池；多配置账号对冲突 ID 重新生成 ID 并冻结同账号其他 all 模式配置，避免覆写或污染其他配置。
   * @param {unknown} backupPayload 备份 JSON 对象
   * @returns {Promise<object>} 导入后的状态副本
   */
  async importBackup(backupPayload) {
    const validated = validateBackupPayload(backupPayload);
    return this.root._updateRoot((draft) => {
      const isDefault = this.profileId === DEFAULT_PROFILE_ID;
      const profileEntry = isDefault ? null : draft.profiles.find((entry) => entry.id === this.profileId);
      if (!isDefault && !profileEntry) {
        throw storeError('未找到此配置', 404);
      }

      const ownerId = this.ownerId;
      const pool = getOwnerPool(draft, ownerId);
      const ownerProfiles = draft.profiles.filter((entry) => entry.ownerId === ownerId);
      const totalOwnerProfiles = ownerProfiles.length + (ownerId === ADMIN_USER_ID ? 1 : 0);
      const currentSelection = normalizeProfileSelection(
        isDefault ? draft.defaultProfileSelection : profileEntry.config.selection,
        pool,
      );

      const currentManualMap = new Map(pool.manualUpstreams.map((item) => [item.id, item]));
      const now = new Date().toISOString();

      if (totalOwnerProfiles <= 1 && currentSelection.mode !== 'custom') {
        const restoredManuals = validated.manualUpstreams.map((item) => {
          const current = currentManualMap.get(item.id);
          if (current?.kiwiVm && current.config?.type === item.config.type
              && current.config?.server === item.config.server && current.config?.port === item.config.port) {
            return { ...item, kiwiVm: current.kiwiVm };
          }
          return item;
        });

        const nextPool = {
          remoteSubscriptions: validated.remoteSubscriptions,
          manualUpstreams: restoredManuals,
          residentialProxies: validated.residentialProxies,
        };
        if (ownerId === ADMIN_USER_ID) {
          draft.remoteSubscriptions = nextPool.remoteSubscriptions;
          draft.manualUpstreams = nextPool.manualUpstreams;
          draft.residentialProxies = nextPool.residentialProxies;
          draft.version = validated.version;
          draft.routing = validated.routing;
          draft.updatedAt = now;
        } else {
          draft.accountPools[ownerId] = nextPool;
          profileEntry.config.version = validated.version;
          profileEntry.config.routing = validated.routing;
          profileEntry.config.updatedAt = now;
        }
      } else {
        // 先将同账号下其他仍处于 all 模式的配置冻结为导入前的节点集合，防止新节点污染其他配置
        const beforeSnapshotSelection = {
          mode: 'custom',
          residentialIds: pool.residentialProxies.map((item) => item.id),
          manualUpstreamIds: pool.manualUpstreams.map((item) => item.id),
          remoteSubscriptionIds: pool.remoteSubscriptions.map((item) => item.id),
        };
        if (ownerId === ADMIN_USER_ID && !isDefault) {
          const defSel = normalizeProfileSelection(draft.defaultProfileSelection, pool);
          if (defSel.mode === 'all') {
            draft.defaultProfileSelection = structuredClone(beforeSnapshotSelection);
          }
        }
        for (const entry of ownerProfiles) {
          if (entry.id === this.profileId) {
            continue;
          }
          const entrySel = normalizeProfileSelection(entry.config.selection, pool);
          if (entrySel.mode === 'all') {
            entry.config.selection = structuredClone(beforeSnapshotSelection);
          }
        }

        // 对与池内已有节点冲突的 ID 重新分配新 ID，避免静默覆写其他配置正在使用的节点
        const existingSubIds = new Set(pool.remoteSubscriptions.map((item) => item.id));
        const existingManualIds = new Set(pool.manualUpstreams.map((item) => item.id));
        const existingResIds = new Set(pool.residentialProxies.map((item) => item.id));

        const manualIdRemap = new Map();
        const importedManuals = validated.manualUpstreams.map((item) => {
          let nextId = item.id;
          if (existingManualIds.has(nextId)) {
            nextId = generateId('up');
          }
          existingManualIds.add(nextId);
          manualIdRemap.set(item.id, nextId);
          return { ...item, id: nextId };
        });

        const importedSubs = validated.remoteSubscriptions.map((item) => {
          let nextId = item.id;
          if (existingSubIds.has(nextId)) {
            nextId = generateId('sub');
          }
          existingSubIds.add(nextId);
          return { ...item, id: nextId };
        });

        const importedRes = validated.residentialProxies.map((item) => {
          let nextId = item.id;
          if (existingResIds.has(nextId)) {
            nextId = generateId('res');
          }
          existingResIds.add(nextId);
          const nextTargetId = item.dialerMode === 'node' && item.dialerTargetId
            ? (manualIdRemap.get(item.dialerTargetId) || item.dialerTargetId)
            : item.dialerTargetId;
          return { ...item, id: nextId, dialerTargetId: nextTargetId };
        });

        pool.remoteSubscriptions.push(...importedSubs);
        pool.manualUpstreams.push(...importedManuals);
        pool.residentialProxies.push(...importedRes);

        const nextSelection = {
          mode: 'custom',
          residentialIds: importedRes.map((item) => item.id),
          manualUpstreamIds: importedManuals.map((item) => item.id),
          remoteSubscriptionIds: importedSubs.map((item) => item.id),
        };

        if (isDefault) {
          draft.version = validated.version;
          draft.routing = validated.routing;
          draft.defaultProfileSelection = nextSelection;
          draft.updatedAt = now;
        } else {
          profileEntry.config.version = validated.version;
          profileEntry.config.routing = validated.routing;
          profileEntry.config.selection = nextSelection;
          profileEntry.config.updatedAt = now;
        }
      }

      const refreshed = isDefault
        ? {
          version: draft.version,
          token: draft.token,
          createdAt: draft.createdAt,
          updatedAt: draft.updatedAt,
          remoteSubscriptions: draft.remoteSubscriptions,
          manualUpstreams: draft.manualUpstreams,
          residentialProxies: draft.residentialProxies,
          routing: draft.routing,
          selection: normalizeProfileSelection(draft.defaultProfileSelection, getOwnerPool(draft, ADMIN_USER_ID)),
        }
        : {
          version: profileEntry.config.version,
          token: profileEntry.config.token,
          createdAt: profileEntry.config.createdAt,
          updatedAt: profileEntry.config.updatedAt,
          remoteSubscriptions: draft.accountPools[ownerId].remoteSubscriptions,
          manualUpstreams: draft.accountPools[ownerId].manualUpstreams,
          residentialProxies: draft.accountPools[ownerId].residentialProxies,
          routing: profileEntry.config.routing,
          selection: normalizeProfileSelection(profileEntry.config.selection, draft.accountPools[ownerId]),
        };
      return structuredClone(refreshed);
    });
  }

}

/**
 * 文件持久化存储管理器，内置串行写队列、原子写入与独立管理密钥保护
 */
export class ConfigStore extends ProfileStore {
  /**
   * @param {string} [dataPath] 自定义存储文件路径，默认使用 ~/.config/proxy-hub/data.json
   * @param {{ adminKey?: string }} [options] 可选配置（如测试或环境变量指定管理密钥）
   */
  constructor(dataPath, options = {}) {
    super(null, DEFAULT_PROFILE_ID, ADMIN_USER_ID);
    this.root = this;
    this.dataPath = dataPath || process.env.PROXY_HUB_DATA_PATH || DEFAULT_DATA_PATH;
    this.adminKeyFilePath = path.join(path.dirname(this.dataPath), 'admin-key.txt');
    this.explicitAdminKey = String(options.adminKey ?? process.env.PROXY_HUB_ADMIN_KEY ?? '').trim();
    this.state = null;
    this._writeQueue = Promise.resolve();
    this._profileViews = new Map();
  }

  /**
   * 将首次自动生成的管理密钥以 0600 权限写入同目录 admin-key.txt，方便本机主人随时查看
   * @param {string} plainAdminKey 明文管理密钥
   */
  async _writeAdminKeyFile(plainAdminKey) {
    const dir = path.dirname(this.adminKeyFilePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.adminKeyFilePath, `${plainAdminKey}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(this.adminKeyFilePath, 0o600);
  }

  /**
   * 初始化存储：不存在时自动创建目录与初始文件并强制设置安全权限
   * @returns {Promise<object>} 加载后的状态副本
   */
  async init() {
    const dir = path.dirname(this.dataPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700).catch(() => {});

    try {
      const content = await fs.readFile(this.dataPath, 'utf8');
      const parsed = JSON.parse(content);
      const loaded = normalizeLoadedState(parsed);
      this.state = loaded.state;
      // 用上次的部署密钥哈希识别配置变更。环境值相同则保留网页设置的密码。
      const adminAuth = this.state.adminAuth;
      if (this.explicitAdminKey
        && !(await verifyAdminKeyHashAsync(this.explicitAdminKey, adminAuth.deploymentKey ?? adminAuth))) {
        this.state.adminAuth = createAdminAuthRecord(this.explicitAdminKey);
        loaded.needsPersist = true;
      }
      if (loaded.generatedAdminKey) {
        await this._writeAdminKeyFile(loaded.generatedAdminKey);
      }
      if (loaded.needsPersist) {
        await this._writeStateAtomic(this.state);
      } else {
        await fs.chmod(this.dataPath, 0o600).catch(() => {});
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const created = createDefaultState(this.explicitAdminKey || undefined);
        this.state = created.state;
        await this._writeStateAtomic(this.state);
        if (created.generatedAdminKey) {
          await this._writeAdminKeyFile(created.generatedAdminKey);
        }
      } else {
        throw err;
      }
    }

    return this.getState();
  }

  /**
   * 原子写入 JSON 数据到磁盘（写临时文件 -> 0600 权限 -> 原子 rename）
   * @param {object} nextState 待写入状态
   */
  async _writeStateAtomic(nextState) {
    const dir = path.dirname(this.dataPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.dataPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const serialized = `${JSON.stringify(nextState, null, 2)}\n`;
    await fs.writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, this.dataPath);
    await fs.chmod(this.dataPath, 0o600);
  }

  /** 在共享写队列中提交完整数据，失败时允许后续写入继续。 */
  _updateRoot(mutator) {
    const task = this._writeQueue.then(async () => {
      if (!this.state) await this.init();
      const draft = structuredClone(this.state);
      const result = await mutator(draft);
      await this._writeStateAtomic(draft);
      this.state = draft;
      return result;
    });
    this._writeQueue = task.catch(() => {});
    return task;
  }

  /** 读取指定配置（组合所属账号共享节点池 + 该配置独立规则/密钥/编排选择）。 */
  readProfileConfig(id) {
    if (!this.state) return null;
    if (id === DEFAULT_PROFILE_ID) {
      const pool = getOwnerPool(this.state, ADMIN_USER_ID);
      return {
        version: this.state.version,
        token: this.state.token,
        createdAt: this.state.createdAt,
        updatedAt: this.state.updatedAt,
        remoteSubscriptions: pool.remoteSubscriptions,
        manualUpstreams: pool.manualUpstreams,
        residentialProxies: pool.residentialProxies,
        routing: this.state.routing,
        selection: normalizeProfileSelection(this.state.defaultProfileSelection, pool),
        profileMeta: {
          name: this.state.defaultProfileName || '默认配置',
          description: this.state.defaultProfileDescription || '',
          tag: this.state.defaultProfileTag || '',
        },
      };
    }

    const entry = this.state.profiles.find((item) => item.id === id);
    if (!entry) return null;
    const pool = getOwnerPool(this.state, entry.ownerId);
    return {
      version: entry.config.version ?? 1,
      token: entry.config.token,
      createdAt: entry.config.createdAt,
      updatedAt: entry.config.updatedAt,
      remoteSubscriptions: pool.remoteSubscriptions,
      manualUpstreams: pool.manualUpstreams,
      residentialProxies: pool.residentialProxies,
      routing: entry.config.routing,
      selection: normalizeProfileSelection(entry.config.selection, pool),
      profileMeta: {
        name: entry.name,
        description: entry.description || '',
        tag: entry.tag || '',
      },
    };
  }

  /** 在写队列内更新目标配置与账号共享池，同步维护同账号所有配置的 selection 一致性。 */
  updateProfileConfig(id, mutator) {
    return this._updateRoot(async (draft) => {
      const isDefault = id === DEFAULT_PROFILE_ID;
      const profileEntry = isDefault ? null : draft.profiles.find((entry) => entry.id === id);
      if (!isDefault && !profileEntry) {
        throw storeError('未找到此配置', 404);
      }

      const ownerId = isDefault ? ADMIN_USER_ID : profileEntry.ownerId;
      const pool = getOwnerPool(draft, ownerId);

      const beforeResIds = new Set(pool.residentialProxies.map((item) => item.id));
      const beforeManIds = new Set(pool.manualUpstreams.map((item) => item.id));
      const beforeSubIds = new Set(pool.remoteSubscriptions.map((item) => item.id));

      const rawSelection = isDefault ? draft.defaultProfileSelection : profileEntry.config.selection;
      const workingConfig = {
        version: isDefault ? draft.version : (profileEntry.config.version ?? 1),
        token: isDefault ? draft.token : profileEntry.config.token,
        createdAt: isDefault ? draft.createdAt : profileEntry.config.createdAt,
        updatedAt: isDefault ? draft.updatedAt : profileEntry.config.updatedAt,
        remoteSubscriptions: pool.remoteSubscriptions,
        manualUpstreams: pool.manualUpstreams,
        residentialProxies: pool.residentialProxies,
        routing: isDefault ? draft.routing : profileEntry.config.routing,
        selection: normalizeProfileSelection(rawSelection, pool),
      };

      const result = await mutator(workingConfig);
      const now = new Date().toISOString();
      workingConfig.updatedAt = now;

      // 回写账号共享节点池
      const nextPool = {
        remoteSubscriptions: workingConfig.remoteSubscriptions,
        manualUpstreams: workingConfig.manualUpstreams,
        residentialProxies: workingConfig.residentialProxies,
      };
      if (ownerId === ADMIN_USER_ID) {
        draft.remoteSubscriptions = nextPool.remoteSubscriptions;
        draft.manualUpstreams = nextPool.manualUpstreams;
        draft.residentialProxies = nextPool.residentialProxies;
      } else {
        draft.accountPools[ownerId] = nextPool;
      }

      // 若当前配置为自定义编排模式，将在本配置中新建的节点自动加入本配置 selection
      const nextSelection = normalizeProfileSelection(workingConfig.selection, nextPool);
      if (nextSelection.mode === 'custom') {
        for (const item of nextPool.residentialProxies) {
          if (!beforeResIds.has(item.id) && !nextSelection.residentialIds.includes(item.id)) {
            nextSelection.residentialIds.push(item.id);
          }
        }
        for (const item of nextPool.manualUpstreams) {
          if (!beforeManIds.has(item.id) && !nextSelection.manualUpstreamIds.includes(item.id)) {
            nextSelection.manualUpstreamIds.push(item.id);
          }
        }
        for (const item of nextPool.remoteSubscriptions) {
          if (!beforeSubIds.has(item.id) && !nextSelection.remoteSubscriptionIds.includes(item.id)) {
            nextSelection.remoteSubscriptionIds.push(item.id);
          }
        }
      }

      // 回写当前配置的独立字段
      if (isDefault) {
        draft.version = workingConfig.version;
        draft.token = workingConfig.token;
        draft.updatedAt = now;
        draft.routing = workingConfig.routing;
        draft.defaultProfileSelection = nextSelection;
      } else {
        profileEntry.config.version = workingConfig.version;
        profileEntry.config.token = workingConfig.token;
        profileEntry.config.updatedAt = now;
        profileEntry.config.routing = workingConfig.routing;
        profileEntry.config.selection = nextSelection;
      }

      // 清理同账号所有配置中因删除节点产生的失效引用
      if (ownerId === ADMIN_USER_ID) {
        draft.defaultProfileSelection = normalizeProfileSelection(draft.defaultProfileSelection, nextPool);
      }
      for (const entry of draft.profiles) {
        if (entry.ownerId === ownerId) {
          entry.config.selection = normalizeProfileSelection(entry.config.selection, nextPool);
        }
      }

      const latestState = {
        ...workingConfig,
        selection: nextSelection,
        profileMeta: isDefault
          ? {
            name: draft.defaultProfileName || '默认配置',
            description: draft.defaultProfileDescription || '',
            tag: draft.defaultProfileTag || '',
          }
          : {
            name: profileEntry.name,
            description: profileEntry.description || '',
            tag: profileEntry.tag || '',
          },
      };
      return { state: structuredClone(latestState), result };
    });
  }

  /** 计算单套配置实际生效的节点与规则摘要数量 */
  _summarizeProfile(id) {
    const full = this.readProfileConfig(id);
    if (!full) {
      return { residentialTotal: 0, upstreamTotal: 0, rulesTotal: 0 };
    }
    const effective = resolveEffectiveProfileConfig(full);
    const residentialTotal = effective.residentialProxies.filter((item) => item.enabled !== false).length;
    const manualEnabled = effective.manualUpstreams.filter((item) => item.enabled !== false).length;
    const remoteMatched = effective.remoteSubscriptions
      .filter((sub) => sub.enabled !== false)
      .reduce((acc, sub) => {
        const rawNodes = Array.isArray(sub.cachedNodes) ? sub.cachedNodes : [];
        return acc + filterProxiesByKeywords(rawNodes, sub.includeKeywords, sub.excludeKeywords).length;
      }, 0);
    const presetsEnabled = mergeRoutingPresets(effective.routing?.presets).filter((item) => item.enabled).length;
    const customEnabled = (effective.routing?.customRules || []).filter((item) => item.enabled !== false).length;
    return {
      residentialTotal,
      upstreamTotal: manualEnabled + remoteMatched,
      rulesTotal: presetsEnabled + customEnabled,
    };
  }

  /** 返回账号可访问的配置列表（含元数据、编排模式、独立密钥与摘要统计）。 */
  listProfiles(ownerId) {
    const profiles = this.state.profiles
      .filter((entry) => entry.ownerId === ownerId)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: entry.description || '',
        tag: entry.tag || '',
        token: entry.config.token,
        selection: normalizeProfileSelection(entry.config.selection, getOwnerPool(this.state, ownerId)),
        updatedAt: entry.config.updatedAt || entry.config.createdAt || null,
        summary: this._summarizeProfile(entry.id),
      }));

    if (ownerId === ADMIN_USER_ID) {
      profiles.unshift({
        id: DEFAULT_PROFILE_ID,
        name: this.state.defaultProfileName || '默认配置',
        description: this.state.defaultProfileDescription || '',
        tag: this.state.defaultProfileTag || '',
        token: this.state.token,
        selection: normalizeProfileSelection(this.state.defaultProfileSelection, getOwnerPool(this.state, ADMIN_USER_ID)),
        updatedAt: this.state.updatedAt || this.state.createdAt || null,
        summary: this._summarizeProfile(DEFAULT_PROFILE_ID),
      });
    }
    return profiles;
  }

  /** 返回有效配置的稳定视图，供订阅拉取和各后台任务复用。 */
  getProfileStore(id) {
    if (id === DEFAULT_PROFILE_ID) return this;
    const profile = this.state.profiles.find((entry) => entry.id === id);
    if (!profile) return null;
    if (!this._profileViews.has(id)) this._profileViews.set(id, new ProfileStore(this, id, profile.ownerId));
    return this._profileViews.get(id);
  }

  /** 枚举当前有效的配置视图。 */
  profileStores() {
    return [this, ...this.state.profiles.map(({ id }) => this.getProfileStore(id))];
  }

  /** 按账号去重枚举共享资产池代表视图（供远程订阅定时刷新与 KiwiVM 流量轮询使用）。 */
  poolStores() {
    const stores = [this];
    const seenOwners = new Set([ADMIN_USER_ID]);
    for (const entry of this.state.profiles) {
      if (seenOwners.has(entry.ownerId)) {
        continue;
      }
      seenOwners.add(entry.ownerId);
      const view = this.getProfileStore(entry.id);
      if (view) {
        stores.push(view);
      }
    }
    return stores;
  }

  /**
   * 创建或克隆属于当前账号的配置（始终生成独立订阅密钥）
   * @param {string} ownerId 账号 ID
   * @param {string|{ name: string, description?: string, tag?: string, sourceProfileId?: string, copyRouting?: boolean, copySelection?: boolean }} input
   */
  createProfile(ownerId, input) {
    const options = typeof input === 'string' ? { name: input } : (input || {});
    const name = normalizeProfileName(options.name);
    const description = normalizeProfileDescription(options.description);
    const tag = normalizeProfileTag(options.tag);
    const sourceProfileId = typeof options.sourceProfileId === 'string' ? options.sourceProfileId.trim() : '';
    const copyRouting = options.copyRouting !== false;
    const copySelection = options.copySelection !== false;

    return this._updateRoot((draft) => {
      const pool = getOwnerPool(draft, ownerId);
      let routing;
      let selection;

      if (sourceProfileId) {
        let sourceConfig = null;
        if (sourceProfileId === DEFAULT_PROFILE_ID && ownerId === ADMIN_USER_ID) {
          sourceConfig = {
            routing: draft.routing,
            selection: draft.defaultProfileSelection,
          };
        } else {
          const found = draft.profiles.find((entry) => entry.id === sourceProfileId && entry.ownerId === ownerId);
          if (!found) {
            throw storeError('未找到要克隆的源配置', 404);
          }
          sourceConfig = found.config;
        }

        if (copyRouting && sourceConfig.routing) {
          routing = structuredClone(sourceConfig.routing);
        }
        if (copySelection && sourceConfig.selection) {
          selection = normalizeProfileSelection(sourceConfig.selection, pool);
        }
      }

      const id = generateId('cfg');
      draft.profiles.push({
        id,
        ownerId,
        name,
        description,
        tag,
        config: createProfileConfig({ routing, selection }),
      });
      return { id, name, description, tag };
    });
  }

  /** 在写队列中核对所有者和剩余配置，执行元数据/编排更新或删除。 */
  async changeProfile(ownerId, id, {
    name,
    description,
    tag,
    selection,
    remove = false,
  }) {
    const hasName = name !== undefined;
    const hasDescription = description !== undefined;
    const hasTag = tag !== undefined;
    const hasSelection = selection !== undefined;

    const cleanName = !remove && hasName ? normalizeProfileName(name) : undefined;
    const cleanDescription = !remove && hasDescription ? normalizeProfileDescription(description) : undefined;
    const cleanTag = !remove && hasTag ? normalizeProfileTag(tag) : undefined;

    await this._updateRoot((draft) => {
      const pool = getOwnerPool(draft, ownerId);

      if (id === DEFAULT_PROFILE_ID && ownerId === ADMIN_USER_ID) {
        if (remove) throw storeError('默认配置不可删除', 409);
        if (cleanName !== undefined) draft.defaultProfileName = cleanName;
        if (cleanDescription !== undefined) draft.defaultProfileDescription = cleanDescription;
        if (cleanTag !== undefined) draft.defaultProfileTag = cleanTag;
        if (hasSelection) {
          draft.defaultProfileSelection = normalizeProfileSelection(selection, pool);
        }
        draft.updatedAt = new Date().toISOString();
        return;
      }

      const index = draft.profiles.findIndex((entry) => entry.id === id && entry.ownerId === ownerId);
      if (index < 0) throw storeError('未找到此配置', 404);

      if (!remove) {
        const entry = draft.profiles[index];
        if (cleanName !== undefined) entry.name = cleanName;
        if (cleanDescription !== undefined) entry.description = cleanDescription;
        if (cleanTag !== undefined) entry.tag = cleanTag;
        if (hasSelection) {
          entry.config.selection = normalizeProfileSelection(selection, pool);
        }
        entry.config.updatedAt = new Date().toISOString();
        return;
      }

      if (ownerId !== ADMIN_USER_ID && draft.profiles.filter((entry) => entry.ownerId === ownerId).length === 1) {
        throw storeError('账号需保留至少一套配置', 409);
      }
      draft.profiles.splice(index, 1);
    });
    if (remove) this._profileViews.delete(id);
  }

  /** 返回可公开展示的身份字段。 */
  getAccount(id) {
    if (id === ADMIN_USER_ID) return { id, username: ADMIN_USER_ID, isAdmin: true };
    const entry = this.state.users.find((user) => user.id === id);
    if (!entry) return null;
    return { id, username: entry.username, isAdmin: false };
  }

  /** 用小写账号名查找认证身份，管理员用户名固定为 admin。 */
  findAccount(username) {
    if (username === ADMIN_USER_ID) return this.getAccount(ADMIN_USER_ID);
    const entry = this.state.users.find((user) => user.username === username);
    return entry ? this.getAccount(entry.id) : null;
  }

  /** 列出由管理员创建的账号，省略密码哈希和会话密钥。 */
  listAccounts() {
    return this.state.users.map(({ id, username }) => ({ id, username }));
  }

  /** 校验账号输入并在同一次提交中创建账号及第一套配置。 */
  createAccount(rawUsername, password) {
    const username = typeof rawUsername === 'string' ? rawUsername.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username) || username === ADMIN_USER_ID) {
      throw storeError('用户名需为 3 至 32 位字母、数字、点、下划线或短横线，且以字母或数字开头', 400);
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 256 || !password.trim()) {
      throw storeError('密码需为 8 至 256 个字符', 400);
    }
    return this._updateRoot((draft) => {
      if (draft.users.some((entry) => entry.username === username)) {
        throw storeError('用户名已存在', 409);
      }
      const id = generateId('usr');
      draft.users.push({ id, username, auth: createAdminAuthRecord(password) });
      if (!draft.accountPools) {
        draft.accountPools = {};
      }
      draft.accountPools[id] = createEmptyPool();
      draft.profiles.push({
        id: generateId('cfg'),
        ownerId: id,
        name: '默认配置',
        description: '',
        tag: '',
        config: createProfileConfig(),
      });
      return { id, username };
    });
  }

  /** 读取服务端保存的账号认证记录，会话秘密按账号独立生成。 */
  _getAccountAuth(id) {
    if (id === ADMIN_USER_ID) return this.state?.adminAuth;
    return this.state?.users.find((entry) => entry.id === id)?.auth;
  }

  /** 校验账号密码，未知用户名执行相同的哈希计算。 */
  async verifyAccountPassword(account, password) {
    if (typeof password !== 'string' || !password) return false;
    // 管理员沿用原管理密钥的输入规则，普通账号密码保持原样。
    if (account?.id === ADMIN_USER_ID) return this.verifyAdminKey(password.trim());
    if (password.length > 256) return false;
    const record = this._getAccountAuth(account?.id) ?? this._getAccountAuth(ADMIN_USER_ID);
    const matched = await verifyAdminKeyHashAsync(password, record);
    return Boolean(account && matched && record.sessionSecret === this.getSessionSecret(account.id));
  }

  /** 只更新当前账号的认证记录，并通过轮换会话密钥撤销该账号的旧会话。 */
  async changeAccountPassword(account, currentPassword, newPassword) {
    const nextPassword = account.isAdmin && typeof newPassword === 'string' ? newPassword.trim() : newPassword;
    if (typeof newPassword !== 'string' || newPassword.length > 256
      || nextPassword.length < 8 || !nextPassword.trim()) {
      throw storeError('新密码需为 8 至 256 个字符', 400);
    }
    // 浏览器密码输入不支持换行，管理员密码还需可用于现有 HTTP 鉴权头。
    if (account.isAdmin && !/^[\x20-\x7e]+$/.test(nextPassword)) {
      throw storeError('管理员新密码仅支持英文字符、数字、空格和英文符号', 400);
    }
    if (/[\r\n]/.test(newPassword)) {
      throw storeError('新密码不能包含换行', 400);
    }

    // 在进入写队列前校验当前密码，提交时核对认证版本避免覆盖并发改密。
    const sessionSecret = this.getSessionSecret(account.id);
    if (!(await this.verifyAccountPassword(account, currentPassword))) {
      return false;
    }
    const previousPassword = account.isAdmin ? currentPassword.trim() : currentPassword;
    if (previousPassword === nextPassword) {
      throw storeError('新密码必须与当前密码不同', 400);
    }

    await this._updateRoot((draft) => {
      if (sessionSecret !== this.getSessionSecret(account.id)) {
        throw storeError('账号密码已变更，请重新登录后再试', 409);
      }
      const auth = createAdminAuthRecord(nextPassword);
      if (account.isAdmin) {
        // 旧部署密钥的哈希仅用于启动时比较环境值，不能用于登录。
        const { salt, hash, deploymentKey } = draft.adminAuth;
        if (deploymentKey) {
          auth.deploymentKey = deploymentKey;
        } else if (this.explicitAdminKey) {
          auth.deploymentKey = { salt, hash };
        }
        draft.adminAuth = auth;
      } else {
        draft.users.find((entry) => entry.id === account.id).auth = auth;
      }
    });
    return true;
  }

  /**
   * 异步校验管理面板访问密钥（与订阅 Token 完全独立，不阻塞事件循环）
   * @param {string} candidate 待校验管理密钥
   * @returns {Promise<boolean>}
   */
  async verifyAdminKey(candidate) {
    const record = this.state?.adminAuth;
    if (!record) {
      return false;
    }
    const matched = await verifyAdminKeyHashAsync(candidate, record);
    return matched && record.sessionSecret === this.getSessionSecret();
  }

  /**
   * 获取用于签发 HttpOnly 会话 Cookie 的 HMAC 密钥
   * @returns {string}
   */
  getSessionSecret(id = ADMIN_USER_ID) {
    return this._getAccountAuth(id)?.sessionSecret;
  }
}
