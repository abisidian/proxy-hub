import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseResidentialBatch, parseResidentialLine } from '../src/parsers/residential.js';
import { parseCustomRoutingBatch, parseCustomRoutingLine, ROUTING_TARGETS } from '../src/parsers/routing.js';
import { parseShareLink, parseUpstreamInput } from '../src/parsers/share-links.js';
import { filterProxiesByKeywords, parseRemoteSubscriptionContent } from '../src/parsers/subscription.js';
import { redactUrl, sanitizeLogMeta } from '../src/utils/redact.js';

describe('住宅代理多格式解析', () => {
  it('解析 ip:port:user:pass（含密码中的冒号）与默认名称生成', () => {
    const res = parseResidentialLine('38.145.67.82:10800:us_user:pa:ss:123');
    assert.equal(res.protocol, 'socks5');
    assert.equal(res.server, '38.145.67.82');
    assert.equal(res.port, 10800);
    assert.equal(res.username, 'us_user');
    assert.equal(res.password, 'pa:ss:123');
    assert.equal(res.name, '住宅-67.82');
    assert.equal(res.udp, true);
    assert.equal(res.dialerMode, 'group');
  });

  it('解析 user:pass@ip:port、socks5://、http:// 与裸 ip:port', () => {
    const a = parseResidentialLine('alice:secret@104.221.11.19:20800', { defaultProtocol: 'http' });
    assert.equal(a.protocol, 'http');
    assert.equal(a.server, '104.221.11.19');
    assert.equal(a.port, 20800);
    assert.equal(a.username, 'alice');
    assert.equal(a.password, 'secret');

    const b = parseResidentialLine('socks5://u1:p%401@154.12.34.56:1080#美国LA');
    assert.equal(b.protocol, 'socks5');
    assert.equal(b.password, 'p@1');
    assert.equal(b.name, '美国LA');

    const c = parseResidentialLine('http://192.46.10.20:8080');
    assert.equal(c.protocol, 'http');
    assert.equal(c.username, '');
    assert.equal(c.password, '');

    const d = parseResidentialLine('198.51.100.7:9000');
    assert.equal(d.protocol, 'socks5');
    assert.equal(d.server, '198.51.100.7');
    assert.equal(d.port, 9000);

    const e = parseResidentialLine('https://u3:p3@https-resi.example.com');
    assert.equal(e.protocol, 'http');
    assert.equal(e.tls, true);
    assert.equal(e.port, 443);

    const f = parseResidentialLine('https://u4:p4@https-resi.example.com:8443');
    assert.equal(f.protocol, 'http');
    assert.equal(f.tls, true);
    assert.equal(f.port, 8443);
  });

  it('批量解析支持跳过空行与注释并报告错误行', () => {
    const raw = `
      # 注释行
      1.2.3.4:1080:u1:p1
      invalid-line-without-port
      socks5://u2:p2@5.6.7.8:2080
    `;
    const result = parseResidentialBatch(raw, { customName: '美西住宅' });
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].name, '美西住宅-1');
    assert.equal(result.items[1].name, '美西住宅-2');
    assert.equal(result.errors.length, 1);
  });
});

