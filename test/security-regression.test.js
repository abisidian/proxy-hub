import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createApp } from '../src/app.js';
import {
  resetSpeedtestShutdownForTest,
  shutdownAllSpeedtests,
  testUpstreamsLatencyBatch,
} from '../src/speedtest/mihomo-tester.js';
import { ConfigStore } from '../src/store.js';
import { createStashProfileLoader, fetchRemoteSubscription, isBlockedIpv4 } from '../src/subscription/fetcher.js';

it('Stash 旧配置从最后一次成功起最多使用一天，重试失败不会续期', async (t) => {
  const start = 1_800_000_000_000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  let available = true;
  const load = createStashProfileLoader(async () => {
    if (!available) throw new Error('模拟源不可用');
    return {
      ok: true,
      async text() {
        return 'proxies: [{name: sample, type: socks5, server: proxy.example, port: 1080}]';
      },
    };
  });
  const state = { remoteSubscriptions: [{ id: 'demo', url: 'https://sub.example/profile' }] };
  await load(state);
  available = false;
  now = start + 24 * 60 * 60 * 1000 - 1;
  assert.equal((await load(state)).state.remoteSubscriptions[0].cachedNodes[0].name, 'sample');
  now += 1;
  await assert.rejects(() => load(state), /Stash 订阅源暂时无法获取/);
});

describe('真实默认订阅拉取客户端回归测试（Node v22 lookup all + 重定向 + gzip + 10MB 流式截断）', () => {
  let mockOriginServer;
  let originPort;
  let prevAllowedHosts;
  let prevFakeIp;

  before(async () => {
    prevAllowedHosts = process.env.PROXY_HUB_ALLOWED_PRIVATE_HOSTS;
    prevFakeIp = process.env.PROXY_HUB_ALLOW_FAKE_IP;
    process.env.PROXY_HUB_ALLOWED_PRIVATE_HOSTS = '127.0.0.1,localhost';
    delete process.env.PROXY_HUB_ALLOW_FAKE_IP;

    mockOriginServer = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/gzip-sub' });
        res.end('redirecting');
        return;
      }
      if (req.url === '/gzip-sub') {
        const payload = `
proxies:
  - name: "RealClient-US-01"
    type: trojan
    server: us-real.example.com
    port: 443
    password: secret
`;
        const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'text/yaml; charset=utf-8',
          'Content-Encoding': 'gzip',
        });
        res.end(compressed);
        return;
      }
      if (req.url === '/oversize-gzip') {
        // 11 MB 零字节经 gzip 压缩后极小，用来验证是按解压后真实流式字节数截断
        const hugeCompressed = zlib.gzipSync(Buffer.alloc(11 * 1024 * 1024, 0x41));
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip',
        });
        res.end(hugeCompressed);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => mockOriginServer.listen(0, '127.0.0.1', resolve));
    originPort = mockOriginServer.address().port;
  });

  after(async () => {
    if (mockOriginServer) {
      await new Promise((resolve) => mockOriginServer.close(resolve));
    }
    if (prevAllowedHosts === undefined) {
      delete process.env.PROXY_HUB_ALLOWED_PRIVATE_HOSTS;
    } else {
      process.env.PROXY_HUB_ALLOWED_PRIVATE_HOSTS = prevAllowedHosts;
    }
    if (prevFakeIp === undefined) {
      delete process.env.PROXY_HUB_ALLOW_FAKE_IP;
    } else {
      process.env.PROXY_HUB_ALLOW_FAKE_IP = prevFakeIp;
    }
  });

  it('通过默认固定 IP 客户端完成域名解析、302 重定向与 gzip 解压拉取', async () => {
    const result = await fetchRemoteSubscription(`http://localhost:${originPort}/redirect`);
    assert.equal(result.format, 'clash-yaml');
    assert.equal(result.proxies.length, 1);
    assert.equal(result.proxies[0].name, 'RealClient-US-01');
  });

  it('按解压后流式字节数在超过 10MB 时立即中止高压缩响应', async () => {
    await assert.rejects(
      () => fetchRemoteSubscription(`http://localhost:${originPort}/oversize-gzip`),
      /10MB/,
    );
  });

  it('默认禁用 Fake-IP 网段 (198.18.0.0/15)', () => {
    assert.equal(isBlockedIpv4('198.18.0.13', false), true);
  });
});

