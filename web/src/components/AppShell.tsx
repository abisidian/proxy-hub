import type { ReactNode } from 'react';
import {
  ChevronDown,
  Copy,
  FolderPlus,
  Home,
  KeyRound,
  LayoutDashboard,
  Layers,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Route,
  Server,
  ShieldCheck,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import type { AppStateData, ProfileSummary, TabKey } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

interface NavItem {
  key: TabKey;
  label: string;
  shortLabel: string;
  icon: typeof LayoutDashboard;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'overview', label: '总览与订阅', shortLabel: '总览', icon: LayoutDashboard },
  { key: 'profiles', label: '配置方案', shortLabel: '配置', icon: Layers },
  { key: 'residential', label: '住宅 IP 管理', shortLabel: '住宅 IP', icon: Home },
  { key: 'upstream', label: '前置节点管理', shortLabel: '前置', icon: Server },
  { key: 'rules', label: '网站分流规则', shortLabel: '分流', icon: Route },
];

interface AppShellProps {
  state: AppStateData;
  activeTab: TabKey;
  switchingProfile: boolean;
  refreshingAllSubs: boolean;
  loggingOut: boolean;
  onTabChange: (tab: TabKey) => void;
  onSwitchProfile: (profileId: string) => void;
  onRefreshAllSubs: () => void;
  onQuickAddResidential: () => void;
  onCreateProfile: () => void;
  onCloneProfile: (profile: ProfileSummary) => void;
  onRenameProfile: (profile: ProfileSummary) => void;
  onDeleteProfile: (profile: ProfileSummary) => void;
  onOpenAccounts: () => void;
  onChangePassword: () => void;
  onLogout: () => void;
  children: ReactNode;
}

/**
 * 现代 SaaS 控制台主框架（桌面端左侧导航 + 顶部栏，移动端底部 Tab 栏）
 */
