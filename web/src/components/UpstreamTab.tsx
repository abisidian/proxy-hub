import { useEffect, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Gauge,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  apiRequest,
  formatKiwiVmNumber,
  formatKiwiVmTime,
  formatSpeedTestSummary,
  formatTime,
  formatUpstreamProtoBadge,
} from '@/lib/api';
import type {
  AppStateData,
  KiwiVmBandwidth,
  ManualUpstream,
  ProfileSelection,
  RemoteSubscription,
  SpeedTestResult,
} from '@/types';
import {
  buildAllModeSelection,
  buildFullCustomSelection,
  getProfileSelection,
  isIncludedInProfile,
  toggleItemInSelection,
} from '@/lib/selection';
import type { ConfirmOptions } from '@/components/ConfirmDialog';
import { ProfileSelectionBar } from '@/components/ProfileSelectionBar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

interface UpstreamTabProps {
  state: AppStateData;
  isActive: boolean;
  savingSelection: boolean;
  onUpdateSelection: (selection: ProfileSelection, successToast?: string) => Promise<void>;
  onApplyState: (next: AppStateData) => void;
  onConfirm: (opts: ConfirmOptions) => void;
}

/**
 * Tab 3：前置节点管理视图（远程前置订阅 + 手动自建 VPS + 搬瓦工流量监控）
 */
