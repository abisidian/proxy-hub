/**
 * 网站分流规则与快捷预设模块
 * 支持：
 * 1. 常用场景快捷预设（AI 服务、PayPal 支付、Google/YouTube、GitHub、X/Twitter、Telegram、IP 检测站、公司内网直连）
 * 2. 极简自定义网站解析（网址、域名、通配域名、关键词、IP/CIDR、标准 Clash 规则行）
 */

export const ROUTING_TARGETS = Object.freeze({
  RESIDENTIAL: '🏠 住宅出口',
  UPSTREAM: '⚡ 前置中转',
  SELECT: '🚀 节点选择',
  DIRECT: 'DIRECT',
});

export const ALLOWED_ROUTING_TARGETS = Object.freeze([
  ROUTING_TARGETS.RESIDENTIAL,
  ROUTING_TARGETS.UPSTREAM,
  ROUTING_TARGETS.SELECT,
  ROUTING_TARGETS.DIRECT,
]);

const CLASH_RULE_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'IP-CIDR',
  'IP-CIDR6',
  'GEOIP',
]);

const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_CIDR_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * 内置常用场景快捷预设定义（供初始化与规则生成共用）
 */
export const BUILTIN_ROUTING_PRESETS = Object.freeze([
  {
    id: 'company',
    name: '公司内网直连',
    description: 'iguming.net、gumingnc.com 等公司内部域名',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.DIRECT,
    rules: [
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'iguming.net' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'gumingnc.com' },
    ],
  },
  {
    id: 'claude',
    name: 'Claude / Anthropic',
    description: 'Claude 网页、API、Anthropic 及静态资源（关键词模糊匹配）',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.RESIDENTIAL,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'claude' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'anthropic' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'claude.ai' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'claude.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'claudeusercontent.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'anthropic.com' },
    ],
  },
  {
    id: 'google',
    name: 'Google & YouTube / Gemini',
    description: 'Google 搜索、Gemini、YouTube、Gmail 及全系服务（关键词模糊匹配）',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.RESIDENTIAL,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'google' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'youtube' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'gmail' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'gemini' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'google.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'googleapis.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'gstatic.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'recaptcha.net' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'googleusercontent.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'googlevideo.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'youtube.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'youtu.be' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ytimg.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ggpht.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'gvt1.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'gvt2.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'g.co' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'deepmind.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'withgoogle.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'appspot.com' },
    ],
  },
  {
    id: 'ai',
    name: '其他 AI 服务',
    description: 'OpenAI / ChatGPT、Cursor、Perplexity、Grok、OpenRouter 等',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'openai' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'chatgpt' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'perplexity' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'cursor' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'openrouter' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'mistral' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'groq' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'openai.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'chatgpt.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'oaistatic.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'oaiusercontent.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ai.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'sora.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'pplx.ai' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'x.ai' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'grok.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'poe.com' },
    ],
  },
  {
    id: 'apple',
    name: 'Apple 海外服务',
    description: 'Apple ID、App Store、iCloud、CDN 等苹果关联域名（关键词模糊匹配）',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'apple' },
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'icloud' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'apple.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'cdn-apple.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'icloud.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'mzstatic.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'aaplimg.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'me.com' },
    ],
  },
  {
    id: 'paypal',
    name: 'PayPal 支付',
    description: 'PayPal 登录、静态资源、Braintree 支付网关（关键词模糊匹配）',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'paypal' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'paypal.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'paypalobjects.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'paypal.me' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'paypal-mktg.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'braintreegateway.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'braintree-api.com' },
    ],
  },
  {
    id: 'ipcheck',
    name: 'IP 检测站',
    description: 'Ping0、IPInfo、Whoer、Scamalytics、BrowserLeaks 等纯净度检测站',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ping0.cc' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ipinfo.io' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ip.sb' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ipapi.co' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ip-api.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'whoer.net' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'scamalytics.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'browserleaks.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ipleak.net' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ifconfig.me' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ipify.org' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ident.me' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'cip.cc' },
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'GitHub 仓库、Raw 文件、Release 与容器镜像（关键词模糊匹配）',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'github' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'github.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'githubusercontent.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'githubassets.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'github.io' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'github.dev' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'ghcr.io' },
    ],
  },
  {
    id: 'twitter',
    name: 'X / Twitter',
    description: 'X (Twitter) 网页、图片与短链域名',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'twitter' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'x.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'twitter.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'twimg.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 't.co' },
    ],
  },
  {
    id: 'telegram',
    name: 'Telegram',
    description: 'Telegram 域名与官方数据中心 IP 段',
    defaultEnabled: true,
    defaultTarget: ROUTING_TARGETS.SELECT,
    rules: [
      { ruleType: 'DOMAIN-KEYWORD', pattern: 'telegram' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 't.me' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'telegram.org' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'telegram.me' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'tdesktop.com' },
      { ruleType: 'DOMAIN-SUFFIX', pattern: 'telegra.ph' },
      { ruleType: 'IP-CIDR', pattern: '91.108.4.0/22', noResolve: true },
      { ruleType: 'IP-CIDR', pattern: '91.108.8.0/22', noResolve: true },
      { ruleType: 'IP-CIDR', pattern: '91.108.12.0/22', noResolve: true },
      { ruleType: 'IP-CIDR', pattern: '91.108.16.0/22', noResolve: true },
      { ruleType: 'IP-CIDR', pattern: '91.108.56.0/22', noResolve: true },
      { ruleType: 'IP-CIDR', pattern: '149.154.160.0/20', noResolve: true },
    ],
  },
]);

