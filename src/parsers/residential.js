/**
 * 住宅代理极速解析模块
 * 支持常见单行/多行格式：
 * - ip:port:user:pass
 * - user:pass@ip:port
 * - socks5://user:pass@ip:port / socks5://ip:port
 * - http://user:pass@ip:port / http://ip:port
 * - https://user:pass@ip:port / https://ip:port（完整保留 tls: true 与默认 443 端口，绝不降级为明文 HTTP）
 * - ip:port
 */

const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * 校验端口号是否为合法的 1-65535 整数
 * @param {string|number} rawPort 原始端口值
 * @returns {number|null} 合法端口号或 null
 */
export function parsePort(rawPort) {
  const text = String(rawPort ?? '').trim();
  if (!/^\d+$/.test(text)) {
    return null;
  }
  const num = Number(text);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

/**
 * 校验主机地址（IPv4、IPv6 或域名）
 * @param {string} rawHost 原始主机名
 * @returns {string|null} 清理后的主机地址或 null
 */
export function sanitizeHost(rawHost) {
  const trimmed = String(rawHost ?? '').trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed;
  if (!unwrapped) {
    return null;
  }
  const ipv4Match = unwrapped.match(IPV4_REGEX);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((octet) => octet < 0 || octet > 255)) {
      return null;
    }
  }
  return unwrapped;
}

/**
 * 根据主机地址自动生成易读的住宅代理默认名称（例如 住宅-67.45）
 * @param {string} host 主机 IP 或域名
 * @returns {string} 默认名称
 */
export function generateResidentialName(host) {
  const ipv4Match = host.match(IPV4_REGEX);
  if (ipv4Match) {
    return `住宅-${ipv4Match[3]}.${ipv4Match[4]}`;
  }
  if (host.includes(':')) {
    const segments = host.split(':').filter(Boolean);
    const tail = segments.slice(-2).join(':');
    return `住宅-${tail || host.slice(0, 12)}`;
  }
  const shortHost = host.length > 18 ? host.slice(0, 18) : host;
  return `住宅-${shortHost}`;
}

/**
 * 解析 host:port（支持 [IPv6]:port）
 * @param {string} input 主机与端口组合字符串
 * @returns {{ server: string, port: number } | null}
 */
function splitHostPort(input) {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']:');
    if (closeIdx === -1) {
      return null;
    }
    const server = sanitizeHost(trimmed.slice(1, closeIdx));
    const port = parsePort(trimmed.slice(closeIdx + 2));
    if (!server || !port) {
      return null;
    }
    return { server, port };
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) {
    return null;
  }
  const server = sanitizeHost(trimmed.slice(0, lastColon));
  const port = parsePort(trimmed.slice(lastColon + 1));
  if (!server || !port) {
    return null;
  }
  return { server, port };
}

/**
 * 安全解码 URL 编码的字段，避免非法百分号编码抛出异常
 * @param {string} value 待解码文本
 * @returns {string} 解码结果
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
 * 规范化住宅代理协议类型（支持 socks5 与 http）
 * @param {string} rawProtocol 原始协议名称
 * @returns {'socks5'|'http'} 规范化协议
 */
export function normalizeResidentialProtocol(rawProtocol) {
  const lower = String(rawProtocol ?? 'socks5').trim().toLowerCase();
  if (lower === 'http' || lower === 'https') {
    return 'http';
  }
  return 'socks5';
}

/**
 * 解析单条住宅代理记录
 * @param {string} rawLine 原始输入行
 * @param {object} [options] 默认配置项
 * @param {'socks5'|'http'} [options.defaultProtocol='socks5'] 未显式指定协议时的默认协议
 * @param {string} [options.customName=''] 自定义节点名称
 * @param {string} [options.remark=''] 节点备注
 * @param {boolean} [options.udp=true] 是否开启 UDP
 * @param {'group'|'node'|'direct'} [options.dialerMode='group'] 链式前置模式
 * @param {string} [options.dialerTargetId=''] 指定固定前置节点 ID
 * @returns {object} 解析后的住宅代理对象
 */
