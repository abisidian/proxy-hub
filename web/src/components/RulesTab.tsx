import { useEffect, useState } from 'react';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiRequest } from '@/lib/api';
import type { AppStateData, CustomRule, PresetRule } from '@/types';
import type { ConfirmOptions } from '@/components/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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

interface RulesTabProps {
  state: AppStateData;
  onApplyState: (next: AppStateData) => void;
  onConfirm: (opts: ConfirmOptions) => void;
}

const DEFAULT_TARGETS = ['🏠 住宅出口', '⚡ 前置中转', '🚀 节点选择', 'DIRECT'];

/**
 * 格式化分流出口下拉文案
 */
function formatTargetOption(target: string): string {
  if (target === 'DIRECT') {
    return '出口：DIRECT 直连';
  }
  return `出口：${target}`;
}

/**
 * Tab 4：网站分流规则视图
 */
export function RulesTab({ state, onApplyState, onConfirm }: RulesTabProps) {
  const targets = state.routingTargets && state.routingTargets.length > 0
    ? state.routingTargets
    : DEFAULT_TARGETS;
  const presets = state.routing?.presets || [];
  const customRules = state.routing?.customRules || [];

  const [ruleText, setRuleText] = useState('');
  const [ruleTarget, setRuleTarget] = useState(targets[0] || '🏠 住宅出口');
  const [ruleMatchMode, setRuleMatchMode] = useState<'auto' | 'keyword' | 'suffix'>('auto');
  const [ruleRemark, setRuleRemark] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingRule, setEditingRule] = useState<CustomRule | null>(null);

  /**
   * 开关常用预设分组
   */
  const handleTogglePreset = async (preset: PresetRule, checked: boolean) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/routing/presets/${encodeURIComponent(preset.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ enabled: checked }),
        },
      );
      onApplyState(nextState);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换失败');
    }
  };

  /**
   * 更新预设分组的出口策略
   */
  const handlePresetTargetChange = async (preset: PresetRule, target: string) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/routing/presets/${encodeURIComponent(preset.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ target }),
        },
      );
      onApplyState(nextState);
      toast.success('已更新预设分流出口');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新失败');
    }
  };

  /**
   * 批量添加自定义网站分流规则
   */
  const handleAddCustomRule = async () => {
    const text = ruleText.trim();
    if (!text) {
      toast.error('请输入至少一个域名、网址或规则');
      return;
    }
    setAdding(true);
    try {
      const res = await apiRequest<{ state: AppStateData; addedCount: number }>(
        '/api/routing/custom/batch',
        {
          method: 'POST',
          body: JSON.stringify({
            text,
            target: ruleTarget,
            matchMode: ruleMatchMode,
            remark: ruleRemark,
          }),
        },
      );
      onApplyState(res.state);
      setRuleText('');
      setRuleRemark('');
      toast.success(`已添加 ${res.addedCount} 条自定义网站分流规则`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '添加规则失败');
    } finally {
      setAdding(false);
    }
  };

  /**
   * 启用/停用自定义规则
   */
  const handleToggleCustomRule = async (rule: CustomRule, checked: boolean) => {
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/routing/custom/${encodeURIComponent(rule.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ enabled: checked }),
        },
      );
      onApplyState(nextState);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换失败');
    }
  };

  /**
   * 删除自定义规则
   */
  const handleDeleteCustomRule = (rule: CustomRule) => {
    onConfirm({
      title: '删除自定义分流规则',
      message: `确定删除规则「${rule.pattern}」吗？`,
      confirmText: '确认删除',
      destructive: true,
      onConfirm: async () => {
        const nextState = await apiRequest<AppStateData>(
          `/api/routing/custom/${encodeURIComponent(rule.id)}`,
          { method: 'DELETE' },
        );
        onApplyState(nextState);
        toast.success(`已删除规则 ${rule.pattern}`);
      },
    });
  };

  return (
    <div className="space-y-6">
      {/* 1. 常用网站一键分流 */}
      <Card>
        <CardHeader>
          <CardTitle>常用网站一键分流</CardTitle>
          <CardDescription>
            无需手写规则，打开开关并选择出口即可同步至聚合订阅与 Stash 覆写
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {presets.map((preset) => {
              const sampleText = (preset.sampleDomains || []).join(' · ');
              return (
                <div
                  key={preset.id}
                  className={`flex flex-col justify-between gap-3.5 rounded-xl border border-border bg-card p-4 transition-all ${
                    preset.enabled ? 'shadow-2xs' : 'bg-slate-50/70 opacity-65'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{preset.name}</span>
                        <Badge variant="secondary">{preset.ruleCount} 条规则</Badge>
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground" title={sampleText}>
                        {sampleText}
                      </p>
                    </div>
                    <Switch
                      checked={preset.enabled}
                      onCheckedChange={(checked) => handleTogglePreset(preset, checked)}
                      aria-label={`开关预设分流 ${preset.name}`}
                    />
                  </div>
                  <Select
                    value={preset.target}
                    onValueChange={(val) => handlePresetTargetChange(preset, val)}
                  >
                    <SelectTrigger className="h-8 text-xs" aria-label={`选择 ${preset.name} 分流出口`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {targets.map((target) => (
                        <SelectItem key={target} value={target}>
                          {formatTargetOption(target)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* 2. 自定义网站代理 */}
      <Card>
        <CardHeader>
          <CardTitle>自定义网站代理（{customRules.length}）</CardTitle>
          <CardDescription>
            粘贴网址、域名、关键词或标准 Clash 规则行（每行一条），优先级高于常用预设与 GEOIP
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-3">
            <Textarea
              value={ruleText}
              onChange={(e) => setRuleText(e.target.value)}
              className="min-h-[96px] font-mono text-xs leading-relaxed"
              placeholder={
                '每行一条，支持以下任意形式：\nclaude.ai\nhttps://stripe.com/dashboard\nopenai（纯关键词将生成 DOMAIN-KEYWORD）\nDOMAIN-SUFFIX,example.com'
              }
            />
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="sm:w-48">
                <Select
                  value={ruleMatchMode}
                  onValueChange={(val) => setRuleMatchMode(val as 'auto' | 'keyword' | 'suffix')}
                >
                  <SelectTrigger aria-label="匹配方式">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">匹配：自动识别</SelectItem>
                    <SelectItem value="keyword">匹配：模糊关键词</SelectItem>
                    <SelectItem value="suffix">匹配：域名后缀</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="sm:w-52">
                <Select value={ruleTarget} onValueChange={setRuleTarget}>
                  <SelectTrigger aria-label="规则出口目标">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {targets.map((target) => (
                      <SelectItem key={target} value={target}>
                        {formatTargetOption(target)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Input
                value={ruleRemark}
                onChange={(e) => setRuleRemark(e.target.value)}
                placeholder="可选备注（如：支付后台固定走住宅）"
                className="flex-1"
              />
              <Button onClick={handleAddCustomRule} disabled={adding} className="shrink-0">
                {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                添加网站
              </Button>
            </div>
          </div>

          {customRules.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-slate-50/70 px-6 py-8 text-center text-sm text-muted-foreground">
              暂无自定义网站规则。粘贴域名或网址（如 <code className="font-mono text-xs">claude.ai</code>、<code className="font-mono text-xs">https://stripe.com</code>）即可快速指定代理出口。
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-card">
              {customRules.map((rule) => {
                const isDisabled = rule.enabled === false;
                const targetLabel = rule.target === 'DIRECT' ? '→ DIRECT 直连' : `→ ${rule.target}`;
                return (
                  <div
                    key={rule.id}
                    className={`flex flex-col gap-3 p-4 transition-colors hover:bg-slate-50/60 sm:flex-row sm:items-center sm:justify-between ${
                      isDisabled ? 'opacity-60' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-foreground">
                          {rule.pattern}
                        </span>
                        <Badge variant="secondary">{rule.ruleType}</Badge>
                        <Badge variant="info">{targetLabel}</Badge>
                      </div>
                      {rule.remark ? (
                        <div className="text-xs text-muted-foreground">{rule.remark}</div>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                      <Button size="sm" variant="ghost" onClick={() => setEditingRule(rule)}>
                        <Pencil className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        onClick={() => handleDeleteCustomRule(rule)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </Button>
                      <div className="pl-2">
                        <Switch
                          checked={!isDisabled}
                          onCheckedChange={(checked) => handleToggleCustomRule(rule, checked)}
                          aria-label={`启用或停用自定义规则 ${rule.pattern}`}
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

      {/* 编辑自定义分流规则弹窗 */}
      <EditRuleDialog
        rule={editingRule}
        targets={targets}
        onApplyState={onApplyState}
        onClose={() => setEditingRule(null)}
      />
    </div>
  );
}

/**
 * 编辑自定义分流规则弹窗
 */
function EditRuleDialog({
  rule,
  targets,
  onApplyState,
  onClose,
}: {
  rule: CustomRule | null;
  targets: string[];
  onApplyState: (next: AppStateData) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const [target, setTarget] = useState('');
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!rule) {
      return;
    }
    setInput(rule.input || rule.pattern || '');
    setTarget(rule.target || targets[0] || '🏠 住宅出口');
    setRemark(rule.remark || '');
  }, [rule, targets]);

  const handleSave = async () => {
    if (!rule) {
      return;
    }
    setSaving(true);
    try {
      const nextState = await apiRequest<AppStateData>(
        `/api/routing/custom/${encodeURIComponent(rule.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ input, target, remark }),
        },
      );
      onApplyState(nextState);
      toast.success('分流规则已更新');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(rule)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑分流规则 · {rule?.pattern}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="edit-rule-input">域名、网址、关键词或 Clash 规则</Label>
            <Input id="edit-rule-input" value={input} onChange={(e) => setInput(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>出口目标</Label>
            <Select value={target} onValueChange={setTarget}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {targets.map((t) => (
                  <SelectItem key={t} value={t}>
                    {t === 'DIRECT' ? 'DIRECT 直连' : t}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-rule-remark">备注</Label>
            <Input id="edit-rule-remark" value={remark} onChange={(e) => setRemark(e.target.value)} />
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