/**
 * 校验并规范化出口目标名称
 * @param {string} rawTarget 原始目标值
 * @param {string} [fallback] 非法时的回退目标
 * @returns {string} 合法的出口目标
 */
export function normalizeRoutingTarget(rawTarget, fallback = ROUTING_TARGETS.RESIDENTIAL) {
  const value = String(rawTarget ?? '').trim();
  if (ALLOWED_ROUTING_TARGETS.includes(value)) {
    return value;
  }
  if (value.toUpperCase() === 'DIRECT') {
    return ROUTING_TARGETS.DIRECT;
  }
  return fallback;
}

/**
 * 生成默认场景预设持久化状态列表
 * @returns {Array<{ id: string, enabled: boolean, target: string }>}
 */
export function createDefaultPresetStates() {
  return BUILTIN_ROUTING_PRESETS.map((preset) => ({
    id: preset.id,
    enabled: preset.defaultEnabled,
    target: preset.defaultTarget,
  }));
}

/**
 * 合并用户已保存的预设状态与内置预设定义（支持平滑升级新增预设）
 * @param {Array<object>} savedPresets 已保存的预设配置
 * @returns {Array<object>} 完整可展示和可生成的预设列表
 */
export function mergeRoutingPresets(savedPresets) {
  const savedMap = new Map();
  if (Array.isArray(savedPresets)) {
    for (const item of savedPresets) {
      if (item && typeof item.id === 'string') {
        savedMap.set(item.id, item);
      }
    }
  }

  return BUILTIN_ROUTING_PRESETS.map((def) => {
    const saved = savedMap.get(def.id);
    const enabled = saved && typeof saved.enabled === 'boolean'
      ? saved.enabled
      : def.defaultEnabled;
    const target = saved
      ? normalizeRoutingTarget(saved.target, def.defaultTarget)
      : def.defaultTarget;
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      enabled,
      target,
      ruleCount: def.rules.length,
      rules: def.rules,
    };
  });
}

/**
 * 校验 IPv4 四个段是否均在 0-255 范围内
 * @param {RegExpMatchArray} match 正则匹配结果
 * @returns {boolean}
 */
function isValidIpv4Octets(match) {
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  return octets.every((num) => num >= 0 && num <= 255);
}

/**
 * 对域名去除冗余前缀（如通配符 *.、前导点、三段以上的 www.）并转小写
 * @param {string} rawDomain 原始域名
 * @returns {string} 规范化域名
 */
function normalizeDomainHost(rawDomain) {
  let host = String(rawDomain ?? '').trim().toLowerCase();
  host = host.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  const labels = host.split('.');
  if (labels.length >= 3 && labels[0] === 'www') {
    host = labels.slice(1).join('.');
  }
  return host;
}

/**
 * 将单条规则对象格式化为标准 Clash 规则行字符串
 * @param {{ ruleType: string, pattern: string, target: string, noResolve?: boolean }} rule 规则对象
 * @returns {string} Clash 规则字符串
 */
