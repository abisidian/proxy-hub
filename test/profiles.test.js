import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createApp } from '../src/app.js';
import { ConfigStore, createDefaultState } from '../src/store.js';
import { redactUrl } from '../src/utils/redact.js';

it('迁移原有配置，并隔离账号的配置管理和订阅密钥', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-profiles-'));
  const dataPath = path.join(dir, 'data.json');
  const adminKey = 'migration-fixture-admin'.repeat(12);
  const { state: legacy } = createDefaultState(adminKey);
  delete legacy.users;
  delete legacy.profiles;
  delete legacy.defaultProfileName;
  legacy.routing.customRules.push({
    id: 'legacy-rule', ruleType: 'DOMAIN', pattern: 'legacy.example', target: 'DIRECT',
  });
  await fs.writeFile(dataPath, JSON.stringify(legacy));
  const store = new ConfigStore(dataPath, { adminKey });
  await store.init();
  const server = createApp({ store });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** 以测试身份调用 API，并让交叉访问的状态码可直接断言。 */
  function request(url, { method = 'GET', body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(base + url, { method, headers, body: JSON.stringify(body) });
  }

  /** 完成用户名密码登录并提取会话 Cookie。 */
  async function login(username, password) {
    const response = await request('/api/auth/login', { method: 'POST', body: { username, password } });
    assert.equal(response.status, 200);
    return { cookie: response.headers.get('set-cookie').split(';')[0], state: (await response.json()).state };
  }

  const admin = await login('admin', ` ${adminKey} `);
  const legacyUrl = `/sub/${legacy.token}/clash.yaml`;
  assert.equal(admin.state.profileId, 'default');
  assert.match(await (await request(legacyUrl)).text(), /legacy\.example/);
  const memberPassword = ' member fixture password ';
  const newAccount = await request('/api/accounts', {
    method: 'POST', cookie: admin.cookie, body: { username: 'Member-One', password: memberPassword },
  });
  assert.equal(newAccount.status, 201);
  const member = await login('MEMBER-ONE', memberPassword);
  assert.deepEqual(member.state.profiles.map(({ name }) => name), ['默认配置']);
  assert.equal(member.state.routing.customRules.length, 0);
  assert.equal((await request('/api/accounts', { cookie: member.cookie })).status, 403);
  assert.equal((await request('/api/state?profile=default', { cookie: member.cookie })).status, 404);
  assert.equal((await request('/api/token/reset?profile=default', { method: 'POST', cookie: member.cookie })).status, 404);
  assert.equal((await request(`/api/backup?profile=${member.state.profileId}`, { cookie: admin.cookie })).status, 404);
  const wrongAccountCookie = member.cookie.replace(member.state.account.id, 'admin');
  assert.equal((await request('/api/state', { cookie: wrongAccountCookie })).status, 401);
  assert.equal((await request('/api/speedtest/upstream', { method: 'POST', cookie: member.cookie })).status, 403);

  const created = await request('/api/profiles', {
    method: 'POST', cookie: member.cookie, body: { name: '工作电脑' },
  });
  assert.equal(created.status, 201);
  const { profile } = await created.json();
  const scope = `?profile=${profile.id}`;
  const selected = await (await request(`/api/state${scope}`, { cookie: member.cookie })).json();
  assert.notEqual(selected.token, member.state.token);
  assert.equal((await request(`/api/profiles/${profile.id}`, {
    method: 'PUT', cookie: member.cookie, body: { name: '手机' },
  })).status, 200);

  const updates = await Promise.all([
    request(`/api/routing/custom/batch${scope}`, {
      method: 'POST', cookie: member.cookie, body: { text: 'phone.example', target: 'DIRECT' },
    }),
    request('/api/routing/custom/batch', {
      method: 'POST', cookie: member.cookie, body: { text: 'desktop.example', target: 'DIRECT' },
    }),
  ]);
  assert.deepEqual(updates.map(({ status }) => status), [201, 201]);
  const subPrefix = `/sub/${profile.id}`;
  const subUrl = `${subPrefix}/${selected.token}/clash.yaml`;
  const sub = await request(subUrl);
  const subYaml = await sub.text();
  assert.equal(sub.status, 200);
  assert.match(subYaml, /phone\.example/);
  assert.doesNotMatch(subYaml, /desktop\.example|legacy\.example/);
  assert.equal((await request(`${subPrefix}/${member.state.token}/clash.yaml`)).status, 401);
  assert.equal((await request(`${subPrefix}/clash.yaml`, { cookie: member.cookie })).status, 401);
  assert.equal(redactUrl(subUrl), '/sub/***/clash.yaml');

  const backup = await (await request('/api/backup', { cookie: member.cookie })).json();
  for (const key of ['users', 'profiles', 'adminAuth', 'account']) assert.equal(backup[key], undefined);
  const imported = await request(`/api/backup/import${scope}`, { method: 'POST', body: backup, cookie: member.cookie });
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).token, selected.token);

  const reset = await request(`/api/token/reset${scope}`, { method: 'POST', cookie: member.cookie });
  const resetState = await reset.json();
  assert.equal(reset.status, 200);
  assert.notEqual(resetState.token, selected.token);
  assert.equal((await request(subUrl)).status, 401);
  const freshUrl = `${subPrefix}/${resetState.token}/clash.yaml`;
  assert.match(await (await request(freshUrl)).text(), /desktop\.example/);
  assert.equal((await request(legacyUrl)).status, 200);
  assert.equal((await request(`/sub/${member.state.profileId}/${member.state.token}/clash.yaml`)).status, 200);

  const reloaded = new ConfigStore(dataPath, { adminKey });
  await reloaded.init();
  assert.equal(await reloaded.verifyAccountPassword(reloaded.findAccount('member-one'), memberPassword), true);
  assert.equal(reloaded.getProfileStore(profile.id).getState().token, resetState.token);
  assert.ok(reloaded.listProfiles(member.state.account.id).some(({ id, name }) => id === profile.id && name === '手机'));

  // 其他配置的备份可以复制节点和规则，目标配置沿用自己的现有密钥。
  const crossImport = await request('/api/backup/import', { method: 'POST', body: backup, cookie: admin.cookie });
  assert.equal(crossImport.status, 200);
  assert.equal((await crossImport.json()).token, legacy.token);
  assert.match(await (await request(legacyUrl)).text(), /desktop\.example/);
  assert.equal((await request(`/sub/${backup.token}/clash.yaml`)).status, 401);

  assert.equal((await request(`/api/profiles/${profile.id}`, { method: 'DELETE', cookie: member.cookie })).status, 200);
  assert.equal((await request(freshUrl)).status, 401);
  const missing = await request(`/api/state${scope}`, { cookie: member.cookie });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'PROFILE_NOT_FOUND');
  assert.equal((await request(`/api/profiles/${member.state.profileId}`, {
    method: 'DELETE', cookie: member.cookie,
  })).status, 409);
});

