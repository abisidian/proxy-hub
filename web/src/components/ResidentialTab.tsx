import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Copy,
  Gauge,
  Loader2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  apiRequest,
  copyToClipboard,
  formatHostDisplay,
  formatSpeedTestSummary,
} from '@/lib/api';
import type {
  AppStateData,
  ParsePreviewResult,
  ProfileSelection,
  ResidentialProxy,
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
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

interface ResidentialTabProps {
  state: AppStateData;
  focusInputSignal: number;
  savingSelection: boolean;
  onUpdateSelection: (selection: ProfileSelection, successToast?: string) => Promise<void>;
  onApplyState: (next: AppStateData) => void;
  onConfirm: (opts: ConfirmOptions) => void;
}

/**
 * 解析链式前置选择器值为后端字段
 */
function parseDialerValue(raw: string): { dialerMode: 'group' | 'node' | 'direct'; dialerTargetId: string } {
  if (raw === 'direct') {
    return { dialerMode: 'direct', dialerTargetId: '' };
  }
  if (raw.startsWith('node:')) {
    return { dialerMode: 'node', dialerTargetId: raw.slice('node:'.length) };
  }
  return { dialerMode: 'group', dialerTargetId: '' };
}

/**
 * Tab 2：住宅 IP 管理视图
 */
export function ResidentialTab({
  state,
  focusInputSignal,
  savingSelection,
  onUpdateSelection,
  onApplyState,
  onConfirm,
}: ResidentialTabProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [batchText, setBatchText] = useState('');
  const [protocol, setProtocol] = useState('socks5');
  const [dialerValue, setDialerValue] = useState('group');
  const [nameInput, setNameInput] = useState('');
  const [remarkInput, setRemarkInput] = useState('');
  const [udpEnabled, setUdpEnabled] = useState(true);
  const [adding, setAdding] = useState(false);

  const [parseStatus, setParseStatus] = useState<{ label: string; variant: 'secondary' | 'success' | 'warning' | 'destructive' }>({
    label: '等待粘贴',
    variant: 'secondary',
  });

  const [upstreamChoices, setUpstreamChoices] = useState<Record<string, string>>({});
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [editingItem, setEditingItem] = useState<ResidentialProxy | null>(null);

  useEffect(() => {
    if (focusInputSignal > 0) {
      textareaRef.current?.focus();
    }
  }, [focusInputSignal]);

  // 实时防抖预览粘贴的住宅代理格式（带取消标记防止旧请求覆盖最新状态）
  useEffect(() => {
    let cancelled = false;
    const trimmed = batchText.trim();
    if (!trimmed) {
      setParseStatus({ label: '等待粘贴', variant: 'secondary' });
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setTimeout(async () => {
      try {
        const preview = await apiRequest<ParsePreviewResult>('/api/residential/parse-preview', {
          method: 'POST',
          body: JSON.stringify({ text: trimmed, protocol }),
        });
        if (cancelled) {
          return;
        }
        if (preview.count > 0 && preview.errors.length === 0) {
          setParseStatus({ label: `已识别 ${preview.count} 条有效代理`, variant: 'success' });
        } else if (preview.count > 0) {
          setParseStatus({
            label: `已识别 ${preview.count} 条，${preview.errors.length} 行格式异常`,
            variant: 'warning',
          });
        } else {
          setParseStatus({
            label: preview.errors[0]?.message || '未识别到有效格式',
            variant: 'destructive',
          });
        }
      } catch {
        if (!cancelled) {
          setParseStatus({ label: '解析预览失败', variant: 'destructive' });
        }
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [batchText, protocol]);

  const manualNameMap = useMemo(
    () => new Map(state.manualUpstreams.map((u) => [u.id, u.name])),
    [state.manualUpstreams],
  );
  const selectableUpstreams = state.selectableUpstreams || [];
  const selectableUpstreamKeys = useMemo(
    () => new Set(selectableUpstreams.map((opt) => opt.key)),
    [selectableUpstreams],
  );
  const effectiveDialerValue = useMemo(() => {
    if (dialerValue === 'group' || dialerValue === 'direct') {
      return dialerValue;
    }
    if (dialerValue.startsWith('node:')) {
      const targetId = dialerValue.slice('node:'.length);
      if (manualNameMap.has(targetId)) {
        return dialerValue;
      }
    }
    return 'group';
  }, [dialerValue, manualNameMap]);
  const isAdmin = state.account.isAdmin;
  const selection = getProfileSelection(state);
  const currentProfileName = state.profileMeta?.name || '默认配置';
  const selectedResCount =
    selection.mode === 'custom'
      ? state.residentialProxies.filter((item) => selection.residentialIds.includes(item.id)).length
      : state.residentialProxies.length;

  /**
   * 批量解析并添加住宅代理
   */
  const handleBatchAdd = async () => {
    const text = batchText.trim();
    if (!text) {
      toast.error('请先粘贴住宅代理信息');
      return;
    }
    setAdding(true);
    try {
      const { dialerMode, dialerTargetId } = parseDialerValue(effectiveDialerValue);
      const res = await apiRequest<{ state: AppStateData; addedCount: number }>('/api/residential/batch', {
        method: 'POST',
        body: JSON.stringify({
          text,
          protocol,
          name: nameInput,
          remark: remarkInput,
          udp: udpEnabled,
          dialerMode,
          dialerTargetId,
        }),
      });
      onApplyState(res.state);
      setBatchText('');
      setNameInput('');
      setRemarkInput('');
      toast.success(`已成功添加 ${res.addedCount} 条住宅代理，更新客户端订阅即可生效`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '添加住宅代理失败');
    } finally {
      setAdding(false);
    }
  };

  /**
   * 复制单条住宅代理标准连接串
   */
  const handleCopyItem = async (item: ResidentialProxy) => {
    const auth = item.username
      ? `${encodeURIComponent(item.username)}:${encodeURIComponent(item.password || '')}@`
      : '';
    let scheme: string = item.protocol || 'socks5';
    if (item.protocol === 'http' && item.tls === true) {
      scheme = 'https';
    }
    const formatted = `${scheme}://${auth}${item.server}:${item.port}`;
    const ok = await copyToClipboard(formatted);
    if (ok) {
      toast.success(`已复制 ${item.name} 节点连接串`);
    } else {
      toast.error('复制失败');
    }
  };

  /**
   * 切换住宅代理启用状态
   */
  const handleToggleItem = async (item: ResidentialProxy, checked: boolean) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/residential/${encodeURIComponent(item.id)}`,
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
   * 删除住宅代理（带二次确认）
   */
  const handleDeleteItem = (item: ResidentialProxy) => {
    onConfirm({
      title: '删除住宅代理',
      message: `确定删除住宅代理「${item.name}」吗？`,
      confirmText: '确认删除',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>(
          `/api/residential/${encodeURIComponent(item.id)}`,
          { method: 'DELETE' },
        );
        onApplyState(nextState);
        toast.success(`已删除 ${item.name}`);
      },
    });
  };

  /**
   * 执行隔离链式测速
   */
  const handleSpeedTest = async (item: ResidentialProxy, upstreamKey: string) => {
    if (testingIds.has(item.id)) {
      return;
    }
    setTestingIds((prev) => new Set(prev).add(item.id));
    try {
      const res = await apiRequest<{ state: AppStateData; result?: SpeedTestResult }>(
        '/api/speedtest/residential',
        {
          method: 'POST',
          body: JSON.stringify({ residentialId: item.id, upstreamKey }),
        },
      );
      onApplyState(res.state);
      if (res.result?.ok) {
        const ipSuffix = res.result.exitIp ? ` · 落地 IP ${res.result.exitIp}` : '';
        toast.success(`链式测速完成${ipSuffix}`);
      } else {
        toast.error(res.result?.error || '链式测速未通过');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '链式测速失败');
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  return (
    <div className="space-y-6">
      <ProfileSelectionBar
        profileName={currentProfileName}
        selection={selection}
        selectedCount={selectedResCount}
        totalCount={state.residentialProxies.length}
        resourceLabel="条住宅"
        saving={savingSelection}
        onEnableCustomMode={() =>
          onUpdateSelection(buildFullCustomSelection(state), '已切换为自定义编排模式，可按需勾选节点')
        }
        onRestoreAllMode={() =>
          onUpdateSelection(buildAllModeSelection(), '已恢复全量共享账号节点池')
        }
      />

      {/* 1. 极速批量添加住宅 IP */}
      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>极速添加住宅 IP</CardTitle>
            <CardDescription>支持单条或每行多条批量粘贴，自动识别常见住宅代理格式</CardDescription>
          </div>
          <Badge variant={parseStatus.variant}>{parseStatus.label}</Badge>
        </CardHeader>
        <CardContent className="space-y-4">
          <Textarea
            ref={textareaRef}
            value={batchText}
            onChange={(e) => setBatchText(e.target.value)}
            className="min-h-[120px] font-mono text-xs leading-relaxed"
            placeholder={
              '直接粘贴住宅代理，自动识别以下任意格式：\n154.12.34.56:10800:user01:pass123\nuser01:pass123@154.12.34.56:10800\nsocks5://user01:pass123@154.12.34.56:10800\nhttp://user01:pass123@154.12.34.56:8080\n154.12.34.56:10800'
            }
          />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Select value={protocol} onValueChange={setProtocol}>
              <SelectTrigger aria-label="默认协议">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="socks5">默认协议：SOCKS5</SelectItem>
                <SelectItem value="http">默认协议：HTTP</SelectItem>
                <SelectItem value="https">默认协议：HTTPS (TLS)</SelectItem>
              </SelectContent>
            </Select>

            <Select value={effectiveDialerValue} onValueChange={setDialerValue}>
              <SelectTrigger aria-label="链式前置绑定">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="group">链式前置：前置中转组（随时切换）</SelectItem>
                {state.manualUpstreams.map((up) => (
                  <SelectItem key={up.id} value={`node:${up.id}`}>
                    指定前置：{up.name}
                  </SelectItem>
                ))}
                <SelectItem value="direct">不使用前置（直连）</SelectItem>
              </SelectContent>
            </Select>

            <Input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder="可选名称（留空自动生成）"
            />
            <Input
              value={remarkInput}
              onChange={(e) => setRemarkInput(e.target.value)}
              placeholder="可选备注"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <Checkbox
                checked={udpEnabled}
                onCheckedChange={(checked) => setUdpEnabled(checked === true)}
              />
              <span>开启 UDP 转发</span>
            </label>
            <Button onClick={handleBatchAdd} disabled={adding}>
              {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              解析并添加
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 2. 已配置的住宅代理列表 */}
      <Card>
        <CardHeader>
          <CardTitle>已配置的住宅代理（{state.residentialProxies.length}）</CardTitle>
          <CardDescription>
            支持任意搭配前置节点执行隔离链式测速（验证延迟、下载速率与实际落地出口 IP）
          </CardDescription>
        </CardHeader>
        <CardContent>
          {state.residentialProxies.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-slate-50/70 px-6 py-10 text-center text-sm text-muted-foreground">
              尚未添加住宅代理，可在上方直接粘贴 <code className="font-mono text-xs">ip:port:user:pass</code> 或 <code className="font-mono text-xs">socks5://</code> 链接极速导入。
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-card">
              {state.residentialProxies.map((item) => {
                let chainLabel = '前置 → 前置中转组';
                let defaultUpstreamKey = selectableUpstreams[0]?.key || 'direct';
                if (item.dialerMode === 'direct') {
                  chainLabel = '直连（无前置）';
                  defaultUpstreamKey = 'direct';
                } else if (item.dialerMode === 'node') {
                  const targetName = item.dialerTargetId ? manualNameMap.get(item.dialerTargetId) : '';
                  const targetIncluded =
                    !item.dialerTargetId || isIncludedInProfile(selection, 'manualUpstreamIds', item.dialerTargetId);
                  if (targetName && targetIncluded) {
                    chainLabel = `固定前置 → ${targetName}`;
                    defaultUpstreamKey = `manual:${item.dialerTargetId}`;
                  } else if (targetName) {
                    chainLabel = `固定前置 ${targetName}（未编入本配置，订阅将走前置中转组）`;
                  } else {
                    chainLabel = '前置 → 前置中转组（原节点已移除）';
                  }
                }

                const rawChosenKey = upstreamChoices[item.id] || defaultUpstreamKey;
                const chosenKey =
                  rawChosenKey === 'direct' || selectableUpstreamKeys.has(rawChosenKey)
                    ? rawChosenKey
                    : selectableUpstreams[0]?.key || 'direct';
                const isTesting = testingIds.has(item.id);
                const isDisabled = item.enabled === false;
                const includedInProfile = isIncludedInProfile(selection, 'residentialIds', item.id);
                let protoDisplay = String(item.protocol || 'socks5').toUpperCase();
                if (item.protocol === 'http' && item.tls === true) {
                  protoDisplay = 'HTTPS';
                }
                const speedSummary = formatSpeedTestSummary(item.lastTest, true);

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
                          title="勾选表示将此节点编入当前配置的订阅中"
                        >
                          <Checkbox
                            checked={includedInProfile}
                            disabled={savingSelection}
                            onCheckedChange={(checked) =>
                              onUpdateSelection(
                                toggleItemInSelection(state, 'residentialIds', item.id, checked === true),
                              )
                            }
                            aria-label={`在本配置中引用 ${item.name}`}
                          />
                          <span>本配置</span>
                        </label>
                        <span className="font-semibold text-foreground">{item.name}</span>
                        <Badge variant="secondary">{protoDisplay}</Badge>
                        <Badge variant="info">{chainLabel}</Badge>
                        {!includedInProfile ? <Badge variant="warning">未编入本配置</Badge> : null}
                        {isDisabled ? <Badge variant="outline">已停用</Badge> : null}
                      </div>

                      <div className="font-mono text-xs text-muted-foreground">
                        {formatHostDisplay(item.server)}:{item.port}
                        {item.username ? ` · 账号 ${item.username}` : ' · 无鉴权'}
                        {item.udp !== false ? ' · UDP' : ' · 无 UDP'}
                      </div>

                      {item.remark ? (
                        <div className="text-xs text-muted-foreground">{item.remark}</div>
                      ) : null}

                      {isAdmin ? (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <div className="w-56">
                            <Select
                              value={chosenKey}
                              onValueChange={(val) =>
                                setUpstreamChoices((prev) => ({ ...prev, [item.id]: val }))
                              }
                            >
                              <SelectTrigger className="h-8 text-xs" aria-label="选择测试搭配的前置节点">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {selectableUpstreams.map((opt) => (
                                  <SelectItem key={opt.key} value={opt.key}>
                                    测速前置：{opt.label}
                                  </SelectItem>
                                ))}
                                <SelectItem value="direct">测速前置：直连（无前置）</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isTesting}
                            onClick={() => handleSpeedTest(item, chosenKey)}
                          >
                            {isTesting ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Gauge className="h-3.5 w-3.5" />
                            )}
                            {isTesting ? '测速中...' : '链式测速'}
                          </Button>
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
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 lg:shrink-0">
                      <Button size="sm" variant="ghost" onClick={() => handleCopyItem(item)}>
                        <Copy className="h-3.5 w-3.5" />
                        复制
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingItem(item)}>
                        <Pencil className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        onClick={() => handleDeleteItem(item)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </Button>
                      <div className="pl-2">
                        <Switch
                          checked={!isDisabled}
                          onCheckedChange={(checked) => handleToggleItem(item, checked)}
                          aria-label={`启用或停用 ${item.name}`}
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

      {/* 编辑住宅代理弹窗 */}
      <EditResidentialDialog
        item={editingItem}
        manualUpstreams={state.manualUpstreams}
        onApplyState={onApplyState}
        onClose={() => setEditingItem(null)}
      />
    </div>
  );
}

interface EditResidentialDialogProps {
  item: ResidentialProxy | null;
  manualUpstreams: AppStateData['manualUpstreams'];
  onApplyState: (next: AppStateData) => void;
  onClose: () => void;
}

/**
 * 住宅代理编辑弹窗
 */
function EditResidentialDialog({
  item,
  manualUpstreams,
  onApplyState,
  onClose,
}: EditResidentialDialogProps) {
  const [name, setName] = useState('');
  const [proto, setProto] = useState('socks5');
  const [server, setServer] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [dialer, setDialer] = useState('group');
  const [remark, setRemark] = useState('');
  const [udp, setUdp] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!item) {
      return;
    }
    setName(item.name || '');
    if (item.protocol === 'http' && item.tls === true) {
      setProto('https');
    } else if (item.protocol === 'http') {
      setProto('http');
    } else {
      setProto('socks5');
    }
    setServer(item.server || '');
    setPort(String(item.port || ''));
    setUsername(item.username || '');
    setPassword(item.password || '');
    if (item.dialerMode === 'node' && item.dialerTargetId) {
      const exists = manualUpstreams.some((up) => up.id === item.dialerTargetId);
      setDialer(exists ? `node:${item.dialerTargetId}` : 'group');
    } else if (item.dialerMode === 'direct') {
      setDialer('direct');
    } else {
      setDialer('group');
    }
    setRemark(item.remark || '');
    setUdp(item.udp !== false);
  }, [item]);

  const handleSave = async () => {
    if (!item) {
      return;
    }
    setSaving(true);
    try {
      const { dialerMode, dialerTargetId } = parseDialerValue(dialer);
      const nextState = await apiRequest<AppStateData>(
        `/api/residential/${encodeURIComponent(item.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            name,
            protocol: proto === 'https' ? 'http' : proto,
            tls: proto === 'https',
            server,
            port: Number(port),
            username,
            password,
            remark,
            udp,
            dialerMode,
            dialerTargetId,
          }),
        },
      );
      onApplyState(nextState);
      toast.success('住宅代理已更新');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(item)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑住宅代理 · {item?.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="edit-res-name">节点名称</Label>
            <Input id="edit-res-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label>协议</Label>
              <Select value={proto} onValueChange={setProto}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="socks5">SOCKS5</SelectItem>
                  <SelectItem value="http">HTTP</SelectItem>
                  <SelectItem value="https">HTTPS (TLS)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-res-server">服务器地址</Label>
              <Input id="edit-res-server" value={server} onChange={(e) => setServer(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-res-port">端口</Label>
              <Input
                id="edit-res-port"
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-res-user">用户名（可选）</Label>
              <Input id="edit-res-user" value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-res-pass">密码（可选）</Label>
              <Input id="edit-res-pass" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>链式前置绑定</Label>
            <Select value={dialer} onValueChange={setDialer}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="group">前置中转组（客户端随时切换）</SelectItem>
                {manualUpstreams.map((up) => (
                  <SelectItem key={up.id} value={`node:${up.id}`}>
                    固定前置：{up.name}
                  </SelectItem>
                ))}
                <SelectItem value="direct">不使用前置（直连）</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-res-remark">备注</Label>
            <Input id="edit-res-remark" value={remark} onChange={(e) => setRemark(e.target.value)} />
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
            <Checkbox checked={udp} onCheckedChange={(checked) => setUdp(checked === true)} />
            <span>开启 UDP 转发</span>
          </label>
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
