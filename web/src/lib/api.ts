import qrcode from 'qrcode-generator';
import type { AppStateData, SpeedTestResult } from '@/types';

/**
 * 带状态码与业务错误码的 API 异常类
 */
export class ApiError extends Error {
  status?: number;
  code?: string;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let currentProfileId: string | null = new URL(window.location.href).searchParams.get('profile');
let authRequiredHandler: (() => void) | null = null;

/**
 * 读取当前活动配置 ID
 * @returns 当前 URL 或状态中的配置 ID
 */
export function getCurrentProfileId(): string | null {
  return currentProfileId;
}

/**
 * 更新当前活动配置 ID 并同步浏览器地址栏
 * @param profileId 新的配置 ID
 */
export function setCurrentProfileId(profileId: string | null): void {
  if (currentProfileId !== profileId) {
    currentProfileId = profileId;
    window.history.replaceState(null, '', buildProfileUrl('/', profileId));
  }
}

/**
 * 注册全局 401 AUTH_REQUIRED 回调函数
 * @param handler 触发未认证状态时的回调
 */
export function setAuthRequiredHandler(handler: (() => void) | null): void {
  authRequiredHandler = handler;
}

/**
 * 将当前配置 ID 拼接到请求或跳转 URL 中
 * @param path 目标路径
 * @param profileId 可选覆盖配置 ID
 * @returns 携带 profile 查询参数的相对路径
 */
export function buildProfileUrl(path: string, profileId: string | null = currentProfileId): string {
  const url = new URL(path, window.location.origin);
  if (profileId !== null && !url.searchParams.has('profile')) {
    url.searchParams.set('profile', profileId);
  }
  return `${url.pathname}${url.search}`;
}

/**
 * 切换配置并整页导航，确保清空上一套配置的临时状态
 * @param profileId 目标配置 ID
 */
export function navigateToProfile(profileId: string): void {
  window.location.assign(buildProfileUrl('/', profileId));
}

/**
 * 统一封装 JSON REST API 请求（遇到 401 AUTH_REQUIRED 自动切至登录页）
 * @param url 请求路径
 * @param options Fetch 配置项
 * @returns 解析后的 JSON 数据
 */
export async function apiRequest<T = unknown>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('content-type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(buildProfileUrl(url), {
    ...options,
    headers,
    credentials: 'same-origin',
  });

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status === 401 && data.code === 'AUTH_REQUIRED') {
    if (authRequiredHandler) {
      authRequiredHandler();
    }
    throw new ApiError(
      typeof data.error === 'string' ? data.error : '请先登录管理面板',
      401,
      'AUTH_REQUIRED',
    );
  }

  if (!response.ok) {
    throw new ApiError(
      typeof data.error === 'string' ? data.error : `请求失败 (HTTP ${response.status})`,
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
    );
  }

  return data as T;
}

/**
 * 复制文本到剪贴板（兼容非 HTTPS 局域网环境的降级方案）
 * @param text 待复制内容
 * @returns 是否复制成功
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(helper);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 对密钥字符串做脱敏掩码显示（保留头尾各 4 位）
 * @param secret 原始密钥
 * @returns 脱敏后的字符串
 */
export function maskToken(secret: string | undefined | null): string {
  const text = String(secret || '');
  if (text.length <= 8) {
    return '******';
  }
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

/**
 * 对 IPv4 中间段做轻度掩码展示，兼顾识别度与隐私
 * @param host 主机名或 IP
 * @returns 脱敏展示文本
 */
export function formatHostDisplay(host: string | undefined | null): string {
  const text = String(host || '');
  const parts = text.split('.');
  if (parts.length === 4 && parts.every((seg) => /^\d+$/.test(seg))) {
    return `${parts[0]}.${parts[1]}.•••.${parts[3]}`;
  }
  return text;
}

/**
 * 格式化 ISO 时间为易读本地时间
 * @param iso 时间戳字符串
 * @returns 格式化后的中文时间
 */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) {
    return '尚未刷新';
  }
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return '未知时间';
    }
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '未知时间';
  }
}

const kiwiVmTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const kiwiVmNumberFormatter = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
});

/**
 * 格式化搬瓦工北京时间（容错非法或缺失时间戳，避免渲染抛错）
 * @param iso ISO 时间字符串
 * @returns 北京时间格式
 */
export function formatKiwiVmTime(iso: string | null | undefined): string {
  if (!iso) {
    return '未知时间';
  }
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return '未知时间';
    }
    return kiwiVmTimeFormatter.format(date);
  } catch {
    return '未知时间';
  }
}

/**
 * 格式化搬瓦工数字（保留最多两位小数）
 * @param num 数值
 * @returns 格式化数字字符串
 */
export function formatKiwiVmNumber(num: number): string {
  return kiwiVmNumberFormatter.format(num);
}

/**
 * 格式化手动前置节点协议徽章文本
 * @param config 节点原始配置
 * @returns 协议展示名称
 */
export function formatUpstreamProtoBadge(config: Record<string, unknown> | undefined): string {
  const type = String(config?.type || 'proxy').toLowerCase();
  if (type === 'vless' && config?.['reality-opts']) {
    return 'VLESS Reality';
  }
  if (type === 'hysteria2') {
    return 'Hysteria2';
  }
  if (type === 'ss') {
    return 'Shadowsocks';
  }
  return type.toUpperCase();
}

/**
 * 计算可用的订阅访问域名候选列表（优先展示局域网 IP 方便手机扫码）
 * @param data 后端状态
 * @returns 域名选项列表
 */
export function buildOriginOptions(data: AppStateData | null): Array<{ value: string; label: string }> {
  const port = window.location.port ? `:${window.location.port}` : '';
  const protocol = window.location.protocol || 'http:';
  const currentOrigin = window.location.origin;
  const lanIps = Array.isArray(data?.lanIps) ? data.lanIps : [];

  const options: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();

  for (const ip of lanIps) {
    const origin = `${protocol}//${ip}${port}`;
    if (!seen.has(origin)) {
      seen.add(origin);
      options.push({ value: origin, label: `局域网 ${ip}${port}（手机可用）` });
    }
  }

  if (!seen.has(currentOrigin)) {
    seen.add(currentOrigin);
    options.push({ value: currentOrigin, label: `当前地址 ${window.location.host}` });
  }

  return options;
}

/**
 * 本地离线生成二维码 SVG Data URL（不发送任何外部请求）
 * @param content 待编码文本
 * @returns SVG 字符串，失败返回 null
 */
export function generateOfflineQrSvg(content: string): string | null {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(content);
    qr.make();
    return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
  } catch {
    return null;
  }
}

/**
 * 格式化测速结果摘要
 * @param lastTest 最近一次测速结果
 * @param includeExitIp 是否包含落地出口 IP 和前置节点名
 * @returns 文本摘要与状态标识
 */
export function formatSpeedTestSummary(
  lastTest: SpeedTestResult | null | undefined,
  includeExitIp = false,
): { text: string; ok: boolean; testedAt: string } | null {
  if (!lastTest) {
    return null;
  }
  const segments: string[] = [];
  if (typeof lastTest.latencyMs === 'number') {
    segments.push(`${lastTest.latencyMs} ms`);
  }
  if (typeof lastTest.speedMbps === 'number') {
    segments.push(`${lastTest.speedMbps} Mbps`);
  }
  if (includeExitIp && lastTest.exitIp) {
    segments.push(`出口 ${lastTest.exitIp}`);
  }
  if (includeExitIp && lastTest.upstreamName) {
    segments.push(`经 ${lastTest.upstreamName}`);
  }

  if (!lastTest.ok && segments.length === 0) {
    return {
      text: lastTest.error || '测速失败',
      ok: false,
      testedAt: formatTime(lastTest.testedAt),
    };
  }

  let text = segments.join(' · ');
  if (lastTest.error) {
    text = text ? `${text}（${lastTest.error}）` : lastTest.error;
  }

  return {
    text,
    ok: Boolean(lastTest.ok),
    testedAt: formatTime(lastTest.testedAt),
  };
}
