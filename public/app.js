/**
 * Proxy Hub 前端交互控制器
 * 负责 4 个核心视图的状态渲染、REST API 交互、隔离测速触发、
 * 本地离线二维码生成、YAML 预览与编辑/确认弹窗管理。
 */

(() => {
  const TAB_TITLES = {
    overview: '总览与订阅',
    residential: '住宅 IP 管理',
    upstream: '前置节点管理',
    rules: '网站分流规则',
  };

  const appState = {
    data: null,
    profileId: new URL(window.location.href).searchParams.get('profile'),
    activeTab: 'overview',
    selectedOrigin: '',
    tokenVisible: false,
    expandedSubs: new Set(),
    residentialUpstreamChoice: {},
    testingKeys: new Set(),
    batchTestingLatency: false,
  };

  let toastTimer = null;
  let previewDebounceTimer = null;
  const kiwiVmTimeFormat = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const kiwiVmNumberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

  /**
   * HTML 转义，防止节点名或备注中含特殊字符引起 XSS
   * @param {unknown} raw 原始字符串
   * @returns {string} 转义后的安全文本
   */
  function escapeHtml(raw) {
    return String(raw ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 对字符串做脱敏掩码显示（保留头尾各 3 位）
   * @param {string} secret 原始密钥
   * @returns {string} 脱敏掩码
   */
  function maskToken(secret) {
    const text = String(secret || '');
    if (text.length <= 8) {
      return '******';
    }
    return `${text.slice(0, 4)}...${text.slice(-4)}`;
  }

  /**
   * 对 IPv4 中间段做轻度掩码展示，兼顾识别度与隐私
   * @param {string} host 主机名或 IP
   * @returns {string} 展示文本
   */
  function formatHostDisplay(host) {
    const parts = String(host || '').split('.');
    if (parts.length === 4 && parts.every((seg) => /^\d+$/.test(seg))) {
      return `${parts[0]}.${parts[1]}.•••.${parts[3]}`;
    }
    return String(host || '');
  }

  /**
   * 格式化 ISO 时间为易读本地时间
   * @param {string|null} iso 时间戳
   * @returns {string}
   */
  function formatTime(iso) {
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

  /**
   * 格式化节点协议标签名称
   * @param {object} config 节点配置
   * @returns {string}
   */
  function formatUpstreamProtoBadge(config) {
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
   * 显示底部 Toast 轻提示
   * @param {string} message 提示内容
   */
  function showToast(message) {
    const el = document.getElementById('toast');
    el.textContent = message;
    el.classList.add('show');
    if (toastTimer) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, 2600);
  }

  /**
   * 显示或隐藏账号登录层
   * @param {boolean} show 是否显示锁屏
   */
  function setAuthGateVisible(show) {
    const gate = document.getElementById('authGate');
    gate.hidden = !show;
    for (const area of document.querySelectorAll('body > header, body > nav, body > main, body > footer, .a-sub-nav')) {
      area.inert = show;
    }
    if (show) {
      document.getElementById('authError').hidden = true;
      closeModal();
      document.getElementById('authPassword').value = '';
      document.getElementById('authUsername').focus();
    }
  }

  /** 将当前配置固定到 API URL，覆盖下载备份等直接导航的场景。 */
  function profileUrl(path, profileId = appState.profileId) {
    const url = new URL(path, window.location.origin);
    if (profileId !== null) url.searchParams.set('profile', profileId);
    return `${url.pathname}${url.search}`;
  }

  /** 切换配置时加载新页面，清除上套配置的表单和测速状态。 */
  function navigateToProfile(profileId) {
    window.location.assign(profileUrl('/', profileId));
  }

  /**
   * 统一封装 JSON API 请求（遇到 401 AUTH_REQUIRED 自动切至解锁登录屏）
   * @param {string} url 请求路径
   * @param {RequestInit} [options] 请求选项
   * @returns {Promise<any>}
   */
  async function apiRequest(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(profileUrl(url), { ...options, headers, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && data.code === 'AUTH_REQUIRED') {
      setAuthGateVisible(true);
      const authErr = new Error(data.error || '请先解锁管理面板');
      authErr.code = 'AUTH_REQUIRED';
      throw authErr;
    }
    if (!response.ok) {
      const error = new Error(data.error || `请求失败 (HTTP ${response.status})`);
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }

  /**
   * 复制文本到剪贴板（兼容非 HTTPS 局域网环境的降级方案）
   * @param {string} text 待复制文本
   * @param {string} successMessage 成功提示文案
   */
  async function copyText(text, successMessage) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        document.body.removeChild(helper);
      }
      showToast(successMessage);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  }

  /**
   * 计算可用的订阅访问域名候选列表（若在 Mac 本机打开 localhost，默认优先展示局域网 IP 方便手机扫码）
   * @param {object} data 后端状态
   * @returns {Array<{ value: string, label: string }>}
   */
  function buildOriginOptions(data) {
    const port = window.location.port ? `:${window.location.port}` : '';
    const protocol = window.location.protocol || 'http:';
    const currentOrigin = window.location.origin;
    const lanIps = Array.isArray(data?.lanIps) ? data.lanIps : [];

    const options = [];
    const seen = new Set();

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
   * 获取当前用于生成订阅链接与二维码的基地址
   * @returns {string}
   */
  function getActiveOrigin() {
    if (appState.selectedOrigin) {
      return appState.selectedOrigin;
    }
    const options = buildOriginOptions(appState.data);
    return options[0]?.value || window.location.origin;
  }

  /**
   * 切换当前展示的 4 个主标签页之一
   * @param {'overview'|'residential'|'upstream'|'rules'} tab 目标标签页
   */
  function switchTab(tab) {
    appState.activeTab = tab;
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tab}`);
    });
    document.querySelectorAll('.a-nav-link, .a-mobile-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.getElementById('subNavTitle').textContent = TAB_TITLES[tab] || '总览与订阅';
    if (tab === 'upstream') updateKiwiVmPanel();
  }

  /**
   * 打开通用弹窗
   * @param {{ title: string, bodyHtml: string, footHtml?: string, onMount?: () => void }} config 弹窗配置
   */
  function openModal({ title, bodyHtml, footHtml = '', onMount }) {
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = bodyHtml;
    document.getElementById('modalFoot').innerHTML = footHtml;
    document.getElementById('modalBackdrop').hidden = false;
    if (typeof onMount === 'function') {
      onMount();
    }
  }

  /**
   * 关闭当前弹窗
   */
  function closeModal() {
    document.getElementById('modalBackdrop').hidden = true;
    document.getElementById('modalBody').innerHTML = '';
    document.getElementById('modalFoot').innerHTML = '';
  }

  /**
   * 打开操作确认弹窗（替代浏览器原生 confirm）
   * @param {{ title: string, message: string, confirmText?: string, onConfirm: () => Promise<void> }} opts
   */
  function openConfirmModal({ title, message, confirmText = '确认', onConfirm }) {
    openModal({
      title,
      bodyHtml: `<p class="a-card-desc" style="font-size:15px;color:#1d1d1f;">${escapeHtml(message)}</p>`,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="modalCancelBtn">取消</button>
        <button type="button" class="a-btn-pill" id="modalConfirmBtn">${escapeHtml(confirmText)}</button>
      `,
      onMount: () => {
        document.getElementById('modalCancelBtn').addEventListener('click', closeModal);
        document.getElementById('modalConfirmBtn').addEventListener('click', async () => {
          const btn = document.getElementById('modalConfirmBtn');
          btn.disabled = true;
          try {
            await onConfirm();
            closeModal();
          } catch (err) {
            showToast(err instanceof Error ? err.message : '操作失败');
            btn.disabled = false;
          }
        });
      },
    });
  }

  /**
   * 本地离线渲染 SVG 二维码弹窗（不调用任何第三方二维码 API）
   * @param {string} title 订阅名称
   * @param {string} url 完整订阅链接
   */
  function openQrModal(title, url) {
    let svgMarkup = '';
    try {
      if (typeof window.qrcode !== 'function') {
        throw new Error('本地二维码库未加载');
      }
      const qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      svgMarkup = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
    } catch {
      svgMarkup = '<p class="a-card-desc">二维码生成失败，请直接复制下方链接。</p>';
    }

    openModal({
      title: `${title} · 扫码导入`,
      bodyHtml: `
        <div class="a-qr-stage">
          <div class="a-qr-frame">${svgMarkup}</div>
          <p class="a-card-desc">使用 iPhone Stash 或 Android FlClash 扫一扫即可导入（二维码由浏览器本地离线生成）。</p>
          <div class="a-url-box" style="width:100%;white-space:normal;word-break:break-all;">${escapeHtml(url)}</div>
        </div>
      `,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="qrCloseBtn">关闭</button>
        <button type="button" class="a-btn-pill" id="qrCopyBtn">复制链接</button>
      `,
      onMount: () => {
        document.getElementById('qrCloseBtn').addEventListener('click', closeModal);
        document.getElementById('qrCopyBtn').addEventListener('click', () => {
          copyText(url, `已复制 ${title} 链接`);
        });
      },
    });
  }

  /**
   * 打开实时 YAML 预览弹窗
   * @param {'clash'|'residential-provider'|'stash-override'} kind 订阅类型
   * @param {string} title 标题
   */
  async function openYamlPreviewModal(kind, title) {
    openModal({
      title: `${title} · YAML 实时预览`,
      bodyHtml: '<div class="a-empty">正在生成最新配置...</div>',
      footHtml: '<button type="button" class="a-btn-pearl" id="yamlCloseBtn">关闭</button>',
      onMount: () => {
        document.getElementById('yamlCloseBtn').addEventListener('click', closeModal);
      },
    });

    try {
      const data = await apiRequest(`/api/preview/${kind}`);
      const yamlText = data.yaml || '';
      openModal({
        title: `${title} (${data.filename})`,
        bodyHtml: `<pre class="a-code-preview">${escapeHtml(yamlText)}</pre>`,
        footHtml: `
          <button type="button" class="a-btn-pearl" id="yamlCloseBtn">关闭</button>
          <button type="button" class="a-btn-pill" id="yamlCopyBtn">复制 YAML</button>
        `,
        onMount: () => {
          document.getElementById('yamlCloseBtn').addEventListener('click', closeModal);
          document.getElementById('yamlCopyBtn').addEventListener('click', () => {
            copyText(yamlText, '已复制完整 YAML 配置');
          });
        },
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '预览加载失败');
      closeModal();
    }
  }

  /**
   * 格式化测速结果为简洁行内展示文本
   * @param {object|null} lastTest 最近一次测速结果
   * @param {boolean} [includeExitIp=false] 是否包含落地出口 IP
   * @returns {string} HTML 片段
   */
  function renderSpeedResultBadge(lastTest, includeExitIp = false) {
    if (!lastTest) {
      return '';
    }
    const segments = [];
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
      return `<span class="a-speed-result is-error">${escapeHtml(lastTest.error || '测速失败')}</span>`;
    }
    let text = segments.join(' · ');
    if (lastTest.error) {
      text = text ? `${text}（${lastTest.error}）` : lastTest.error;
    }
    const cls = lastTest.ok ? 'a-speed-result' : 'a-speed-result is-error';
    return `<span class="${cls}" title="测速时间：${escapeHtml(formatTime(lastTest.testedAt))}">${escapeHtml(text)}</span>`;
  }

  /** 渲染搬瓦工流量、重置时间和最新采样状态。 */
  function renderKiwiVmUsage(bandwidth) {
    const usage = bandwidth?.usage;
    if (!usage) return '';
    const used = kiwiVmNumberFormat.format(usage.usedBytes / 1024 ** 3);
    const quota = kiwiVmNumberFormat.format(usage.quotaBytes / 1024 ** 3);
    const percent = usage.quotaBytes > 0 ? (usage.usedBytes / usage.quotaBytes) * 100 : null;
    const resetAt = kiwiVmTimeFormat.format(new Date(usage.resetAt));
    const updatedAt = kiwiVmTimeFormat.format(new Date(usage.updatedAt));
    return `
      <div class="a-bandwidth">
        <span class="a-bandwidth-title">搬瓦工流量 <strong>${escapeHtml(used)} / ${escapeHtml(quota)} GB</strong></span>
        ${percent === null ? '' : `<progress max="100" value="${Math.min(100, percent)}" aria-label="搬瓦工流量使用率"></progress><span>${escapeHtml(kiwiVmNumberFormat.format(percent))}%</span>`}
      </div>
      <div class="a-item-sub">重置 ${escapeHtml(resetAt)} · 更新 ${escapeHtml(updatedAt)}（北京时间）</div>
      ${bandwidth.refreshFailed ? '<div class="a-bandwidth-warning">最近一次刷新失败，显示上次成功的数据。</div>' : ''}
    `;
  }

  /** 前置页可见时读取流量快照，只替换流量内容，保留节点按钮的焦点与表单输入。 */
  async function updateKiwiVmPanel() {
    const state = appState.data;
    if (document.hidden || appState.activeTab !== 'upstream' || !state?.manualUpstreams.some((node) => node.bandwidth)) return;
    try {
      const latest = await apiRequest('/api/upstreams/kiwivm');
      if (appState.data !== state) return;
      const byId = new Map(latest.map(({ id, bandwidth }) => [id, bandwidth]));
      for (const node of state.manualUpstreams) {
        node.bandwidth = byId.get(node.id) ?? null;
      }
      for (const element of document.querySelectorAll('[data-kiwivm-status]')) {
        const bandwidth = byId.get(element.dataset.kiwivmStatus);
        element.innerHTML = renderKiwiVmUsage(bandwidth);
      }
      for (const button of document.querySelectorAll('[data-action="configure-kiwivm"]')) {
        button.textContent = byId.has(button.dataset.id) ? '流量设置' : '绑定搬瓦工';
      }
    } catch {
      // 保留当前显示；后续轮询或重新打开面板会再次获取。
    }
  }

  /**
   * 渲染头部状态与页脚部署信息
   */
  function renderChrome() {
    const data = appState.data;
    if (!data) {
      return;
    }
    const profileSelect = document.getElementById('profileSelect');
    profileSelect.replaceChildren(...data.profiles.map(({ id, name }) => new Option(name, id)));
    profileSelect.value = data.profileId;
    document.getElementById('profileUsername').textContent = data.account.username;
    document.getElementById('btnManageAccounts').hidden = !data.account.isAdmin;
    document.getElementById('btnDeleteProfile').hidden = data.profileId === 'default' || data.profiles.length <= 1;
    document.getElementById('profileBar').hidden = false;
    document.body.dataset.accountRole = data.account.isAdmin ? 'admin' : 'member';

    const port = window.location.port || '3801';
    const lanIp = data.lanIps && data.lanIps.length > 0 ? data.lanIps[0] : window.location.hostname;
    document.getElementById('navStatusText').textContent = `部署机运行中 · ${lanIp}:${port}`;
    document.getElementById('footerDeployInfo').textContent =
      `Proxy Hub · 部署于 Mac mini (${lanIp}:${port}) · 数据仅存本地 ${data.dataPathDisplay}`;
  }

  /**
   * 渲染 Tab 1：总览与订阅分发
   */
  function renderOverview() {
    const data = appState.data;
    if (!data) {
      return;
    }

    const summary = data.summary || {};
    document.getElementById('statResidential').textContent = String(summary.residentialTotal || 0);
    document.getElementById('statResidentialSub').textContent =
      `共配置 ${data.residentialProxies.length} 条住宅代理，支持自动绑定「⚡ 前置中转」`;

    document.getElementById('statUpstream').textContent = String(summary.upstreamTotal || 0);
    document.getElementById('statUpstreamSub').textContent =
      `${summary.manualUpstreamEnabled || 0} 台自建 VPS + ${summary.remoteNodesMatched || 0} 个远程订阅节点`;

    const totalRules = (summary.presetsEnabled || 0) + (summary.customRulesEnabled || 0);
    document.getElementById('statRules').textContent = String(totalRules);
    document.getElementById('statRulesSub').textContent =
      `${summary.presetsEnabled || 0} 组常用预设 + ${summary.customRulesEnabled || 0} 条自定义网站`;

    // 渲染访问地址切换器
    const originOptions = buildOriginOptions(data);
    if (!appState.selectedOrigin || !originOptions.some((o) => o.value === appState.selectedOrigin)) {
      appState.selectedOrigin = originOptions[0]?.value || window.location.origin;
    }
    const originSelect = document.getElementById('originSelect');
    originSelect.innerHTML = originOptions
      .map((opt) => {
        const selected = opt.value === appState.selectedOrigin ? ' selected' : '';
        return `<option value="${escapeHtml(opt.value)}"${selected}>${escapeHtml(opt.label)}</option>`;
      })
      .join('');

    const origin = getActiveOrigin();
    const token = data.token;
    const subPath = data.profileId === 'default' ? '/sub' : `/sub/${encodeURIComponent(data.profileId)}`;
    const maskedUrlDisplay = (suffix) => {
      const displayToken = appState.tokenVisible ? token : maskToken(token);
      return `${origin}${subPath}/${displayToken}/${suffix}`;
    };

    const cards = [
      {
        kind: 'clash',
        tagClass: 'a-tag-blue',
        tagText: '推荐主用 · 三端通用',
        title: '完整聚合订阅',
        desc: '直接导入 Mac Clash Verge、iOS Stash、Android FlClash，含全部前置、住宅链式节点与网站分流规则。',
        fullUrl: `${origin}${subPath}/${encodeURIComponent(token)}/clash.yaml`,
        displayUrl: maskedUrlDisplay('clash.yaml'),
        primary: true,
      },
      {
        kind: 'stash-override',
        tagClass: 'a-tag-neutral',
        tagText: 'iOS Stash 叠加模式',
        title: 'Stash 覆写 (.stoverride)',
        desc: '不替换你现有的 Stash 主配置，仅叠加住宅节点、前置中转策略组和网站分流规则。',
        fullUrl: `${origin}${subPath}/${encodeURIComponent(token)}/stash.stoverride`,
        displayUrl: maskedUrlDisplay('stash.stoverride'),
        primary: false,
      },
      {
        kind: 'residential-provider',
        tagClass: 'a-tag-neutral',
        tagText: '进阶 · Proxy Provider',
        title: '仅住宅节点集合',
        desc: '只输出住宅 proxies 列表。若已绑定链式前置，宿主配置需存在同名「⚡ 前置中转」策略组或前置节点（否则 Stash 会跳过该节点）。',
        fullUrl: `${origin}${subPath}/${encodeURIComponent(token)}/residential-provider.yaml`,
        displayUrl: maskedUrlDisplay('residential-provider.yaml'),
        primary: false,
      },
    ];

    const container = document.getElementById('subscriptionCards');
    container.innerHTML = cards
      .map((card) => {
        const cardClass = card.primary ? 'a-sub-card primary-card' : 'a-sub-card';
        const copyBtnClass = card.primary ? 'a-btn-pill' : 'a-btn-secondary';
        return `
          <div class="${cardClass}">
            <div>
              <span class="${card.tagClass}">${escapeHtml(card.tagText)}</span>
              <div class="a-card-title">${escapeHtml(card.title)}</div>
              <div class="a-card-desc">${escapeHtml(card.desc)}</div>
            </div>
            <div class="a-url-box" title="${escapeHtml(card.displayUrl)}">${escapeHtml(card.displayUrl)}</div>
            <div class="a-card-actions">
              <button type="button" class="${copyBtnClass}" data-action="copy-sub" data-url="${escapeHtml(card.fullUrl)}" data-title="${escapeHtml(card.title)}">复制链接</button>
              <button type="button" class="a-btn-pearl" data-action="qr-sub" data-url="${escapeHtml(card.fullUrl)}" data-title="${escapeHtml(card.title)}">二维码</button>
              <button type="button" class="a-btn-pearl" data-action="preview-sub" data-kind="${card.kind}" data-title="${escapeHtml(card.title)}">预览</button>
            </div>
          </div>
        `;
      })
      .join('');

    document.getElementById('tokenPreviewBadge').textContent =
      appState.tokenVisible ? `订阅密钥：${token}` : `订阅密钥：${maskToken(token)}`;
    document.getElementById('btnToggleToken').textContent = appState.tokenVisible ? '隐藏密钥' : '显示密钥';
  }

  /**
   * 渲染 Tab 2：住宅 IP 管理（含链式测速控件）
   */
  function renderResidential() {
    const data = appState.data;
    if (!data) {
      return;
    }

    // 更新顶部极速添加区域的链式前置选项
    const dialerSelect = document.getElementById('resDialerSelect');
    const prevVal = dialerSelect.value || 'group';
    const dialerOptions = [
      '<option value="group">链式前置：⚡ 前置中转（客户端随时切换）</option>',
    ];
    for (const up of data.manualUpstreams) {
      dialerOptions.push(
        `<option value="node:${escapeHtml(up.id)}">指定前置：${escapeHtml(up.name)}</option>`,
      );
    }
    dialerOptions.push('<option value="direct">不使用前置（直连）</option>');
    dialerSelect.innerHTML = dialerOptions.join('');
    if ([...dialerSelect.options].some((opt) => opt.value === prevVal)) {
      dialerSelect.value = prevVal;
    }

    const list = data.residentialProxies || [];
    document.getElementById('resListTitle').textContent = `已配置的住宅代理（${list.length}）`;
    const container = document.getElementById('residentialList');

    if (list.length === 0) {
      container.innerHTML = '<div class="a-empty">尚未添加住宅代理，可在上方直接粘贴 ip:port:user:pass 或 socks5:// 链接极速导入。</div>';
      return;
    }

    const manualNameMap = new Map(data.manualUpstreams.map((u) => [u.id, u.name]));
    const selectableUpstreams = data.selectableUpstreams || [];

    container.innerHTML = list
      .map((item) => {
        let chainLabel = '前置 → ⚡ 前置中转';
        let defaultUpstreamKey = selectableUpstreams[0]?.key || 'direct';
        if (item.dialerMode === 'direct') {
          chainLabel = '直连（不使用前置）';
          defaultUpstreamKey = 'direct';
        } else if (item.dialerMode === 'node') {
          const targetName = manualNameMap.get(item.dialerTargetId);
          chainLabel = targetName ? `固定前置 → ${targetName}` : '前置 → ⚡ 前置中转（原节点已移除）';
          if (targetName) {
            defaultUpstreamKey = `manual:${item.dialerTargetId}`;
          }
        }

        const chosenKey = appState.residentialUpstreamChoice[item.id] || defaultUpstreamKey;
        const speedOptions = [];
        for (const opt of selectableUpstreams) {
          const selected = opt.key === chosenKey ? ' selected' : '';
          speedOptions.push(`<option value="${escapeHtml(opt.key)}"${selected}>测速前置：${escapeHtml(opt.label)}</option>`);
        }
        const directSelected = chosenKey === 'direct' ? ' selected' : '';
        speedOptions.push(`<option value="direct"${directSelected}>测速前置：直连（无前置）</option>`);

        const testKey = `res:${item.id}`;
        const isTesting = appState.testingKeys.has(testKey);
        const authPart = item.username ? ` · 账号 ${escapeHtml(item.username)}` : ' · 无鉴权';
        const udpPart = item.udp !== false ? ' · UDP' : ' · 无 UDP';
        const disabledPart = item.enabled === false ? ' · 已停用' : '';
        const itemClass = item.enabled === false ? 'a-list-item is-disabled' : 'a-list-item';
        const switchClass = item.enabled === false ? 'a-switch' : 'a-switch on';
        let protoDisplay = String(item.protocol || 'socks5').toUpperCase();
        if (item.protocol === 'http' && item.tls === true) {
          protoDisplay = 'HTTPS';
        }

        return `
          <div class="${itemClass}">
            <div class="a-item-main">
              <div class="a-item-title-row">
                <span class="a-item-name">${escapeHtml(item.name)}</span>
                <span class="a-pill-proto">${escapeHtml(protoDisplay)}</span>
                <span class="a-pill-chain">${escapeHtml(chainLabel)}</span>
              </div>
              <div class="a-item-sub">${escapeHtml(formatHostDisplay(item.server))}:${escapeHtml(item.port)}${authPart}${udpPart}${disabledPart}</div>
              ${item.remark ? `<div class="a-item-remark">${escapeHtml(item.remark)}</div>` : ''}
              <div class="a-speed-bar">
                <select class="a-speed-select" data-action="choose-res-upstream" data-id="${escapeHtml(item.id)}" aria-label="选择测试搭配的前置节点">
                  ${speedOptions.join('')}
                </select>
                <button type="button" class="a-btn-pearl" data-action="test-res" data-id="${escapeHtml(item.id)}" ${isTesting ? 'disabled' : ''}>
                  ${isTesting ? '测速中...' : '链式测速'}
                </button>
                ${renderSpeedResultBadge(item.lastTest, true)}
              </div>
            </div>
            <div class="a-card-actions">
              <button type="button" class="a-btn-pearl" data-action="copy-res" data-id="${escapeHtml(item.id)}">复制</button>
              <button type="button" class="a-btn-pearl" data-action="edit-res" data-id="${escapeHtml(item.id)}">编辑</button>
              <button type="button" class="a-btn-pearl a-btn-pearl-danger" data-action="delete-res" data-id="${escapeHtml(item.id)}">删除</button>
              <button type="button" class="${switchClass}" data-action="toggle-res" data-id="${escapeHtml(item.id)}" aria-label="启用或停用住宅代理"></button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /**
   * 渲染 Tab 3：前置节点管理（远程订阅源 + 手动 VPS + 测速状态）
   */
  function renderUpstream() {
    const data = appState.data;
    if (!data) {
      return;
    }

    const batchBtn = document.getElementById('btnBatchLatency');
    batchBtn.disabled = appState.batchTestingLatency;
    batchBtn.textContent = appState.batchTestingLatency ? '批量测延迟中...' : '一键测延迟';

    // 1. 远程订阅源列表
    const subList = data.remoteSubscriptions || [];
    const subContainer = document.getElementById('remoteSubList');
    if (subList.length === 0) {
      subContainer.innerHTML = '<div class="a-empty">暂未添加远程前置订阅（如 Cherry 机场），可在上方粘贴订阅链接立即拉取。</div>';
    } else {
      subContainer.innerHTML = subList
        .map((sub) => {
          const isExpanded = appState.expandedSubs.has(sub.id);
          const itemClass = sub.enabled === false ? 'a-list-item is-disabled' : 'a-list-item';
          const switchClass = sub.enabled === false ? 'a-switch' : 'a-switch on';
          const filterTag = sub.includeKeywords
            ? `<span class="a-pill-chain">包含：${escapeHtml(sub.includeKeywords)}</span>`
            : '';
          const excludeTag = sub.excludeKeywords
            ? `<span class="a-pill-proto">排除：${escapeHtml(sub.excludeKeywords)}</span>`
            : '';
          const errorTag = sub.lastStatus === 'error' && sub.lastError
            ? `<span class="a-pill-error">拉取失败：${escapeHtml(sub.lastError)}</span>`
            : '';
          const intervalLabel = Number(sub.refreshIntervalMinutes) > 0
            ? `每 ${Math.round(Number(sub.refreshIntervalMinutes) / 60 * 10) / 10} 小时自动更新`
            : '手动刷新';

          let drawerHtml = '';
          if (isExpanded) {
            const nodes = sub.previewNodes || [];
            if (nodes.length === 0) {
              drawerHtml = '<div class="a-sub-drawer"><div class="a-card-desc">当前筛选条件下暂无匹配节点，可调整关键词或点击立即刷新。</div></div>';
            } else {
              const rows = nodes
                .map((node) => {
                  const testKey = `remote:${sub.id}:${node.name}`;
                  const isTesting = appState.testingKeys.has(testKey);
                  return `
                    <div class="a-sub-node-row">
                      <div class="a-sub-node-info">
                        <div class="a-sub-node-name">${escapeHtml(node.name)}</div>
                        <div class="a-sub-node-meta">${escapeHtml(String(node.type || '').toUpperCase())} · ${escapeHtml(node.server)}:${escapeHtml(node.port)}</div>
                      </div>
                      <div class="a-card-actions">
                        ${renderSpeedResultBadge(node.lastTest, false)}
                        <button type="button" class="a-btn-pearl" data-action="test-remote-node" data-sub-id="${escapeHtml(sub.id)}" data-node-name="${escapeHtml(node.name)}" ${isTesting ? 'disabled' : ''}>
                          ${isTesting ? '测速中...' : '测速'}
                        </button>
                      </div>
                    </div>
                  `;
                })
                .join('');
              drawerHtml = `<div class="a-sub-drawer">${rows}</div>`;
            }
          }

          return `
            <div class="${itemClass}">
              <div class="a-item-main">
                <div class="a-item-title-row">
                  <span class="a-item-name">${escapeHtml(sub.name)}</span>
                  <span class="a-pill-proto">匹配 ${sub.matchedCount} / 总计 ${sub.totalCount} 节点</span>
                  ${filterTag}
                  ${excludeTag}
                  ${errorTag}
                </div>
                <div class="a-item-sub">上次刷新：${escapeHtml(formatTime(sub.lastFetchedAt))} · ${escapeHtml(intervalLabel)}</div>
                ${drawerHtml}
              </div>
              <div class="a-card-actions">
                <button type="button" class="a-btn-pearl" data-action="expand-sub" data-id="${escapeHtml(sub.id)}">${isExpanded ? '收起节点' : `节点列表 (${sub.matchedCount})`}</button>
                <button type="button" class="a-btn-pearl" data-action="refresh-sub" data-id="${escapeHtml(sub.id)}">立即刷新</button>
                <button type="button" class="a-btn-pearl" data-action="edit-sub" data-id="${escapeHtml(sub.id)}">编辑</button>
                <button type="button" class="a-btn-pearl a-btn-pearl-danger" data-action="delete-sub" data-id="${escapeHtml(sub.id)}">删除</button>
                <button type="button" class="${switchClass}" data-action="toggle-sub" data-id="${escapeHtml(sub.id)}" aria-label="启用或停用远程订阅"></button>
              </div>
            </div>
          `;
        })
        .join('');
    }

    // 2. 手动前置节点列表
    const manualList = data.manualUpstreams || [];
    document.getElementById('manualUpstreamTitle').textContent = `手动前置节点（自建 VPS · ${manualList.length}）`;
    const manualContainer = document.getElementById('manualUpstreamList');
    if (manualList.length === 0) {
      manualContainer.innerHTML = '<div class="a-empty">尚未添加手动前置节点，可直接粘贴 vless:// / hy2:// / ss:// / trojan:// 链接导入。</div>';
    } else {
      manualContainer.innerHTML = manualList
        .map((item) => {
          const itemClass = item.enabled === false ? 'a-list-item is-disabled' : 'a-list-item';
          const switchClass = item.enabled === false ? 'a-switch' : 'a-switch on';
          const protoBadge = formatUpstreamProtoBadge(item.config);
          const testKey = `manual:${item.id}`;
          const isTesting = appState.testingKeys.has(testKey);

          return `
            <div class="${itemClass}">
              <div class="a-item-main">
                <div class="a-item-title-row">
                  <span class="a-item-name">${escapeHtml(item.name)}</span>
                  <span class="a-pill-proto">${escapeHtml(protoBadge)}</span>
                  ${renderSpeedResultBadge(item.lastTest, false)}
                </div>
                <div class="a-item-sub">${escapeHtml(item.config?.server || '')}:${escapeHtml(item.config?.port || '')}</div>
                ${item.remark ? `<div class="a-item-remark">${escapeHtml(item.remark)}</div>` : ''}
                <div data-kiwivm-status="${escapeHtml(item.id)}">${renderKiwiVmUsage(item.bandwidth)}</div>
              </div>
              <div class="a-card-actions">
                <button type="button" class="a-btn-pearl" data-action="test-manual" data-id="${escapeHtml(item.id)}" ${isTesting ? 'disabled' : ''}>
                  ${isTesting ? '测速中...' : '测速'}
                </button>
                <button type="button" class="a-btn-pearl" data-action="edit-manual" data-id="${escapeHtml(item.id)}">编辑</button>
                <button type="button" class="a-btn-pearl" data-action="configure-kiwivm" data-id="${escapeHtml(item.id)}">${item.bandwidth ? '流量设置' : '绑定搬瓦工'}</button>
                <button type="button" class="a-btn-pearl a-btn-pearl-danger" data-action="delete-manual" data-id="${escapeHtml(item.id)}">删除</button>
                <button type="button" class="${switchClass}" data-action="toggle-manual" data-id="${escapeHtml(item.id)}" aria-label="启用或停用前置节点"></button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  /**
   * 渲染 Tab 4：网站分流（常用预设卡片 + 自定义网站列表）
   */
  function renderRules() {
    const data = appState.data;
    if (!data) {
      return;
    }

    const targets = data.routingTargets || ['🏠 住宅出口', '⚡ 前置中转', '🚀 节点选择', 'DIRECT'];
    const presets = data.routing?.presets || [];
    const presetsGrid = document.getElementById('presetRulesGrid');

    presetsGrid.innerHTML = presets
      .map((preset) => {
        const cardClass = preset.enabled ? 'a-rule-card' : 'a-rule-card is-disabled';
        const switchClass = preset.enabled ? 'a-switch on' : 'a-switch';
        const sample = (preset.sampleDomains || []).join(' · ');
        const optionsHtml = targets
          .map((t) => {
            const label = t === 'DIRECT' ? '出口：DIRECT 直连' : `出口：${t}`;
            const selected = t === preset.target ? ' selected' : '';
            return `<option value="${escapeHtml(t)}"${selected}>${escapeHtml(label)}</option>`;
          })
          .join('');

        return `
          <div class="${cardClass}">
            <div class="a-rule-top">
              <div>
                <div class="a-item-title-row">
                  <span class="a-item-name">${escapeHtml(preset.name)}</span>
                  <span class="a-pill-proto">${preset.ruleCount} 条规则</span>
                </div>
                <div class="a-rule-domains">${escapeHtml(sample)}</div>
              </div>
              <button type="button" class="${switchClass}" data-action="toggle-preset" data-id="${escapeHtml(preset.id)}" aria-label="开关预设分流"></button>
            </div>
            <select class="a-select" data-action="target-preset" data-id="${escapeHtml(preset.id)}" aria-label="选择预设分流出口">
              ${optionsHtml}
            </select>
          </div>
        `;
      })
      .join('');

    const customList = data.routing?.customRules || [];
    document.getElementById('customRulesTitle').textContent = `自定义网站代理（${customList.length}）`;
    const customContainer = document.getElementById('customRulesList');

    if (customList.length === 0) {
      customContainer.innerHTML = '<div class="a-empty">暂无自定义网站规则。粘贴域名或网址（如 claude.ai、https://stripe.com）即可快速指定代理出口。</div>';
    } else {
      customContainer.innerHTML = customList
        .map((rule) => {
          const itemClass = rule.enabled === false ? 'a-list-item is-disabled' : 'a-list-item';
          const switchClass = rule.enabled === false ? 'a-switch' : 'a-switch on';
          const targetLabel = rule.target === 'DIRECT' ? '→ DIRECT 直连' : `→ ${rule.target}`;
          return `
            <div class="${itemClass}">
              <div class="a-item-main">
                <div class="a-item-title-row">
                  <span class="a-item-name">${escapeHtml(rule.pattern)}</span>
                  <span class="a-pill-proto">${escapeHtml(rule.ruleType)}</span>
                  <span class="a-pill-chain">${escapeHtml(targetLabel)}</span>
                </div>
                ${rule.remark ? `<div class="a-item-remark">${escapeHtml(rule.remark)}</div>` : ''}
              </div>
              <div class="a-card-actions">
                <button type="button" class="a-btn-pearl" data-action="edit-rule" data-id="${escapeHtml(rule.id)}">编辑</button>
                <button type="button" class="a-btn-pearl a-btn-pearl-danger" data-action="delete-rule" data-id="${escapeHtml(rule.id)}">删除</button>
                <button type="button" class="${switchClass}" data-action="toggle-rule" data-id="${escapeHtml(rule.id)}" aria-label="启用或停用自定义规则"></button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  /**
   * 统一全量重渲染所有界面区域
   */
  function renderAll() {
    renderChrome();
    renderOverview();
    renderResidential();
    renderUpstream();
    renderRules();
  }

  /**
   * 从服务端拉取最新状态并渲染
   */
  async function loadState() {
    try {
      const nextState = await apiRequest('/api/state');
      setAuthGateVisible(false);
      applyState(nextState);
    } catch (err) {
      if (err?.code === 'AUTH_REQUIRED') return;
      if (err?.code === 'PROFILE_NOT_FOUND' && appState.profileId !== null) {
        window.location.replace('/');
        return;
      }
      showToast(err instanceof Error ? err.message : '加载配置状态失败');
    }
  }

  /**
   * 应用服务端返回的最新状态对象并刷新视图
   * @param {object} nextState 后端状态
   */
  function applyState(nextState) {
    if (appState.profileId !== nextState.profileId) {
      appState.profileId = nextState.profileId;
      window.history.replaceState(null, '', profileUrl('/'));
    }
    appState.data = nextState;
    renderAll();
  }

  /**
   * 打开住宅代理编辑弹窗
   * @param {object} item 住宅代理对象
   */
  function openEditResidentialModal(item) {
    const manualUpstreams = appState.data?.manualUpstreams || [];
    const dialerValue = item.dialerMode === 'node' ? `node:${item.dialerTargetId}` : (item.dialerMode || 'group');

    const dialerOptions = [
      `<option value="group"${dialerValue === 'group' ? ' selected' : ''}>⚡ 前置中转（客户端随时切换）</option>`,
      ...manualUpstreams.map((up) => {
        const val = `node:${up.id}`;
        return `<option value="${escapeHtml(val)}"${dialerValue === val ? ' selected' : ''}>固定前置：${escapeHtml(up.name)}</option>`;
      }),
      `<option value="direct"${dialerValue === 'direct' ? ' selected' : ''}>不使用前置（直连）</option>`,
    ].join('');

    let currentProtoValue = 'socks5';
    if (item.protocol === 'http' && item.tls === true) {
      currentProtoValue = 'https';
    } else if (item.protocol === 'http') {
      currentProtoValue = 'http';
    }

    openModal({
      title: `编辑住宅代理 · ${item.name}`,
      bodyHtml: `
        <div class="a-field">
          <label class="a-field-label" for="editResName">节点名称</label>
          <input class="a-input" id="editResName" value="${escapeHtml(item.name)}" />
        </div>
        <div class="a-field-grid a-field-grid-address">
          <div class="a-field">
            <label class="a-field-label" for="editResProto">协议</label>
            <select class="a-select" id="editResProto">
              <option value="socks5"${currentProtoValue === 'socks5' ? ' selected' : ''}>SOCKS5</option>
              <option value="http"${currentProtoValue === 'http' ? ' selected' : ''}>HTTP</option>
              <option value="https"${currentProtoValue === 'https' ? ' selected' : ''}>HTTPS (TLS)</option>
            </select>
          </div>
          <div class="a-field">
            <label class="a-field-label" for="editResServer">服务器地址</label>
            <input class="a-input" id="editResServer" value="${escapeHtml(item.server)}" />
          </div>
          <div class="a-field">
            <label class="a-field-label" for="editResPort">端口</label>
            <input class="a-input" id="editResPort" type="number" value="${escapeHtml(item.port)}" />
          </div>
        </div>
        <div class="a-field-grid">
          <div class="a-field">
            <label class="a-field-label" for="editResUser">用户名（可选）</label>
            <input class="a-input" id="editResUser" value="${escapeHtml(item.username || '')}" />
          </div>
          <div class="a-field">
            <label class="a-field-label" for="editResPass">密码（可选）</label>
            <input class="a-input" id="editResPass" type="text" value="${escapeHtml(item.password || '')}" />
          </div>
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editResDialer">链式前置绑定</label>
          <select class="a-select" id="editResDialer">${dialerOptions}</select>
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editResRemark">备注</label>
          <input class="a-input" id="editResRemark" value="${escapeHtml(item.remark || '')}" />
        </div>
        <label class="a-checkbox-pill" style="width:fit-content;">
          <input type="checkbox" id="editResUdp"${item.udp !== false ? ' checked' : ''} />
          <span>开启 UDP</span>
        </label>
      `,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="editCancelBtn">取消</button>
        <button type="button" class="a-btn-pill" id="editSaveBtn">保存修改</button>
      `,
      onMount: () => {
        document.getElementById('editCancelBtn').addEventListener('click', closeModal);
        document.getElementById('editSaveBtn').addEventListener('click', async () => {
          const dialerRaw = document.getElementById('editResDialer').value;
          let dialerMode = 'group';
          let dialerTargetId = '';
          if (dialerRaw === 'direct') {
            dialerMode = 'direct';
          } else if (dialerRaw.startsWith('node:')) {
            dialerMode = 'node';
            dialerTargetId = dialerRaw.slice('node:'.length);
          }

          try {
            const protoRaw = document.getElementById('editResProto').value;
            const nextState = await apiRequest(`/api/residential/${encodeURIComponent(item.id)}`, {
              method: 'PUT',
              body: JSON.stringify({
                name: document.getElementById('editResName').value,
                protocol: protoRaw === 'https' ? 'http' : protoRaw,
                tls: protoRaw === 'https',
                server: document.getElementById('editResServer').value,
                port: Number(document.getElementById('editResPort').value),
                username: document.getElementById('editResUser').value,
                password: document.getElementById('editResPass').value,
                remark: document.getElementById('editResRemark').value,
                udp: document.getElementById('editResUdp').checked,
                dialerMode,
                dialerTargetId,
              }),
            });
            applyState(nextState);
            closeModal();
            showToast('住宅代理已更新');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '保存失败');
          }
        });
      },
    });
  }

  /**
   * 打开手动前置节点编辑弹窗
   * @param {object} item 手动前置节点对象
   */
  function openEditManualModal(item) {
    openModal({
      title: `编辑前置节点 · ${item.name}`,
      bodyHtml: `
        <div class="a-field">
          <label class="a-field-label" for="editManualName">节点名称</label>
          <input class="a-input" id="editManualName" value="${escapeHtml(item.name)}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editManualRemark">备注</label>
          <input class="a-input" id="editManualRemark" value="${escapeHtml(item.remark || '')}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editManualJson">完整节点 JSON 配置（进阶编辑）</label>
          <textarea class="a-textarea" id="editManualJson" style="min-height:180px;">${escapeHtml(JSON.stringify(item.config, null, 2))}</textarea>
        </div>
      `,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="editCancelBtn">取消</button>
        <button type="button" class="a-btn-pill" id="editSaveBtn">保存修改</button>
      `,
      onMount: () => {
        document.getElementById('editCancelBtn').addEventListener('click', closeModal);
        document.getElementById('editSaveBtn').addEventListener('click', async () => {
          try {
            const parsedConfig = JSON.parse(document.getElementById('editManualJson').value);
            const nextState = await apiRequest(`/api/upstreams/manual/${encodeURIComponent(item.id)}`, {
              method: 'PUT',
              body: JSON.stringify({
                name: document.getElementById('editManualName').value,
                remark: document.getElementById('editManualRemark').value,
                config: parsedConfig,
              }),
            });
            applyState(nextState);
            closeModal();
            showToast('前置节点已更新');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '保存失败，请检查 JSON 格式');
          }
        });
      },
    });
  }

  /** 打开独立的流量绑定弹窗，API Key 仅在配置时输入。 */
  async function openKiwiVmModal(item) {
    const binding = item.bandwidth;
    const endpoint = `/api/upstreams/manual/${encodeURIComponent(item.id)}/kiwivm`;
    let canBind = location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    if (!canBind) {
      try {
        ({ canBind } = await apiRequest(endpoint));
      } catch (err) {
        // 静态资源先更新时，旧服务还没有能力查询接口。
        if (err.status !== 404) throw err;
      }
    }
    openModal({
      title: `搬瓦工流量 · ${item.name}`,
      bodyHtml: canBind ? `
        <p class="a-section-hint">在 KiwiVM 的 API 页面获取 VEID 和 API Key。绑定后立即查询，之后每小时刷新。</p>
        <div class="a-field">
          <label class="a-field-label" for="kiwiVmVeid">VEID</label>
          <input class="a-input" id="kiwiVmVeid" inputmode="numeric" maxlength="20" value="${escapeHtml(binding?.veid || '')}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="kiwiVmKey">API Key</label>
          <input class="a-input" id="kiwiVmKey" type="password" autocomplete="new-password" maxlength="128" />
        </div>
      ` : '<p class="a-section-hint">请在运行 Proxy Hub 的 Mac 上打开管理面板，或通过 HTTPS 输入凭据。</p>',
      footHtml: `
        ${binding ? '<button type="button" class="a-btn-pearl a-btn-pearl-danger" id="kiwiVmUnbind">解除绑定</button>' : ''}
        <button type="button" class="a-btn-pearl" id="kiwiVmCancel">关闭</button>
        ${canBind ? '<button type="button" class="a-btn-pill" id="kiwiVmSave">保存并查询</button>' : ''}
      `,
      /** 绑定保存、解除与关闭事件。 */
      onMount: () => {
        document.getElementById('kiwiVmCancel').addEventListener('click', closeModal);
        const save = document.getElementById('kiwiVmSave');
        save?.addEventListener('click', async () => {
          const veid = document.getElementById('kiwiVmVeid').value.trim();
          const keyField = document.getElementById('kiwiVmKey');
          const apiKey = keyField.value.trim();
          if (!veid || !apiKey) {
            showToast('请填写 VEID 和 API Key');
            return;
          }
          save.disabled = true;
          try {
            const state = await apiRequest(endpoint, { method: 'PUT', body: JSON.stringify({ veid, apiKey }) });
            keyField.value = '';
            applyState(state);
            if (save.isConnected) closeModal();
            showToast('已绑定并查询搬瓦工流量');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '绑定失败');
          } finally {
            save.disabled = false;
          }
        });
        document.getElementById('kiwiVmUnbind')?.addEventListener('click', () => {
          openConfirmModal({
            title: '解除搬瓦工流量绑定',
            message: '确认解除绑定并清除这个节点的本地 KiwiVM 凭据？',
            confirmText: '解除绑定',
            /** 删除绑定后刷新前置列表。 */
            onConfirm: async () => {
              applyState(await apiRequest(endpoint, { method: 'DELETE' }));
              showToast('已解除搬瓦工流量绑定');
            },
          });
        });
      },
    });
  }

  /**
   * 打开远程订阅源编辑弹窗
   * @param {object} sub 远程订阅源对象
   */
  function openEditSubModal(sub) {
    openModal({
      title: `编辑远程订阅 · ${sub.name}`,
      bodyHtml: `
        <div class="a-field">
          <label class="a-field-label" for="editSubName">订阅名称</label>
          <input class="a-input" id="editSubName" value="${escapeHtml(sub.name)}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editSubUrl">订阅链接</label>
          <input class="a-input" id="editSubUrl" value="${escapeHtml(sub.url)}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editSubInclude">包含关键词（逗号或竖线分隔，留空不限）</label>
          <input class="a-input" id="editSubInclude" value="${escapeHtml(sub.includeKeywords || '')}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editSubExclude">排除关键词（逗号或竖线分隔）</label>
          <input class="a-input" id="editSubExclude" value="${escapeHtml(sub.excludeKeywords || '')}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editSubInterval">自动更新间隔（分钟，0 表示关闭）</label>
          <input class="a-input" id="editSubInterval" type="number" min="0" max="10080" value="${escapeHtml(sub.refreshIntervalMinutes ?? 360)}" />
        </div>
      `,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="editCancelBtn">取消</button>
        <button type="button" class="a-btn-pill" id="editSaveBtn">保存修改</button>
      `,
      onMount: () => {
        document.getElementById('editCancelBtn').addEventListener('click', closeModal);
        document.getElementById('editSaveBtn').addEventListener('click', async () => {
          try {
            const nextState = await apiRequest(`/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`, {
              method: 'PUT',
              body: JSON.stringify({
                name: document.getElementById('editSubName').value,
                url: document.getElementById('editSubUrl').value,
                includeKeywords: document.getElementById('editSubInclude').value,
                excludeKeywords: document.getElementById('editSubExclude').value,
                refreshIntervalMinutes: Number(document.getElementById('editSubInterval').value || 0),
              }),
            });
            applyState(nextState);
            closeModal();
            showToast('远程订阅配置已更新（关键词筛选已实时生效）');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '保存失败');
          }
        });
      },
    });
  }

  /**
   * 打开自定义网站分流规则编辑弹窗
   * @param {object} rule 自定义规则对象
   */
  function openEditRuleModal(rule) {
    const targets = appState.data?.routingTargets || ['🏠 住宅出口', '⚡ 前置中转', '🚀 节点选择', 'DIRECT'];
    const optionsHtml = targets
      .map((t) => {
        const label = t === 'DIRECT' ? 'DIRECT 直连' : t;
        return `<option value="${escapeHtml(t)}"${t === rule.target ? ' selected' : ''}>${escapeHtml(label)}</option>`;
      })
      .join('');

    openModal({
      title: `编辑分流规则 · ${rule.pattern}`,
      bodyHtml: `
        <div class="a-field">
          <label class="a-field-label" for="editRuleInput">域名、网址、关键词或 Clash 规则</label>
          <input class="a-input" id="editRuleInput" value="${escapeHtml(rule.input || rule.pattern)}" />
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editRuleTarget">出口目标</label>
          <select class="a-select" id="editRuleTarget">${optionsHtml}</select>
        </div>
        <div class="a-field">
          <label class="a-field-label" for="editRuleRemark">备注</label>
          <input class="a-input" id="editRuleRemark" value="${escapeHtml(rule.remark || '')}" />
        </div>
      `,
      footHtml: `
        <button type="button" class="a-btn-pearl" id="editCancelBtn">取消</button>
        <button type="button" class="a-btn-pill" id="editSaveBtn">保存修改</button>
      `,
      onMount: () => {
        document.getElementById('editCancelBtn').addEventListener('click', closeModal);
        document.getElementById('editSaveBtn').addEventListener('click', async () => {
          try {
            const nextState = await apiRequest(`/api/routing/custom/${encodeURIComponent(rule.id)}`, {
              method: 'PUT',
              body: JSON.stringify({
                input: document.getElementById('editRuleInput').value,
                target: document.getElementById('editRuleTarget').value,
                remark: document.getElementById('editRuleRemark').value,
              }),
            });
            applyState(nextState);
            closeModal();
            showToast('分流规则已更新');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '保存失败');
          }
        });
      },
    });
  }

  /** 使用同一个表单创建配置或重命名当前配置。 */
  function openProfileEditor(profile) {
    openModal({
      title: profile ? '重命名配置' : '新建配置',
      bodyHtml: `
        <form class="a-auth-form" id="profileEditor">
          <label class="a-inline-label" for="profileName">配置名称</label>
          <input class="a-input" id="profileName" required maxlength="60"
            value="${escapeHtml(profile?.name || '')}" placeholder="例如：工作电脑">
          <button type="submit" class="a-btn-pill">保存配置</button>
        </form>`,
      onMount: () => {
        const form = document.getElementById('profileEditor');
        const input = document.getElementById('profileName');
        input.focus();
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const button = form.querySelector('button');
          button.disabled = true;
          try {
            const path = profile ? `/api/profiles/${encodeURIComponent(profile.id)}` : '/api/profiles';
            const result = await apiRequest(path, {
              method: profile ? 'PUT' : 'POST',
              body: JSON.stringify({ name: input.value }),
            });
            if (profile) {
              applyState({ ...appState.data, profiles: result.profiles });
              closeModal();
            } else {
              navigateToProfile(result.profile.id);
            }
          } catch (err) {
            showToast(err.message);
          } finally {
            button.disabled = false;
          }
        });
      },
    });
  }

  /** 查看已创建的账号，并为新账号设置初始密码。 */
  async function openAccountManager() {
    const { accounts } = await apiRequest('/api/accounts');
    const list = accounts.map(({ username }) => escapeHtml(username)).join('、');
    openModal({
      title: '账号管理',
      bodyHtml: `
        <p class="a-card-desc">已创建账号：${list || '暂无'}</p>
        <form class="a-auth-form" id="accountEditor">
          <label class="a-inline-label" for="newUsername">用户名</label>
          <input class="a-input" id="newUsername" required minlength="3" maxlength="32"
            autocapitalize="none" spellcheck="false" autocomplete="off">
          <label class="a-inline-label" for="newPassword">初始密码（至少 8 个字符）</label>
          <input class="a-input" id="newPassword" type="password" required minlength="8" maxlength="256"
            autocomplete="new-password">
          <button type="submit" class="a-btn-pill">创建账号</button>
        </form>`,
      onMount: () => {
        const form = document.getElementById('accountEditor');
        const username = document.getElementById('newUsername');
        const password = document.getElementById('newPassword');
        username.focus();
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const button = form.querySelector('button');
          button.disabled = true;
          try {
            const { account } = await apiRequest('/api/accounts', {
              method: 'POST',
              body: JSON.stringify({ username: username.value, password: password.value }),
            });
            closeModal();
            showToast(`已创建账号 ${account.username}`);
          } catch (err) {
            showToast(err.message);
          } finally {
            button.disabled = false;
          }
        });
      },
    });
  }

  /** 使用当前密码验证身份，修改成功后返回登录页。 */
  function openChangePassword() {
    openModal({
      title: '修改密码',
      bodyHtml: `
        <p class="a-card-desc">修改成功后将退出该账号的现有会话，请使用新密码重新登录。</p>
        <form class="a-auth-form" id="changePasswordForm">
          <label class="a-inline-label" for="currentPassword">当前密码</label>
          <input class="a-input" id="currentPassword" name="currentPassword" type="password" required autocomplete="current-password">
          <label class="a-inline-label" for="nextPassword">新密码（至少 8 个字符）</label>
          <input class="a-input" id="nextPassword" name="newPassword" type="password" required minlength="8" maxlength="256" autocomplete="new-password">
          <label class="a-inline-label" for="confirmPassword">确认新密码</label>
          <input class="a-input" id="confirmPassword" name="confirmPassword" type="password" required minlength="8" maxlength="256" autocomplete="new-password">
          <button type="submit" class="a-btn-pill">保存新密码</button>
        </form>`,
      onMount: () => {
        const form = document.getElementById('changePasswordForm');
        document.getElementById('currentPassword').focus();
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const { currentPassword, newPassword, confirmPassword } = Object.fromEntries(new FormData(form));
          if (newPassword !== confirmPassword) {
            showToast('两次输入的新密码不一致');
            return;
          }
          const button = form.querySelector('button');
          button.disabled = true;
          try {
            await apiRequest('/api/auth/password', {
              method: 'POST',
              body: JSON.stringify({ currentPassword, newPassword }),
            });
            window.location.replace('/');
          } catch (err) {
            showToast(err.message);
            button.disabled = false;
          }
        });
      },
    });
  }

  /**
   * 绑定全部静态按钮与表单事件
   */
  function bindStaticEvents() {
    // 使用账号名和密码登录。
    document.getElementById('authLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('authUsername').value;
      const password = document.getElementById('authPassword').value;
      const errorEl = document.getElementById('authError');
      const submitBtn = document.getElementById('authSubmitBtn');
      errorEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '验证中...';
      try {
        const res = await apiRequest('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        window.location.replace(profileUrl('/', res.state.profileId));
      } catch (err) {
        errorEl.textContent = err instanceof Error ? err.message : '登录失败';
        errorEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '登录';
      }
    });

    document.getElementById('btnChangePassword').addEventListener('click', openChangePassword);

    // 退出后重新加载页面，清空上一账号的表单和配置。
    document.getElementById('btnLogout').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await apiRequest('/api/auth/logout', { method: 'POST' });
        window.location.replace('/');
      } catch (err) {
        showToast(err instanceof Error ? `退出失败：${err.message}，请重试` : '退出登录失败，请重试');
      } finally {
        btn.disabled = false;
      }
    });

    // 切换和维护当前账号的配置。
    document.getElementById('profileSelect').addEventListener('change', (event) => {
      navigateToProfile(event.currentTarget.value);
    });
    document.getElementById('btnCreateProfile').addEventListener('click', () => openProfileEditor());
    document.getElementById('btnRenameProfile').addEventListener('click', () => {
      const { profileId, profiles } = appState.data;
      openProfileEditor(profiles.find(({ id }) => id === profileId));
    });
    document.getElementById('btnDeleteProfile').addEventListener('click', () => {
      const { profileId, profiles } = appState.data;
      const profile = profiles.find(({ id }) => id === profileId);
      openConfirmModal({
        title: '删除配置',
        message: `确定删除「${profile.name}」？其中的节点、规则和订阅链接将一起失效。`,
        confirmText: '删除配置',
        onConfirm: async () => {
          const result = await apiRequest(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
          window.location.replace(profileUrl('/', result.profiles[0].id));
        },
      });
    });
    document.getElementById('btnManageAccounts').addEventListener('click', () => {
      openAccountManager().catch((err) => showToast(err.message));
    });
    // 从浏览器历史恢复页面时重新确认登录身份和配置所有权。
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) window.location.reload();
    });

    // 导航切换
    document.querySelectorAll('.a-nav-link, .a-mobile-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    const brandBtn = document.getElementById('brandHomeBtn');
    brandBtn.addEventListener('click', () => switchTab('overview'));
    brandBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        switchTab('overview');
      }
    });

    // Sub-Nav 快捷按钮
    document.getElementById('btnQuickAddResidential').addEventListener('click', () => {
      switchTab('residential');
      document.getElementById('resBatchInput').focus();
    });

    document.getElementById('btnRefreshAllSubs').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '刷新中...';
      try {
        const res = await apiRequest('/api/upstreams/subscriptions/refresh-all', { method: 'POST' });
        applyState(res.state);
        if (res.refreshedCount === 0) {
          showToast('暂无已启用的远程前置订阅');
        } else {
          showToast(`已刷新 ${res.refreshedCount} 个远程前置订阅`);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '刷新失败');
      } finally {
        btn.disabled = false;
        btn.textContent = '刷新前置订阅';
      }
    });

    // 访问地址切换
    document.getElementById('originSelect').addEventListener('change', (e) => {
      appState.selectedOrigin = e.target.value;
      renderOverview();
    });

    // Token 显示与重置
    document.getElementById('btnToggleToken').addEventListener('click', () => {
      appState.tokenVisible = !appState.tokenVisible;
      renderOverview();
    });

    document.getElementById('btnResetToken').addEventListener('click', () => {
      openConfirmModal({
        title: '重置订阅密钥',
        message: '重置后，当前配置的旧订阅链接将立即失效，需要在客户端重新导入新链接。确定继续吗？',
        confirmText: '确认重置',
        onConfirm: async () => {
          const nextState = await apiRequest('/api/token/reset', { method: 'POST' });
          applyState(nextState);
          showToast('已重置订阅密钥，请更新客户端订阅地址');
        },
      });
    });

    // 导出与导入 JSON 备份
    document.getElementById('btnExportBackup').addEventListener('click', () => {
      window.location.href = profileUrl('/api/backup');
    });

    const importFileInput = document.getElementById('importBackupFile');
    document.getElementById('btnImportBackup').addEventListener('click', () => {
      importFileInput.value = '';
      importFileInput.click();
    });

    importFileInput.addEventListener('change', async () => {
      const file = importFileInput.files?.[0];
      if (!file) {
        return;
      }
      try {
        const rawText = await file.text();
        const parsed = JSON.parse(rawText);
        openConfirmModal({
          title: '导入配置备份',
          message: `确定使用「${file.name}」覆盖当前配置的节点和分流规则吗？`,
          confirmText: '确认覆盖导入',
          onConfirm: async () => {
            const nextState = await apiRequest('/api/backup/import', {
              method: 'POST',
              body: JSON.stringify({ data: parsed }),
            });
            applyState(nextState);
            showToast('配置备份已导入恢复');
          },
        });
      } catch {
        showToast('备份文件不是有效的 JSON 格式');
      }
    });

    // 住宅代理实时粘贴预览
    const resInput = document.getElementById('resBatchInput');
    const resBadge = document.getElementById('resParseBadge');
    const triggerResPreview = () => {
      if (previewDebounceTimer) {
        clearTimeout(previewDebounceTimer);
      }
      const text = resInput.value.trim();
      if (!text) {
        resBadge.textContent = '等待粘贴';
        return;
      }
      previewDebounceTimer = setTimeout(async () => {
        try {
          const preview = await apiRequest('/api/residential/parse-preview', {
            method: 'POST',
            body: JSON.stringify({
              text,
              protocol: document.getElementById('resProtocolSelect').value,
            }),
          });
          if (preview.count > 0 && preview.errors.length === 0) {
            resBadge.textContent = `已识别 ${preview.count} 条有效代理`;
          } else if (preview.count > 0) {
            resBadge.textContent = `已识别 ${preview.count} 条，${preview.errors.length} 行格式异常`;
          } else {
            resBadge.textContent = preview.errors[0]?.message || '未识别到有效格式';
          }
        } catch {
          resBadge.textContent = '解析预览失败';
        }
      }, 220);
    };

    resInput.addEventListener('input', triggerResPreview);
    document.getElementById('resProtocolSelect').addEventListener('change', triggerResPreview);

    // 批量添加住宅代理
    document.getElementById('btnAddResidential').addEventListener('click', async () => {
      const text = resInput.value.trim();
      if (!text) {
        showToast('请先粘贴住宅代理信息');
        return;
      }
      const dialerRaw = document.getElementById('resDialerSelect').value;
      let dialerMode = 'group';
      let dialerTargetId = '';
      if (dialerRaw === 'direct') {
        dialerMode = 'direct';
      } else if (dialerRaw.startsWith('node:')) {
        dialerMode = 'node';
        dialerTargetId = dialerRaw.slice('node:'.length);
      }

      try {
        const res = await apiRequest('/api/residential/batch', {
          method: 'POST',
          body: JSON.stringify({
            text,
            protocol: document.getElementById('resProtocolSelect').value,
            name: document.getElementById('resNameInput').value,
            remark: document.getElementById('resRemarkInput').value,
            udp: document.getElementById('resUdpCheckbox').checked,
            dialerMode,
            dialerTargetId,
          }),
        });
        applyState(res.state);
        resInput.value = '';
        document.getElementById('resNameInput').value = '';
        document.getElementById('resRemarkInput').value = '';
        resBadge.textContent = '等待粘贴';
        showToast(`已成功添加 ${res.addedCount} 条住宅代理，更新客户端订阅即可生效`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加住宅代理失败');
      }
    });

    // 添加远程订阅源
    document.getElementById('btnAddRemoteSub').addEventListener('click', async (e) => {
      const name = document.getElementById('subNameInput').value.trim();
      const url = document.getElementById('subUrlInput').value.trim();
      if (!name || !url) {
        showToast('请填写订阅名称和订阅链接');
        return;
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '拉取中...';
      try {
        const nextState = await apiRequest('/api/upstreams/subscriptions', {
          method: 'POST',
          body: JSON.stringify({
            name,
            url,
            includeKeywords: document.getElementById('subIncludeInput').value,
            excludeKeywords: document.getElementById('subExcludeInput').value,
            refreshIntervalMinutes: Number(document.getElementById('subIntervalSelect').value || 360),
            fetchNow: true,
          }),
        });
        applyState(nextState);
        document.getElementById('subNameInput').value = '';
        document.getElementById('subUrlInput').value = '';
        document.getElementById('subIncludeInput').value = '';
        document.getElementById('subExcludeInput').value = '';
        showToast('远程前置订阅已添加并完成拉取');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加订阅失败');
      } finally {
        btn.disabled = false;
        btn.textContent = '添加并拉取';
      }
    });

    // 一键测全部前置节点延迟
    document.getElementById('btnBatchLatency').addEventListener('click', async () => {
      if (appState.batchTestingLatency) {
        return;
      }
      appState.batchTestingLatency = true;
      renderUpstream();
      try {
        const res = await apiRequest('/api/speedtest/upstreams/latency', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        applyState(res.state);
        showToast(`已完成 ${res.testedCount} 个前置节点的延迟测试`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '批量延迟测试失败');
      } finally {
        appState.batchTestingLatency = false;
        renderUpstream();
      }
    });

    // 手动前置模式切换（粘贴 vs 表单）
    const segPaste = document.getElementById('segManualPaste');
    const segForm = document.getElementById('segManualForm');
    const pastePanel = document.getElementById('manualPastePanel');
    const formPanel = document.getElementById('manualFormPanel');

    segPaste.addEventListener('click', () => {
      segPaste.classList.add('active');
      segForm.classList.remove('active');
      pastePanel.hidden = false;
      formPanel.hidden = true;
    });

    segForm.addEventListener('click', () => {
      segForm.classList.add('active');
      segPaste.classList.remove('active');
      formPanel.hidden = false;
      pastePanel.hidden = true;
    });

    // 粘贴导入手动前置
    document.getElementById('btnImportManual').addEventListener('click', async () => {
      const text = document.getElementById('manualPasteInput').value.trim();
      if (!text) {
        showToast('请先粘贴分享链接或 Clash YAML 节点');
        return;
      }
      try {
        const res = await apiRequest('/api/upstreams/manual/import', {
          method: 'POST',
          body: JSON.stringify({
            text,
            remark: document.getElementById('manualPasteRemark').value,
          }),
        });
        applyState(res.state);
        document.getElementById('manualPasteInput').value = '';
        document.getElementById('manualPasteRemark').value = '';
        showToast(`已成功导入 ${res.addedCount} 个手动前置节点`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '导入失败');
      }
    });

    // 表单创建手动前置
    document.getElementById('btnCreateManualForm').addEventListener('click', async () => {
      const type = document.getElementById('mfType').value;
      const secretVal = document.getElementById('mfSecret').value;
      const userOrCipher = document.getElementById('mfUsername').value;

      const payload = {
        name: document.getElementById('mfName').value,
        type,
        server: document.getElementById('mfServer').value,
        port: Number(document.getElementById('mfPort').value),
        sni: document.getElementById('mfSni').value,
        remark: document.getElementById('mfRemark').value,
        tls: document.getElementById('mfTls').checked,
      };
      if (type === 'vless') {
        payload.uuid = secretVal;
      } else if (type === 'ss') {
        payload.cipher = userOrCipher || 'aes-256-gcm';
        payload.password = secretVal;
      } else {
        payload.username = userOrCipher;
        payload.password = secretVal;
      }

      try {
        const nextState = await apiRequest('/api/upstreams/manual', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        applyState(nextState);
        document.getElementById('mfName').value = '';
        document.getElementById('mfServer').value = '';
        document.getElementById('mfPort').value = '';
        document.getElementById('mfUsername').value = '';
        document.getElementById('mfSecret').value = '';
        document.getElementById('mfSni').value = '';
        document.getElementById('mfRemark').value = '';
        showToast('手动前置节点已添加');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加失败');
      }
    });

    // 添加自定义网站分流规则
    document.getElementById('btnAddCustomRule').addEventListener('click', async () => {
      const text = document.getElementById('customRuleInput').value.trim();
      if (!text) {
        showToast('请输入至少一个域名、网址或规则');
        return;
      }
      try {
        const res = await apiRequest('/api/routing/custom/batch', {
          method: 'POST',
          body: JSON.stringify({
            text,
            target: document.getElementById('customRuleTarget').value,
            remark: document.getElementById('customRuleRemark').value,
          }),
        });
        applyState(res.state);
        document.getElementById('customRuleInput').value = '';
        document.getElementById('customRuleRemark').value = '';
        showToast(`已添加 ${res.addedCount} 条自定义网站分流规则`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加规则失败');
      }
    });

    // 弹窗关闭事件
    document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
    document.getElementById('modalBackdrop').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        closeModal();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !document.getElementById('modalBackdrop').hidden) {
        closeModal();
      }
    });
  }

  /**
   * 通过事件委托统一处理动态列表按钮与下拉变更
   */
  function bindDelegatedEvents() {
    document.addEventListener('click', async (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) {
        return;
      }
      const action = target.dataset.action;

      // 订阅卡片操作
      if (action === 'copy-sub') {
        await copyText(target.dataset.url, `已复制 ${target.dataset.title} 链接`);
        return;
      }
      if (action === 'qr-sub') {
        openQrModal(target.dataset.title, target.dataset.url);
        return;
      }
      if (action === 'preview-sub') {
        await openYamlPreviewModal(target.dataset.kind, target.dataset.title);
        return;
      }

      // 住宅代理操作
      if (action === 'copy-res') {
        const item = appState.data?.residentialProxies.find((r) => r.id === target.dataset.id);
        if (!item) {
          return;
        }
        const auth = item.username
          ? `${encodeURIComponent(item.username)}:${encodeURIComponent(item.password || '')}@`
          : '';
        let scheme = item.protocol || 'socks5';
        if (item.protocol === 'http' && item.tls === true) {
          scheme = 'https';
        }
        const formatted = `${scheme}://${auth}${item.server}:${item.port}`;
        await copyText(formatted, `已复制 ${item.name} 节点连接串`);
        return;
      }
      if (action === 'edit-res') {
        const item = appState.data?.residentialProxies.find((r) => r.id === target.dataset.id);
        if (item) {
          openEditResidentialModal(item);
        }
        return;
      }
      if (action === 'delete-res') {
        const item = appState.data?.residentialProxies.find((r) => r.id === target.dataset.id);
        if (!item) {
          return;
        }
        openConfirmModal({
          title: '删除住宅代理',
          message: `确定删除住宅代理「${item.name}」吗？`,
          confirmText: '确认删除',
          onConfirm: async () => {
            const nextState = await apiRequest(`/api/residential/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
            applyState(nextState);
            showToast(`已删除 ${item.name}`);
          },
        });
        return;
      }
      if (action === 'toggle-res') {
        const item = appState.data?.residentialProxies.find((r) => r.id === target.dataset.id);
        if (!item) {
          return;
        }
        try {
          const nextState = await apiRequest(`/api/residential/${encodeURIComponent(item.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: item.enabled === false }),
          });
          applyState(nextState);
        } catch (err) {
          showToast(err instanceof Error ? err.message : '状态切换失败');
        }
        return;
      }
      if (action === 'test-res') {
        const id = target.dataset.id;
        const testKey = `res:${id}`;
        if (appState.testingKeys.has(testKey)) {
          return;
        }
        const selectEl = document.querySelector(`select[data-action="choose-res-upstream"][data-id="${CSS.escape(id)}"]`);
        const upstreamKey = selectEl ? selectEl.value : '';
        appState.testingKeys.add(testKey);
        renderResidential();
        try {
          const res = await apiRequest('/api/speedtest/residential', {
            method: 'POST',
            body: JSON.stringify({ residentialId: id, upstreamKey }),
          });
          applyState(res.state);
          if (res.result?.ok) {
            showToast(`链式测速完成${res.result.exitIp ? ` · 落地 IP ${res.result.exitIp}` : ''}`);
          } else {
            showToast(res.result?.error || '链式测速未通过');
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : '链式测速失败');
        } finally {
          appState.testingKeys.delete(testKey);
          renderResidential();
        }
        return;
      }

      // 远程订阅操作
      if (action === 'expand-sub') {
        const id = target.dataset.id;
        if (appState.expandedSubs.has(id)) {
          appState.expandedSubs.delete(id);
        } else {
          appState.expandedSubs.add(id);
        }
        renderUpstream();
        return;
      }
      if (action === 'refresh-sub') {
        const id = target.dataset.id;
        target.disabled = true;
        target.textContent = '刷新中...';
        try {
          const nextState = await apiRequest(`/api/upstreams/subscriptions/${encodeURIComponent(id)}/refresh`, {
            method: 'POST',
          });
          applyState(nextState);
          showToast('远程订阅刷新完成');
        } catch (err) {
          showToast(err instanceof Error ? err.message : '刷新失败');
          renderUpstream();
        }
        return;
      }
      if (action === 'edit-sub') {
        const sub = appState.data?.remoteSubscriptions.find((s) => s.id === target.dataset.id);
        if (sub) {
          openEditSubModal(sub);
        }
        return;
      }
      if (action === 'delete-sub') {
        const sub = appState.data?.remoteSubscriptions.find((s) => s.id === target.dataset.id);
        if (!sub) {
          return;
        }
        openConfirmModal({
          title: '删除远程前置订阅',
          message: `确定删除订阅源「${sub.name}」及其缓存的 ${sub.totalCount} 个节点吗？`,
          confirmText: '确认删除',
          onConfirm: async () => {
            const nextState = await apiRequest(`/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`, {
              method: 'DELETE',
            });
            applyState(nextState);
            showToast(`已删除订阅源 ${sub.name}`);
          },
        });
        return;
      }
      if (action === 'toggle-sub') {
        const sub = appState.data?.remoteSubscriptions.find((s) => s.id === target.dataset.id);
        if (!sub) {
          return;
        }
        try {
          const nextState = await apiRequest(`/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: sub.enabled === false }),
          });
          applyState(nextState);
        } catch (err) {
          showToast(err instanceof Error ? err.message : '状态切换失败');
        }
        return;
      }
      if (action === 'test-remote-node') {
        const subId = target.dataset.subId;
        const nodeName = target.dataset.nodeName;
        const testKey = `remote:${subId}:${nodeName}`;
        if (appState.testingKeys.has(testKey)) {
          return;
        }
        appState.testingKeys.add(testKey);
        renderUpstream();
        try {
          const res = await apiRequest('/api/speedtest/upstream', {
            method: 'POST',
            body: JSON.stringify({ source: 'remote', subId, nodeName }),
          });
          applyState(res.state);
          showToast(res.result?.ok ? `${nodeName} 测速完成` : (res.result?.error || '测速失败'));
        } catch (err) {
          showToast(err instanceof Error ? err.message : '节点测速失败');
        } finally {
          appState.testingKeys.delete(testKey);
          renderUpstream();
        }
        return;
      }

      // 手动前置节点操作
      if (action === 'test-manual') {
        const id = target.dataset.id;
        const testKey = `manual:${id}`;
        if (appState.testingKeys.has(testKey)) {
          return;
        }
        appState.testingKeys.add(testKey);
        renderUpstream();
        try {
          const res = await apiRequest('/api/speedtest/upstream', {
            method: 'POST',
            body: JSON.stringify({ source: 'manual', id }),
          });
          applyState(res.state);
          showToast(res.result?.ok ? `${res.result.name} 测速完成` : (res.result?.error || '测速失败'));
        } catch (err) {
          showToast(err instanceof Error ? err.message : '节点测速失败');
        } finally {
          appState.testingKeys.delete(testKey);
          renderUpstream();
        }
        return;
      }
      if (action === 'edit-manual') {
        const item = appState.data?.manualUpstreams.find((u) => u.id === target.dataset.id);
        if (item) {
          openEditManualModal(item);
        }
        return;
      }
      if (action === 'configure-kiwivm') {
        const item = appState.data?.manualUpstreams.find((node) => node.id === target.dataset.id);
        if (item) {
          try {
            await openKiwiVmModal(item);
          } catch (err) {
            showToast(err instanceof Error ? err.message : '无法打开流量设置');
          }
        }
        return;
      }
      if (action === 'delete-manual') {
        const item = appState.data?.manualUpstreams.find((u) => u.id === target.dataset.id);
        if (!item) {
          return;
        }
        openConfirmModal({
          title: '删除手动前置节点',
          message: `确定删除前置节点「${item.name}」吗？绑定到该节点的住宅代理将自动回退到「⚡ 前置中转」。`,
          confirmText: '确认删除',
          onConfirm: async () => {
            const nextState = await apiRequest(`/api/upstreams/manual/${encodeURIComponent(item.id)}`, {
              method: 'DELETE',
            });
            applyState(nextState);
            showToast(`已删除 ${item.name}`);
          },
        });
        return;
      }
      if (action === 'toggle-manual') {
        const item = appState.data?.manualUpstreams.find((u) => u.id === target.dataset.id);
        if (!item) {
          return;
        }
        try {
          const nextState = await apiRequest(`/api/upstreams/manual/${encodeURIComponent(item.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: item.enabled === false }),
          });
          applyState(nextState);
        } catch (err) {
          showToast(err instanceof Error ? err.message : '状态切换失败');
        }
        return;
      }

      // 网站分流预设与自定义规则操作
      if (action === 'toggle-preset') {
        const preset = appState.data?.routing?.presets.find((p) => p.id === target.dataset.id);
        if (!preset) {
          return;
        }
        try {
          const nextState = await apiRequest(`/api/routing/presets/${encodeURIComponent(preset.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: !preset.enabled }),
          });
          applyState(nextState);
        } catch (err) {
          showToast(err instanceof Error ? err.message : '切换失败');
        }
        return;
      }
      if (action === 'edit-rule') {
        const rule = appState.data?.routing?.customRules.find((r) => r.id === target.dataset.id);
        if (rule) {
          openEditRuleModal(rule);
        }
        return;
      }
      if (action === 'delete-rule') {
        const rule = appState.data?.routing?.customRules.find((r) => r.id === target.dataset.id);
        if (!rule) {
          return;
        }
        openConfirmModal({
          title: '删除自定义分流规则',
          message: `确定删除规则「${rule.pattern}」吗？`,
          confirmText: '确认删除',
          onConfirm: async () => {
            const nextState = await apiRequest(`/api/routing/custom/${encodeURIComponent(rule.id)}`, {
              method: 'DELETE',
            });
            applyState(nextState);
            showToast(`已删除规则 ${rule.pattern}`);
          },
        });
        return;
      }
      if (action === 'toggle-rule') {
        const rule = appState.data?.routing?.customRules.find((r) => r.id === target.dataset.id);
        if (!rule) {
          return;
        }
        try {
          const nextState = await apiRequest(`/api/routing/custom/${encodeURIComponent(rule.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: rule.enabled === false }),
          });
          applyState(nextState);
        } catch (err) {
          showToast(err instanceof Error ? err.message : '切换失败');
        }
      }
    });

    // 下拉选择变更事件委托
    document.addEventListener('change', async (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) {
        return;
      }
      const action = target.dataset.action;

      if (action === 'choose-res-upstream') {
        appState.residentialUpstreamChoice[target.dataset.id] = target.value;
        return;
      }

      if (action === 'target-preset') {
        try {
          const nextState = await apiRequest(`/api/routing/presets/${encodeURIComponent(target.dataset.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ target: target.value }),
          });
          applyState(nextState);
          showToast('已更新预设分流出口');
        } catch (err) {
          showToast(err instanceof Error ? err.message : '更新失败');
        }
      }
    });
  }

  // 启动初始化
  bindStaticEvents();
  bindDelegatedEvents();
  loadState();
  setInterval(updateKiwiVmPanel, 60_000);
  document.addEventListener('visibilitychange', updateKiwiVmPanel);
})();
