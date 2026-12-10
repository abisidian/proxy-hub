/**
 * Proxy Hub 前端完整领域类型定义
 */

export type TabKey = 'overview' | 'profiles' | 'residential' | 'upstream' | 'rules';

export interface AccountInfo {
  id: string;
  username: string;
  isAdmin: boolean;
}

export interface ProfileSelection {
  mode: 'all' | 'custom';
  residentialIds: string[];
  manualUpstreamIds: string[];
  remoteSubscriptionIds: string[];
}

export interface ProfileMeta {
  name: string;
  description: string;
  tag: string;
}

export interface ProfileSummary {
  id: string;
  name: string;
  description?: string;
  tag?: string;
  token?: string;
  selection?: ProfileSelection;
  updatedAt?: string | null;
  summary?: {
    residentialTotal: number;
    upstreamTotal: number;
    rulesTotal: number;
  };
}

export interface SpeedTestResult {
  ok: boolean;
  latencyMs?: number | null;
  speedMbps?: number | null;
  exitIp?: string | null;
  upstreamName?: string | null;
  name?: string | null;
  error?: string | null;
  testedAt?: string | null;
}

export interface KiwiVmUsage {
  usedBytes: number;
  quotaBytes: number;
  resetAt: string;
  updatedAt: string;
}

export interface KiwiVmBandwidth {
  veid: string;
  usage: KiwiVmUsage | null;
  refreshFailed?: boolean;
}

export interface ResidentialProxy {
  id: string;
  name: string;
  protocol: 'socks5' | 'http';
  tls?: boolean;
  server: string;
  port: number;
  username?: string;
  password?: string;
  udp?: boolean;
  remark?: string;
  enabled?: boolean;
  dialerMode?: 'group' | 'node' | 'direct';
  dialerTargetId?: string;
  lastTest?: SpeedTestResult | null;
}

export interface ManualUpstream {
  id: string;
  name: string;
  remark?: string;
  enabled?: boolean;
  config: Record<string, unknown> & {
    type?: string;
    server?: string;
    port?: number;
    'reality-opts'?: unknown;
  };
  lastTest?: SpeedTestResult | null;
  bandwidth?: KiwiVmBandwidth | null;
}

export interface RemotePreviewNode {
  name: string;
  type?: string;
  server?: string;
  port?: number;
  lastTest?: SpeedTestResult | null;
}

export interface RemoteSubscription {
  id: string;
  name: string;
  url: string;
  includeKeywords?: string;
  excludeKeywords?: string;
  refreshIntervalMinutes?: number;
  enabled?: boolean;
  matchedCount: number;
  totalCount: number;
  lastFetchedAt?: string | null;
  lastStatus?: string;
  lastError?: string | null;
  previewNodes?: RemotePreviewNode[];
}

export interface SelectableUpstream {
  key: string;
  label: string;
}

export interface PresetRule {
  id: string;
  name: string;
  enabled: boolean;
  target: string;
  ruleCount: number;
  sampleDomains?: string[];
}

export interface CustomRule {
  id: string;
  input?: string;
  pattern: string;
  ruleType: string;
  target: string;
  remark?: string;
  enabled?: boolean;
}

export interface AppSummary {
  residentialTotal?: number;
  upstreamTotal?: number;
  manualUpstreamEnabled?: number;
  remoteNodesMatched?: number;
  presetsEnabled?: number;
  customRulesEnabled?: number;
}

export interface AppStateData {
  profileId: string;
  profiles: ProfileSummary[];
  selection?: ProfileSelection;
  profileMeta?: ProfileMeta;
  account: AccountInfo;
  token: string;
  lanIps?: string[];
  dataPathDisplay?: string;
  summary?: AppSummary;
  residentialProxies: ResidentialProxy[];
  manualUpstreams: ManualUpstream[];
  remoteSubscriptions: RemoteSubscription[];
  selectableUpstreams?: SelectableUpstream[];
  routingTargets?: string[];
  routing?: {
    presets: PresetRule[];
    customRules: CustomRule[];
  };
}

export interface ParsePreviewResult {
  count: number;
  errors: Array<{ line?: number; message?: string }>;
}

export interface YamlPreviewResponse {
  filename: string;
  yaml: string;
}