export function UpstreamTab({
  state,
  isActive,
  savingSelection,
  onUpdateSelection,
  onApplyState,
  onConfirm,
}: UpstreamTabProps) {
  const isAdmin = state.account.isAdmin;
  const selection = getProfileSelection(state);
  const currentProfileName = state.profileMeta?.name || '默认配置';
  const totalUpstreamSources = state.remoteSubscriptions.length + state.manualUpstreams.length;
  const selectedUpstreamSources =
    selection.mode === 'custom'
      ? state.remoteSubscriptions.filter((s) => selection.remoteSubscriptionIds.includes(s.id)).length +
        state.manualUpstreams.filter((m) => selection.manualUpstreamIds.includes(m.id)).length
      : totalUpstreamSources;

  // 远程订阅表单状态
  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subInclude, setSubInclude] = useState('');
  const [subExclude, setSubExclude] = useState('');
  const [subInterval, setSubInterval] = useState('360');
  const [addingSub, setAddingSub] = useState(false);

  // 手动前置表单状态
  const [manualPaste, setManualPaste] = useState('');
  const [manualPasteRemark, setManualPasteRemark] = useState('');
  const [importingManual, setImportingManual] = useState(false);

  const [mfName, setMfName] = useState('');
  const [mfType, setMfType] = useState('socks5');
  const [mfServer, setMfServer] = useState('');
  const [mfPort, setMfPort] = useState('');
  const [mfUsername, setMfUsername] = useState('');
  const [mfSecret, setMfSecret] = useState('');
  const [mfSni, setMfSni] = useState('');
  const [mfRemark, setMfRemark] = useState('');
  const [mfTls, setMfTls] = useState(false);
  const [creatingManual, setCreatingManual] = useState(false);

  // 交互状态
  const [expandedSubs, setExpandedSubs] = useState<Set<string>>(new Set());
  const [refreshingSubIds, setRefreshingSubIds] = useState<Set<string>>(new Set());
  const [testingKeys, setTestingKeys] = useState<Set<string>>(new Set());
  const [batchTestingLatency, setBatchTestingLatency] = useState(false);

  // 编辑弹窗状态
  const [editingSub, setEditingSub] = useState<RemoteSubscription | null>(null);
  const [editingManual, setEditingManual] = useState<ManualUpstream | null>(null);
  const [kiwiVmTarget, setKiwiVmTarget] = useState<{ item: ManualUpstream; canBind: boolean } | null>(null);

  // 搬瓦工流量静默快照覆盖表（轮询时无刷新更新进度条，不打断输入焦点）
  const [bandwidthOverrides, setBandwidthOverrides] = useState<Record<string, KiwiVmBandwidth | null>>({});

  useEffect(() => {
    setBandwidthOverrides({});
  }, [state]);

  const hasKiwiVmNode = state.manualUpstreams.some((node) => Boolean(node.bandwidth));

  // 前置页可见时每 60 秒以及切回前台时静默刷新搬瓦工流量（带取消标记避免覆盖新状态）
  useEffect(() => {
    if (!isActive || !hasKiwiVmNode) {
      return;
    }

    let cancelled = false;
    const fetchBandwidth = async () => {
      if (document.hidden || cancelled) {
        return;
      }
      try {
        const latest = await apiRequest<Array<{ id: string; bandwidth: KiwiVmBandwidth | null }>>(
          '/api/upstreams/kiwivm',
        );
        if (cancelled) {
          return;
        }
        const nextMap: Record<string, KiwiVmBandwidth | null> = {};
        for (const item of latest) {
          nextMap[item.id] = item.bandwidth ?? null;
        }
        setBandwidthOverrides(nextMap);
      } catch {
        // 静默忽略轮询错误，保留上次成功数据
      }
    };

    fetchBandwidth();
    const timer = window.setInterval(fetchBandwidth, 60_000);
    const onVisChange = () => {
      if (!document.hidden && !cancelled) {
        fetchBandwidth();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [isActive, hasKiwiVmNode, state]);

  /**
   * 添加并拉取远程前置订阅
   */
  const handleAddRemoteSub = async () => {
    const name = subName.trim();
    const url = subUrl.trim();
    if (!name || !url) {
      toast.error('请填写订阅名称和订阅链接');
      return;
    }
    setAddingSub(true);
    try {
      const nextState = await apiRequest<AppStateData>('/api/upstreams/subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          name,
          url,
          includeKeywords: subInclude,
          excludeKeywords: subExclude,
          refreshIntervalMinutes: Number(subInterval || 360),
          fetchNow: true,
        }),
      });
      onApplyState(nextState);
      setSubName('');
      setSubUrl('');
      setSubInclude('');
      setSubExclude('');
      toast.success('远程前置订阅已添加并完成拉取');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '添加订阅失败');
    } finally {
      setAddingSub(false);
    }
  };

  /**
   * 一键测全部前置节点延迟
   */
  const handleBatchLatency = async () => {
    if (batchTestingLatency) {
      return;
    }
    setBatchTestingLatency(true);
    try {
      const res = await apiRequest<{ state: AppStateData; testedCount: number }>(
        '/api/speedtest/upstreams/latency',
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      );
      onApplyState(res.state);
      toast.success(`已完成 ${res.testedCount} 个前置节点的延迟测试`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量延迟测试失败');
    } finally {
      setBatchTestingLatency(false);
    }
  };

  /**
   * 刷新单个远程订阅
   */
  const handleRefreshSub = async (subId: string) => {
    setRefreshingSubIds((prev) => new Set(prev).add(subId));
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/upstreams/subscriptions/${encodeURIComponent(subId)}/refresh`,
        { method: 'POST' },
      );
      onApplyState(nextState);
      toast.success('远程订阅刷新完成');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '刷新失败');
    } finally {
      setRefreshingSubIds((prev) => {
        const next = new Set(prev);
        next.delete(subId);
        return next;
      });
    }
  };

  /**
   * 启用/停用远程订阅
   */
  const handleToggleSub = async (sub: RemoteSubscription, checked: boolean) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ enabled: checked }),
        },
      );
      onApplyState(nextState);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '状态切换失败');
    }
  };

  /**
   * 删除远程订阅
   */
  const handleDeleteSub = (sub: RemoteSubscription) => {
    onConfirm({
      title: '删除远程前置订阅',
      message: `确定删除订阅源「${sub.name}」及其缓存的 ${sub.totalCount} 个节点吗？`,
      confirmText: '确认删除',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>(
          `/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`,
          { method: 'DELETE' },
        );
        onApplyState(nextState);
        toast.success(`已删除订阅源 ${sub.name}`);
      },
    });
  };

  /**
   * 单节点测速（远程订阅节点或手动 VPS）
   */
  const handleTestNode = async (
    testKey: string,
    payload: { source: 'remote'; subId: string; nodeName: string } | { source: 'manual'; id: string },
    fallbackLabel: string,
  ) => {
    if (testingKeys.has(testKey)) {
      return;
    }
    setTestingKeys((prev) => new Set(prev).add(testKey));
    try {
      const res = await apiRequest<{ state: AppStateData; result?: SpeedTestResult }>(
        '/api/speedtest/upstream',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      onApplyState(res.state);
      if (res.result?.ok) {
        toast.success(`${res.result.name || fallbackLabel} 测速完成`);
      } else {
        toast.error(res.result?.error || '测速失败');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '节点测速失败');
    } finally {
      setTestingKeys((prev) => {
        const next = new Set(prev);
        next.delete(testKey);
        return next;
      });
    }
  };

  /**
   * 粘贴导入手动前置节点
   */
  const handleImportManual = async () => {
    const text = manualPaste.trim();
    if (!text) {
      toast.error('请先粘贴分享链接或 Clash YAML 节点');
      return;
    }
    setImportingManual(true);
    try {
      const res = await apiRequest<{ state: AppStateData; addedCount: number }>(
        '/api/upstreams/manual/import',
        {
          method: 'POST',
          body: JSON.stringify({ text, remark: manualPasteRemark }),
        },
      );
      onApplyState(res.state);
      setManualPaste('');
      setManualPasteRemark('');
      toast.success(`已成功导入 ${res.addedCount} 个手动前置节点`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入失败');
    } finally {
      setImportingManual(false);
    }
  };

  /**
   * 表单创建手动前置节点
   */
  const handleCreateManualForm = async () => {
    setCreatingManual(true);
    try {
      const payload: Record<string, unknown> = {
        name: mfName,
        type: mfType,
        server: mfServer,
        port: Number(mfPort),
        sni: mfSni,
        remark: mfRemark,
        tls: mfTls,
      };
      if (mfType === 'vless') {
        payload.uuid = mfSecret;
      } else if (mfType === 'ss') {
        payload.cipher = mfUsername || 'aes-256-gcm';
        payload.password = mfSecret;
      } else {
        payload.username = mfUsername;
        payload.password = mfSecret;
      }
      const nextState = await apiRequest<AppStateData>('/api/upstreams/manual', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onApplyState(nextState);
      setMfName('');
      setMfServer('');
      setMfPort('');
      setMfUsername('');
      setMfSecret('');
      setMfSni('');
      setMfRemark('');
      setMfTls(false);
      toast.success('手动前置节点已添加');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '添加失败');
    } finally {
      setCreatingManual(false);
    }
  };

  /**
   * 打开搬瓦工 KiwiVM 流量设置弹窗
   */
  const handleOpenKiwiVm = async (item: ManualUpstream) => {
    const endpoint = `/api/upstreams/manual/${encodeURIComponent(item.id)}/kiwivm`;
    let canBind =
      window.location.protocol === 'https:' ||
      ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
    if (!canBind) {
      try {
        const res = await apiRequest<{ canBind: boolean }>(endpoint);
        canBind = Boolean(res.canBind);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) {
          toast.error(err instanceof Error ? err.message : '无法打开流量设置');
          return;
        }
      }
    }
    setKiwiVmTarget({ item, canBind });
  };

  /**
   * 启用/停用手动前置节点
   */
  const handleToggleManual = async (item: ManualUpstream, checked: boolean) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/upstreams/manual/${encodeURIComponent(item.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ enabled: checked }),
        },
      );
      onApplyState(nextState);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '状态切换失败');
    }
  };

  /**
   * 删除手动前置节点
   */
  const handleDeleteManual = (item: ManualUpstream) => {
    onConfirm({
      title: '删除手动前置节点',
      message: `确定删除前置节点「${item.name}」吗？绑定到该节点的住宅代理将自动回退到「前置中转组」。`,
      confirmText: '确认删除',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>(
          `/api/upstreams/manual/${encodeURIComponent(item.id)}`,
          { method: 'DELETE' },
        );
        onApplyState(nextState);
        toast.success(`已删除 ${item.name}`);
      },
    });
  };

  return (
    <div className="space-y-6">
      <ProfileSelectionBar
        profileName={currentProfileName}
        selection={selection}
        selectedCount={selectedUpstreamSources}
        totalCount={totalUpstreamSources}
        resourceLabel="项前置源"
        saving={savingSelection}
        onEnableCustomMode={() =>
          onUpdateSelection(buildFullCustomSelection(state), '已切换为自定义编排模式，可按需勾选前置源')
        }
        onRestoreAllMode={() =>
          onUpdateSelection(buildAllModeSelection(), '已恢复全量共享账号节点池')
        }
      />

      {/* 1. 远程前置订阅 */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>远程前置订阅（如机场订阅）</CardTitle>
            <CardDescription>
              兼容 Clash YAML 与 Base64 节点列表，自动过滤并合入「前置中转」策略组
            </CardDescription>
          </div>
          {isAdmin ? (
            <Button
              size="sm"
              variant="outline"
              disabled={batchTestingLatency}
              onClick={handleBatchLatency}
            >
              {batchTestingLatency ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Zap className="h-3.5 w-3.5" />
              )}
              {batchTestingLatency ? '批量测延迟中...' : '一键测延迟'}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Input
              value={subName}
              onChange={(e) => setSubName(e.target.value)}
              placeholder="订阅名称（如：Cherry 机场）"
            />
            <Input
              type="url"
              value={subUrl}
              onChange={(e) => setSubUrl(e.target.value)}
              placeholder="粘贴订阅链接 https://..."
              className="lg:col-span-2"
            />
            <Input
              value={subInclude}
              onChange={(e) => setSubInclude(e.target.value)}
              placeholder="包含关键词（如：美国,US,狮城）"
            />
            <Input
              value={subExclude}
              onChange={(e) => setSubExclude(e.target.value)}
              placeholder="排除关键词（如：过期,剩余,官网）"
            />
            <div className="flex items-center gap-2">
              <div className="flex-1">
                <Select value={subInterval} onValueChange={setSubInterval}>
                  <SelectTrigger aria-label="自动更新间隔">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="360">每 6 小时自动更新</SelectItem>
                    <SelectItem value="720">每 12 小时自动更新</SelectItem>
                    <SelectItem value="1440">每 24 小时自动更新</SelectItem>
                    <SelectItem value="60">每 1 小时自动更新</SelectItem>
                    <SelectItem value="0">关闭自动更新</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button onClick={handleAddRemoteSub} disabled={addingSub} className="shrink-0">
                {addingSub ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                {addingSub ? '拉取中' : '添加并拉取'}
              </Button>
            </div>
          </div>

          {state.remoteSubscriptions.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-slate-50/70 px-6 py-8 text-center text-sm text-muted-foreground">
              暂未添加远程前置订阅，可在上方粘贴订阅链接立即拉取。
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-card">
              {state.remoteSubscriptions.map((sub) => {
                const isExpanded = expandedSubs.has(sub.id);
                const isRefreshing = refreshingSubIds.has(sub.id);
                const isDisabled = sub.enabled === false;
                const includedInProfile = isIncludedInProfile(selection, 'remoteSubscriptionIds', sub.id);
                const intervalMinutes = Number(sub.refreshIntervalMinutes || 0);
                const intervalLabel =
                  intervalMinutes > 0
                    ? `每 ${Math.round((intervalMinutes / 60) * 10) / 10} 小时自动更新`
                    : '手动刷新';
                const nodes = sub.previewNodes || [];

                return (
                  <div key={sub.id} className={`p-4 ${isDisabled || !includedInProfile ? 'opacity-65' : ''}`}>
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <label
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-slate-50 px-2 py-0.5 text-xs text-foreground hover:border-primary/40"
                            title="勾选表示将此远程订阅编入当前配置"
                          >
                            <Checkbox
                              checked={includedInProfile}
                              disabled={savingSelection}
                              onCheckedChange={(checked) =>
                                onUpdateSelection(
                                  toggleItemInSelection(state, 'remoteSubscriptionIds', sub.id, checked === true),
                                )
                              }
                              aria-label={`在本配置中引用订阅 ${sub.name}`}
                            />
                            <span>本配置</span>
                          </label>
                          <span className="font-semibold text-foreground">{sub.name}</span>
                          <Badge variant="secondary">
                            匹配 {sub.matchedCount} / 总计 {sub.totalCount} 节点
                          </Badge>
                          {!includedInProfile ? <Badge variant="warning">未编入本配置</Badge> : null}
                          {sub.includeKeywords ? (
                            <Badge variant="info">包含：{sub.includeKeywords}</Badge>
                          ) : null}
                          {sub.excludeKeywords ? (
                            <Badge variant="outline">排除：{sub.excludeKeywords}</Badge>
                          ) : null}
                          {sub.lastStatus === 'error' && sub.lastError ? (
                            <Badge variant="destructive">拉取失败：{sub.lastError}</Badge>
                          ) : null}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          上次刷新：{formatTime(sub.lastFetchedAt)} · {intervalLabel}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 lg:shrink-0">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setExpandedSubs((prev) => {
                              const next = new Set(prev);
                              if (next.has(sub.id)) {
                                next.delete(sub.id);
                              } else {
                                next.add(sub.id);
                              }
                              return next;
                            })
                          }
                        >
                          {isExpanded ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                          {isExpanded ? '收起节点' : `节点列表 (${sub.matchedCount})`}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isRefreshing}
                          onClick={() => handleRefreshSub(sub.id)}
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                          刷新
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditingSub(sub)}>
                          <Pencil className="h-3.5 w-3.5" />
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost-destructive"
                          onClick={() => handleDeleteSub(sub)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          删除
                        </Button>
                        <div className="pl-2">
                          <Switch
                            checked={!isDisabled}
                            onCheckedChange={(checked) => handleToggleSub(sub, checked)}
                            aria-label={`启用或停用远程订阅 ${sub.name}`}
                          />
                        </div>
                      </div>
                    </div>

                    {isExpanded ? (
                      <div className="mt-4 rounded-xl border border-border bg-slate-50/80 p-3">
                        {nodes.length === 0 ? (
                          <div className="py-3 text-center text-xs text-muted-foreground">
                            当前筛选条件下暂无匹配节点，可调整关键词或点击立即刷新。
                          </div>
                        ) : (
                          <div className="divide-y divide-border/70">
                            {nodes.map((node, index) => {
                              const testKey = `remote:${sub.id}:${node.name}`;
                              const isTesting = testingKeys.has(testKey);
                              const speedSummary = formatSpeedTestSummary(node.lastTest, false);

                              return (
                                <div
                                  key={`${node.name}-${index}`}
                                  className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                  <div className="min-w-0">
                                    <div className="truncate text-sm font-medium text-foreground">
                                      {node.name}
                                    </div>
                                    <div className="font-mono text-xs text-muted-foreground">
                                      {String(node.type || '').toUpperCase()} · {node.server}:{node.port}
                                    </div>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                                    {speedSummary ? (
                                      <Badge
                                        variant={speedSummary.ok ? 'success' : 'destructive'}
                                        title={`测速时间：${speedSummary.testedAt}`}
                                      >
                                        {speedSummary.text}
                                      </Badge>
                                    ) : null}
                                    {isAdmin ? (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={isTesting}
                                        onClick={() =>
                                          handleTestNode(
                                            testKey,
                                            { source: 'remote', subId: sub.id, nodeName: node.name },
                                            node.name,
                                          )
                                        }
                                      >
                                        {isTesting ? (
                                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                          <Gauge className="h-3.5 w-3.5" />
                                        )}
                                        {isTesting ? '测速中...' : '测速'}
                                      </Button>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 2. 手动前置节点（自建 VPS） */}
      <Card>
        <CardHeader>
          <CardTitle>手动前置节点（自建 VPS · {state.manualUpstreams.length}）</CardTitle>
          <CardDescription>
            支持一键粘贴分享链接 / Clash YAML 片段，或通过表单手动填写
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Tabs defaultValue="paste">
            <TabsList>
              <TabsTrigger value="paste">粘贴导入</TabsTrigger>
              <TabsTrigger value="form">表单填写</TabsTrigger>
            </TabsList>

            <TabsContent value="paste" className="space-y-3">
              <Textarea
                value={manualPaste}
                onChange={(e) => setManualPaste(e.target.value)}
                className="min-h-[96px] font-mono text-xs leading-relaxed"
                placeholder="粘贴单条或多条 VPS 分享链接（vless:// / vmess:// / ss:// / trojan:// / hy2:// / tuic:// / socks5:// / http://）或 Clash YAML 节点片段"
              />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <Input
                  value={manualPasteRemark}
                  onChange={(e) => setManualPasteRemark(e.target.value)}
                  placeholder="可选备注（如：搬瓦工 DC6 CN2 GIA）"
                  className="flex-1"
                />
                <Button onClick={handleImportManual} disabled={importingManual}>
                  {importingManual ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  导入前置节点
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="form" className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Input
                  value={mfName}
                  onChange={(e) => setMfName(e.target.value)}
                  placeholder="节点名称（如：美国 VPS）"
                />
                <Select value={mfType} onValueChange={setMfType}>
                  <SelectTrigger aria-label="协议类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="socks5">SOCKS5</SelectItem>
                    <SelectItem value="http">HTTP</SelectItem>
                    <SelectItem value="trojan">Trojan</SelectItem>
                    <SelectItem value="ss">Shadowsocks (SS)</SelectItem>
                    <SelectItem value="vless">VLESS</SelectItem>
                    <SelectItem value="hysteria2">Hysteria2</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={mfServer}
                  onChange={(e) => setMfServer(e.target.value)}
                  placeholder="服务器 IP 或域名"
                />
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  value={mfPort}
                  onChange={(e) => setMfPort(e.target.value)}
                  placeholder="端口（1-65535）"
                />
                <Input
                  value={mfUsername}
                  onChange={(e) => setMfUsername(e.target.value)}
                  placeholder="用户名 / 加密方式（可选）"
                />
                <Input
                  value={mfSecret}
                  onChange={(e) => setMfSecret(e.target.value)}
                  placeholder="密码 / UUID（可选）"
                />
                <Input
                  value={mfSni}
                  onChange={(e) => setMfSni(e.target.value)}
                  placeholder="SNI 域名（可选）"
                />
                <Input
                  value={mfRemark}
                  onChange={(e) => setMfRemark(e.target.value)}
                  placeholder="备注（可选）"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={mfTls}
                    onCheckedChange={(checked) => setMfTls(checked === true)}
                  />
                  <span>启用 TLS</span>
                </label>
                <Button onClick={handleCreateManualForm} disabled={creatingManual}>
                  {creatingManual ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  添加节点
                </Button>
              </div>
            </TabsContent>
          </Tabs>

          {state.manualUpstreams.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-slate-50/70 px-6 py-8 text-center text-sm text-muted-foreground">
              尚未添加手动前置节点，可直接粘贴 <code className="font-mono text-xs">vless:// / hy2:// / ss:// / trojan://</code> 链接导入。
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-card">
              {state.manualUpstreams.map((item) => {
                const isDisabled = item.enabled === false;
                const includedInProfile = isIncludedInProfile(selection, 'manualUpstreamIds', item.id);
                const protoBadge = formatUpstreamProtoBadge(item.config);
                const testKey = `manual:${item.id}`;
                const isTesting = testingKeys.has(testKey);
                const speedSummary = formatSpeedTestSummary(item.lastTest, false);
                const bandwidth =
                  item.id in bandwidthOverrides ? bandwidthOverrides[item.id] : item.bandwidth;

                return (
                  <div
                    key={item.id}
                    className={`flex flex-col gap-4 p-4 transition-colors hover:bg-slate-50/60 lg:flex-row lg:items-start lg:justify-between ${
                      isDisabled || !includedInProfile ? 'opacity-65' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <label
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-slate-50 px-2 py-0.5 text-xs text-foreground hover:border-primary/40"
                          title="勾选表示将此手动前置节点编入当前配置"
                        >
                          <Checkbox
                            checked={includedInProfile}
                            disabled={savingSelection}
                            onCheckedChange={(checked) =>
                              onUpdateSelection(
                                toggleItemInSelection(state, 'manualUpstreamIds', item.id, checked === true),
                              )
                            }
                            aria-label={`在本配置中引用节点 ${item.name}`}
                          />
                          <span>本配置</span>
                        </label>
                        <span className="font-semibold text-foreground">{item.name}</span>
                        <Badge variant="secondary">{protoBadge}</Badge>
                        {!includedInProfile ? <Badge variant="warning">未编入本配置</Badge> : null}
                        {speedSummary ? (
                          <Badge
                            variant={speedSummary.ok ? 'success' : 'destructive'}
                            title={`测速时间：${speedSummary.testedAt}`}
                          >
                            <Activity className="h-3 w-3" />
                            {speedSummary.text}
                          </Badge>
                        ) : null}
                      </div>

                      <div className="font-mono text-xs text-muted-foreground">
                        {String(item.config?.server || '')}:{String(item.config?.port || '')}
                      </div>

                      {item.remark ? (
                        <div className="text-xs text-muted-foreground">{item.remark}</div>
                      ) : null}

                      {bandwidth?.usage ? (
                        <KiwiVmUsagePanel bandwidth={bandwidth} />
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 lg:shrink-0">
                      {isAdmin ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isTesting}
                          onClick={() =>
                            handleTestNode(testKey, { source: 'manual', id: item.id }, item.name)
                          }
                        >
                          {isTesting ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Gauge className="h-3.5 w-3.5" />
                          )}
                          {isTesting ? '测速中...' : '测速'}
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={() => setEditingManual(item)}>
                        <Pencil className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => handleOpenKiwiVm(item)}>
                        <Server className="h-3.5 w-3.5" />
                        {bandwidth ? '流量设置' : '绑定搬瓦工'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        onClick={() => handleDeleteManual(item)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </Button>
                      <div className="pl-2">
                        <Switch
                          checked={!isDisabled}
                          onCheckedChange={(checked) => handleToggleManual(item, checked)}
                          aria-label={`启用或停用前置节点 ${item.name}`}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 编辑远程订阅弹窗 */}
      <EditSubDialog
        sub={editingSub}
        onApplyState={onApplyState}
        onClose={() => setEditingSub(null)}
      />

      {/* 编辑手动前置节点弹窗 */}
      <EditManualDialog
        item={editingManual}
        onApplyState={onApplyState}
        onClose={() => setEditingManual(null)}
      />

      {/* 搬瓦工 KiwiVM 绑定弹窗 */}
      <KiwiVmDialog
        target={kiwiVmTarget}
        onApplyState={onApplyState}
        onConfirm={onConfirm}
        onClose={() => setKiwiVmTarget(null)}
      />
    </div>
  );
}

/**
 * 搬瓦工流量使用率展示条
 */
function KiwiVmUsagePanel({ bandwidth }: { bandwidth: KiwiVmBandwidth }) {
  const usage = bandwidth.usage;
  if (!usage) {
    return null;
  }
  const used = formatKiwiVmNumber(usage.usedBytes / 1024 ** 3);
  const quota = formatKiwiVmNumber(usage.quotaBytes / 1024 ** 3);
  const percent = usage.quotaBytes > 0 ? (usage.usedBytes / usage.quotaBytes) * 100 : null;
  const resetAt = formatKiwiVmTime(usage.resetAt);
  const updatedAt = formatKiwiVmTime(usage.updatedAt);

  let barColor = 'bg-primary';
  if (percent !== null && percent >= 85) {
    barColor = 'bg-destructive';
  } else if (percent !== null && percent >= 65) {
    barColor = 'bg-amber-500';
  }

  return (
    <div className="mt-2 max-w-md space-y-1.5 rounded-lg border border-border/80 bg-slate-50/80 p-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-foreground">
          搬瓦工流量 <strong className="tabular-nums">{used} / {quota} GB</strong>
        </span>
        {percent !== null ? (
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatKiwiVmNumber(percent)}%
          </span>
        ) : null}
      </div>
      {percent !== null ? (
        <Progress value={percent} barClassName={barColor} ariaLabel="搬瓦工流量使用率" />
      ) : null}
      <div className="text-[11px] text-muted-foreground">
        重置 {resetAt} · 更新 {updatedAt}（北京时间）
      </div>
      {bandwidth.refreshFailed ? (
        <div className="text-[11px] font-medium text-amber-700">
          最近一次刷新失败，显示上次成功的数据。
        </div>
      ) : null}
    </div>
  );
}

/**
 * 远程订阅编辑弹窗
 */
function EditSubDialog({
  sub,
  onApplyState,
  onClose,
}: {
  sub: RemoteSubscription | null;
  onApplyState: (next: AppStateData) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [includeKeywords, setIncludeKeywords] = useState('');
  const [excludeKeywords, setExcludeKeywords] = useState('');
  const [interval, setInterval] = useState('360');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sub) {
      return;
    }
    setName(sub.name || '');
    setUrl(sub.url || '');
    setIncludeKeywords(sub.includeKeywords || '');
    setExcludeKeywords(sub.excludeKeywords || '');
    setInterval(String(sub.refreshIntervalMinutes ?? 360));
  }, [sub]);

  const handleSave = async () => {
    if (!sub) {
      return;
    }
    setSaving(true);
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/upstreams/subscriptions/${encodeURIComponent(sub.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            name,
            url,
            includeKeywords,
            excludeKeywords,
            refreshIntervalMinutes: Number(interval || 0),
          }),
        },
      );
      onApplyState(nextState);
      toast.success('远程订阅配置已更新（关键词筛选已实时生效）');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(sub)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑远程订阅 · {sub?.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="edit-sub-name">订阅名称</Label>
            <Input id="edit-sub-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sub-url">订阅链接</Label>
            <Input id="edit-sub-url" value={url} onChange={(e) => setUrl(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sub-inc">包含关键词（逗号或竖线分隔，留空不限）</Label>
            <Input
              id="edit-sub-inc"
              value={includeKeywords}
              onChange={(e) => setIncludeKeywords(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sub-exc">排除关键词（逗号或竖线分隔）</Label>
            <Input
              id="edit-sub-exc"
              value={excludeKeywords}
              onChange={(e) => setExcludeKeywords(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-sub-interval">自动更新间隔（分钟，0 表示关闭）</Label>
            <Input
              id="edit-sub-interval"
              type="number"
              min={0}
              max={10080}
              value={interval}
              onChange={(e) => setInterval(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            保存修改
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 手动前置节点编辑弹窗（含完整 JSON 配置进阶编辑）
 */
function EditManualDialog({
  item,
  onApplyState,
  onClose,
}: {
  item: ManualUpstream | null;
  onApplyState: (next: AppStateData) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [remark, setRemark] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!item) {
      return;
    }
    setName(item.name || '');
    setRemark(item.remark || '');
    setJsonText(JSON.stringify(item.config, null, 2));
  }, [item]);

  const handleSave = async () => {
    if (!item) {
      return;
    }
    setSaving(true);
    try {
      const parsedConfig = JSON.parse(jsonText);
      const nextState = await apiRequest<AppStateData>(
        `/api/upstreams/manual/${encodeURIComponent(item.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ name, remark, config: parsedConfig }),
        },
      );
      onApplyState(nextState);
      toast.success('前置节点已更新');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败，请检查 JSON 格式');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(item)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>编辑前置节点 · {item?.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="edit-manual-name">节点名称</Label>
            <Input id="edit-manual-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-manual-remark">备注</Label>
            <Input id="edit-manual-remark" value={remark} onChange={(e) => setRemark(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-manual-json">完整节点 JSON 配置（进阶编辑）</Label>
            <Textarea
              id="edit-manual-json"
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              className="min-h-[200px] font-mono text-xs leading-relaxed"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            保存修改
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 搬瓦工 KiwiVM 流量绑定弹窗
 */
function KiwiVmDialog({
  target,
  onApplyState,
  onConfirm,
  onClose,
}: {
  target: { item: ManualUpstream; canBind: boolean } | null;
  onApplyState: (next: AppStateData) => void;
  onConfirm: (opts: ConfirmOptions) => void;
  onClose: () => void;
}) {
  const [veid, setVeid] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!target) {
      return;
    }
    setVeid(target.item.bandwidth?.veid || '');
    setApiKey('');
  }, [target]);

  const handleSave = async () => {
    if (!target) {
      return;
    }
    const cleanVeid = veid.trim();
    const cleanKey = apiKey.trim();
    if (!cleanVeid || !cleanKey) {
      toast.error('请填写 VEID 和 API Key');
      return;
    }
    setSaving(true);
    try {
      const endpoint = `/api/upstreams/manual/${encodeURIComponent(target.item.id)}/kiwivm`;
      const nextState = await apiRequest<AppStateData>(endpoint, {
        method: 'PUT',
        body: JSON.stringify({ veid: cleanVeid, apiKey: cleanKey }),
      });
      setApiKey('');
      onApplyState(nextState);
      toast.success('已绑定并查询搬瓦工流量');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '绑定失败');
    } finally {
      setSaving(false);
    }
  };

  const handleUnbind = () => {
    if (!target) {
      return;
    }
    const endpoint = `/api/upstreams/manual/${encodeURIComponent(target.item.id)}/kiwivm`;
    onClose();
    onConfirm({
      title: '解除搬瓦工流量绑定',
      message: '确认解除绑定并清除这个节点的本地 KiwiVM 凭据？',
      confirmText: '解除绑定',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>(endpoint, { method: 'DELETE' });
        onApplyState(nextState);
        toast.success('已解除搬瓦工流量绑定');
      },
    });
  };

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>搬瓦工流量 · {target?.item.name}</DialogTitle>
          <DialogDescription>
            {target?.canBind
              ? '在 KiwiVM 的 API 页面获取 VEID 和 API Key。绑定后立即查询，之后每小时自动刷新。'
              : '请在运行 Proxy Hub 的本机打开管理面板，或通过 HTTPS 输入凭据。'}
          </DialogDescription>
        </DialogHeader>

        {target?.canBind ? (
          <div className="space-y-3.5">
            <div className="space-y-1.5">
              <Label htmlFor="kiwivm-veid">VEID</Label>
              <Input
                id="kiwivm-veid"
                value={veid}
                onChange={(e) => setVeid(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="kiwivm-key">API Key</Label>
              <Input
                id="kiwivm-key"
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>
          </div>
        ) : null}

        <DialogFooter>
          {target?.item.bandwidth ? (
            <Button
              type="button"
              variant="ghost-destructive"
              onClick={handleUnbind}
              disabled={saving}
              className="sm:mr-auto"
            >
              解除绑定
            </Button>
          ) : null}
          <Button variant="outline" onClick={onClose} disabled={saving}>
            关闭
          </Button>
          {target?.canBind ? (
            <Button onClick={handleSave} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              保存并查询
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
