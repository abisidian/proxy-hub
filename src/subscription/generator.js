/**
 * 订阅 YAML 生成引擎
 * 负责节点去重、链式 dialer-proxy 注入、网站分流规则合成以及三类订阅输出：
 * 1. 完整聚合订阅（Clash Verge / Stash / FlClash）
 * 2. 仅住宅节点 Provider 订阅（proxy-providers）
 * 3. Stash 覆写文件（.stoverride）
 */

import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { filterProxiesByKeywords } from '../parsers/subscription.js';
import {
  BUILTIN_ROUTING_PRESETS,
  formatClashRuleLine,
  mergeRoutingPresets,
  ROUTING_TARGETS,
} from '../parsers/routing.js';

export const GROUP_NAMES = Object.freeze({
  SELECT: ROUTING_TARGETS.SELECT,
  RESIDENTIAL: ROUTING_TARGETS.RESIDENTIAL,
  UPSTREAM: ROUTING_TARGETS.UPSTREAM,
  AI: '🤖 AI 服务',
  FINAL: '🐟 漏网之鱼',
});

const RESERVED_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'COMPATIBLE',
  'PASS',
  GROUP_NAMES.SELECT,
  GROUP_NAMES.RESIDENTIAL,
  GROUP_NAMES.UPSTREAM,
  GROUP_NAMES.AI,
  GROUP_NAMES.FINAL,
]);

const LAN_RULES = [
  'DOMAIN-SUFFIX,local,DIRECT',
  'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
  'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
  'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
];

// IP 和 DNS 检测由用户配置或最终策略组决定，避免被国内域名表误判为直连。
const IP_CHECK_FALLBACK_RULES = [
  ...BUILTIN_ROUTING_PRESETS.find((preset) => preset.id === 'ipcheck').rules,
  { ruleType: 'DOMAIN-SUFFIX', pattern: 'browserleaks.net' },
  { ruleType: 'DOMAIN-SUFFIX', pattern: 'browserleaks.org' },
  { ruleType: 'DOMAIN-SUFFIX', pattern: 'ifconfig.cc' },
  { ruleType: 'DOMAIN-SUFFIX', pattern: 'ifconfig.co' },
  { ruleType: 'DOMAIN-SUFFIX', pattern: 'surfshark.com' },
  { ruleType: 'DOMAIN', pattern: 'whoami.akamai.net' },
  { ruleType: 'DOMAIN', pattern: 'whatismyip.akamai.com' },
].map(({ ruleType, pattern }) => `${ruleType},${pattern},${GROUP_NAMES.FINAL}`);