describe('统一认证限流、Host 白名单、Origin 协议匹配与测速停机交错回归', () => {
  let tempDir;
  let server;
  let baseUrl;
  let port;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-hub-sec-test-'));
    const store = new ConfigStore(path.join(tempDir, 'data.json'), { adminKey: 'valid-secret-key' });
    await store.init();
    server = createApp({ store });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    resetSpeedtestShutdownForTest();
  });

  it('拒绝跨协议 Origin（https Origin 发往 http 服务）与白名单外 Host', async () => {
    const protoMismatch = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: `https://127.0.0.1:${port}`,
      },
    });
    assert.equal(protoMismatch.status, 403);

    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/health',
          headers: { Host: 'evil.example.com' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);
  });

  it('启用 TRUST_PROXY 时拒绝来自反代的明文 HTTP 管理请求，仅放行反代确认的 HTTPS 请求', async () => {
    const prevTrust = process.env.TRUST_PROXY;
    const prevLan = process.env.PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN;
    process.env.TRUST_PROXY = '1';
    delete process.env.PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN;
    try {
      const forwardedHttp = await fetch(`${baseUrl}/api/auth/status`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          'X-Forwarded-Proto': 'http',
        },
      });
      assert.equal(forwardedHttp.status, 403);

      const forwardedHttps = await fetch(`${baseUrl}/api/auth/status`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          'X-Forwarded-Proto': 'https',
        },
      });
      assert.equal(forwardedHttps.status, 200);
    } finally {
      if (prevTrust === undefined) {
        delete process.env.TRUST_PROXY;
      } else {
        process.env.TRUST_PROXY = prevTrust;
      }
      if (prevLan === undefined) {
        delete process.env.PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN;
      } else {
        process.env.PROXY_HUB_ALLOW_INSECURE_LAN_ADMIN = prevLan;
      }
    }
  });

  it('请求头 X-Admin-Key 连续失败触发统一 429 限流（异步 scrypt 不阻塞）', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Admin-Key': `wrong-attempt-${i}` },
      });
      assert.equal(res.status, 401);
    }
    const limited = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Admin-Key': 'valid-secret-key' },
    });
    assert.equal(limited.status, 429);
  });

  it('测速异步启动与停机交错时完整回收并杜绝临时目录残留', async () => {
    resetSpeedtestShutdownForTest();
    const beforeTmp = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('proxy-hub-mihomo-'));

    const runPromise = testUpstreamsLatencyBatch([
      {
        key: 'race:1',
        displayName: 'RaceNode',
        config: { name: 'RaceNode', type: 'socks5', server: '127.0.0.1', port: 1 },
      },
    ]);

    // 立即交错触发停机回收
    await new Promise((resolve) => setTimeout(resolve, 10));
    const [runSettled] = await Promise.allSettled([runPromise, shutdownAllSpeedtests()]);
    assert.ok(runSettled.status === 'rejected' || runSettled.status === 'fulfilled');

    // 停机后拒绝新测速
    await assert.rejects(
      () => testUpstreamsLatencyBatch([
        {
          key: 'after:1',
          displayName: 'AfterNode',
          config: { name: 'AfterNode', type: 'socks5', server: '127.0.0.1', port: 1 },
        },
      ]),
      /停机/,
    );

    const afterTmp = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('proxy-hub-mihomo-'));
    assert.equal(afterTmp.length, beforeTmp.length, '不得残留任何隔离测速临时目录');
    resetSpeedtestShutdownForTest();
  });
});