describe('前置节点分享链接与 YAML 解析', () => {
  it('解析 VLESS Reality、VMess、SS、Trojan、Hysteria2/hy2、TUIC 与 SOCKS5', () => {
    const vless = parseShareLink(
      'vless://11111111-2222-3333-4444-555555555555@vps.example.com:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.apple.com&fp=chrome&pbk=PUBKEY123&sid=ab12&type=tcp#%E6%90%AC%E7%93%A6%E5%B7%A5DC6',
    );
    assert.equal(vless.type, 'vless');
    assert.equal(vless.name, '搬瓦工DC6');
    assert.equal(vless.tls, true);
    assert.equal(vless.flow, 'xtls-rprx-vision');
    assert.equal(vless['reality-opts']['public-key'], 'PUBKEY123');
    assert.equal(vless['reality-opts']['short-id'], 'ab12');

    const vmessPayload = Buffer.from(
      JSON.stringify({
        v: '2',
        ps: 'VMess-US',
        add: 'vm.example.com',
        port: '443',
        id: 'aaaa-bbbb',
        aid: '0',
        scy: 'auto',
        net: 'ws',
        host: 'cdn.example.com',
        path: '/ws',
        tls: 'tls',
      }),
    ).toString('base64');
    const vmess = parseShareLink(`vmess://${vmessPayload}`);
    assert.equal(vmess.type, 'vmess');
    assert.equal(vmess.name, 'VMess-US');
    assert.equal(vmess.network, 'ws');
    assert.equal(vmess['ws-opts'].path, '/ws');
    assert.equal(vmess['ws-opts'].headers.Host, 'cdn.example.com');

    const ssUser = Buffer.from('aes-256-gcm:my-ss-pass').toString('base64');
    const ss = parseShareLink(`ss://${ssUser}@ss.example.com:8388?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dbing.com#SS-JP`);
    assert.equal(ss.type, 'ss');
    assert.equal(ss.cipher, 'aes-256-gcm');
    assert.equal(ss.password, 'my-ss-pass');
    assert.equal(ss.plugin, 'obfs');
    assert.equal(ss['plugin-opts'].host, 'bing.com');

    const trojan = parseShareLink('trojan://tr-pass@tr.example.com:443?sni=tr.example.com&allowInsecure=1#Trojan-HK');
    assert.equal(trojan.type, 'trojan');
    assert.equal(trojan.sni, 'tr.example.com');
    assert.equal(trojan['skip-cert-verify'], true);

    const hy2 = parseShareLink('hy2://hy2-secret@hy2.example.com:443?sni=hy2.example.com&obfs=salamander&obfs-password=obfspass&insecure=1#HY2-LA');
    assert.equal(hy2.type, 'hysteria2');
    assert.equal(hy2.password, 'hy2-secret');
    assert.equal(hy2.obfs, 'salamander');
    assert.equal(hy2['obfs-password'], 'obfspass');

    const tuic = parseShareLink('tuic://uuid-1:pass-1@tuic.example.com:8443?sni=tuic.example.com&congestion_control=bbr#TUIC-SG');
    assert.equal(tuic.type, 'tuic');
    assert.equal(tuic['congestion-controller'], 'bbr');

    const socks = parseShareLink('socks5://u:p@127.0.0.1:1080#LocalSocks');
    assert.equal(socks.type, 'socks5');
    assert.equal(socks.username, 'u');
  });

  it('解析 Clash YAML 节点片段', () => {
    const snippet = `
- name: 自建中转
  type: trojan
  server: vps.test.com
  port: 443
  password: secret
`;
    const parsed = parseUpstreamInput(snippet);
    assert.equal(parsed.proxies.length, 1);
    assert.equal(parsed.proxies[0].name, '自建中转');
    assert.equal(parsed.proxies[0].port, 443);
  });
});

describe('远程订阅解析与关键词过滤', () => {
  it('原生 DNS 配置允许普通别名，但拒绝超出展开限制或带循环的结构', () => {
    const proxies = 'proxies: [{name: sample, type: socks5, server: proxy.example, port: 1080}]';
    const parseDns = (dns) => parseRemoteSubscriptionContent(`${proxies}\ndns:\n${dns}`, true);
    const shared = parseDns('  nameserver: &servers [system]\n  fallback: *servers');
    assert.deepEqual(shared.networkSettings.dns, { nameserver: ['system'], fallback: ['system'] });
    assert.throws(() => parseDns('  nameserver: &self [*self]'), /循环引用/);
    assert.throws(() => parseDns(`  nameserver: ['${'x'.repeat(140_000)}']`), /字符串/);
    assert.throws(() => parseDns(`  nameserver: ${'['.repeat(26)}system${']'.repeat(26)}`), /层级/);
    const items = Array.from({ length: 65 }, () => '*rows').join(', ');
    const rows = Array.from({ length: 65 }, () => 'system').join(', ');
    assert.throws(() => parseDns(`  nameserver: &rows [${rows}]\n  fallback: [${items}]`), /条目/);
  });

  it('解析 Clash YAML 订阅并按包含/排除关键词过滤', () => {
    const clashYaml = `
proxies:
  - name: "美国 01 | 高速"
    type: trojan
    server: us1.airport.test
    port: 443
    password: p1
  - name: "香港 01 | 剩余流量提示"
    type: trojan
    server: hk1.airport.test
    port: 443
    password: p2
  - name: "US-LA-02"
    type: ss
    server: us2.airport.test
    port: 8388
    cipher: aes-128-gcm
    password: p3
`;
    const parsed = parseRemoteSubscriptionContent(clashYaml);
    assert.equal(parsed.format, 'clash-yaml');
    assert.equal(parsed.proxies.length, 3);

    const filtered = filterProxiesByKeywords(parsed.proxies, '美国,US', '剩余,过期');
    assert.equal(filtered.length, 2);
    assert.deepEqual(
      filtered.map((n) => n.name),
      ['美国 01 | 高速', 'US-LA-02'],
    );
  });

  it('解析 Base64 编码节点列表订阅', () => {
    const links = [
      'trojan://p1@a.example.com:443#US-01',
      'hy2://p2@b.example.com:443#SG-01',
    ].join('\n');
    const b64 = Buffer.from(links, 'utf8').toString('base64');
    const parsed = parseRemoteSubscriptionContent(b64);
    assert.equal(parsed.format, 'base64');
    assert.equal(parsed.proxies.length, 2);
    assert.equal(parsed.proxies[0].name, 'US-01');
    assert.equal(parsed.proxies[1].type, 'hysteria2');
  });
});