export function parseResidentialLine(rawLine, options = {}) {
  const line = String(rawLine ?? '').trim();
  if (!line) {
    throw new Error('输入内容为空');
  }

  const rawDefaultProto = String(options.defaultProtocol ?? 'socks5').trim().toLowerCase();
  const defaultProtocol = normalizeResidentialProtocol(rawDefaultProto);
  const udp = options.udp !== undefined ? Boolean(options.udp) : true;
  const remark = String(options.remark ?? '').trim();
  const dialerMode = ['group', 'node', 'direct'].includes(options.dialerMode)
    ? options.dialerMode
    : 'group';
  const dialerTargetId = dialerMode === 'node' ? String(options.dialerTargetId ?? '').trim() : '';

  let protocol = defaultProtocol;
  let tls = rawDefaultProto === 'https';
  let server = '';
  let port = 0;
  let username = '';
  let password = '';
  let fragmentName = '';

  // 1. URI 协议格式：socks5:// / http:// / https://
  if (/^(socks5h?|socks|https?):\/\//i.test(line)) {
    let parsed;
    try {
      parsed = new URL(line);
    } catch {
      throw new Error('URI 格式无效，请检查协议、主机与端口');
    }
    const scheme = parsed.protocol.replace(':', '').toLowerCase();
    let defaultUriPort = null;
    if (scheme === 'https') {
      protocol = 'http';
      tls = true;
      defaultUriPort = 443;
    } else if (scheme === 'http') {
      protocol = 'http';
      tls = false;
      defaultUriPort = 80;
    } else {
      protocol = 'socks5';
      tls = false;
    }

    const cleanHost = sanitizeHost(parsed.hostname);
    const cleanPort = parsed.port ? parsePort(parsed.port) : defaultUriPort;
    if (!cleanHost || !cleanPort) {
      throw new Error('缺少有效的主机地址或端口号');
    }
    server = cleanHost;
    port = cleanPort;
    username = safeDecode(parsed.username);
    password = safeDecode(parsed.password);
    if (parsed.hash && parsed.hash.length > 1) {
      fragmentName = safeDecode(parsed.hash.slice(1)).trim();
    }
  } else if (line.includes('@')) {
    // 2. user:pass@ip:port 格式（按最后一个 @ 切分，兼容账号含 @ 的情况）
    const atIndex = line.lastIndexOf('@');
    const authPart = line.slice(0, atIndex);
    const hostPortPart = line.slice(atIndex + 1);
    const parsedHostPort = splitHostPort(hostPortPart);
    if (!parsedHostPort) {
      throw new Error('无法解析 @ 后的主机与端口');
    }
    const colonIdx = authPart.indexOf(':');
    if (colonIdx === -1) {
      username = authPart.trim();
      password = '';
    } else {
      username = authPart.slice(0, colonIdx);
      password = authPart.slice(colonIdx + 1);
    }
    server = parsedHostPort.server;
    port = parsedHostPort.port;
  } else if (line.startsWith('[')) {
    // 3. [IPv6]:port 或 [IPv6]:port:user:pass 格式
    const closeIdx = line.indexOf(']:');
    if (closeIdx === -1) {
      throw new Error('IPv6 地址格式无效，应为 [ipv6]:port');
    }
    const cleanHost = sanitizeHost(line.slice(1, closeIdx));
    const rest = line.slice(closeIdx + 2).split(':');
    const cleanPort = parsePort(rest[0]);
    if (!cleanHost || !cleanPort) {
      throw new Error('IPv6 主机或端口无效');
    }
    server = cleanHost;
    port = cleanPort;
    if (rest.length === 1) {
      username = '';
      password = '';
    } else if (rest.length >= 3) {
      username = rest[1];
      password = rest.slice(2).join(':');
    } else {
      throw new Error('认证信息不完整，应为 [ipv6]:port:user:pass');
    }
  } else {
    // 4. ip:port 或 ip:port:user:pass 格式（支持密码中包含冒号）
    const parts = line.split(':');
    if (parts.length === 2) {
      const cleanHost = sanitizeHost(parts[0]);
      const cleanPort = parsePort(parts[1]);
      if (!cleanHost || !cleanPort) {
        throw new Error('主机地址或端口号无效');
      }
      server = cleanHost;
      port = cleanPort;
    } else if (parts.length >= 4) {
      const cleanHost = sanitizeHost(parts[0]);
      const cleanPort = parsePort(parts[1]);
      if (!cleanHost || !cleanPort) {
        throw new Error('主机地址或端口号无效');
      }
      server = cleanHost;
      port = cleanPort;
      username = parts[2];
      password = parts.slice(3).join(':');
    } else {
      throw new Error('无法识别的住宅代理格式');
    }
  }

  let finalName = String(options.customName ?? '').trim();
  if (!finalName && fragmentName) {
    finalName = fragmentName;
  }
  if (!finalName) {
    finalName = generateResidentialName(server);
  }

  return {
    name: finalName,
    protocol,
    tls: protocol === 'http' && Boolean(tls),
    server,
    port,
    username,
    password,
    udp,
    remark,
    dialerMode,
    dialerTargetId,
    enabled: true,
  };
}

/**
 * 批量解析多行住宅代理文本
 * @param {string} rawText 多行输入文本
 * @param {object} [options] 默认配置项
 * @returns {{ items: Array<object>, errors: Array<{ line: number, message: string }> }}
 */
export function parseResidentialBatch(rawText, options = {}) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const items = [];
  const errors = [];

  const nonEmptyEntries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    nonEmptyEntries.push({ lineNumber: i + 1, content: trimmed });
  }

  const baseCustomName = String(options.customName ?? '').trim();
  const isBatchWithCustomName = baseCustomName.length > 0 && nonEmptyEntries.length > 1;

  let validSeq = 0;
  for (let idx = 0; idx < nonEmptyEntries.length; idx += 1) {
    const entry = nonEmptyEntries[idx];
    let itemCustomName = baseCustomName;
    if (isBatchWithCustomName) {
      itemCustomName = `${baseCustomName}-${validSeq + 1}`;
    }
    try {
      const parsed = parseResidentialLine(entry.content, {
        ...options,
        customName: itemCustomName,
      });
      validSeq += 1;
      items.push(parsed);
    } catch (err) {
      errors.push({
        line: entry.lineNumber,
        message: err instanceof Error ? err.message : '解析失败',
      });
    }
  }

  return { items, errors };
}
