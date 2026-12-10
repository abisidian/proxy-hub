import { useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  CheckCircle2,
  Copy,
  FolderPlus,
  Home,
  Layers,
  Pencil,
  QrCode,
  Route,
  Server,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  buildOriginOptions,
  copyToClipboard,
  formatTime,
  generateOfflineQrSvg,
  maskToken,
} from '@/lib/api';
import type { AppStateData, ProfileSummary } from '@/types';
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

interface ProfilesTabProps {
  state: AppStateData;
  switchingProfileId: string | null;
  onSwitchProfile: (profileId: string) => Promise<boolean>;
  onCreateProfile: () => void;
  onEditProfile: (profile: ProfileSummary) => void;
  onCloneProfile: (profile: ProfileSummary) => void;
  onDeleteProfile: (profile: ProfileSummary) => void;
  onGoConfigureNodes: (profileId: string) => Promise<void>;
}

/**
 * 多配置方案总览卡片页
 * 一屏查看当前账号下的所有配置、编排模式、生效节点摘要，并支持快捷复制订阅链接、扫码、克隆与无刷新切换。
 */
export function ProfilesTab({
  state,
  switchingProfileId,
  onSwitchProfile,
  onCreateProfile,
  onEditProfile,
  onCloneProfile,
  onDeleteProfile,
  onGoConfigureNodes,
}: ProfilesTabProps) {
  const originOptions = useMemo(() => buildOriginOptions(state), [state]);
  const activeOrigin = originOptions[0]?.value || window.location.origin;
  const [qrModal, setQrModal] = useState<{ title: string; url: string; svg: string | null } | null>(null);

  const buildClashUrl = (profile: ProfileSummary): string => {
    const token = profile.token || '';
    const subPath = profile.id === 'default' ? '/sub' : `/sub/${encodeURIComponent(profile.id)}`;
    return `${activeOrigin}${subPath}/${encodeURIComponent(token)}/clash.yaml`;
  };

  const buildMaskedUrl = (profile: ProfileSummary): string => {
    const token = maskToken(profile.token || '');
    const subPath = profile.id === 'default' ? '/sub' : `/sub/${encodeURIComponent(profile.id)}`;
    return `${activeOrigin}${subPath}/${token}/clash.yaml`;
  };

  const handleCopySub = async (profile: ProfileSummary) => {
    const ok = await copyToClipboard(buildClashUrl(profile));
    if (ok) {
      toast.success(`已复制「${profile.name}」的聚合订阅链接`);
    } else {
      toast.error('复制失败，请手动选中复制');
    }
  };

  const handleOpenQr = (profile: ProfileSummary) => {
    const url = buildClashUrl(profile);
    setQrModal({
      title: `${profile.name} · 聚合订阅`,
      url,
      svg: generateOfflineQrSvg(url),
    });
  };

  return (
    <div className="space-y-6">
      {/* 顶部说明与新建入口 */}
      <Card>
        <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-primary" />
              <h2 className="text-base font-semibold text-foreground">
                多套配置方案（共 {state.profiles.length} 套）
              </h2>
            </div>
            <p className="text-sm text-muted-foreground">
              住宅 IP、自建 VPS 与远程机场订阅在账号内统一维护一次；每套配置可自由勾选要使用的节点，并拥有独立分流规则与订阅链接。
            </p>
          </div>
          <Button onClick={onCreateProfile} className="shrink-0">
            <FolderPlus className="h-4 w-4" />
            新建配置方案
          </Button>
        </CardContent>
      </Card>

      {/* 配置方案卡片网格 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {state.profiles.map((profile) => {
          const isCurrent = profile.id === state.profileId;
          const isCustomMode = profile.selection?.mode === 'custom';
          const canDelete = profile.id !== 'default' && state.profiles.length > 1;
          const isSwitching = switchingProfileId === profile.id;
          const summary = profile.summary || { residentialTotal: 0, upstreamTotal: 0, rulesTotal: 0 };

          return (
            <Card
              key={profile.id}
              className={
                isCurrent
                  ? 'flex flex-col justify-between border-primary/50 ring-1 ring-primary/15'
                  : 'flex flex-col justify-between transition-colors hover:border-slate-300'
              }
            >
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="truncate">{profile.name}</CardTitle>
                      {isCurrent ? (
                        <Badge variant="default">
                          <CheckCircle2 className="h-3 w-3" />
                          当前使用
                        </Badge>
                      ) : null}
                      {profile.tag ? <Badge variant="info">{profile.tag}</Badge> : null}
                      <Badge variant={isCustomMode ? 'warning' : 'secondary'}>
                        {isCustomMode ? '自定义编排' : '全量共享'}
                      </Badge>
                    </div>
                    <CardDescription className="text-xs">
                      {profile.description || '未填写备注 · 点击编辑可添加使用场景说明'}
                    </CardDescription>
                  </div>
                </div>
              </CardHeader>

              <CardContent className="space-y-4 pt-0">
                {/* 生效数量摘要 */}
                <div className="grid grid-cols-3 gap-2 rounded-xl border border-border/70 bg-slate-50/70 p-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Home className="h-3 w-3 text-primary" />
                      住宅 IP
                    </div>
                    <div className="text-base font-semibold tabular-nums text-foreground">
                      {summary.residentialTotal}
                    </div>
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Server className="h-3 w-3 text-amber-600" />
                      前置节点
                    </div>
                    <div className="text-base font-semibold tabular-nums text-foreground">
                      {summary.upstreamTotal}
                    </div>
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Route className="h-3 w-3 text-emerald-600" />
                      分流规则
                    </div>
                    <div className="text-base font-semibold tabular-nums text-foreground">
                      {summary.rulesTotal}
                    </div>
                  </div>
                </div>

                {/* 订阅地址预览 */}
                {profile.token ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>聚合订阅地址</span>
                      <span>更新于 {formatTime(profile.updatedAt)}</span>
                    </div>
                    <div
                      title={buildMaskedUrl(profile)}
                      className="truncate rounded-lg border border-border bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-700"
                    >
                      {buildMaskedUrl(profile)}
                    </div>
                  </div>
                ) : null}

                {/* 操作按钮栏 */}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {!isCurrent ? (
                    <Button
                      size="sm"
                      disabled={switchingProfileId !== null}
                      onClick={() => onSwitchProfile(profile.id)}
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                      {isSwitching ? '切换中...' : '切换至此配置'}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onGoConfigureNodes(profile.id)}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      编排节点
                    </Button>
                  )}

                  {profile.token ? (
                    <>
                      <Button size="sm" variant="outline" onClick={() => handleCopySub(profile)}>
                        <Copy className="h-3.5 w-3.5" />
                        复制订阅
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => handleOpenQr(profile)}>
                        <QrCode className="h-3.5 w-3.5" />
                        扫码
                      </Button>
                    </>
                  ) : null}

                  <Button size="sm" variant="ghost" onClick={() => onCloneProfile(profile)}>
                    <FolderPlus className="h-3.5 w-3.5" />
                    克隆
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onEditProfile(profile)}>
                    <Pencil className="h-3.5 w-3.5" />
                    编辑
                  </Button>
                  {canDelete ? (
                    <Button
                      size="sm"
                      variant="ghost-destructive"
                      onClick={() => onDeleteProfile(profile)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* 快捷二维码弹窗 */}
      <Dialog open={Boolean(qrModal)} onOpenChange={(open) => { if (!open) setQrModal(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{qrModal?.title}</DialogTitle>
            <DialogDescription>
              使用 iPhone Stash 或 Android FlClash 扫一扫即可导入（本地离线生成）。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-2">
            {qrModal?.svg ? (
              <div className="flex h-56 w-56 items-center justify-center rounded-xl border border-border bg-white p-3 shadow-xs">
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrModal.svg)}`}
                  alt={`${qrModal.title} 二维码`}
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
              onClick={async () => {
                if (!qrModal) return;
                const ok = await copyToClipboard(qrModal.url);
                if (ok) toast.success('已复制订阅链接');
              }}
            >
              <Copy className="h-4 w-4" />
              复制链接
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
