import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createApp, getLocalLanIps } from '../src/app.js';
import { createKiwiVmMonitor, fetchKiwiVmUsage, parseKiwiVmUsage } from '../src/kiwivm.js';
import { ConfigStore } from '../src/store.js';

const TEST_ADMIN_KEY = 'fixture-admin-key';
const TEST_API_KEY = 'private_fixture_only';
const TEST_EPOCH = Date.UTC(2026, 11, 10, 2);
const HOUR = 60 * 60 * 1000;
const USAGE = { usedBytes: 150_323_855, quotaBytes: 1_073_741_824_000, resetAt: '2027-01-10T00:00:00.000Z' };

/** 为监控测试创建隔离配置和一条手动前置节点。 */
async function makeStore(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-kiwivm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore(path.join(dir, 'data.json'), { adminKey: TEST_ADMIN_KEY });
  await store.init();
  await store.update((draft) => {
    draft.manualUpstreams.push({
      id: 'up_demo', name: '测试前置', enabled: true,
      config: { name: '测试前置', type: 'socks5', server: 'test.example', port: 1080 },
    });
  });
  return store;
}

it('KiwiVM 仅查询固定 HTTPS API，并按面板计费系数换算流量和重置时间', async (t) => {
  const upstream = {
    error: '0', data_counter: '1024', plan_monthly_data: '2048', monthly_data_multiplier: '2', data_next_reset: TEST_EPOCH / 1000,
  };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'https://api.64clouds.com');
    assert.equal(url.pathname, '/v1/getServiceInfo');
    assert.equal(url.searchParams.get('veid'), '1234567');
    assert.equal(url.searchParams.get('api_key'), TEST_API_KEY);
    assert.equal(options.redirect, 'error');
    return Response.json(upstream);
  });
  assert.deepEqual(await fetchKiwiVmUsage({ veid: '1234567', apiKey: TEST_API_KEY }), {
    usedBytes: 2048, quotaBytes: 4096, resetAt: new Date(TEST_EPOCH).toISOString(),
  });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.throws(() => parseKiwiVmUsage({ ...upstream, data_counter: null }), /数据不完整/);
  assert.throws(() => parseKiwiVmUsage({ ...upstream, error: 3, message: TEST_API_KEY }), { message: 'KiwiVM 拒绝了查询，请核对 VEID 和 API Key。' });
});

it('绑定后立即取样，每小时刷新，出错保留旧读数，解绑后丢弃进行中的采样', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_EPOCH });
  const store = await makeStore(t);
  let fail = false;
  let delayed;
  const fetchUsage = t.mock.fn(async () => {
    if (delayed) return delayed.promise;
    if (fail) throw new Error('模拟断连');
    return USAGE;
  });
  const monitor = createKiwiVmMonitor(store, { fetchUsage });
  await monitor.bind('up_demo', { veid: '1234567', apiKey: TEST_API_KEY });
  const binding = store.getState().manualUpstreams[0].kiwiVm;
  assert.equal(binding.usage.usedBytes, USAGE.usedBytes);

  t.mock.timers.setTime(TEST_EPOCH + HOUR - 1);
  await monitor.refreshDue();
  assert.equal(fetchUsage.mock.callCount(), 1);

  t.mock.timers.setTime(TEST_EPOCH + HOUR);
  fail = true;
  await Promise.all([monitor.refreshDue(), monitor.refreshDue()]);
  const stale = store.getState().manualUpstreams[0].kiwiVm;
  assert.equal(fetchUsage.mock.callCount(), 2);
  assert.deepEqual(stale.usage, binding.usage);
  assert.equal(stale.refreshFailed, true);
  assert.equal(stale.lastAttemptAt, new Date(TEST_EPOCH + HOUR).toISOString());

  t.mock.timers.setTime(TEST_EPOCH + 2 * HOUR);
  delayed = Promise.withResolvers();
  const pending = monitor.refreshDue();
  await monitor.unbind('up_demo');
  delayed.resolve(USAGE);
  await pending;
  assert.equal(store.getState().manualUpstreams[0].kiwiVm, undefined);
});

