import type { AppStateData, ProfileSelection } from '@/types';

type SelectionField = 'residentialIds' | 'manualUpstreamIds' | 'remoteSubscriptionIds';

/**
 * 读取规范化后的当前配置节点编排状态
 * @param state 前端全局状态
 * @returns 编排选择对象
 */
export function getProfileSelection(state: AppStateData): ProfileSelection {
  if (state.selection) {
    return state.selection;
  }
  return {
    mode: 'all',
    residentialIds: [],
    manualUpstreamIds: [],
    remoteSubscriptionIds: [],
  };
}

/**
 * 基于当前账号完整节点池构造全选的 custom 编排快照
 * @param state 前端全局状态
 * @returns 包含当前池内全部节点 ID 的自定义编排对象
 */
export function buildFullCustomSelection(state: AppStateData): ProfileSelection {
  return {
    mode: 'custom',
    residentialIds: state.residentialProxies.map((item) => item.id),
    manualUpstreamIds: state.manualUpstreams.map((item) => item.id),
    remoteSubscriptionIds: state.remoteSubscriptions.map((item) => item.id),
  };
}

/**
 * 恢复全量共享账号节点池模式
 * @returns 全量共享编排对象
 */
export function buildAllModeSelection(): ProfileSelection {
  return {
    mode: 'all',
    residentialIds: [],
    manualUpstreamIds: [],
    remoteSubscriptionIds: [],
  };
}

/**
 * 判断某个节点当前是否被编入当前配置
 * @param selection 当前编排对象
 * @param field 对应资源集合键名
 * @param id 节点 ID
 * @returns 是否被当前配置引用
 */
export function isIncludedInProfile(
  selection: ProfileSelection,
  field: SelectionField,
  id: string,
): boolean {
  if (selection.mode !== 'custom') {
    return true;
  }
  return selection[field].includes(id);
}

/**
 * 切换单条节点在当前配置中的引用状态（若当前为 all 模式则自动平滑切为 custom 模式）
 * @param state 前端全局状态
 * @param field 资源集合键名
 * @param id 节点 ID
 * @param checked 是否纳入当前配置
 * @returns 更新后的编排对象
 */
export function toggleItemInSelection(
  state: AppStateData,
  field: SelectionField,
  id: string,
  checked: boolean,
): ProfileSelection {
  const current = getProfileSelection(state);
  const base: ProfileSelection =
    current.mode === 'custom'
      ? {
          mode: 'custom',
          residentialIds: [...current.residentialIds],
          manualUpstreamIds: [...current.manualUpstreamIds],
          remoteSubscriptionIds: [...current.remoteSubscriptionIds],
        }
      : buildFullCustomSelection(state);

  const set = new Set(base[field]);
  if (checked) {
    set.add(id);
  } else {
    set.delete(id);
  }
  base[field] = [...set];
  return base;
}
