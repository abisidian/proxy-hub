import { useEffect, useState, type FormEvent } from 'react';
import { Copy, KeyRound, Loader2, UserPlus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { apiRequest } from '@/lib/api';
import type { AppStateData, ProfileSummary } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const QUICK_TAGS = ['日常', '办公', '手机', '美区电商', '测试'];

/** 通过账号菜单为当前登录账号修改密码。 */
export function ChangePasswordDialog({ username, onClose }: { username: string; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  /** 核对两次新密码后提交，成功时返回登录页。 */
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const currentPassword = fields.get('currentPassword');
    const newPassword = fields.get('newPassword');
    if (newPassword !== fields.get('confirmPassword')) {
      setError('两次输入的新密码不一致');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await apiRequest('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      window.location.replace('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改密码失败');
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(nextOpen) => { if (!nextOpen && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-primary" />
            修改密码
          </DialogTitle>
          <DialogDescription>账号 {username} 的现有会话将在修改成功后退出，请使用新密码重新登录。</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <input name="username" autoComplete="username" type="text" value={username} readOnly hidden />
          <div className="space-y-2">
            <Label htmlFor="change-current-password">当前密码</Label>
            <Input id="change-current-password" name="currentPassword" type="password" autoComplete="current-password" required />
          </div>
          <div className="space-y-2">
            <Label htmlFor="change-new-password">新密码（至少 8 个字符）</Label>
            <Input id="change-new-password" name="newPassword" type="password" autoComplete="new-password" minLength={8} maxLength={256} required />
          </div>
          <div className="space-y-2">
            <Label htmlFor="change-confirm-password">确认新密码</Label>
            <Input id="change-confirm-password" name="confirmPassword" type="password" autoComplete="new-password" minLength={8} maxLength={256} required />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" type="button" onClick={onClose} disabled={saving}>取消</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              保存新密码
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface ProfileEditorDialogProps {
  open: boolean;
  mode: 'create' | 'edit' | 'clone';
  targetProfile: ProfileSummary | null;
  state: AppStateData;
  onApplyState: (next: AppStateData) => void;
  onSwitchProfile: (profileId: string) => Promise<boolean>;
  onClose: () => void;
}

/**
 * 新建、编辑元数据或一键克隆配置弹窗
 */
export function ProfileEditorDialog({
  open,
  mode,
  targetProfile,
  state,
  onApplyState,
  onSwitchProfile,
  onClose,
}: ProfileEditorDialogProps) {
  const [name, setName] = useState('');
  const [tag, setTag] = useState('');
  const [description, setDescription] = useState('');
  const [sourceProfileId, setSourceProfileId] = useState('__blank__');
  const [copyRouting, setCopyRouting] = useState(true);
  const [copySelection, setCopySelection] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    if (mode === 'edit' && targetProfile) {
      setName(targetProfile.name || '');
      setTag(targetProfile.tag || '');
      setDescription(targetProfile.description || '');
      setSourceProfileId('__blank__');
    } else if (mode === 'clone' && targetProfile) {
      setName(`${targetProfile.name} 副本`);
      setTag(targetProfile.tag || '');
      setDescription(targetProfile.description || '');
      setSourceProfileId(targetProfile.id);
      setCopyRouting(true);
      setCopySelection(true);
    } else {
      setName('');
      setTag('');
      setDescription('');
      setSourceProfileId('__blank__');
      setCopyRouting(true);
      setCopySelection(true);
    }
  }, [open, mode, targetProfile]);

  const isCloning = mode !== 'edit' && sourceProfileId !== '__blank__';

  let dialogTitle = '新建配置方案';
  let submitLabel = '创建并切换';
  if (mode === 'edit') {
    dialogTitle = '编辑配置信息';
    submitLabel = '保存修改';
  } else if (mode === 'clone') {
    dialogTitle = '克隆配置方案';
    submitLabel = '克隆并切换';
  } else if (isCloning) {
    submitLabel = '克隆并切换';
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error('请输入配置名称');
      return;
    }
    setSaving(true);
    try {
      if (mode === 'edit' && targetProfile) {
        const result = await apiRequest<{ profiles: ProfileSummary[]; state?: AppStateData }>(
          `/api/profiles/${encodeURIComponent(targetProfile.id)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              name: trimmedName,
              tag: tag.trim(),
              description: description.trim(),
            }),
          },
        );
        if (targetProfile.id === state.profileId && result.state) {
          onApplyState(result.state);
        } else {
          onApplyState({ ...state, profiles: result.profiles });
        }
        toast.success('配置信息已更新');
        onClose();
      } else {
        const payload: Record<string, unknown> = {
          name: trimmedName,
          tag: tag.trim(),
          description: description.trim(),
        };
        if (isCloning) {
          payload.sourceProfileId = sourceProfileId;
          payload.copyRouting = copyRouting;
          payload.copySelection = copySelection;
        }
        const result = await apiRequest<{ profile: ProfileSummary; profiles: ProfileSummary[] }>(
          '/api/profiles',
          {
            method: 'POST',
            body: JSON.stringify(payload),
          },
        );
        onApplyState({ ...state, profiles: result.profiles });
        onClose();
        const switched = await onSwitchProfile(result.profile.id);
        if (switched) {
          toast.success(isCloning ? `已克隆并切换至「${trimmedName}」` : `已创建并切换至「${trimmedName}」`);
        } else {
          toast.success(`已创建配置「${trimmedName}」`);
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {mode === 'clone' ? <Copy className="h-4 w-4 text-primary" /> : null}
            {dialogTitle}
          </DialogTitle>
          <DialogDescription>
            所有配置共享账号级节点池；每套配置拥有独立的节点勾选范围、分流规则与订阅密钥。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="profile-name-input">配置名称</Label>
            <Input
              id="profile-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder="例如：工作电脑、美区电商、手机精简"
              autoFocus
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="profile-tag-input">场景标签（可选）</Label>
            <Input
              id="profile-tag-input"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              maxLength={24}
              placeholder="例如：办公 / 手机 / 电商"
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              {QUICK_TAGS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setTag(preset)}
                  className="rounded-md border border-border bg-slate-50 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-primary"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="profile-desc-input">配置备注（可选）</Label>
            <Input
              id="profile-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={120}
              placeholder="例如：只走美区住宅 IP + 稳定 CN2 VPS"
            />
          </div>

          {mode !== 'edit' ? (
            <div className="space-y-3 rounded-xl border border-border bg-slate-50/70 p-3.5">
              <div className="space-y-1.5">
                <Label>初始模板</Label>
                <Select value={sourceProfileId} onValueChange={setSourceProfileId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__blank__">空白配置（默认共享全量节点池）</SelectItem>
                    {state.profiles.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        从「{p.name}」克隆
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {isCloning ? (
                <div className="flex flex-wrap gap-4 pt-1">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={copySelection}
                      onCheckedChange={(checked) => setCopySelection(checked === true)}
                    />
                    <span>复制节点编排选择</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={copyRouting}
                      onCheckedChange={(checked) => setCopyRouting(checked === true)}
                    />
                    <span>复制网站分流规则</span>
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface AccountManagerDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * 管理员账号管理弹窗（查看已有账号并创建新账号）
 */
export function AccountManagerDialog({ open, onClose }: AccountManagerDialogProps) {
  const [accounts, setAccounts] = useState<Array<{ id: string; username: string }>>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setUsername('');
    setPassword('');
    setLoadingList(true);
    apiRequest<{ accounts: Array<{ id: string; username: string }> }>('/api/accounts')
      .then((res) => {
        if (!cancelled) {
          setAccounts(res.accounts || []);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(err instanceof Error ? err.message : '加载账号列表失败');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingList(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setCreating(true);
    try {
      const res = await apiRequest<{ account: { id: string; username: string } }>('/api/accounts', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      toast.success(`已创建账号 ${res.account.username}`);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '创建账号失败');
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !creating) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            账号管理
          </DialogTitle>
          <DialogDescription>
            为其他成员创建独立登录账号，每个账号的数据与订阅相互隔离。
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-border bg-slate-50/80 p-3">
          <div className="mb-2 text-xs font-medium text-muted-foreground">已创建账号</div>
          {loadingList ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              正在加载...
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {accounts.length > 0 ? (
                accounts.map((acc) => (
                  <Badge key={acc.id || acc.username} variant="secondary">
                    {acc.username}
                  </Badge>
                ))
              ) : (
                <span className="text-xs text-muted-foreground">暂无其他账号</span>
              )}
            </div>
          )}
        </div>

        <form onSubmit={handleCreate} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="new-account-username">新用户名（3-32 位）</Label>
            <Input
              id="new-account-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              minLength={3}
              maxLength={32}
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="off"
              placeholder="例如：alice"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-account-password">初始密码（至少 8 位）</Label>
            <Input
              id="new-account-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={8}
              maxLength={256}
              autoComplete="new-password"
              placeholder="请输入初始密码"
              required
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={creating}>
              取消
            </Button>
            <Button type="submit" disabled={creating}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
              创建账号
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
