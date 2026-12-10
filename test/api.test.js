import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { createApp } from '../src/app.js';
import { ROUTING_TARGETS } from '../src/parsers/routing.js';
import { ConfigStore } from '../src/store.js';

const TEST_ADMIN_KEY = 'test-admin-secret-key-2026';

it('账号改密校验当前密码、撤销旧会话，并在服务重启后保留管理员新密码', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-password-test-'));
  const dataPath = path.join(dir, 'data.json');
  const store = new ConfigStore(dataPath, { adminKey: TEST_ADMIN_KEY });
  await store.init();
  const memberPassword = 'fixture-member-password';
  await store.createAccount('member', memberPassword);
  const server = createApp({ store });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 通过正常 HTTP 入口验证账号身份、会话及持久化行为。
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, cookie = '') => fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  const login = (username, password) => post('/api/auth/login', { username, password });
  const change = (cookie, currentPassword, newPassword) =>
    post('/api/auth/password', { currentPassword, newPassword }, cookie);
  const status = (cookie) => fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });

  const adminCookie = (await login('admin', TEST_ADMIN_KEY)).headers.get('set-cookie').split(';')[0];
  const memberCookie = (await login('member', memberPassword)).headers.get('set-cookie').split(';')[0];
  const nextPassword = 'fixture-new-admin-password';

  assert.equal((await change('', TEST_ADMIN_KEY, nextPassword)).status, 401);
  assert.equal((await change(adminCookie, 'incorrect', nextPassword)).status, 400);
  assert.equal((await status(adminCookie)).status, 200);
  assert.equal((await change(adminCookie, TEST_ADMIN_KEY, 'short')).status, 400);
  assert.equal((await change(adminCookie, TEST_ADMIN_KEY, 'fixture\npassword')).status, 400);

  const changed = await change(adminCookie, TEST_ADMIN_KEY, nextPassword);
  assert.equal(changed.status, 200);
  assert.match(changed.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await status(adminCookie)).status, 401);
  assert.equal((await status(memberCookie)).status, 200);
  assert.equal((await login('admin', TEST_ADMIN_KEY)).status, 401);
  assert.equal((await login('admin', nextPassword)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { 'X-Admin-Key': nextPassword } })).status, 200);

  assert.equal((await change(memberCookie, memberPassword, 'fixture-new-member-password')).status, 200);
  assert.equal((await status(memberCookie)).status, 401);
  assert.equal((await login('member', 'fixture-new-member-password')).status, 200);

  const restartedStore = new ConfigStore(dataPath, { adminKey: TEST_ADMIN_KEY });
  await restartedStore.init();
  assert.equal(await restartedStore.verifyAdminKey(nextPassword), true);
  assert.equal(await restartedStore.verifyAdminKey(TEST_ADMIN_KEY), false);

  // 更新部署密钥后仍可通过重启恢复管理员访问，旧凭据和旧会话随即失效。
  const recoveryKey = 'fixture-rotated-deployment-key';
  const recoveredStore = new ConfigStore(dataPath, { adminKey: recoveryKey });
  await recoveredStore.init();
  assert.equal(await recoveredStore.verifyAdminKey(recoveryKey), true);
  assert.equal(await recoveredStore.verifyAdminKey(nextPassword), false);
  assert.notEqual(recoveredStore.getSessionSecret(), restartedStore.getSessionSecret());
  assert.equal(recoveredStore.getSessionSecret(store.findAccount('member').id), store.getSessionSecret(store.findAccount('member').id));
});