it('单账号共享节点池支持多套配置按需勾选编排、一键克隆与元数据管理', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-pool-'));
  const dataPath = path.join(dir, 'data.json');
  const adminKey = 'pool-orchestration-admin'.repeat(10);
  const store = new ConfigStore(dataPath, { adminKey });
  await store.init();
  const server = createApp({ store });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  function request(url, { method = 'GET', body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(base + url, { method, headers, body: JSON.stringify(body) });
  }

  const loginRes = await request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: adminKey },
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // 1. 在账号共享池添加 2 条手动前置 + 2 条住宅代理
  const upA = await (await request('/api/upstreams/manual', {
    method: 'POST',
    cookie,
    body: { name: 'VPS-A', type: 'socks5', server: '1.1.1.1', port: 1080 },
  })).json();
  const upB = await (await request('/api/upstreams/manual', {
    method: 'POST',
    cookie,
    body: { name: 'VPS-B', type: 'socks5', server: '2.2.2.2', port: 1080 },
  })).json();
  const manualA = upB.manualUpstreams.find((item) => item.name === 'VPS-A');
  const manualB = upB.manualUpstreams.find((item) => item.name === 'VPS-B');
  assert.ok(manualA && manualB);

  const resAdded = await (await request('/api/residential/batch', {
    method: 'POST',
    cookie,
    body: {
      text: '100.1.1.1:10800:u1:p1\n100.2.2.2:10800:u2:p2',
      protocol: 'socks5',
      dialerMode: 'node',
      dialerTargetId: manualA.id,
    },
  })).json();
  assert.equal(resAdded.addedCount, 2);
  const [res1, res2] = resAdded.state.residentialProxies;

  // 2. 在默认配置添加一条专属自定义规则
  await request('/api/routing/custom/batch', {
    method: 'POST',
    cookie,
    body: { text: 'work-only.example', target: 'DIRECT' },
  });

  // 3. 创建新配置「美区电商」（自定义编排：只选 res2 + manualB，且验证 res2 固定前置 manualA 未被选中时自动安全降级为前置中转组）
  const createdRes = await request('/api/profiles', {
    method: 'POST',
    cookie,
    body: {
      name: '美区电商',
      tag: '电商',
      description: '仅使用二号住宅与 VPS-B',
    },
  });
  assert.equal(createdRes.status, 201);
  const { profile: shopProfile } = await createdRes.json();
  assert.equal(shopProfile.tag, '电商');

  const updateSelRes = await request(`/api/profiles/${shopProfile.id}`, {
    method: 'PUT',
    cookie,
    body: {
      selection: {
        mode: 'custom',
        residentialIds: [res2.id],
        manualUpstreamIds: [manualB.id],
        remoteSubscriptionIds: [],
      },
    },
  });
  assert.equal(updateSelRes.status, 200);
  const updateSelBody = await updateSelRes.json();
  assert.equal(updateSelBody.state.summary.residentialTotal, 1);
  assert.equal(updateSelBody.state.summary.upstreamTotal, 1);

  // 校验订阅输出仅含 res2 与 VPS-B，不含 res1 与 VPS-A，且 res2 的 dialer-proxy 安全降级为「⚡ 前置中转」
  const shopYaml = await (await request(`/sub/${shopProfile.id}/${updateSelBody.state.token}/clash.yaml`)).text();
  assert.match(shopYaml, new RegExp(res2.name));
  assert.doesNotMatch(shopYaml, new RegExp(res1.name));
  assert.match(shopYaml, /VPS-B/);
  assert.doesNotMatch(shopYaml, /VPS-A/);
  assert.match(shopYaml, /dialer-proxy: ⚡ 前置中转/);

  // 4. 一键克隆「美区电商」配置，验证编排选择与元数据保留且订阅密钥独立
  const clonedRes = await request('/api/profiles', {
    method: 'POST',
    cookie,
    body: {
      name: '美区电商副本',
      tag: '电商',
      sourceProfileId: shopProfile.id,
      copyRouting: true,
      copySelection: true,
    },
  });
  assert.equal(clonedRes.status, 201);
  const { profile: clonedProfile, profiles: allProfiles } = await clonedRes.json();
  assert.equal(allProfiles.length, 3);
  const clonedState = await (await request(`/api/state?profile=${clonedProfile.id}`, { cookie })).json();
  assert.notEqual(clonedState.token, updateSelBody.state.token);
  assert.equal(clonedState.selection.mode, 'custom');
  assert.deepEqual(clonedState.selection.residentialIds, [res2.id]);
  assert.deepEqual(clonedState.selection.manualUpstreamIds, [manualB.id]);

  // 5. 校验账号池去重枚举 poolStores()：同一账号 3 套配置只返回 1 个共享池代表
  assert.equal(store.poolStores().length, 1);
});