it('流量 API 受管理鉴权保护，凭据只写本地状态，备份与三端订阅不包含凭据', async (t) => {
  const store = await makeStore(t);
  const monitor = createKiwiVmMonitor(store, { fetchUsage: async () => USAGE });
  const server = createApp({ store, kiwiVmMonitor: monitor });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const admin = { 'X-Admin-Key': TEST_ADMIN_KEY, 'Content-Type': 'application/json' };
  const endpoint = `${base}/api/upstreams/manual/up_demo/kiwivm`;
  const body = JSON.stringify({ veid: '1234567', apiKey: TEST_API_KEY });
  assert.equal((await fetch(endpoint, { method: 'PUT', body })).status, 401);
  const response = await fetch(endpoint, { method: 'PUT', headers: admin, body });
  assert.equal(response.status, 200);
  const publicState = await response.json();
  assert.equal(publicState.manualUpstreams[0].bandwidth.usage.usedBytes, USAGE.usedBytes);
  const usageResponse = await fetch(`${base}/api/upstreams/kiwivm`, { headers: admin });
  const rows = await usageResponse.json();
  assert.equal(rows[0].bandwidth.usage.quotaBytes, USAGE.quotaBytes);

  const token = store.getState().token;
  const configs = await Promise.all(['clash.yaml', 'clash.yaml?client=stash', 'stash.stoverride', 'residential-provider.yaml']
    .map(async (url) => (await fetch(`${base}/sub/${token}/${url}`)).text()));
  const backupResponse = await fetch(`${base}/api/backup`, { headers: admin });
  const backup = await backupResponse.json();
  assert.equal(backup.manualUpstreams[0].kiwiVm, undefined);
  assert.ok(![JSON.stringify(publicState), JSON.stringify(rows), JSON.stringify(backup), ...configs].some((text) => text.includes(TEST_API_KEY)));
  const saved = JSON.parse(await fs.readFile(store.dataPath, 'utf8'));
  assert.equal(saved.manualUpstreams[0].kiwiVm.apiKey, TEST_API_KEY);
  assert.equal((await fs.stat(store.dataPath)).mode & 0o777, 0o600);

  await store.importBackup(backup);
  assert.equal(store.getState().manualUpstreams[0].kiwiVm.apiKey, TEST_API_KEY);
  const remove = await fetch(endpoint, { method: 'DELETE', headers: admin });
  assert.equal(remove.status, 200);
  assert.equal((await remove.json()).manualUpstreams[0].bandwidth, null);
});

it('Mac 访问自己的网卡 IP 可以绑定，带转发来源的明文请求只能查看', async (t) => {
  const ip = getLocalLanIps()[0];
  if (!ip) return t.skip('当前环境没有可绑定的本地网卡 IP');
  const store = await makeStore(t);
  const monitor = createKiwiVmMonitor(store, { fetchUsage: async () => USAGE });
  const server = createApp({ store, kiwiVmMonitor: monitor });
  await new Promise((resolve) => server.listen(0, ip, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 允许转发来源到达管理接口，以单独验证其不能通过 HTTP 提交凭据。
  const settings = { PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN: '1', PROXY_HUB_TRUSTED_LAN_CIDRS: `${ip}/32` };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const endpoint = `http://${ip}:${server.address().port}/api/upstreams/manual/up_demo/kiwivm`;
  const admin = { 'X-Admin-Key': TEST_ADMIN_KEY, 'Content-Type': 'application/json' };
  const body = JSON.stringify({ veid: '1234567', apiKey: TEST_API_KEY });
  const direct = await fetch(endpoint, { headers: admin });
  assert.deepEqual(await direct.json(), { canBind: true });
  const bound = await fetch(endpoint, { method: 'PUT', headers: admin, body });
  assert.equal(bound.status, 200);
  const forwarded = { ...admin, 'X-Forwarded-For': '192.0.2.42' };
  const capability = await fetch(endpoint, { headers: forwarded });
  assert.deepEqual(await capability.json(), { canBind: false });
  const denied = await fetch(endpoint, { method: 'PUT', headers: forwarded, body });
  assert.equal(denied.status, 403);
});
