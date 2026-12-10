import { Layers, Loader2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import type { ProfileSelection } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

interface ProfileSelectionBarProps {
  profileName: string;
  selection: ProfileSelection;
  selectedCount: number;
  totalCount: number;
  resourceLabel: string;
  saving: boolean;
  onEnableCustomMode: () => void;
  onRestoreAllMode: () => void;
}

/**
 * 节点池按配置编排模式提示条
 * 展示当前配置是「全量共享账号节点池」还是「自定义勾选编排」，并支持一键切换。
 */
export function ProfileSelectionBar({
  profileName,
  selection,
  selectedCount,
  totalCount,
  resourceLabel,
  saving,
  onEnableCustomMode,
  onRestoreAllMode,
}: ProfileSelectionBarProps) {
  const isCustom = selection.mode === 'custom';

  return (
    <div
      className={`flex flex-col gap-3 rounded-xl border px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between ${
        isCustom
          ? 'border-amber-200 bg-amber-50/70 text-amber-950'
          : 'border-border bg-card text-foreground'
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Layers className={`h-4 w-4 shrink-0 ${isCustom ? 'text-amber-600' : 'text-primary'}`} />
        <span className="font-medium">当前配置「{profileName}」</span>
        <Badge variant={isCustom ? 'warning' : 'secondary'}>
          {isCustom ? `自定义编排 · 已选 ${selectedCount}/${totalCount} ${resourceLabel}` : '全量共享账号节点池'}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {isCustom
            ? '仅下方勾选「本配置引用」的条目会输出到此配置的订阅中。'
            : '下方任意取消勾选「本配置引用」将自动切为自定义编排模式。'}
        </span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {isCustom ? (
          <Button size="sm" variant="outline" disabled={saving} onClick={onRestoreAllMode}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
            恢复全量共享
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={saving} onClick={onEnableCustomMode}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <SlidersHorizontal className="h-3.5 w-3.5" />}
            切换为自定义编排
          </Button>
        )}
      </div>
    </div>
  );
}
