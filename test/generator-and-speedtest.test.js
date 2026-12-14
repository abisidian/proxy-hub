import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import yaml from 'js-yaml';
import { createDefaultPresetStates, ROUTING_TARGETS } from '../src/parsers/routing.js';
import {
  buildIsolatedMihomoConfig,
  buildResidentialProxyForTest,
  resolveMihomoBinary,
} from '../src/speedtest/mihomo-tester.js';
import { validateBackupPayload } from '../src/store.js';
import { resolveAndValidateTarget } from '../src/subscription/fetcher.js';
import {
  generateClashYaml,
  generateResidentialProviderYaml,
  generateStashOverrideYaml,
  GROUP_NAMES,
} from '../src/subscription/generator.js';

/**
 * 构造用于订阅生成测试的典型完整状态
 */
function buildSampleState() {
  return {
    version: 1,
    token: 'test-token-1234567890abcdef',
    manualUpstreams: [
      {
        id: 'up_1',
        name: '美国节点',
        enabled: true,
        config: {
          name: '美国节点',
          type: 'trojan',
          server: 'vps1.example.com',
          port: 443,
          password: 'secret-vps-password',
        },
      },
      {
        id: 'up_disabled',
        name: '已停用VPS',
        enabled: false,
        config: {
          name: '已停用VPS',
          type: 'trojan',
          server: 'vps2.example.com',
          port: 443,
          password: 'disabled-password',
        },
      },
    ],
    remoteSubscriptions: [
      {
        id: 'sub_1',
        name: 'Cherry',
        url: 'https://cherry.example.com/sub',
        enabled: true,
        includeKeywords: '美国',
        excludeKeywords: '过期',
        cachedNodes: [
          // 故意与手动节点重名，验证自动去重追加 #2
          {
            name: '美国节点',
            type: 'ss',
            server: 'cherry1.example.com',
            port: 8388,
            cipher: 'aes-256-gcm',
            password: 'c1',
          },
          {
            name: '美国-过期提示',
            type: 'ss',
            server: 'cherry2.example.com',
            port: 8388,
            cipher: 'aes-256-gcm',
            password: 'c2',
          },
        ],
      },
    ],
    residentialProxies: [
      {
        id: 'res_1',
        name: '住宅-LA',
        protocol: 'socks5',
        server: '38.145.10.20',
        port: 10800,
        username: 'u1',
        password: 'p1',
        udp: true,
        dialerMode: 'group',
        dialerTargetId: '',
        enabled: true,
      },
      {
        id: 'res_2',
        name: '住宅-LA', // 故意重名
        protocol: 'http',
        tls: true,
        server: '38.145.10.21',
        port: 8443,
        username: 'u2',
        password: 'p2',
        udp: false,
        dialerMode: 'node',
        dialerTargetId: 'up_1',
        enabled: true,
      },
      {
        id: 'res_3',
        name: '住宅-直连',
        protocol: 'socks5',
        server: '38.145.10.22',
        port: 10800,
        username: '',
        password: '',
        udp: true,
        dialerMode: 'direct',
        dialerTargetId: '',
        enabled: true,
      },
    ],
    routing: {
      presets: createDefaultPresetStates(),
      customRules: [
        {
          id: 'rule_1',
          ruleType: 'DOMAIN-SUFFIX',
          pattern: 'stripe.com',
          noResolve: false,
          target: ROUTING_TARGETS.RESIDENTIAL,
          enabled: true,
        },
        {
          // 覆盖预设中的 claude.ai，将其改为走前置中转，验证自定义优先级高于预设且不重复
          id: 'rule_2',
          ruleType: 'DOMAIN-SUFFIX',
          pattern: 'claude.ai',
          noResolve: false,
          target: ROUTING_TARGETS.UPSTREAM,
          enabled: true,
        },
      ],
    },
  };
}