// 快照文件的首段是来源和许可证，完整订阅同时携带该段声明。
const [CN_DOMAIN_NOTICE, CN_DOMAIN_DATA] = readFileSync(
  new URL('./cn-domains.list', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n').split('\n\n', 2);

/**
 * 将随项目发布的国内域名快照转换为三端可以离线加载的 Clash 规则。
 * 以 +. 开头的条目匹配域名后缀，其余条目只匹配完整域名。
 */
function buildCnDomainRules() {
  return CN_DOMAIN_DATA.trimEnd().split('\n').map((line) => {
    if (line.startsWith('+.')) {
      return `DOMAIN-SUFFIX,${line.slice(2)},DIRECT`;
    }
    return `DOMAIN,${line},DIRECT`;
  });
}

// 保留原有常用站点，同时补充社区维护的国内域名。
const CN_DIRECT_RULES = [
  'DOMAIN-SUFFIX,cn,DIRECT',
  'DOMAIN-SUFFIX,baidu.com,DIRECT',
  'DOMAIN-SUFFIX,qq.com,DIRECT',
  'DOMAIN-SUFFIX,weixin.qq.com,DIRECT',
  'DOMAIN-SUFFIX,wechat.com,DIRECT',
  'DOMAIN-SUFFIX,taobao.com,DIRECT',
  'DOMAIN-SUFFIX,tmall.com,DIRECT',
  'DOMAIN-SUFFIX,jd.com,DIRECT',
  'DOMAIN-SUFFIX,alipay.com,DIRECT',
  'DOMAIN-SUFFIX,alicdn.com,DIRECT',
  'DOMAIN-SUFFIX,bilibili.com,DIRECT',
  'DOMAIN-SUFFIX,zhihu.com,DIRECT',
  'DOMAIN-SUFFIX,douyin.com,DIRECT',
  'DOMAIN-SUFFIX,xiaohongshu.com,DIRECT',
  'DOMAIN-SUFFIX,163.com,DIRECT',
  'DOMAIN-SUFFIX,126.com,DIRECT',
  'DOMAIN-SUFFIX,weibo.com,DIRECT',
  'DOMAIN-SUFFIX,meituan.com,DIRECT',
  'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
  'DOMAIN-SUFFIX,feishu.cn,DIRECT',
  'DOMAIN-SUFFIX,bytedance.com,DIRECT',
  'DOMAIN-SUFFIX,apple.com.cn,DIRECT',
  'DOMAIN-SUFFIX,icloud.com.cn,DIRECT',
  ...buildCnDomainRules(),
  'GEOIP,CN,DIRECT,no-resolve',
];

/**
 * 为节点分配全局唯一名称，避免与已有节点或保留策略组重名
 * @param {string} rawName 原始名称
 * @param {Set<string>} usedNames 已占用名称集合
 * @returns {string} 唯一节点名称
 */
export function allocateUniqueName(rawName, usedNames) {
  let baseName = String(rawName ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!baseName) {
    baseName = '未命名节点';
  }
  if (RESERVED_NAMES.has(baseName)) {
    baseName = `${baseName}-节点`;
  }
  if (!usedNames.has(baseName)) {
    usedNames.add(baseName);
    return baseName;
  }
  let suffix = 2;
  while (usedNames.has(`${baseName} #${suffix}`)) {
    suffix += 1;
  }
  const uniqueName = `${baseName} #${suffix}`;
  usedNames.add(uniqueName);
  return uniqueName;
}

/**
 * 从当前状态整理出全部已启用且去重后的前置节点与住宅节点
 * @param {object} state 持久化数据状态
 * @returns {{
 *   upstreamProxies: Array<object>,
 *   residentialProxies: Array<object>,
 *   allProxies: Array<object>,
 *   manualUpstreamMap: Map<string, string>,
 * }}
 */
export function buildResolvedNodes(state) {
  const usedNames = new Set();
  const upstreamProxies = [];
  const residentialProxies = [];
  const manualUpstreamMap = new Map();

  // 1. 手动前置节点（自建 VPS 等，优先排在前置策略组前部）
  const manualList = Array.isArray(state?.manualUpstreams) ? state.manualUpstreams : [];
  for (const item of manualList) {
    if (!item || item.enabled === false || !item.config) {
      continue;
    }
    const cloned = JSON.parse(JSON.stringify(item.config));
    const uniqueName = allocateUniqueName(item.name || cloned.name, usedNames);
    cloned.name = uniqueName;
    upstreamProxies.push(cloned);
    if (item.id) {
      manualUpstreamMap.set(item.id, uniqueName);
    }
  }

  // 2. 远程订阅源拉取并过滤后的前置节点
  const subList = Array.isArray(state?.remoteSubscriptions) ? state.remoteSubscriptions : [];
  for (const sub of subList) {
    if (!sub || sub.enabled === false) {
      continue;
    }
    const cached = Array.isArray(sub.cachedNodes) ? sub.cachedNodes : [];
    const filtered = filterProxiesByKeywords(cached, sub.includeKeywords, sub.excludeKeywords);
    for (const rawNode of filtered) {
      const cloned = JSON.parse(JSON.stringify(rawNode));
      // 防止远程机场节点带有指向不存在组的 dialer-proxy 导致配置加载报错
      if (cloned['dialer-proxy']) {
        delete cloned['dialer-proxy'];
      }
      const uniqueName = allocateUniqueName(cloned.name, usedNames);
      cloned.name = uniqueName;
      upstreamProxies.push(cloned);
    }
  }

  // 3. 住宅代理节点（按配置注入 dialer-proxy 实现链式代理）
  const residentialList = Array.isArray(state?.residentialProxies) ? state.residentialProxies : [];
  for (const item of residentialList) {
    if (!item || item.enabled === false) {
      continue;
    }
    const uniqueName = allocateUniqueName(item.name, usedNames);
    const proxyObj = {
      name: uniqueName,
      type: item.protocol === 'http' ? 'http' : 'socks5',
      server: item.server,
      port: Number(item.port),
      udp: item.udp !== false,
    };

    if (proxyObj.type === 'http' && item.tls === true) {
      proxyObj.tls = true;
    }

    if (item.username) {
      proxyObj.username = item.username;
    }
    if (item.password) {
      proxyObj.password = item.password;
    }

    const dialerMode = item.dialerMode || 'group';
    if (dialerMode === 'direct') {
      // 直连模式不注入 dialer-proxy
    } else if (dialerMode === 'node') {
      const resolvedTargetName = manualUpstreamMap.get(item.dialerTargetId);
      if (resolvedTargetName) {
        proxyObj['dialer-proxy'] = resolvedTargetName;
      } else {
        // 若绑定的固定前置被停用或删除，安全回退到统一前置中转组，保证 YAML 始终合法
        proxyObj['dialer-proxy'] = GROUP_NAMES.UPSTREAM;
      }
    } else {
      proxyObj['dialer-proxy'] = GROUP_NAMES.UPSTREAM;
    }

    residentialProxies.push(proxyObj);
  }

  return {
    upstreamProxies,
    residentialProxies,
    allProxies: [...upstreamProxies, ...residentialProxies],
    manualUpstreamMap,
  };
}

/**
 * 构建用户自定义规则与场景预设规则列表
 * 优先级严格遵循：自定义网站规则 > 快捷场景预设规则（并对重复规则键去重，高优先级胜出）
 * @param {object} state 持久化数据状态
 * @returns {{
 *   customRuleLines: string[],
 *   presetRuleLines: string[],
 *   aiPreferredTarget: string,
 * }}
 */
export function buildRoutingRules(state) {
  const seenKeys = new Set();
  const customRuleLines = [];
  const presetRuleLines = [];

  // 1. 自定义网站分流规则（最高优先级）
  const customList = Array.isArray(state?.routing?.customRules) ? state.routing.customRules : [];
  for (const item of customList) {
    if (!item || item.enabled === false || !item.pattern) {
      continue;
    }
    const ruleType = String(item.ruleType || 'DOMAIN-SUFFIX').toUpperCase();
    const pattern = String(item.pattern).trim();
    const dedupKey = `${ruleType}:${pattern.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) {
      continue;
    }
    seenKeys.add(dedupKey);
    customRuleLines.push(formatClashRuleLine(item));
  }

  // 2. 常用场景快捷预设（次优先级）
  const mergedPresets = mergeRoutingPresets(state?.routing?.presets);
  let aiPreferredTarget = GROUP_NAMES.RESIDENTIAL;
  for (const preset of mergedPresets) {
    if (preset.id === 'ai') {
      aiPreferredTarget = preset.target;
    }
    if (!preset.enabled) {
      continue;
    }
    for (const entry of preset.rules) {
      const ruleType = String(entry.ruleType).toUpperCase();
      const pattern = String(entry.pattern).trim();
      const dedupKey = `${ruleType}:${pattern.toLowerCase()}`;
      if (seenKeys.has(dedupKey)) {
        continue;
      }
      seenKeys.add(dedupKey);
      presetRuleLines.push(
        formatClashRuleLine({
          ruleType,
          pattern,
          noResolve: entry.noResolve,
          target: preset.target,
        }),
      );
    }
  }

  return {
    customRuleLines,
    presetRuleLines,
    aiPreferredTarget,
  };
}

/**
 * 组装 AI 服务策略组的候选出口顺序（将当前 AI 预设出口置顶）
 * @param {string} preferredTarget 首选出口
 * @returns {string[]} 去重后的策略组列表
 */
function buildAiGroupCandidates(preferredTarget) {
  const baseOrder = [
    preferredTarget,
    GROUP_NAMES.RESIDENTIAL,
    GROUP_NAMES.UPSTREAM,
    GROUP_NAMES.SELECT,
    'DIRECT',
  ];
  const seen = new Set();
  const result = [];
  for (const item of baseOrder) {
    if (item && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

/**
 * 将对象序列化为风格统一且高兼容性的 YAML 文本
 * @param {object} payload 待序列化配置对象
 * @returns {string} YAML 文本
 */
function dumpYaml(payload) {
  return yaml.dump(payload, {
    noRefs: true,
    lineWidth: -1,
    quotingType: '"',
    forceQuotes: false,
  });
}

/**
 * 生成完整聚合订阅 YAML（兼容 Mac Clash Verge、iOS Stash、Android FlClash）
 * @param {object} state 当前配置状态
 * @param {{ dns?: object, hosts?: object }} [networkSettings] Stash 原生订阅的网络配置
 * @returns {string} 完整 Clash/Mihomo YAML 文本
 */
export function generateClashYaml(state, { dns, hosts } = {}) {
  const { upstreamProxies, residentialProxies, allProxies } = buildResolvedNodes(state);
  const { customRuleLines, presetRuleLines, aiPreferredTarget } = buildRoutingRules(state);

  const residentialNames = residentialProxies.map((node) => node.name);
  const upstreamNames = upstreamProxies.map((node) => node.name);

  // 确保任意策略组的 proxies 均非空，防止空节点状态下客户端报错
  const residentialGroupList = residentialNames.length > 0 ? residentialNames : ['DIRECT'];
  const upstreamGroupList = upstreamNames.length > 0 ? upstreamNames : ['DIRECT'];

  const config = {
    mode: 'rule',
    'log-level': 'info',
    'allow-lan': false,
    'unified-delay': true,
    'tcp-concurrent': true,
    ...(dns && { dns }),
    ...(hosts && { hosts }),
    proxies: allProxies,
    'proxy-groups': [
      {
        name: GROUP_NAMES.SELECT,
        type: 'select',
        proxies: [GROUP_NAMES.RESIDENTIAL, GROUP_NAMES.UPSTREAM, 'DIRECT'],
      },
      {
        name: GROUP_NAMES.RESIDENTIAL,
        type: 'select',
        proxies: residentialGroupList,
      },
      {
        name: GROUP_NAMES.UPSTREAM,
        type: 'select',
        proxies: upstreamGroupList,
      },
      {
        name: GROUP_NAMES.AI,
        type: 'select',
        proxies: buildAiGroupCandidates(aiPreferredTarget),
      },
      {
        name: GROUP_NAMES.FINAL,
        type: 'select',
        proxies: [GROUP_NAMES.SELECT, 'DIRECT'],
      },
    ],
    rules: [
      ...LAN_RULES,
      ...customRuleLines,
      ...presetRuleLines,
      ...IP_CHECK_FALLBACK_RULES,
      ...CN_DIRECT_RULES,
      `MATCH,${GROUP_NAMES.FINAL}`,
    ],
  };

  return `${CN_DOMAIN_NOTICE}\n\n${dumpYaml(config)}`;
}

/**
 * 生成仅住宅节点的 Provider YAML（供 proxy-providers 直接引用）
 * @param {object} state 当前配置状态
 * @returns {string} 仅包含 proxies 列表的 YAML 文本
 */
export function generateResidentialProviderYaml(state) {
  const { residentialProxies } = buildResolvedNodes(state);
  const hasChained = residentialProxies.some((node) => Boolean(node['dialer-proxy']));
  const header = hasChained
    ? `# Proxy Hub Residential Provider\n# 注意：以下节点包含 dialer-proxy，请确保宿主配置已定义同名策略组（如「${GROUP_NAMES.UPSTREAM}」）或前置节点。\n`
    : '# Proxy Hub Residential Provider\n';
  return `${header}${dumpYaml({ proxies: residentialProxies })}`;
}

/**
 * 生成 Stash 覆写文件（.stoverride），用于在已有 Stash 配置上叠加住宅节点、前置链式组与网站分流规则
 * @param {object} state 当前配置状态
 * @returns {string} 标准 Stash Override YAML 文本
 */
export function generateStashOverrideYaml(state) {
  const { upstreamProxies, residentialProxies, allProxies } = buildResolvedNodes(state);
  const { customRuleLines, presetRuleLines, aiPreferredTarget } = buildRoutingRules(state);

  const residentialNames = residentialProxies.map((node) => node.name);
  const upstreamNames = upstreamProxies.map((node) => node.name);
  const residentialGroupList = residentialNames.length > 0 ? residentialNames : ['DIRECT'];
  const upstreamGroupList = upstreamNames.length > 0 ? upstreamNames : ['DIRECT'];

  const overrideDoc = {
    name: 'Proxy Hub 住宅与前置链式覆写',
    desc: '自动注入住宅代理节点、前置中转策略组及网站分流规则',
    proxies: allProxies,
    'proxy-groups': [
      {
        name: GROUP_NAMES.SELECT,
        type: 'select',
        proxies: [GROUP_NAMES.RESIDENTIAL, GROUP_NAMES.UPSTREAM, 'DIRECT'],
      },
      {
        name: GROUP_NAMES.RESIDENTIAL,
        type: 'select',
        proxies: residentialGroupList,
      },
      {
        name: GROUP_NAMES.UPSTREAM,
        type: 'select',
        proxies: upstreamGroupList,
      },
      {
        name: GROUP_NAMES.AI,
        type: 'select',
        proxies: buildAiGroupCandidates(aiPreferredTarget),
      },
    ],
    rules: [
      ...customRuleLines,
      ...presetRuleLines,
    ],
  };

  return dumpYaml(overrideDoc);
}
