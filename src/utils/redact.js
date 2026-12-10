/**
 * 敏感信息脱敏与安全日志工具
 * 确保服务端日志及错误输出中绝不出现明文密码、订阅 Token、管理密钥或 URL 路径/查询凭据。
 */

const SENSITIVE_KEYS = new Set([
  'password',
  'pass',
  'token',
  'adminkey',
  'cookie',
  'uuid',
  'secret',
  'auth',
  'authorization',
  'obfs-password',
  'private-key',
  'public-key',
  'url',
]);

/**
 * 对 URL 进行彻底脱敏：
 * - 绝对 URL 仅保留协议与主机端口（origin），彻底剥离账密、路径、查询串与 fragment；
 * - 相对路径掩码订阅密钥 并剥离查询串与 fragment。
 * @param {string} rawUrl 原始 URL 字符串
 * @returns {string} 脱敏后的安全展示字符串
 */
export function redactUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return '';
  }
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/')) {
    const withoutQuery = trimmed.split(/[?#]/)[0];
    return withoutQuery.replace(/\/sub\/.*?(?=\/(?:clash\.yaml|residential-provider\.yaml|stash\.stoverride)$|$)/i, '/sub/***');
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '[invalid-url]';
  }
}

/**
 * 对短凭据（如密码、Token）进行局部掩码展示
 * @param {string} value 原始敏感字符串
 * @returns {string} 脱敏后的掩码文本
 */
export function maskSecret(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return '';
  }
  if (value.length <= 6) {
    return '******';
  }
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

/**
 * 递归清理日志对象中的敏感字段
 * @param {unknown} input 任意待记录的数据
 * @returns {unknown} 脱敏后的数据副本
 */
export function sanitizeLogMeta(input) {
  if (input === null || input === undefined) {
    return input;
  }
  if (typeof input === 'string') {
    if (input.includes('://') || input.includes('/sub/')) {
      return redactUrl(input);
    }
    return input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeLogMeta(item));
  }
  if (typeof input === 'object') {
    const result = {};
    for (const [key, value] of Object.entries(input)) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_KEYS.has(lowerKey)) {
        if (lowerKey === 'url' && typeof value === 'string') {
          result[key] = redactUrl(value);
        } else {
          result[key] = '***';
        }
      } else {
        result[key] = sanitizeLogMeta(value);
      }
    }
    return result;
  }
  return input;
}

/**
 * 输出带时间戳的安全日志，自动脱敏敏感字段
 * @param {'info'|'warn'|'error'} level 日志级别
 * @param {string} message 日志消息
 * @param {Record<string, unknown>} [meta] 附加上下文信息
 */
export function safeLog(level, message, meta) {
  const timestamp = new Date().toISOString();
  const prefix = `[${timestamp}] [${level.toUpperCase()}] ${message}`;
  const cleanedMeta = meta ? sanitizeLogMeta(meta) : null;
  const line = cleanedMeta ? `${prefix} ${JSON.stringify(cleanedMeta)}` : prefix;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
