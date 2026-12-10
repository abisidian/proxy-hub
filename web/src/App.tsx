import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Toaster, toast } from 'sonner';
import {
  ApiError,
  apiRequest,
  getCurrentProfileId,
  setAuthRequiredHandler,
  setCurrentProfileId,
} from '@/lib/api';
import type { AppStateData, ProfileSelection, ProfileSummary, TabKey } from '@/types';
import { AppShell } from '@/components/AppShell';
import { AuthGate } from '@/components/AuthGate';
import { ConfirmDialog, type ConfirmOptions } from '@/components/ConfirmDialog';
import { OverviewTab } from '@/components/OverviewTab';
import {
  AccountManagerDialog,
  ChangePasswordDialog,
  ProfileEditorDialog,
} from '@/components/ProfileAccountModals';
import { ProfilesTab } from '@/components/ProfilesTab';
import { ResidentialTab } from '@/components/ResidentialTab';
import { RulesTab } from '@/components/RulesTab';
import { UpstreamTab } from '@/components/UpstreamTab';

/**
 * Proxy Hub 顶层应用组件
 */
export function App() {
  const [state, setState] = useState<AppStateData | null>(null);
  const [loading, setLoading] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const [focusResInputSignal, setFocusResInputSignal] = useState(0);

  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(null);
  const [savingSelection, setSavingSelection] = useState(false);
  const [refreshingAllSubs, setRefreshingAllSubs] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const [confirmOptions, setConfirmOptions] = useState<ConfirmOptions | null>(null);
  const [profileDialog, setProfileDialog] = useState<{
    open: boolean;
    mode: 'create' | 'edit' | 'clone';
    target: ProfileSummary | null;
  }>({ open: false, mode: 'create', target: null });
  const [accountsDialogOpen, setAccountsDialogOpen] = useState(false);
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);

  const switchReqSeqRef = useRef(0);

  /**
   * 同步后端返回的最新状态并更新地址栏 profile 参数
   */
  const applyState = useCallback((nextState: AppStateData) => {
    setCurrentProfileId(nextState.profileId);
    setState(nextState);
    setAuthRequired(false);
  }, []);

  /**
   * 初始加载全局状态
   */
  const loadState = useCallback(async () => {
    setLoading(true);
    try {
      const nextState = await apiRequest<AppStateData>('/api/state');
      applyState(nextState);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'AUTH_REQUIRED') {
        setAuthRequired(true);
        return;
      }
      if (err instanceof ApiError && err.code === 'PROFILE_NOT_FOUND' && getCurrentProfileId() !== null) {
        setCurrentProfileId(null);
        const fallback = await apiRequest<AppStateData>('/api/state').catch(() => null);
        if (fallback) {
          applyState(fallback);
        }
        return;
      }
      toast.error(err instanceof Error ? err.message : '加载配置状态失败');
    } finally {
      setLoading(false);
    }
  }, [applyState]);

  /**
   * 无刷新平滑切换当前配置（不提前改写全局 profileId，防止并发写错配置或回滚错位）
   */
  const handleSwitchProfile = useCallback(
    async (profileId: string): Promise<boolean> => {
      const seq = ++switchReqSeqRef.current;
      setSwitchingProfileId(profileId);
      try {
        const nextState = await apiRequest<AppStateData>(
          `/api/state?profile=${encodeURIComponent(profileId)}`,
        );
        if (switchReqSeqRef.current !== seq) {
          return false;
        }
        applyState(nextState);
        return true;
      } catch (err) {
        if (switchReqSeqRef.current !== seq) {
          return false;
        }
        if (!(err instanceof ApiError && err.code === 'AUTH_REQUIRED')) {
          toast.error(err instanceof Error ? err.message : '切换配置失败');
        }
        return false;
      } finally {
        if (switchReqSeqRef.current === seq) {
          setSwitchingProfileId(null);
        }
      }
    },
    [applyState],
  );

  /**
   * 更新当前配置的节点池编排选择（mode: all | custom）
   */
  const handleUpdateSelection = useCallback(
    async (nextSelection: ProfileSelection, successToast?: string) => {
      if (!state) {
        return;
      }
      const targetProfileId = state.profileId;
      setSavingSelection(true);
      try {
        const res = await apiRequest<{ profiles: ProfileSummary[]; state?: AppStateData }>(
          `/api/profiles/${encodeURIComponent(targetProfileId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ selection: nextSelection }),
          },
        );
        if (getCurrentProfileId() !== targetProfileId) {
          return;
        }
        if (res.state) {
          applyState(res.state);
        } else {
          applyState({ ...state, profiles: res.profiles, selection: nextSelection });
        }
        if (successToast) {
          toast.success(successToast);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '保存节点编排失败');
      } finally {
        setSavingSelection(false);
      }
    },
    [state, applyState],
  );

  useEffect(() => {
    setAuthRequiredHandler(() => {
      setAuthRequired(true);
    });
    loadState();

    // 从浏览器历史 bfcache 恢复页面时重新确认登录身份和配置所有权
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        window.location.reload();
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      setAuthRequiredHandler(null);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [loadState]);

  /**
   * 刷新全部远程前置订阅
   */
  const handleRefreshAllSubs = async () => {
    setRefreshingAllSubs(true);
    try {
      const res = await apiRequest<{ state: AppStateData; refreshedCount: number }>(
        '/api/upstreams/subscriptions/refresh-all',
        { method: 'POST' },
      );
      applyState(res.state);
      if (res.refreshedCount === 0) {
        toast.info('暂无已启用的远程前置订阅');
      } else {
        toast.success(`已刷新 ${res.refreshedCount} 个远程前置订阅`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '刷新失败');
    } finally {
      setRefreshingAllSubs(false);
    }
  };

  /**
   * 快捷跳转至住宅 IP 粘贴框
   */
  const handleQuickAddResidential = () => {
    setActiveTab('residential');
    setFocusResInputSignal((prev) => prev + 1);
  };

  /**
   * 删除指定配置（二次确认，若删除当前配置则无刷新切至默认配置）
   */
  const handleDeleteProfile = (profile: ProfileSummary) => {
    setConfirmOptions({
      title: '删除配置',
      message: `确定删除「${profile.name}」？该配置的分流规则和独立订阅链接将立即失效，账号节点池中的节点不会被删除。`,
      confirmText: '删除配置',
      destructive: true,
      onConfirm: async () => {
        const result = await apiRequest<{ profiles: ProfileSummary[] }>(
          `/api/profiles/${encodeURIComponent(profile.id)}`,
          { method: 'DELETE' },
        );
        if (state && profile.id === state.profileId) {
          applyState({ ...state, profiles: result.profiles });
          await handleSwitchProfile(result.profiles[0].id);
        } else if (state) {
          applyState({ ...state, profiles: result.profiles });
        }
        toast.success(`已删除配置「${profile.name}」`);
      },
    });
  };

  /**
   * 退出当前登录会话
   */
  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
      window.location.replace('/');
    } catch (err) {
      toast.error(err instanceof Error ? `退出失败：${err.message}，请重试` : '退出登录失败，请重试');
      setLoggingOut(false);
    }
  };

  let content = null;
  if (authRequired) {
    content = <AuthGate />;
  } else if (loading || !state) {
    content = (
      <div className="flex min-h-dvh items-center justify-center bg-background">
        <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          正在加载控制台...
        </div>
      </div>
    );
  } else {
    content = (
      <>
        <AppShell
          state={state}
          activeTab={activeTab}
          switchingProfile={switchingProfileId !== null}
          refreshingAllSubs={refreshingAllSubs}
          loggingOut={loggingOut}
          onTabChange={setActiveTab}
          onSwitchProfile={handleSwitchProfile}
          onRefreshAllSubs={handleRefreshAllSubs}
          onQuickAddResidential={handleQuickAddResidential}
          onCreateProfile={() => setProfileDialog({ open: true, mode: 'create', target: null })}
          onCloneProfile={(profile) => setProfileDialog({ open: true, mode: 'clone', target: profile })}
          onRenameProfile={(profile) => setProfileDialog({ open: true, mode: 'edit', target: profile })}
          onDeleteProfile={handleDeleteProfile}
          onOpenAccounts={() => setAccountsDialogOpen(true)}
          onChangePassword={() => setPasswordDialogOpen(true)}
          onLogout={handleLogout}
        >
          {activeTab === 'overview' ? (
            <OverviewTab
              key={state.profileId}
              state={state}
              onApplyState={applyState}
              onConfirm={setConfirmOptions}
            />
          ) : null}
          {activeTab === 'profiles' ? (
            <ProfilesTab
              state={state}
              switchingProfileId={switchingProfileId}
              onSwitchProfile={handleSwitchProfile}
              onCreateProfile={() => setProfileDialog({ open: true, mode: 'create', target: null })}
              onEditProfile={(profile) => setProfileDialog({ open: true, mode: 'edit', target: profile })}
              onCloneProfile={(profile) => setProfileDialog({ open: true, mode: 'clone', target: profile })}
              onDeleteProfile={handleDeleteProfile}
              onGoConfigureNodes={async (profileId) => {
                if (profileId !== state.profileId) {
                  await handleSwitchProfile(profileId);
                }
                setActiveTab('residential');
              }}
            />
          ) : null}
          {activeTab === 'residential' ? (
            <ResidentialTab
              key={state.profileId}
              state={state}
              focusInputSignal={focusResInputSignal}
              savingSelection={savingSelection}
              onUpdateSelection={handleUpdateSelection}
              onApplyState={applyState}
              onConfirm={setConfirmOptions}
            />
          ) : null}
          {activeTab === 'upstream' ? (
            <UpstreamTab
              key={state.profileId}
              state={state}
              isActive={activeTab === 'upstream'}
              savingSelection={savingSelection}
              onUpdateSelection={handleUpdateSelection}
              onApplyState={applyState}
              onConfirm={setConfirmOptions}
            />
          ) : null}
          {activeTab === 'rules' ? (
            <RulesTab
              key={state.profileId}
              state={state}
              onApplyState={applyState}
              onConfirm={setConfirmOptions}
            />
          ) : null}
        </AppShell>

        <ProfileEditorDialog
          open={profileDialog.open}
          mode={profileDialog.mode}
          targetProfile={profileDialog.target}
          state={state}
          onApplyState={applyState}
          onSwitchProfile={handleSwitchProfile}
          onClose={() => setProfileDialog((prev) => ({ ...prev, open: false }))}
        />

        <AccountManagerDialog
          open={accountsDialogOpen}
          onClose={() => setAccountsDialogOpen(false)}
        />
        {passwordDialogOpen && (
          <ChangePasswordDialog
            username={state.account.username}
            onClose={() => setPasswordDialogOpen(false)}
          />
        )}

        <ConfirmDialog options={confirmOptions} onClose={() => setConfirmOptions(null)} />
      </>
    );
  }

  return (
    <>
      {content}
      <Toaster position="top-right" richColors closeButton />
    </>
  );
}