export function formatClashRuleLine(rule) {
  const ruleType = String(rule.ruleType || 'DOMAIN-SUFFIX').toUpperCase();
  const pattern = String(rule.pattern || '').trim();
  const target = normalizeRoutingTarget(rule.target, ROUTING_TARGETS.SELECT);
  const needsNoResolve = Boolean(rule.noResolve) && (ruleType === 'IP-CIDR' || ruleType === 'IP-CIDR6' || ruleType === 'GEOIP');
  if (needsNoResolve) {
    return `${ruleType},${pattern},${target},no-resolve`;
  }
  return `${ruleType},${pattern},${target}`;
}

/**
 * 从规范化域名中提取主品牌关键词（用于用户显式选择「模糊匹配」模式）
 * 例如：accounts.apple.com -> apple、apple.com.cn -> apple、stripe.com -> stripe
 * @param {string} domain 规范化后的域名
 * @returns {string} 提取出的关键词
 */
function extractDomainKeyword(domain) {
  const labels = String(domain || '').split('.').filter(Boolean);
  if (labels.length <= 1) {
    return labels[0] || domain;
  }
  const secondLevelSuffixes = new Set(['com', 'net', 'org', 'gov', 'edu', 'co', 'ac']);
  if (labels.length >= 3 && labels[labels.length - 1].length === 2 && secondLevelSuffixes.has(labels[labels.length - 2])) {
    return labels[labels.length - 3];
  }
  return labels[labels.length - 2];
}

/**
 * 解析单行自定义网站/规则输入
 * 支持格式：
 * - 网址：https://claude.ai/chats/123 -> DOMAIN-SUFFIX,claude.ai（模糊模式下生成 DOMAIN-KEYWORD,claude）
 * - 域名或通配域名：claude.ai / *.openai.com / www.reddit.com -> DOMAIN-SUFFIX,<domain>
 * - IP 或 CIDR：1.2.3.4 / 10.20.0.0/16 -> IP-CIDR,<cidr> (no-resolve)
 * - 关键词：anthropic -> DOMAIN-KEYWORD,anthropic
 * - 标准 Clash 规则行：DOMAIN-SUFFIX,example.com[,TARGET][,no-resolve]
 * @param {string} rawLine 原始输入行
 * @param {object} [options] 默认配置
 * @param {string} [options.target] 出口目标
 * @param {string} [options.remark] 备注
 * @param {'auto'|'keyword'|'suffix'} [options.matchMode='auto'] 匹配方式
 * @returns {{ input: string, ruleType: string, pattern: string, noResolve: boolean, target: string, remark: string, enabled: boolean }}
 */
