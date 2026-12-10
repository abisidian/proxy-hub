/** 搬瓦工 KiWiVM 流量监控，仅调用 getServiceInfo 并保存面板所需字段。 */
import { randomUUID } from 'node:crypto';
import { safeLog } from './utils/redact.js';

const SERVICE_INFO_URL = 'https://api.64clouds.com/v1/getServiceInfo';
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const SCHEDULER_TICK_MS = 60 * 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;

/** 构造只含固定文案的错误，避免把带密钥的请求地址传给日志或客户端。 */
function monitorError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

/** 从 KiWiVM 的数字或数字字符串读取数值，拒绝空字段和异常类型。 */
function readNumber(value) {
  if (typeof value === 'number' || (typeof value === 'string' && value.trim())) return Number(value);
  return NaN;
}

/** 按 KiwiVM 面板口径应用机房计费系数，并规范化重置时间。 */
export function parseKiwiVmUsage(body) {
  if (readNumber(body?.error) !== 0) {
    throw monitorError('KiwiVM 拒绝了查询，请核对 VEID 和 API Key。', 502);
  }
  const multiplier = readNumber(body.monthly_data_multiplier ?? 1);
  const used = readNumber(body.data_counter);
  const quota = readNumber(body.plan_monthly_data);
  const usedBytes = Math.round(used * multiplier);
  const quotaBytes = Math.round(quota * multiplier);
  const resetAt = new Date(readNumber(body.data_next_reset) * 1000);
  if (!Number.isFinite(multiplier) || multiplier <= 0 || !Number.isSafeInteger(usedBytes) || used < 0
      || !Number.isSafeInteger(quotaBytes) || quota < 0 || !Number.isFinite(resetAt.getTime()) || resetAt.getTime() <= 0) {
    throw monitorError('KiwiVM 返回的流量数据不完整。', 502);
  }
  return { usedBytes, quotaBytes, resetAt: resetAt.toISOString() };
}

/** 请求固定的 HTTPS 接口，禁止携带凭据跟随跳转并限制响应体大小。 */
export async function fetchKiwiVmUsage({ veid, apiKey }) {
  const url = new URL(SERVICE_INFO_URL);
  url.searchParams.set('veid', veid);
  url.searchParams.set('api_key', apiKey);
  let body;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(7000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('KiwiVM HTTP 请求失败');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('KiwiVM 响应过大');
      chunks.push(chunk);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw monitorError('无法连接 KiwiVM 或读取其响应，请稍后再试。', 502);
  }
  return parseKiwiVmUsage(body);
}

/** 筛选可返回给管理面板的字段，API Key 和内部绑定标识留在本机配置。 */
export function publicKiwiVmUsage(binding) {
  if (!binding) return null;
  const usage = binding.usage;
  return {
    veid: binding.veid,
    usage: usage && {
      usedBytes: usage.usedBytes,
      quotaBytes: usage.quotaBytes,
      resetAt: usage.resetAt,
      updatedAt: usage.updatedAt,
    },
    lastAttemptAt: binding.lastAttemptAt,
    refreshFailed: binding.refreshFailed === true,
  };
}

/** 创建流量监控，凭据和结果随手动前置节点在本机原子保存。 */
export function createKiwiVmMonitor(store, { fetchUsage = fetchKiwiVmUsage } = {}) {
  let running = false;
  let stopped = false;

  /** 配置前验证凭据；绑定变更或节点删除时丢弃过期响应。 */
  async function bind(id, input, profile = store) {
    const veid = String(input.veid ?? '').trim();
    const apiKey = String(input.apiKey ?? '').trim();
    if (!veid || !apiKey) {
      throw monitorError('请填写 VEID 和 API Key。', 400);
    }
    const current = profile.getState().manualUpstreams.find((node) => node.id === id);
    if (!current) throw monitorError('未找到指定前置节点。', 404);
    const lastAttemptAt = new Date().toISOString();
    const usage = await fetchUsage({ veid, apiKey });
    const { result } = await profile.update((draft) => {
      const node = draft.manualUpstreams.find((item) => item.id === id);
      if (!node) return 'missing';
      if (node.kiwiVm?.revision !== current.kiwiVm?.revision || node.config?.server !== current.config?.server
          || node.config?.port !== current.config?.port || node.config?.type !== current.config?.type) return 'changed';
      node.kiwiVm = {
        veid, apiKey, revision: randomUUID(), lastAttemptAt,
        usage: { ...usage, updatedAt: new Date().toISOString() },
        refreshFailed: false,
      };
      return 'saved';
    });
    if (result === 'missing') throw monitorError('未找到指定前置节点。', 404);
    if (result === 'changed') throw monitorError('前置节点配置刚刚变化，请重新保存。', 409);
  }

  /** 解除绑定，同时删除本地凭据和最近一次采样。 */
  async function unbind(id, profile = store) {
    const { result } = await profile.update((draft) => {
      const node = draft.manualUpstreams.find((item) => item.id === id);
      if (!node) return false;
      delete node.kiwiVm;
      return true;
    });
    if (!result) throw monitorError('未找到指定前置节点。', 404);
  }

  /** 更新单条监控，临时失败时保留最近的成功值和更新时间。 */
  async function refresh(profile, node) {
    const lastAttemptAt = new Date().toISOString();
    let usage;
    try {
      usage = await fetchUsage(node.kiwiVm);
    } catch {
      // 请求或解析失败由面板展示，避免记录上游响应及凭据。
    }
    if (stopped) return;
    await profile.update((draft) => {
      const binding = draft.manualUpstreams.find((item) => item.id === node.id)?.kiwiVm;
      if (!binding || binding.revision !== node.kiwiVm.revision) return;
      binding.lastAttemptAt = lastAttemptAt;
      binding.refreshFailed = !usage;
      if (usage) binding.usage = { ...usage, updatedAt: new Date().toISOString() };
    });
  }

  /** 串行查询到期的已绑定节点，避免多轮轮询重叠。 */
  async function refreshDue() {
    if (running || stopped) return;
    running = true;
    try {
      const poolStores = typeof store.poolStores === 'function' ? store.poolStores() : store.profileStores();
      for (const profile of poolStores) {
        try {
          const config = profile.readConfig();
          for (const node of config?.manualUpstreams ?? []) {
            if (stopped) return;
            if (!node.kiwiVm) continue;
            const last = Date.parse(node.kiwiVm.lastAttemptAt);
            if (!Number.isFinite(last) || Date.now() - last >= REFRESH_INTERVAL_MS) {
              await refresh(profile, node);
            }
          }
        } catch (err) {
          if (err?.statusCode !== 404) safeLog('error', 'KiwiVM 流量刷新调度失败');
        }
      }
    } finally {
      running = false;
    }
  }

  /** 服务启动时补查过期数据，之后每分钟检查是否达到一小时间隔。 */
  function start() {
    /** 写盘等调度异常只记录固定消息，下一轮继续检查。 */
    function tick() {
      refreshDue().catch(() => safeLog('error', 'KiwiVM 流量刷新调度失败'));
    }
    tick();
    const timer = setInterval(tick, SCHEDULER_TICK_MS);
    timer.unref();
    return {
      /** 停机时停止发起新查询，并丢弃尚未完成的采样。 */
      stop() {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  return { bind, unbind, refreshDue, start };
}