describe('订阅 YAML 生成与链式注入校验', () => {
  it('生成合法的完整聚合 Clash YAML，含去重、dialer-proxy 注入与分流规则优先级', () => {
    const state = buildSampleState();
    const text = generateClashYaml(state);
    assert.match(text, /Copyright \(c\) 2018-2019 V2Ray/);
    const doc = yaml.load(text);

    assert.equal(doc.mode, 'rule');
    assert.equal(Array.isArray(doc.proxies), true);
    assert.equal(doc.proxies.length, 5);

    const names = doc.proxies.map((p) => p.name);
    assert.equal(new Set(names).size, names.length, '所有节点名必须全局唯一');
    assert.equal(names.includes('美国节点'), true);
    assert.equal(names.includes('美国节点 #2'), true);
    assert.equal(names.includes('住宅-LA'), true);
    assert.equal(names.includes('住宅-LA #2'), true);

    const resGroup = doc.proxies.find((p) => p.name === '住宅-LA');
    assert.equal(resGroup['dialer-proxy'], GROUP_NAMES.UPSTREAM);

    const resFixed = doc.proxies.find((p) => p.name === '住宅-LA #2');
    assert.equal(resFixed['dialer-proxy'], '美国节点');
    assert.equal(resFixed.tls, true);

    const resDirect = doc.proxies.find((p) => p.name === '住宅-直连');
    assert.equal(resDirect['dialer-proxy'], undefined);

    const groupNames = doc['proxy-groups'].map((g) => g.name);
    assert.deepEqual(groupNames, [
      GROUP_NAMES.SELECT,
      GROUP_NAMES.RESIDENTIAL,
      GROUP_NAMES.UPSTREAM,
      GROUP_NAMES.AI,
      GROUP_NAMES.FINAL,
    ]);

    const aiGroup = doc['proxy-groups'].find((g) => g.name === GROUP_NAMES.AI);
    assert.equal(aiGroup.proxies[0], GROUP_NAMES.SELECT);

    // 绝不可将 Clash/Mihomo/Stash 的 Fake-IP 网段 (198.18.0.0/15) 设为 DIRECT，否则 TUN 模式下域名规则会被截胡
    assert.equal(
      doc.rules.some((rule) => rule.includes('198.18.0.0/15')),
      false,
      '规则列表不得包含 198.18.0.0/15 DIRECT 规则',
    );

    // 验证国内域名规则随订阅下发，启动时不依赖远程规则源。
    assert.equal(doc['rule-providers'], undefined);
    const stripeIdx = doc.rules.indexOf(`DOMAIN-SUFFIX,stripe.com,${GROUP_NAMES.RESIDENTIAL}`);
    const claudeCustomIdx = doc.rules.indexOf(`DOMAIN-SUFFIX,claude.ai,${GROUP_NAMES.UPSTREAM}`);
    const companyIdx = doc.rules.indexOf('DOMAIN-SUFFIX,iguming.net,DIRECT');
    const openaiIdx = doc.rules.indexOf(`DOMAIN-SUFFIX,openai.com,${GROUP_NAMES.SELECT}`);
    const localCnIdx = doc.rules.indexOf('DOMAIN-SUFFIX,bilibili.com,DIRECT');
    const browserLeaksPresetIdx = doc.rules.indexOf(`DOMAIN-SUFFIX,browserleaks.com,${GROUP_NAMES.SELECT}`);
    const browserLeaksFallbackIdx = doc.rules.indexOf(`DOMAIN-SUFFIX,browserleaks.com,${GROUP_NAMES.FINAL}`);
    const cnCdnIdx = doc.rules.indexOf('DOMAIN-SUFFIX,hdslb.com,DIRECT');
    const geoipIdx = doc.rules.indexOf('GEOIP,CN,DIRECT,no-resolve');
    const matchIdx = doc.rules.indexOf(`MATCH,${GROUP_NAMES.FINAL}`);

    assert.ok(stripeIdx > 0);
    assert.ok(claudeCustomIdx > 0);
    assert.ok(stripeIdx < companyIdx);
    assert.ok(claudeCustomIdx < openaiIdx);
    assert.ok(openaiIdx < browserLeaksFallbackIdx);
    assert.ok(browserLeaksPresetIdx > 0 && browserLeaksPresetIdx < browserLeaksFallbackIdx);
    assert.ok(browserLeaksFallbackIdx < localCnIdx);
    assert.ok(localCnIdx < cnCdnIdx);
    assert.ok(cnCdnIdx < geoipIdx);
    assert.ok(doc.rules.includes('DOMAIN-SUFFIX,360buyimg.com,DIRECT'));
    assert.ok(geoipIdx < matchIdx);
    // 确保 claude.ai 没有重复落入预设规则
    assert.equal(
      doc.rules.filter((r) => r.startsWith('DOMAIN-SUFFIX,claude.ai,')).length,
      1,
    );
  });

  it('关闭 IP 检测预设后使用最终策略，自定义规则仍然优先', () => {
    const state = buildSampleState();
    state.routing.presets.find((preset) => preset.id === 'ipcheck').enabled = false;
    state.routing.customRules.push({
      id: 'rule_ipcheck',
      ruleType: 'DOMAIN',
      pattern: 'whoami.akamai.net',
      target: ROUTING_TARGETS.UPSTREAM,
      enabled: true,
    });
    const { rules } = yaml.load(generateClashYaml(state));

    assert.equal(rules.find((rule) => rule.startsWith('DOMAIN-SUFFIX,browserleaks.com,')), `DOMAIN-SUFFIX,browserleaks.com,${GROUP_NAMES.FINAL}`);
    assert.equal(rules.find((rule) => rule.startsWith('DOMAIN-SUFFIX,ifconfig.cc,')), `DOMAIN-SUFFIX,ifconfig.cc,${GROUP_NAMES.FINAL}`);
    assert.equal(rules.find((rule) => rule.startsWith('DOMAIN,whoami.akamai.net,')), `DOMAIN,whoami.akamai.net,${GROUP_NAMES.UPSTREAM}`);
  });

  it('内置 Claude 与 Google 默认走住宅出口，PayPal 等其余预设默认走节点选择且支持关键词模糊匹配', () => {
    const state = buildSampleState();
    const enabledDoc = yaml.load(generateClashYaml(state));

    assert.ok(enabledDoc.rules.includes(`DOMAIN-KEYWORD,claude,${GROUP_NAMES.RESIDENTIAL}`));
    assert.ok(enabledDoc.rules.includes(`DOMAIN-KEYWORD,google,${GROUP_NAMES.RESIDENTIAL}`));
    assert.ok(enabledDoc.rules.includes(`DOMAIN-KEYWORD,paypal,${GROUP_NAMES.SELECT}`));
    assert.ok(enabledDoc.rules.includes(`DOMAIN-SUFFIX,paypal.com,${GROUP_NAMES.SELECT}`));
    assert.ok(enabledDoc.rules.includes(`DOMAIN-SUFFIX,recaptcha.net,${GROUP_NAMES.RESIDENTIAL}`));
    assert.equal(
      enabledDoc.rules.filter((r) => r.startsWith('DOMAIN-SUFFIX,recaptcha.net,')).length,
      1,
    );

    const disabledState = buildSampleState();
    disabledState.routing.presets = disabledState.routing.presets.map((item) => (
      item.id === 'paypal' ? { ...item, enabled: false } : item
    ));
    const disabledDoc = yaml.load(generateClashYaml(disabledState));

    assert.equal(disabledDoc.rules.some((r) => r.includes('paypal.com')), false);
    assert.ok(disabledDoc.rules.includes(`DOMAIN-SUFFIX,recaptcha.net,${GROUP_NAMES.RESIDENTIAL}`));
  });

  it('生成仅住宅节点 Provider YAML 且仅包含 proxies 列表', () => {
    const state = buildSampleState();
    const text = generateResidentialProviderYaml(state);
    const doc = yaml.load(text);

    assert.deepEqual(Object.keys(doc), ['proxies']);
    assert.equal(doc.proxies.length, 3);
    assert.equal(doc.proxies[0]['dialer-proxy'], GROUP_NAMES.UPSTREAM);
  });

  it('生成合法的 Stash Override (.stoverride) YAML 且包含自定义与预设分流规则', () => {
    const state = buildSampleState();
    const text = generateStashOverrideYaml(state);
    const doc = yaml.load(text);

    assert.ok(doc.name);
    assert.equal(doc.proxies.length, 5);
    assert.ok(doc['proxy-groups'].some((g) => g.name === GROUP_NAMES.RESIDENTIAL));
    assert.ok(doc['proxy-groups'].some((g) => g.name === GROUP_NAMES.UPSTREAM));
    assert.ok(doc['proxy-groups'].some((g) => g.name === GROUP_NAMES.SELECT));
    assert.ok(doc.rules.includes(`DOMAIN-SUFFIX,stripe.com,${GROUP_NAMES.RESIDENTIAL}`));
    assert.ok(doc.rules.includes('DOMAIN-SUFFIX,iguming.net,DIRECT'));
    assert.equal(doc['rule-providers'], undefined);
    assert.equal(doc.rules.includes('DOMAIN-SUFFIX,hdslb.com,DIRECT'), false);
  });

  it('空节点状态下策略组自动填充 DIRECT 保证客户端 100% 可加载', () => {
    const emptyState = {
      version: 1,
      token: 'empty-token-1234567890',
      manualUpstreams: [],
      remoteSubscriptions: [],
      residentialProxies: [],
      routing: { presets: createDefaultPresetStates(), customRules: [] },
    };
    const doc = yaml.load(generateClashYaml(emptyState));
    for (const group of doc['proxy-groups']) {
      assert.ok(group.proxies.length > 0, `策略组 ${group.name} 不能为空`);
    }
  });
});