export function parseCustomRoutingLine(rawLine, options = {}) {
  const line = String(rawLine ?? '').trim();
  if (!line) {
    throw new Error('输入内容为空');
  }
  if (/[\r\n]/.test(line)) {
    throw new Error('单条规则不能包含换行符');
  }

  const target = normalizeRoutingTarget(options.target, ROUTING_TARGETS.RESIDENTIAL);
  const remark = String(options.remark ?? '').trim();
  const matchMode = options.matchMode === 'keyword' || options.matchMode === 'suffix'
    ? options.matchMode
    : 'auto';

  // 1. 检测标准 Clash 规则行（如 DOMAIN-SUFFIX,example.com 或 IP-CIDR,1.2.3.0/24,DIRECT,no-resolve）
  if (line.includes(',')) {
    const parts = line.split(',').map((part) => part.trim()).filter(Boolean);
    const maybeType = (parts[0] || '').toUpperCase();
    if (!CLASH_RULE_TYPES.has(maybeType)) {
      throw new Error(`不支持的 Clash 规则类型：${parts[0] || '未知'}`);
    }
    if (parts.length < 2 || !parts[1]) {
      throw new Error('Clash 规则缺少匹配内容');
    }
    const pattern = parts[1];
    if (/\s/.test(pattern)) {
      throw new Error('规则匹配内容不能包含空格');
    }
    const hasNoResolve = parts.some((part) => part.toLowerCase() === 'no-resolve')
      || maybeType === 'IP-CIDR'
      || maybeType === 'IP-CIDR6';
    return {
      input: line,
      ruleType: maybeType,
      pattern,
      noResolve: hasNoResolve,
      target,
      remark,
      enabled: true,
    };
  }

  // 2. 检测完整 URL（带协议头，如 https://example.com/path）
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) {
    let parsed;
    try {
      parsed = new URL(line);
    } catch {
      throw new Error('网址格式无效，请检查 URL');
    }
    const rawHost = parsed.hostname;
    const ipv4Match = rawHost.match(IPV4_REGEX);
    if (ipv4Match && isValidIpv4Octets(ipv4Match)) {
      return {
        input: line,
        ruleType: 'IP-CIDR',
        pattern: `${rawHost}/32`,
        noResolve: true,
        target,
        remark,
        enabled: true,
      };
    }
    const domain = normalizeDomainHost(rawHost);
    if (!DOMAIN_REGEX.test(domain)) {
      throw new Error('无法从网址中提取有效域名');
    }
    if (matchMode === 'keyword') {
      return {
        input: line,
        ruleType: 'DOMAIN-KEYWORD',
        pattern: extractDomainKeyword(domain),
        noResolve: false,
        target,
        remark,
        enabled: true,
      };
    }
    return {
      input: line,
      ruleType: 'DOMAIN-SUFFIX',
      pattern: domain,
      noResolve: false,
      target,
      remark,
      enabled: true,
    };
  }

  // 3. 检测 IPv4 或 IPv4 CIDR
  const cidrMatch = line.match(IPV4_CIDR_REGEX);
  if (cidrMatch && isValidIpv4Octets(cidrMatch)) {
    const prefixLen = Number(cidrMatch[5]);
    if (prefixLen >= 0 && prefixLen <= 32) {
      return {
        input: line,
        ruleType: 'IP-CIDR',
        pattern: line,
        noResolve: true,
        target,
        remark,
        enabled: true,
      };
    }
  }
  const ipMatch = line.match(IPV4_REGEX);
  if (ipMatch && isValidIpv4Octets(ipMatch)) {
    return {
      input: line,
      ruleType: 'IP-CIDR',
      pattern: `${line}/32`,
      noResolve: true,
      target,
      remark,
      enabled: true,
    };
  }

  // 4. 剥离无协议头的域名路径/端口（如 example.com/path 或 example.com:8443）
  const withoutPath = line.split(/[/?#]/)[0];
  const hostCandidate = withoutPath.replace(/:\d+$/, '');
  const normalizedDomain = normalizeDomainHost(hostCandidate);
  if (DOMAIN_REGEX.test(normalizedDomain)) {
    if (matchMode === 'keyword') {
      return {
        input: line,
        ruleType: 'DOMAIN-KEYWORD',
        pattern: extractDomainKeyword(normalizedDomain),
        noResolve: false,
        target,
        remark,
        enabled: true,
      };
    }
    return {
      input: line,
      ruleType: 'DOMAIN-SUFFIX',
      pattern: normalizedDomain,
      noResolve: false,
      target,
      remark,
      enabled: true,
    };
  }

  // 5. 纯关键词（无点号、无空白，仅含合理字符）-> DOMAIN-KEYWORD
  if (!line.includes('.') && !/\s/.test(line) && /^[a-z0-9._-]+$/i.test(line)) {
    return {
      input: line,
      ruleType: 'DOMAIN-KEYWORD',
      pattern: line.toLowerCase(),
      noResolve: false,
      target,
      remark,
      enabled: true,
    };
  }

  throw new Error('无法识别为有效域名、网址、关键词或 Clash 规则');
}

/**
 * 批量解析多行自定义网站规则输入
 * @param {string} rawText 多行输入文本
 * @param {object} [options] 默认配置（target、remark）
 * @returns {{ items: Array<object>, errors: Array<{ line: number, message: string }> }}
 */
export function parseCustomRoutingBatch(rawText, options = {}) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const items = [];
  const errors = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    try {
      items.push(parseCustomRoutingLine(trimmed, options));
    } catch (err) {
      errors.push({
        line: i + 1,
        message: err instanceof Error ? err.message : '规则解析失败',
      });
    }
  }

  return { items, errors };
}