export function AppShell({
  state,
  activeTab,
  switchingProfile,
  refreshingAllSubs,
  loggingOut,
  onTabChange,
  onSwitchProfile,
  onRefreshAllSubs,
  onQuickAddResidential,
  onCreateProfile,
  onCloneProfile,
  onRenameProfile,
  onDeleteProfile,
  onOpenAccounts,
  onChangePassword,
  onLogout,
  children,
}: AppShellProps) {
  const currentProfile =
    state.profiles.find((p) => p.id === state.profileId) || state.profiles[0] || { id: 'default', name: '默认配置' };
  const canDeleteProfile = state.profileId !== 'default' && state.profiles.length > 1;

  const portSuffix = window.location.port ? `:${window.location.port}` : '';
  const lanIp = state.lanIps && state.lanIps.length > 0 ? state.lanIps[0] : window.location.hostname;
  const endpointDisplay = `${lanIp}${portSuffix}`;
  const activeNav = NAV_ITEMS.find((item) => item.key === activeTab) || NAV_ITEMS[0];

  return (
    <div className="flex min-h-dvh w-full bg-background">
      {/* 桌面端固定左侧导航栏 */}
      <aside className="hidden lg:flex lg:w-64 lg:shrink-0 lg:flex-col lg:border-r lg:border-border lg:bg-card">
        <div className="flex h-16 items-center gap-2.5 border-b border-border px-5">
          <button
            type="button"
            onClick={() => onTabChange('overview')}
            className="flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold tracking-tight text-foreground">Proxy Hub</div>
              <div className="text-[11px] text-muted-foreground">链式代理与订阅中心</div>
            </div>
          </button>
        </div>

        {/* 配置 Profile 切换器 */}
        <div className="border-b border-border p-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              当前配置
            </span>
            <Badge variant="outline" className="text-[10px]">
              {state.profiles.length} 套
            </Badge>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={switchingProfile} className="w-full justify-between px-3 font-normal">
                <span className="flex min-w-0 items-center gap-2 truncate">
                  {switchingProfile ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                  ) : (
                    <Layers className="h-4 w-4 shrink-0 text-primary" />
                  )}
                  <span className="truncate font-medium">{currentProfile.name}</span>
                </span>
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-60" align="start">
              <DropdownMenuLabel>切换配置（无刷新秒切）</DropdownMenuLabel>
              {state.profiles.map((profile) => (
                <DropdownMenuItem
                  key={profile.id}
                  onSelect={() => {
                    if (profile.id !== state.profileId) {
                      onSwitchProfile(profile.id);
                    }
                  }}
                >
                  <Layers className="h-4 w-4 text-muted-foreground" />
                  <span className="flex-1 truncate">{profile.name}</span>
                  {profile.tag ? (
                    <Badge variant="outline" className="text-[10px]">
                      {profile.tag}
                    </Badge>
                  ) : null}
                  {profile.id === state.profileId ? (
                    <Badge variant="default" className="text-[10px]">
                      当前
                    </Badge>
                  ) : null}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onCreateProfile}>
                <FolderPlus className="h-4 w-4 text-muted-foreground" />
                新建配置
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onCloneProfile(currentProfile)}>
                <Copy className="h-4 w-4 text-muted-foreground" />
                克隆当前配置
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRenameProfile(currentProfile)}>
                <Pencil className="h-4 w-4 text-muted-foreground" />
                编辑配置信息
              </DropdownMenuItem>
              {canDeleteProfile ? (
                <DropdownMenuItem
                  className="text-destructive focus:bg-red-50 focus:text-destructive"
                  onSelect={() => onDeleteProfile(currentProfile)}
                >
                  <Trash2 className="h-4 w-4" />
                  删除当前配置
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* 导航菜单 */}
        <nav className="flex-1 space-y-1 p-3" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.key === activeTab;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onTabChange(item.key)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                  active
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <Icon className={cn('h-4 w-4', active ? 'text-primary' : 'text-muted-foreground')} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* 底部运行状态与账号区域 */}
        <div className="border-t border-border p-4 space-y-3">
          <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-muted-foreground">
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
            <span className="truncate font-mono">{endpointDisplay}</span>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="w-full justify-between px-2.5">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                    {state.account.username.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="truncate text-sm font-medium text-foreground">
                    {state.account.username}
                  </span>
                </span>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-52" align="start" side="top">
              <DropdownMenuLabel>
                {state.account.isAdmin ? '管理员账号' : '成员账号'}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {state.account.isAdmin ? (
                <DropdownMenuItem onSelect={onOpenAccounts}>
                  <Users className="h-4 w-4 text-muted-foreground" />
                  账号管理
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={onChangePassword}>
                <KeyRound className="h-4 w-4 text-muted-foreground" />
                修改密码
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-destructive focus:bg-red-50 focus:text-destructive"
                disabled={loggingOut}
                onSelect={onLogout}
              >
                <LogOut className="h-4 w-4" />
                退出登录
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </aside>

      {/* 右侧主内容区域 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 吸顶顶部操作栏 */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-3 border-b border-border bg-card/85 px-4 backdrop-blur-md sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            {/* 移动端品牌标识 */}
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground lg:hidden">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold tracking-tight text-foreground sm:text-lg">
                {activeNav.label}
              </h1>
              <div className="hidden text-xs text-muted-foreground sm:block lg:hidden">
                当前配置：{currentProfile.name}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* 移动端配置与账号菜单 */}
            <div className="flex items-center gap-1.5 lg:hidden">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="outline" disabled={switchingProfile} className="max-w-[130px] px-2.5">
                    <Layers className="h-3.5 w-3.5 shrink-0 text-primary" />
                    <span className="truncate">{currentProfile.name}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuLabel>切换配置</DropdownMenuLabel>
                  {state.profiles.map((profile) => (
                    <DropdownMenuItem
                      key={profile.id}
                      onSelect={() => {
                        if (profile.id !== state.profileId) {
                          onSwitchProfile(profile.id);
                        }
                      }}
                    >
                      <span className="flex-1 truncate">{profile.name}</span>
                      {profile.id === state.profileId ? <Badge variant="default">当前</Badge> : null}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={onCreateProfile}>
                    <FolderPlus className="h-4 w-4" />
                    新建配置
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onCloneProfile(currentProfile)}>
                    <Copy className="h-4 w-4" />
                    克隆当前配置
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onRenameProfile(currentProfile)}>
                    <Pencil className="h-4 w-4" />
                    编辑信息
                  </DropdownMenuItem>
                  {canDeleteProfile ? (
                    <DropdownMenuItem
                      className="text-destructive focus:bg-red-50 focus:text-destructive"
                      onSelect={() => onDeleteProfile(currentProfile)}
                    >
                      <Trash2 className="h-4 w-4" />
                      删除配置
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="icon-sm" variant="outline" aria-label="账号菜单">
                    <User className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuLabel>{state.account.username}</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {state.account.isAdmin ? (
                    <DropdownMenuItem onSelect={onOpenAccounts}>
                      <Users className="h-4 w-4" />
                      账号管理
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem onSelect={onChangePassword}>
                    <KeyRound className="h-4 w-4 text-muted-foreground" />
                    修改密码
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive focus:bg-red-50 focus:text-destructive"
                    disabled={loggingOut}
                    onSelect={onLogout}
                  >
                    <LogOut className="h-4 w-4" />
                    退出登录
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <Button
              size="sm"
              variant="outline"
              disabled={refreshingAllSubs}
              onClick={onRefreshAllSubs}
              className="hidden sm:inline-flex"
            >
              {refreshingAllSubs ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {refreshingAllSubs ? '刷新中...' : '刷新前置订阅'}
            </Button>

            <Button size="sm" onClick={onQuickAddResidential}>
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">添加住宅 IP</span>
              <span className="sm:hidden">添加</span>
            </Button>
          </div>
        </header>

        {/* 主内容容器 */}
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 pb-24 sm:px-6 lg:pb-10">
          {children}
        </main>

        {/* 桌面端页脚 */}
        <footer className="hidden border-t border-border bg-card/60 px-6 py-3.5 text-xs text-muted-foreground lg:block">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-4">
            <span>
              Proxy Hub · 运行于 {endpointDisplay} · 数据仅存本地{' '}
              {state.dataPathDisplay || '~/.config/proxy-hub/data.json'}
            </span>
            <span>兼容 Mac Clash Verge · iOS Stash · Android FlClash</span>
          </div>
        </footer>
      </div>

      {/* 移动端底部固定 4 Tab 导航栏 */}
      <nav
        aria-label="移动端底部导航"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card/95 backdrop-blur-md pb-safe lg:hidden"
      >
        <div className="grid grid-cols-5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.key === activeTab;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onTabChange(item.key)}
                className={cn(
                  'flex flex-col items-center justify-center gap-1 py-2 text-[11px] font-medium transition-colors',
                  active ? 'text-primary' : 'text-muted-foreground',
                )}
              >
                <Icon className="h-5 w-5" />
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