describe('自定义网站分流规则解析与脱敏工具', () => {
  it('自动识别网址、域名、通配域名、关键词、IP/CIDR 与标准 Clash 规则', () => {
    const r1 = parseCustomRoutingLine('https://www.stripe.com/dashboard?id=1', {
      target: ROUTING_TARGETS.RESIDENTIAL,
    });
    assert.equal(r1.ruleType, 'DOMAIN-SUFFIX');
    assert.equal(r1.pattern, 'stripe.com');

    const r2 = parseCustomRoutingLine('*.claude.ai', { target: ROUTING_TARGETS.RESIDENTIAL });
    assert.equal(r2.ruleType, 'DOMAIN-SUFFIX');
    assert.equal(r2.pattern, 'claude.ai');

    const r3 = parseCustomRoutingLine('anthropic', { target: ROUTING_TARGETS.UPSTREAM });
    assert.equal(r3.ruleType, 'DOMAIN-KEYWORD');
    assert.equal(r3.pattern, 'anthropic');

    const r4 = parseCustomRoutingLine('1.1.1.1', { target: ROUTING_TARGETS.DIRECT });
    assert.equal(r4.ruleType, 'IP-CIDR');
    assert.equal(r4.pattern, '1.1.1.1/32');
    assert.equal(r4.noResolve, true);

    const r5 = parseCustomRoutingLine('DOMAIN,api.openai.com', { target: ROUTING_TARGETS.RESIDENTIAL });
    assert.equal(r5.ruleType, 'DOMAIN');
    assert.equal(r5.pattern, 'api.openai.com');

    const batch = parseCustomRoutingBatch('claude.ai\nhttps://x.com/home\n# comment\n');
    assert.equal(batch.items.length, 2);
    assert.equal(batch.errors.length, 0);

    const kwRule = parseCustomRoutingLine('https://accounts.apple.com/login', {
      target: ROUTING_TARGETS.SELECT,
      matchMode: 'keyword',
    });
    assert.equal(kwRule.ruleType, 'DOMAIN-KEYWORD');
    assert.equal(kwRule.pattern, 'apple');
  });

  it('敏感信息脱敏不泄露 URL 路径令牌、fragment、查询参数、账密与订阅 Token', () => {
    const redacted = redactUrl('https://user:superpass@sub.airport.com/link/secretPathToken999?token=abc#fragSecret');
    assert.equal(redacted, 'https://sub.airport.com');
    assert.equal(redacted.includes('superpass'), false);
    assert.equal(redacted.includes('secretPathToken999'), false);
    assert.equal(redacted.includes('abc'), false);
    assert.equal(redacted.includes('fragSecret'), false);

    assert.equal(redactUrl('/sub/secretToken/clash.yaml?x=1'), '/sub/***/clash.yaml');

    const meta = sanitizeLogMeta({ password: 'p1', token: 't1', url: 'https://a.com/secret/path?key=secret' });
    assert.equal(meta.password, '***');
    assert.equal(meta.token, '***');
    assert.equal(meta.url, 'https://a.com');
  });
});
