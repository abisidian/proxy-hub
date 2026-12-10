import { useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  Home,
  KeyRound,
  Laptop,
  Loader2,
  QrCode,
  RefreshCw,
  Route,
  Server,
  Shield,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  apiRequest,
  buildOriginOptions,
  buildProfileUrl,
  copyToClipboard,
  generateOfflineQrSvg,
  maskToken,
} from '@/lib/api';
import type { AppStateData, YamlPreviewResponse } from '@/types';
import type { ConfirmOptions } from '@/components/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface OverviewTabProps {
  state: AppStateData;
  onApplyState: (next: AppStateData) => void;
  onConfirm: (opts: ConfirmOptions) => void;
}

interface QrModalState {
  title: string;
  url: string;
  svg: string | null;
}

interface YamlModalState {
  title: string;
  filename: string;
  yaml: string;
  loading: boolean;
}

/**
 * Tab 1：总览与订阅分发视图
 */
export function OverviewTab({ state, onApplyState, onConfirm }: OverviewTabProps) {
  const originOptions = useMemo(() => buildOriginOptions(state), [state]);
  const [selectedOrigin, setSelectedOrigin] = useState<string>('');
  const [tokenVisible, setTokenVisible] = useState(false);
  const [qrModal, setQrModal] = useState<QrModalState | null>(null);
  const [yamlModal, setYamlModal] = useState<YamlModalState | null>(null);
  const yamlReqSeqRef = useRef(0);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const activeOrigin = useMemo(() => {
    if (selectedOrigin && originOptions.some((o) => o.value === selectedOrigin)) {
      return selectedOrigin;
    }
    return originOptions[0]?.value || window.location.origin;
  }, [selectedOrigin, originOptions]);

  const summary = state.summary || {};
  const totalRules = (summary.presetsEnabled || 0) + (summary.customRulesEnabled || 0);
  const subPath = state.profileId === 'default' ? '/sub' : `/sub/${encodeURIComponent(state.profileId)}`;
  const displayToken = tokenVisible ? state.token : maskToken(state.token);

  const subscriptionCards = [
    {
      kind: 'clash' as const,
      badge: '推荐主用 · 三端通用',
      title: '完整聚合订阅',
      desc: '直接导入 Mac Clash Verge、iOS Stash、Android FlClash，含全部前置、住宅链式节点与网站分流规则。',
      fullUrl: `${activeOrigin}${subPath}/${encodeURIComponent(state.token)}/clash.yaml`,
      displayUrl: `${activeOrigin}${subPath}/${displayToken}/clash.yaml`,
      primary: true,
    },
    {
      kind: 'stash-override' as const,
      badge: 'iOS Stash 叠加模式',
      title: 'Stash 覆写 (.stoverride)',
      desc: '不替换你现有的 Stash 主配置，仅叠加住宅节点、前置中转策略组和网站分流规则。',
      fullUrl: `${activeOrigin}${subPath}/${encodeURIComponent(state.token)}/stash.stoverride`,
      displayUrl: `${activeOrigin}${subPath}/${displayToken}/stash.stoverride`,
      primary: false,
    },
    {
      kind: 'residential-provider' as const,
      badge: '进阶 · Proxy Provider',
      title: '仅住宅节点集合',
      desc: '只输出住宅 proxies 列表。若已绑定链式前置，宿主配置需存在同名「前置中转」策略组或前置节点。',
      fullUrl: `${activeOrigin}${subPath}/${encodeURIComponent(state.token)}/residential-provider.yaml`,
      displayUrl: `${activeOrigin}${subPath}/${displayToken}/residential-provider.yaml`,
      primary: false,
    },
  ];

  /**
   * 复制文本并弹出提示
   */
  const handleCopy = async (text: string, message: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      toast.success(message);
    } else {
      toast.error('复制失败，请手动选中复制');
    }
  };

  /**
   * 打开离线二维码弹窗
   */
  const handleOpenQr = (title: string, url: string) => {
    const svg = generateOfflineQrSvg(url);
    setQrModal({ title, url, svg });
  };

  /**
   * 打开 YAML 实时预览弹窗（带请求序号防关闭/乱序覆盖）
   */
  const handleOpenYamlPreview = async (
    kind: 'clash' | 'stash-override' | 'residential-provider',
    title: string,
  ) => {
    const seq = ++yamlReqSeqRef.current;
    setYamlModal({ title, filename: '', yaml: '', loading: true });
    try {
      const data = await apiRequest<YamlPreviewResponse>(`/api/preview/${kind}`);
      if (yamlReqSeqRef.current !== seq) {
        return;
      }
      setYamlModal({
        title,
        filename: data.filename || `${kind}.yaml`,
        yaml: data.yaml || '',
        loading: false,
      });
    } catch (err) {
      if (yamlReqSeqRef.current !== seq) {
        return;
      }
      setYamlModal(null);
      toast.error(err instanceof Error ? err.message : '预览加载失败');
    }
  };

  /**
   * 触发重置当前配置订阅密钥
   */
  const handleResetToken = () => {
    onConfirm({
      title: '重置订阅密钥',
      message: '重置后，当前配置的旧订阅链接将立即失效，需要在客户端重新导入新链接。确定继续吗？',
      confirmText: '确认重置',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>('/api/token/reset', { method: 'POST' });
        onApplyState(nextState);
        toast.success('已重置订阅密钥，请更新客户端订阅地址');
      },
    });
  };

  /**
   * 处理导入 JSON 备份文件
   */
  const handleImportFileChange = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      onConfirm({
        title: '导入配置备份',
        message: `确定使用「${file.name}」覆盖当前配置的节点和分流规则吗？`,
        confirmText: '确认覆盖导入',
        destructive: true,
        onConfirm: async () => {
          const nextState = await apiRequest<AppStateData>('/api/backup/import', {
            method: 'POST',
            body: JSON.stringify({ data: parsed }),
          });
          onApplyState(nextState);
          toast.success('配置备份已导入恢复');
        },
      });
    } catch {
      toast.error('备份文件不是有效的 JSON 格式');
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. 链式代理架构 Banner */}
      <section className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-950 p-6 text-slate-50 shadow-lg shadow-slate-900/10 sm:p-7">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-16 -top-16 h-64 w-64 rounded-full bg-primary/20 blur-3xl"
        />
        <div className="relative space-y-5">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-xs font-medium text-sky-300">
              <Shield className="h-3.5 w-3.5" />
              一处配置 · 三端自动同步
            </div>
            <h2 className="text-xl font-semibold tracking-tight text-white sm:text-2xl">
              住宅链式代理，统一编排与分发
            </h2>
            <p className="max-w-3xl text-sm leading-relaxed text-slate-300">
              日常上网流量不经过部署机。仅在修改住宅 IP、前置节点或网站分流规则后，在 Mac Clash Verge、iOS Stash 或 Android FlClash 中点击「更新订阅」即可全端同步。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:flex lg:items-center lg:gap-2">
            <div className="flex flex-1 items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-sky-400">
                <Laptop className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">三端客户端</div>
                <div className="truncate text-[11px] text-slate-400">Mac / iOS / Android</div>
              </div>
            </div>

            <ArrowRight className="hidden h-4 w-4 shrink-0 text-slate-500 lg:block" />

            <div className="flex flex-1 items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-amber-400">
                <Server className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">前置中转组</div>
                <div className="truncate text-[11px] text-slate-400">自建 VPS 或远程机场</div>
              </div>
            </div>

            <ArrowRight className="hidden h-4 w-4 shrink-0 text-slate-500 lg:block" />

            <div className="flex flex-1 items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-emerald-400">
                <Home className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">住宅出口</div>
                <div className="truncate text-[11px] text-slate-400">dialer-proxy 自动注入</div>
              </div>
            </div>

            <ArrowRight className="hidden h-4 w-4 shrink-0 text-slate-500 lg:block" />

            <div className="flex flex-1 items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-indigo-400">
                <Globe className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">目标网站</div>
                <div className="truncate text-[11px] text-slate-400">AI / 指定域名分流</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. 核心指标卡片 */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card>
          <CardContent className="p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">已启用住宅 IP</span>
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-primary">
                <Home className="h-4 w-4" />
              </div>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {summary.residentialTotal || 0}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              共配置 {state.residentialProxies.length} 条住宅代理，支持自动链式前置
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">可用前置节点</span>
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
                <Server className="h-4 w-4" />
              </div>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {summary.upstreamTotal || 0}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {summary.manualUpstreamEnabled || 0} 台自建 VPS + {summary.remoteNodesMatched || 0} 个远程订阅节点
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">网站分流规则</span>
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
                <Route className="h-4 w-4" />
              </div>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {totalRules}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {summary.presetsEnabled || 0} 组常用预设 + {summary.customRulesEnabled || 0} 条自定义网站
            </p>
          </CardContent>
        </Card>
      </section>

      {/* 3. 订阅分发链接 */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 flex-[1_1_20rem]">
            <h2 className="text-base font-semibold tracking-tight text-foreground">订阅分发链接</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              每套配置使用独立订阅密钥 · 二维码本地离线生成 · 绝不经过第三方接口
            </p>
          </div>
          <div className="flex w-full max-w-full items-center gap-2 sm:ml-auto sm:w-auto sm:max-w-96">
            <span className="shrink-0 text-xs font-medium text-muted-foreground">访问地址</span>
            <Select value={activeOrigin} onValueChange={setSelectedOrigin}>
              <SelectTrigger aria-label="选择订阅访问地址" className="min-w-0 flex-1 [&>span]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {originOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {subscriptionCards.map((card) => (
            <Card
              key={card.kind}
              className={
                card.primary
                  ? 'flex flex-col justify-between border-primary/40 ring-1 ring-primary/10'
                  : 'flex flex-col justify-between'
              }
            >
              <CardHeader className="pb-3">
                <div className="mb-1.5">
                  <Badge variant={card.primary ? 'default' : 'secondary'}>{card.badge}</Badge>
                </div>
                <CardTitle>{card.title}</CardTitle>
                <CardDescription className="text-xs">{card.desc}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 pt-0">
                <div
                  title={card.displayUrl}
                  className="truncate rounded-lg border border-border bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700"
                >
                  {card.displayUrl}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={card.primary ? 'default' : 'secondary'}
                    onClick={() => handleCopy(card.fullUrl, `已复制 ${card.title} 链接`)}
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制链接
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleOpenQr(card.title, card.fullUrl)}
                  >
                    <QrCode className="h-3.5 w-3.5" />
                    二维码
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleOpenYamlPreview(card.kind, card.title)}
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    预览
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      {/* 4. 订阅安全与数据备份，窄屏将按钮整体移到说明下方 */}
      <Card>
        <CardContent className="flex flex-wrap items-center gap-4 pt-5 sm:pt-6">
          <div className="min-w-0 flex-[1_1_20rem] space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <HardDrive className="h-4 w-4 text-muted-foreground" />
                订阅安全与数据备份
              </div>
              <Badge variant="outline" className="min-w-0 max-w-full items-start font-mono whitespace-normal">
                <KeyRound className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 wrap-anywhere">{displayToken}</span>
              </Badge>
            </div>
            <p className="wrap-anywhere text-xs text-muted-foreground">
              配置仅保存于本机 {state.dataPathDisplay || '~/.config/proxy-hub/data.json'}（0600 权限），可重置当前配置的订阅密钥，或导入/导出 JSON 备份。
            </p>
          </div>
          <div className="grid w-full grid-cols-2 gap-2 sm:ml-auto sm:w-auto sm:grid-cols-4">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setTokenVisible((prev) => !prev)}
            >
              {tokenVisible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {tokenVisible ? '隐藏密钥' : '显示密钥'}
            </Button>
            <Button size="sm" variant="outline" onClick={handleResetToken}>
              <RefreshCw className="h-3.5 w-3.5" />
              重置密钥
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                window.location.href = buildProfileUrl('/api/backup');
              }}
            >
              <Download className="h-3.5 w-3.5" />
              导出备份
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (importInputRef.current) {
                  importInputRef.current.value = '';
                  importInputRef.current.click();
                }
              }}
            >
              <Upload className="h-3.5 w-3.5" />
              导入备份
            </Button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => handleImportFileChange(e.target.files?.[0])}
            />
          </div>
        </CardContent>
      </Card>

      {/* 离线二维码弹窗 */}
      <Dialog open={Boolean(qrModal)} onOpenChange={(open) => { if (!open) setQrModal(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{qrModal?.title} · 扫码导入</DialogTitle>
            <DialogDescription>
              使用 iPhone Stash 或 Android FlClash 扫一扫即可导入（二维码由浏览器本地离线生成）。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-2">
            {qrModal?.svg ? (
              <div className="flex h-56 w-56 items-center justify-center rounded-xl border border-border bg-white p-3 shadow-xs">
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrModal.svg)}`}
                  alt={`${qrModal.title} 订阅二维码`}
                  className="h-full w-full"
                />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">二维码生成失败，请直接复制下方链接。</p>
            )}
            <div className="w-full break-all rounded-lg border border-border bg-slate-50 p-3 font-mono text-xs text-slate-700">
              {qrModal?.url}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setQrModal(null)}>
              关闭
            </Button>
            <Button
              onClick={() => {
                if (qrModal) {
                  handleCopy(qrModal.url, `已复制 ${qrModal.title} 链接`);
                }
              }}
            >
              <Copy className="h-4 w-4" />
              复制链接
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* YAML 实时预览弹窗 */}
      <Dialog
        open={Boolean(yamlModal)}
        onOpenChange={(open) => {
          if (!open) {
            yamlReqSeqRef.current += 1;
            setYamlModal(null);
          }
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              {yamlModal?.title}
              {yamlModal?.filename ? ` (${yamlModal.filename})` : ' · YAML 实时预览'}
            </DialogTitle>
          </DialogHeader>
          {yamlModal?.loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在生成最新配置...
            </div>
          ) : (
            <pre className="max-h-[55dvh] overflow-auto rounded-xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
              {yamlModal?.yaml}
            </pre>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setYamlModal(null)}>
              关闭
            </Button>
            {!yamlModal?.loading && yamlModal?.yaml ? (
              <Button onClick={() => handleCopy(yamlModal.yaml, '已复制完整 YAML 配置')}>
                <Copy className="h-4 w-4" />
                复制 YAML
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