describe('隔离 Mihomo 测速配置与内核探测', () => {
  it('生成的隔离配置强制关闭 TUN 与 allow-lan 并正确注入链式 dialer-proxy', () => {
    const resProxy = buildResidentialProxyForTest(
      {
        protocol: 'socks5',
        server: '38.145.10.20',
        port: 10800,
        username: 'u1',
        password: 'p1',
        udp: true,
      },
      'RES_TARGET',
      'UP_HOP',
    );
    const cfg = buildIsolatedMihomoConfig({
      mixedPort: 45123,
      controllerPort: 45124,
      secret: 'random-secret',
      proxies: [
        { name: 'UP_HOP', type: 'trojan', server: 'vps.example.com', port: 443, password: 'p' },
        resProxy,
      ],
      targetProxyName: 'RES_TARGET',
    });

    assert.equal(cfg['allow-lan'], false);
    assert.equal(cfg['bind-address'], '127.0.0.1');
    assert.equal(cfg.tun.enable, false);
    assert.equal(cfg['external-controller'], '127.0.0.1:45124');
    assert.equal(cfg.proxies[1]['dialer-proxy'], 'UP_HOP');

    const dumped = yaml.dump(cfg);
    const reparsed = yaml.load(dumped);
    assert.equal(reparsed['mixed-port'], 45123);
  });

  it('可在本机自动识别出当前 CPU 架构可运行的 Mihomo 内核', async () => {
    const bin = await resolveMihomoBinary();
    assert.ok(bin.length > 0);
  });

  it('HTTPS 住宅代理在测速配置中保留 tls: true 不降级明文', () => {
    const p = buildResidentialProxyForTest(
      { protocol: 'http', tls: true, server: 'resi.example.com', port: 443, username: 'u', password: 'p' },
      'RES_HTTPS',
      null,
    );
    assert.equal(p.type, 'http');
    assert.equal(p.tls, true);
  });
});

describe('SSRF 防护与备份导入严格校验', () => {
  it('拒绝访问回环、内网、链路本地与字面 Fake-IP 地址', async () => {
    for (const host of ['127.0.0.1', '10.0.0.10', '169.254.169.254', 'localhost', '::1', '198.18.0.1']) {
      await assert.rejects(() => resolveAndValidateTarget(host));
    }
  });

  it('拒绝空对象、损坏结构与悬空前置引用的备份导入', () => {
    assert.throws(() => validateBackupPayload({}));
    assert.throws(() => validateBackupPayload({ version: 1, token: 'short' }));

    const badRef = buildSampleState();
    badRef.residentialProxies[1].dialerTargetId = 'up_missing';
    assert.throws(() => validateBackupPayload(badRef));

    const valid = buildSampleState();
    const cleaned = validateBackupPayload(valid);
    assert.equal(cleaned.residentialProxies.length, 3);
    assert.equal(cleaned.residentialProxies[1].tls, true);
  });
});