describe('Proxy Hub HTTP API、管理面鉴权与订阅分发集成测试', () => {
  let tempDir;
  let dataPath;
  let store;
  let server;
  let baseUrl;
  let authHeaders;
  let stashFetches = 0;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-api-test-'));
    dataPath = path.join(tempDir, 'data.json');
    store = new ConfigStore(dataPath, { adminKey: TEST_ADMIN_KEY });
    await store.init();
    authHeaders = {
      'Content-Type': 'application/json',
      'X-Admin-Key': TEST_ADMIN_KEY,
    };

    // 注入模拟远程拉取函数与模拟测速器，确保单测稳定离线可重复
    const mockFetch = async (_url, { headers }) => ({
      ok: true,
      status: 200,
      async text() {
        if (headers['User-Agent'].startsWith('Stash/')) {
          stashFetches += 1;
          return `
dns:
  nameserver: [system]
hosts:
  'stash-fixture.test': '192.0.2.10'
proxies:
  - name: "Cherry 美国-01"
    type: anytls
    server: cherry-us.test
    port: 443
    tls: true
    password: pass-cherry
  - name: "Cherry 剩余流量提示"
    type: anytls
    server: cherry-info.test
    port: 443
    tls: true
    password: pass-info
`;
        }
        return `
proxies:
  - name: "Cherry 美国-01"
    type: trojan
    server: cherry-us.test
    port: 443
    password: pass-cherry
  - name: "Cherry 剩余流量提示"
    type: trojan
    server: cherry-info.test
    port: 443
    password: pass-info
`;
      },
    });

    const mockSpeedTester = {
      async testUpstreamsLatencyBatch(entries) {
        return entries.map((entry, idx) => ({
          key: entry.key,
          name: entry.displayName,
          ok: true,
          latencyMs: 85 + idx * 10,
          error: '',
          testedAt: new Date().toISOString(),
        }));
      },
      async testSingleUpstreamSpeed(_cfg, displayName) {
        return {
          ok: true,
          name: displayName,
          latencyMs: 76,
          speedMbps: 128.5,
          error: '',
          testedAt: new Date().toISOString(),
        };
      },
      async testChainedResidentialSpeed({ upstreamDisplayName }) {
        return {
          ok: true,
          latencyMs: 145,
          speedMbps: 36.2,
          exitIp: '38.145.67.82',
          upstreamName: upstreamDisplayName,
          error: '',
          testedAt: new Date().toISOString(),
        };
      },
    };

    server = createApp({ store, fetchImpl: mockFetch, speedTester: mockSpeedTester });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('持久化文件自动设置 0600 权限、未登录拒绝管理 API 与跨站 Origin、登录后下发 HttpOnly Cookie', async () => {
    const stat = await fs.stat(dataPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Proxy Hub'));

    const qrRes = await fetch(`${baseUrl}/vendor/qrcode.js`);
    assert.equal(qrRes.status, 200);

    // 未鉴权访问管理面必须返回 401
    const unauthState = await fetch(`${baseUrl}/api/state`);
    assert.equal(unauthState.status, 401);

    const unauthBackup = await fetch(`${baseUrl}/api/backup`);
    assert.equal(unauthBackup.status, 401);

    // 跨站 Origin 写请求必须返回 403
    const csrfRes = await fetch(`${baseUrl}/api/token/reset`, {
      method: 'POST',
      headers: {
        'X-Admin-Key': TEST_ADMIN_KEY,
        Origin: 'https://evil.example.com',
      },
    });
    assert.equal(csrfRes.status, 403);

    // 错误密钥登录失败，正确密钥下发 HttpOnly SameSite=Strict Cookie
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminKey: 'wrong-key' }),
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminKey: TEST_ADMIN_KEY }),
    });
    assert.equal(okLogin.status, 200);
    const setCookie = okLogin.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('proxy_hub_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));

    // 携带会话 Cookie 可正常访问 /api/state
    const cookiePair = setCookie.split(';')[0];
    const authedState = await fetch(`${baseUrl}/api/state`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(authedState.status, 200);
  });

  it('完整流程：添加前置/远程订阅/住宅/分流规则 -> 测速 -> 备份校验 -> 验证三类订阅 YAML 与 Token 鉴权', async () => {
    // 1. 导入手动 VPS 前置
    const manualRes = await fetch(`${baseUrl}/api/upstreams/manual/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        text: 'trojan://vps-pass@vps.example.com:443?sni=vps.example.com#搬瓦工DC6',
        remark: '自建主力',
      }),
    });
    assert.equal(manualRes.status, 201);
    const manualData = await manualRes.json();
    const manualId = manualData.state.manualUpstreams[0].id;

    // 2. 添加远程订阅源并自动拉取过滤
    const subRes = await fetch(`${baseUrl}/api/upstreams/subscriptions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Cherry 机场',
        url: 'https://airport.example.com/sub?token=hidden',
        includeKeywords: '美国',
        excludeKeywords: '剩余',
        fetchNow: true,
      }),
    });
    assert.equal(subRes.status, 201);
    const subState = await subRes.json();
    assert.equal(subState.remoteSubscriptions[0].matchedCount, 1);

    // 3. 批量添加住宅代理（含 HTTPS TLS 节点）
    const resAdd = await fetch(`${baseUrl}/api/residential/batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        text: '38.145.67.82:10800:us_resi:secret999\nhttps://u2:p2@resi-tls.example.com',
        protocol: 'socks5',
        name: '美国住宅-LA',
        dialerMode: 'group',
      }),
    });
    assert.equal(resAdd.status, 201);
    const resAddData = await resAdd.json();
    const residentialId = resAddData.state.residentialProxies[0].id;

    // 4. 修改分流预设与添加自定义网站规则
    const presetRes = await fetch(`${baseUrl}/api/routing/presets/google`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ enabled: true, target: ROUTING_TARGETS.UPSTREAM }),
    });
    assert.equal(presetRes.status, 200);

    const customRuleRes = await fetch(`${baseUrl}/api/routing/custom/batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        text: 'https://stripe.com/payments',
        target: ROUTING_TARGETS.RESIDENTIAL,
        remark: '支付后台',
      }),
    });
    assert.equal(customRuleRes.status, 201);

    // 5. 触发前置批量测延迟、单前置测速与住宅链式测速
    const batchLat = await fetch(`${baseUrl}/api/speedtest/upstreams/latency`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(batchLat.status, 200);
    const batchLatData = await batchLat.json();
    assert.equal(batchLatData.testedCount, 2);

    const singleUp = await fetch(`${baseUrl}/api/speedtest/upstream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'manual', id: manualId }),
    });
    assert.equal(singleUp.status, 200);
    const singleUpData = await singleUp.json();
    assert.equal(singleUpData.result.speedMbps, 128.5);

    const chainRes = await fetch(`${baseUrl}/api/speedtest/residential`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ residentialId, upstreamKey: `manual:${manualId}` }),
    });
    assert.equal(chainRes.status, 200);
    const chainData = await chainRes.json();
    assert.equal(chainData.result.exitIp, '38.145.67.82');
    assert.equal(chainData.state.residentialProxies[0].lastTest.exitIp, '38.145.67.82');

    // 6. 空对象损坏备份必须被拒绝且不破坏现有数据与 Token
    const badBackup = await fetch(`${baseUrl}/api/backup/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ data: {} }),
    });
    assert.equal(badBackup.status, 400);

    const backupExport = await fetch(`${baseUrl}/api/backup`, { headers: authHeaders });
    assert.equal(backupExport.status, 200);
    const backupJson = await backupExport.json();
    assert.equal(backupJson.adminAuth, undefined, '导出备份不得包含内部 adminAuth 哈希');
    assert.equal(backupJson.residentialProxies.length, 2);

    // 7. 验证订阅鉴权（无效 Token 返回 401，有效 Token 无需管理 Cookie 即可拉取）
    const unauth = await fetch(`${baseUrl}/sub/wrong-token/clash.yaml`);
    assert.equal(unauth.status, 401);

    const token = chainData.state.token;
    const clashRes = await fetch(`${baseUrl}/sub/${encodeURIComponent(token)}/clash.yaml`);
    assert.equal(clashRes.status, 200);
    const clashDoc = yaml.load(await clashRes.text());
    assert.equal(clashDoc.proxies.length, 4);
    assert.ok(clashDoc.proxies.some((p) => p.type === 'http' && p.tls === true && p.port === 443));
    assert.ok(clashDoc.rules.includes(`DOMAIN-SUFFIX,stripe.com,${ROUTING_TARGETS.RESIDENTIAL}`));
    assert.ok(clashDoc.rules.includes(`DOMAIN-SUFFIX,google.com,${ROUTING_TARGETS.UPSTREAM}`));

    // 使用原聚合 URL 时按客户端返回相应版本，Stash 并发更新只拉一次上游。
    const aggregateUrl = `${baseUrl}/sub/${encodeURIComponent(token)}/clash.yaml`;
    const deniedStash = await fetch(`${baseUrl}/sub/wrong-token/clash.yaml?client=stash`);
    assert.equal(deniedStash.status, 401);
    assert.equal(stashFetches, 0);
    const [stashMain, explicitStash] = await Promise.all([
      fetch(aggregateUrl, { headers: { 'User-Agent': 'Stash/3.4.0' } }),
      fetch(`${aggregateUrl}?client=stash`),
    ]);
    assert.equal(stashMain.status, 200);
    assert.equal(explicitStash.status, 200);
    assert.equal(stashMain.headers.get('vary'), 'User-Agent');
    const nativeStashDoc = yaml.load(await stashMain.text());
    assert.deepEqual(yaml.load(await explicitStash.text()), nativeStashDoc);
    assert.equal(stashFetches, 1);
    assert.deepEqual(nativeStashDoc.dns, { nameserver: ['system'] });
    assert.deepEqual(nativeStashDoc.hosts, { 'stash-fixture.test': '192.0.2.10' });
    assert.equal(nativeStashDoc.proxies.find((p) => p.name === 'Cherry 美国-01').type, 'anytls');
    assert.equal(nativeStashDoc.proxies.length, 4);
    assert.deepEqual(nativeStashDoc.rules, clashDoc.rules);
    assert.equal(clashDoc.proxies.find((p) => p.name === 'Cherry 美国-01').type, 'trojan');
    assert.equal(clashDoc.dns, undefined);

    const providerRes = await fetch(`${baseUrl}/sub/${encodeURIComponent(token)}/residential-provider.yaml`);
    assert.equal(providerRes.status, 200);
    const providerDoc = yaml.load(await providerRes.text());
    assert.equal(providerDoc.proxies.length, 2);

    const stashRes = await fetch(`${baseUrl}/sub/${encodeURIComponent(token)}/stash.stoverride`);
    assert.equal(stashRes.status, 200);
    const stashDoc = yaml.load(await stashRes.text());
    assert.ok(stashDoc.rules.includes(`DOMAIN-SUFFIX,stripe.com,${ROUTING_TARGETS.RESIDENTIAL}`));

    // 8. 重置 Token 后旧链接立刻失效
    const resetRes = await fetch(`${baseUrl}/api/token/reset`, { method: 'POST', headers: authHeaders });
    assert.equal(resetRes.status, 200);
    const resetState = await resetRes.json();
    assert.notEqual(resetState.token, token);

    const oldTokenCheck = await fetch(`${baseUrl}/sub/${encodeURIComponent(token)}/clash.yaml`);
    assert.equal(oldTokenCheck.status, 401);
  });
});
