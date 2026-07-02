import { and, eq, isNull } from 'drizzle-orm';
import { fetch } from 'undici';
import { db, schema } from '../db/index.js';
import { getProxyUrlFromExtraConfig, resolvePlatformUserId } from './accountExtraConfig.js';
import { autoReloginAccount, isUpstreamAuthenticationError } from './accountAutoReloginService.js';
import {
  ACCOUNT_TOKEN_SYNC_TIMEOUT_MS,
  formatAccountTokenSyncTimeout,
} from './accountTokenSyncPolicy.js';
import { maskToken, resolveAccountTokenValueStatus } from './accountTokenService.js';
import { convergeAccountMutation } from './accountMutationWorkflow.js';
import {
  fetchModelPricingCatalog,
  listCatalogModelsForGroup,
  refreshModelPricingCatalog,
  type ModelPricingCatalog,
} from './modelPricingService.js';
import { getAdapter } from './platforms/index.js';
import { withAccountProxyOverride, withSiteRecordProxyRequestInit } from './siteProxy.js';

type AccountRow = typeof schema.accounts.$inferSelect;
type SiteRow = typeof schema.sites.$inferSelect;

type AccountWithSite = {
  accounts: AccountRow;
  sites: SiteRow;
  localTokenGroups?: string[];
};

type GroupDetail = {
  group: string;
  groupKey?: string | null;
  ratio?: number;
  name?: string | null;
  description?: string | null;
};

export type TokenGroupPricingOverviewOptions = {
  refresh?: boolean;
};

export type TokenGroupPricingOverviewAccount = {
  account: {
    id: number;
    username: string | null;
    status: string | null;
  };
  site: {
    id: number;
    name: string;
    url: string;
    platform: string;
    status: string | null;
  };
  groups: string[];
  groupSource: 'upstream' | 'local' | 'default';
  groupError?: string;
  pricing: ReturnType<typeof summarizePricing>;
  tokens: Array<{
    id: number;
    name: string;
    tokenMasked: string;
    group: string;
    modelNames: string[];
    enabled: boolean;
    isDefault: boolean;
    source: string | null;
    valueStatus: string;
    createdAt?: string | null;
  }>;
};

type TokenGroupPricingOverviewToken = TokenGroupPricingOverviewAccount['tokens'][number];

export type TokenGroupPricingOverviewGroupRow = {
  id: string;
  site: TokenGroupPricingOverviewAccount['site'];
  account: TokenGroupPricingOverviewAccount['account'] | null;
  group: string;
  groupName?: string | null;
  description?: string | null;
  ratio: number | null;
  groupSource: TokenGroupPricingOverviewAccount['groupSource'];
  groupError?: string;
  pricingAvailable: boolean;
  modelCount: number;
  modelNames: string[];
  refreshedAt?: string | null;
  tokens: TokenGroupPricingOverviewToken[];
};

export type TokenGroupPricingGroupsOptions = {
  model?: string;
  sortBy?: 'site' | 'group' | 'ratio' | 'modelCount';
  sortOrder?: 'asc' | 'desc';
};

const GROUP_FETCH_TIMEOUT_MS = 8_000;

function isSiteDisabled(status?: string | null): boolean {
  return (status || 'active') === 'disabled';
}

function normalizeGroup(value: unknown): string {
  const trimmed = String(value || '').trim();
  return trimmed;
}

function normalizeTokenGroup(value: unknown): string {
  const explicit = String(value || '').trim();
  if (explicit) return explicit;
  return '';
}

function uniqueGroups(groups: unknown[]): string[] {
  const normalized = groups.map(normalizeGroup).filter(Boolean);
  return Array.from(new Set(normalized)).sort((a, b) => a.localeCompare(b));
}

function filterGroupsForPlatform(groups: string[], platform?: string | null): string[] {
  if (String(platform || '').toLowerCase() !== 'sub2api') return groups;
  return groups.filter((group) => group !== 'default');
}

async function withTimeout<T>(fn: () => Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      fn(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchAccountGroups(row: AccountWithSite, refresh: boolean): Promise<{
  groups: string[];
  details: GroupDetail[];
  source: 'upstream' | 'local' | 'default';
  error?: string;
}> {
  const localGroups = uniqueGroups(row.localTokenGroups || []);
  const localDetails = localGroups.map((group) => ({ group }));
  const fallbackGroups = localGroups;
  const fallbackDetails = localDetails;

  if (!refresh) {
    return {
      groups: fallbackGroups,
      details: fallbackDetails,
      source: localGroups.length > 0 ? 'local' : 'default',
    };
  }

  if (isSiteDisabled(row.sites.status)) {
    return { groups: fallbackGroups, details: fallbackDetails, source: localGroups.length > 0 ? 'local' : 'default', error: '站点已禁用' };
  }
  let activeRow = row;
  if ((row.accounts.status || 'active') !== 'active' || !row.accounts.accessToken?.trim()) {
    const relogin = await autoReloginAccount(row, { force: true, timeoutMs: GROUP_FETCH_TIMEOUT_MS });
    if (relogin.status === 'success' || relogin.status === 'not-needed') {
      activeRow = { ...relogin.row, localTokenGroups: row.localTokenGroups };
    } else {
      return { groups: fallbackGroups, details: fallbackDetails, source: localGroups.length > 0 ? 'local' : 'default', error: relogin.message };
    }
  }
  if (!activeRow.accounts.accessToken?.trim()) {
    return { groups: fallbackGroups, details: fallbackDetails, source: localGroups.length > 0 ? 'local' : 'default', error: '账号缺少访问令牌' };
  }

  const adapter = getAdapter(activeRow.sites.platform);
  if (!adapter) {
    return { groups: fallbackGroups, details: fallbackDetails, source: localGroups.length > 0 ? 'local' : 'default', error: `不支持的平台: ${row.sites.platform}` };
  }

  try {
    const requestGroups = (requestRow: AccountWithSite) => withTimeout(
      () => withAccountProxyOverride(accountProxyUrl,
        () => adapter.getUserGroupDetails(requestRow.sites.url, requestRow.accounts.accessToken!, platformUserId)),
      GROUP_FETCH_TIMEOUT_MS,
      `group fetch timeout (${Math.round(GROUP_FETCH_TIMEOUT_MS / 1000)}s)`,
    );
    let platformUserId = resolvePlatformUserId(activeRow.accounts.extraConfig, activeRow.accounts.username);
    let accountProxyUrl = getProxyUrlFromExtraConfig(activeRow.accounts.extraConfig);
    let upstreamDetails;
    try {
      upstreamDetails = await requestGroups(activeRow);
    } catch (error) {
      if (!isUpstreamAuthenticationError(error)) throw error;
      const relogin = await autoReloginAccount(activeRow, { force: true, timeoutMs: GROUP_FETCH_TIMEOUT_MS });
      if (relogin.status !== 'success' && relogin.status !== 'not-needed') throw new Error(relogin.message);
      activeRow = { ...relogin.row, localTokenGroups: row.localTokenGroups };
      platformUserId = resolvePlatformUserId(activeRow.accounts.extraConfig, activeRow.accounts.username);
      accountProxyUrl = getProxyUrlFromExtraConfig(activeRow.accounts.extraConfig);
      upstreamDetails = await requestGroups(activeRow);
    }
    const details = normalizeGroupDetails(upstreamDetails);
    const groups = uniqueGroups(details.map((item) => item.group));
    return {
      groups,
      details,
      source: 'upstream',
    };
  } catch (error: any) {
    return {
      groups: fallbackGroups,
      details: fallbackDetails,
      source: localGroups.length > 0 ? 'local' : 'default',
      error: error?.message || '拉取分组失败',
    };
  }
}

function normalizeGroupDetails(details: GroupDetail[]): GroupDetail[] {
  const byGroup = new Map<string, GroupDetail>();
  for (const item of details) {
    const group = normalizeGroup(item?.group);
    if (!group) continue;
    const ratio = Number(item?.ratio);
    const existing = byGroup.get(group) || { group };
    byGroup.set(group, {
      group,
      groupKey: typeof item?.groupKey === 'string' && item.groupKey.trim() ? item.groupKey.trim() : existing.groupKey,
      ratio: item?.ratio != null && Number.isFinite(ratio) && ratio >= 0
        ? Math.round(ratio * 1_000_000) / 1_000_000
        : existing.ratio,
      name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : existing.name,
      description: typeof item?.description === 'string' && item.description.trim() ? item.description.trim() : existing.description,
    });
  }
  return Array.from(byGroup.values()).sort((a, b) => a.group.localeCompare(b.group));
}

function buildRatioOverride(details: GroupDetail[]): Record<string, number> {
  const ratio: Record<string, number> = {};
  for (const item of details) {
    const value = Number(item.ratio);
    if (item.ratio != null && Number.isFinite(value) && value >= 0) {
      ratio[normalizeGroup(item.group)] = value;
      if (item.groupKey) ratio[normalizeGroup(item.groupKey)] = value;
      if (item.name) ratio[normalizeGroup(item.name)] = value;
    }
  }
  return ratio;
}

function parsePublicGroupsPayload(payload: any): { groups: string[]; ratio: Record<string, number> } {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const groups: string[] = [];
  const ratio: Record<string, number> = {};
  for (const [rawGroup, rawValue] of Object.entries(data)) {
    const group = normalizeGroup(rawGroup);
    groups.push(group);
    const value = rawValue && typeof rawValue === 'object'
      ? Number((rawValue as { ratio?: unknown }).ratio)
      : Number(rawValue);
    if (Number.isFinite(value) && value > 0) {
      ratio[group] = value;
    }
  }
  return { groups: uniqueGroups(groups), ratio };
}

async function fetchPublicSiteGroups(site: SiteRow): Promise<{
  groups: string[];
  ratio: Record<string, number>;
  source: 'upstream' | 'default';
  error?: string;
}> {
  if (isSiteDisabled(site.status)) {
    return { groups: [], ratio: {}, source: 'default', error: '站点已禁用' };
  }

  try {
    const endpoint = `${site.url.replace(/\/+$/, '')}/api/user/groups`;
    const response = await withTimeout(
      async () => fetch(endpoint, withSiteRecordProxyRequestInit(site, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })),
      GROUP_FETCH_TIMEOUT_MS,
      `group fetch timeout (${Math.round(GROUP_FETCH_TIMEOUT_MS / 1000)}s)`,
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const parsed = parsePublicGroupsPayload(await response.json());
    return {
      groups: parsed.groups,
      ratio: parsed.ratio,
      source: parsed.groups.length > 0 ? 'upstream' : 'default',
    };
  } catch (error: any) {
    return {
      groups: [],
      ratio: {},
      source: 'default',
      error: error?.message || '拉取分组失败',
    };
  }
}

function summarizePricing(
  catalog: ModelPricingCatalog | null,
  groups: string[],
  ratioOverride: Record<string, number> = {},
  groupAliases: Record<string, string[]> = {},
) {
  const ratio = { ...(catalog?.groupRatio || {}), ...ratioOverride };
  const groupRatio = groups.reduce<Record<string, number | null>>((acc, group) => {
    const candidates = [group, ...(groupAliases[group] || [])].map(normalizeGroup);
    const value: number | undefined = candidates
      .map((candidate) => ratio[candidate])
      .find((candidateRatio): candidateRatio is number => Number.isFinite(candidateRatio) && candidateRatio >= 0);
    acc[group] = value ?? null;
    return acc;
  }, {});
  return {
    available: Object.values(groupRatio).some((value) => value !== null),
    modelCount: catalog?.models.length || 0,
    groupRatio,
    allGroupRatio: ratio,
  };
}

function latestTokenFirst(a: TokenGroupPricingOverviewToken, b: TokenGroupPricingOverviewToken): number {
  const aTime = Date.parse(a.createdAt || '') || 0;
  const bTime = Date.parse(b.createdAt || '') || 0;
  return bTime - aTime || b.id - a.id;
}

function newestTokenForGroup(tokens: TokenGroupPricingOverviewToken[], group: string): TokenGroupPricingOverviewToken[] {
  const matched = tokens.filter((token) => token.group === group).sort(latestTokenFirst);
  return matched[0] ? [matched[0]] : [];
}

function normalizeGroupLookupKey(value: unknown): string {
  return String(value || '').trim().replace(/\s+/g, '').toLowerCase();
}

function tokenMatchesGroup(token: TokenGroupPricingOverviewToken, group: string): boolean {
  if (token.group === group || token.name === group) return true;
  const groupLookup = normalizeGroupLookupKey(group);
  if (!groupLookup) return false;
  return normalizeGroupLookupKey(token.group) === groupLookup
    || normalizeGroupLookupKey(token.name) === groupLookup;
}

function newestTokenForGroupLoose(tokens: TokenGroupPricingOverviewToken[], group: string): TokenGroupPricingOverviewToken[] {
  const exact = newestTokenForGroup(tokens, group);
  if (exact.length > 0) return exact;
  const matched = tokens.filter((token) => tokenMatchesGroup(token, group)).sort(latestTokenFirst);
  return matched[0] ? [matched[0]] : [];
}

function createGroupRowsFromAccount(item: TokenGroupPricingOverviewAccount): TokenGroupPricingOverviewGroupRow[] {
  return item.groups.map((group) => ({
    id: `${item.site.id}:${item.account.id}:${group}`,
    site: item.site,
    account: item.account,
    group,
    ratio: item.pricing.groupRatio[group] ?? null,
    groupSource: item.groupSource,
    groupError: item.groupError,
    pricingAvailable: item.pricing.groupRatio[group] !== null,
    modelCount: item.pricing.modelCount,
    modelNames: [],
    tokens: newestTokenForGroupLoose(item.tokens, group),
  }));
}

function createGroupRowsFromSite(input: {
  site: SiteRow;
  groupResult: Awaited<ReturnType<typeof fetchPublicSiteGroups>>;
  catalog: ModelPricingCatalog | null;
}): TokenGroupPricingOverviewGroupRow[] {
  const site = {
    id: input.site.id,
    name: input.site.name,
    url: input.site.url,
    platform: input.site.platform,
    status: input.site.status,
  };
  const groups = uniqueGroups(input.groupResult.groups);
  const pricing = summarizePricing(input.catalog, groups, input.groupResult.ratio);
  return groups.map((group) => ({
    id: `${input.site.id}:site:${group}`,
    site,
    account: null,
    group,
    ratio: pricing.groupRatio[group] ?? null,
    groupSource: input.groupResult.source,
    groupError: input.groupResult.error,
    pricingAvailable: pricing.groupRatio[group] !== null,
    modelCount: pricing.modelCount,
    modelNames: [],
    tokens: [],
  }));
}

function buildGroupAliases(details: GroupDetail[]): Record<string, string[]> {
  const aliases: Record<string, string[]> = {};
  for (const detail of details) {
    const group = normalizeGroup(detail.group);
    const candidates = [detail.groupKey, detail.name]
      .map((value) => (typeof value === 'string' ? normalizeGroup(value) : ''))
      .filter((value) => value && value !== group);
    if (candidates.length > 0) aliases[group] = Array.from(new Set(candidates));
  }
  return aliases;
}

function buildGroupAliasRows(
  rows: TokenGroupPricingOverviewGroupRow[],
  details: GroupDetail[],
  catalog: ModelPricingCatalog | null,
  localTokenGroups: string[] = [],
): TokenGroupPricingOverviewGroupRow[] {
  const detailByGroup = new Map(details.map((item) => [normalizeGroup(item.group), item]));
  const aliasRows: TokenGroupPricingOverviewGroupRow[] = [];
  const rowByRatio = new Map<number, TokenGroupPricingOverviewGroupRow[]>();
  for (const row of rows) {
    const ratio = Number(row.ratio);
    if (!Number.isFinite(ratio) || ratio < 0) continue;
    const list = rowByRatio.get(ratio) || [];
    list.push(row);
    rowByRatio.set(ratio, list);
  }
  for (const row of rows) {
    const detail = detailByGroup.get(row.group);
    const aliases = [
      detail?.groupKey,
      detail?.name,
    ]
      .map((value) => normalizeGroup(value))
      .filter((value) => value && value !== row.group);
    for (const alias of Array.from(new Set(aliases))) {
      aliasRows.push({
        ...row,
        id: `${row.site.id}:${row.account?.id || 'site'}:${alias}`,
        group: alias,
        groupName: row.groupName || row.group,
        description: row.description || `Alias for ${row.group}`,
        tokens: [],
      });
    }
  }
  for (const group of uniqueGroups(localTokenGroups)) {
    if (rows.some((row) => row.group === group) || aliasRows.some((row) => row.group === group)) continue;
    const ratio = Number(catalog?.groupRatio?.[group]);
    if (!Number.isFinite(ratio) || ratio < 0) continue;
    const targets = rowByRatio.get(ratio) || [];
    if (targets.length !== 1) continue;
    const row = targets[0];
    aliasRows.push({
      ...row,
      id: `${row.site.id}:${row.account?.id || 'site'}:${group}`,
      group,
      groupName: row.groupName || row.group,
      description: row.description || `Alias for ${row.group}`,
      tokens: [],
    });
  }
  return aliasRows;
}

function normalizeStoredSource(value?: string | null): TokenGroupPricingOverviewAccount['groupSource'] {
  return value === 'local' || value === 'default' ? value : 'upstream';
}

function isStoredGroupAlias(row: { group?: string | null; groupName?: string | null }): boolean {
  const group = normalizeGroup(row.group);
  const groupName = normalizeGroup(row.groupName);
  return !!group && !!groupName && group !== groupName;
}

function isStoredPricingAvailable(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function buildStoredRowId(row: {
  siteId: number;
  accountId?: number | null;
  sourceKey: string;
  group: string;
}): string {
  if (row.accountId && row.sourceKey === `account:${row.accountId}`) {
    return `${row.siteId}:${row.accountId}:${row.group}`;
  }
  return `${row.siteId}:${row.sourceKey}:${row.group}`;
}

function attachTokensToGroupRow(
  row: TokenGroupPricingOverviewGroupRow,
  tokensByAccountId: Map<number, TokenGroupPricingOverviewToken[]>,
): TokenGroupPricingOverviewGroupRow {
  if (!row.account) return row;
  const tokens = newestTokenForGroupLoose(tokensByAccountId.get(row.account.id) || [], row.group);
  return { ...row, tokens };
}

function withCatalogGroupModels(
  row: TokenGroupPricingOverviewGroupRow,
  catalog: ModelPricingCatalog | null,
): TokenGroupPricingOverviewGroupRow {
  const tokenModelNames = Array.from(new Set(
    row.tokens.flatMap((token) => token.modelNames || []),
  )).sort((a, b) => a.localeCompare(b));
  const modelNameSets = [
    listCatalogModelsForGroup(catalog, row.group),
    row.groupName ? listCatalogModelsForGroup(catalog, row.groupName) : [],
  ];
  const matchedModelNames = Array.from(new Set(modelNameSets.flat())).sort((a, b) => a.localeCompare(b));
  const modelNames = row.tokens.length > 0 ? tokenModelNames : matchedModelNames;
  return {
    ...row,
    modelNames,
    modelCount: modelNames.length,
    pricingAvailable: row.pricingAvailable,
  };
}

async function loadTokenModelNamesByTokenId(): Promise<Map<number, string[]>> {
  const rows = await db.select({
    tokenId: schema.tokenModelAvailability.tokenId,
    modelName: schema.tokenModelAvailability.modelName,
  })
    .from(schema.tokenModelAvailability)
    .where(eq(schema.tokenModelAvailability.available, true))
    .all();

  const modelsByTokenId = new Map<number, Set<string>>();
  for (const row of rows) {
    const modelName = String(row.modelName || '').trim();
    if (!modelName) continue;
    if (!modelsByTokenId.has(row.tokenId)) modelsByTokenId.set(row.tokenId, new Set());
    modelsByTokenId.get(row.tokenId)!.add(modelName);
  }
  return new Map(Array.from(modelsByTokenId.entries()).map(([tokenId, value]) => [
    tokenId,
    Array.from(value).sort((a, b) => a.localeCompare(b)),
  ]));
}

async function applyCatalogModelNamesToStoredRows(
  rows: TokenGroupPricingOverviewGroupRow[],
): Promise<TokenGroupPricingOverviewGroupRow[]> {
  const siteRows = await db.select().from(schema.sites).all();
  const accountRows = await db.select()
    .from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .all();
  const accountContext = new Map<number, { account: AccountRow; site: SiteRow }>();
  const siteContext = new Map<number, SiteRow>();
  for (const site of siteRows) {
    siteContext.set(site.id, site);
  }
  for (const row of accountRows) {
    accountContext.set(row.accounts.id, { account: row.accounts, site: row.sites });
    siteContext.set(row.sites.id, row.sites);
  }

  const catalogByKey = new Map<string, ModelPricingCatalog | null>();
  const output: TokenGroupPricingOverviewGroupRow[] = [];
  for (const row of rows) {
    const accountRow = row.account ? accountContext.get(row.account.id) : null;
    const site = accountRow?.site || siteContext.get(row.site.id);
    if (!site) {
      output.push(row);
      continue;
    }

    const catalogKey = accountRow ? `account:${accountRow.account.id}` : `site:${site.id}`;
    let catalog = catalogByKey.get(catalogKey);
    if (catalog === undefined) {
      try {
        catalog = await fetchModelPricingCatalog({
          site: {
            id: site.id,
            url: site.url,
            platform: site.platform,
            apiKey: site.apiKey,
          },
          account: {
            id: accountRow?.account.id || 0,
            accessToken: accountRow?.account.accessToken,
            apiToken: accountRow?.account.apiToken,
          },
          modelName: '',
        });
      } catch {
        catalog = null;
      }
      catalogByKey.set(catalogKey, catalog);
    }
    output.push(withCatalogGroupModels(row, catalog));
  }
  return output;
}

function filterAndSortGroupRows(
  rows: TokenGroupPricingOverviewGroupRow[],
  options: TokenGroupPricingGroupsOptions = {},
): TokenGroupPricingOverviewGroupRow[] {
  const modelFilter = String(options.model || '').trim().toLowerCase();
  const filtered = modelFilter
    ? rows.filter((row) => row.modelNames.some((model) => model.toLowerCase().includes(modelFilter)))
    : rows;
  const sortBy = options.sortBy || 'site';
  const direction = options.sortOrder === 'desc' ? -1 : 1;
  const numericValue = (value: unknown, fallback = 0) => {
    const normalized = typeof value === 'number'
      ? value
      : Number(String(value ?? '').trim().replace(/x$/i, ''));
    return Number.isFinite(normalized) ? normalized : fallback;
  };
  return [...filtered].sort((a, b) => {
    let result = 0;
    if (sortBy === 'ratio') {
      const aRatio = numericValue(a.ratio, Number.NaN);
      const bRatio = numericValue(b.ratio, Number.NaN);
      const aKnown = Number.isFinite(aRatio);
      const bKnown = Number.isFinite(bRatio);
      if (!aKnown && !bKnown) result = 0;
      else if (!aKnown) return 1;
      else if (!bKnown) return -1;
      else result = aRatio - bRatio;
    } else if (sortBy === 'modelCount') result = numericValue(a.modelCount) - numericValue(b.modelCount);
    else if (sortBy === 'group') result = a.group.localeCompare(b.group);
    else {
      result = a.site.name.localeCompare(b.site.name)
        || (a.account?.username || '').localeCompare(b.account?.username || '')
        || a.group.localeCompare(b.group);
    }
    return result * direction || a.site.name.localeCompare(b.site.name) || a.group.localeCompare(b.group);
  });
}

async function upsertStoredGroupRow(input: {
  row: TokenGroupPricingOverviewGroupRow;
  sourceKey: string;
}) {
  const now = new Date().toISOString();
  const existing = await db.select({
    id: schema.tokenGroupPricing.id,
    ratio: schema.tokenGroupPricing.ratio,
    pricingAvailable: schema.tokenGroupPricing.pricingAvailable,
  })
    .from(schema.tokenGroupPricing)
    .where(and(
      eq(schema.tokenGroupPricing.siteId, input.row.site.id),
      eq(schema.tokenGroupPricing.sourceKey, input.sourceKey),
      eq(schema.tokenGroupPricing.group, input.row.group),
    ))
    .get();
  const incomingRatio = Number(input.row.ratio);
  const hasIncomingRatio = input.row.pricingAvailable && Number.isFinite(incomingRatio) && incomingRatio >= 0;
  const existingRatio = Number(existing?.ratio);
  const canPreserveExistingRatio = existing
    && isStoredPricingAvailable(existing.pricingAvailable)
    && Number.isFinite(existingRatio)
    && existingRatio >= 0;
  const values = {
    siteId: input.row.site.id,
    accountId: input.row.account?.id ?? null,
    sourceKey: input.sourceKey,
    group: input.row.group,
    groupName: input.row.groupName || null,
    description: input.row.description || null,
    ratio: hasIncomingRatio ? incomingRatio : (canPreserveExistingRatio ? existingRatio : 0),
    source: input.row.groupSource,
    modelCount: input.row.modelCount,
    pricingAvailable: hasIncomingRatio || canPreserveExistingRatio,
    lastError: input.row.groupError || null,
    refreshedAt: now,
    updatedAt: now,
  };
  if (existing?.id) {
    await db.update(schema.tokenGroupPricing)
      .set(values)
      .where(eq(schema.tokenGroupPricing.id, existing.id))
      .run();
    return;
  }
  await db.insert(schema.tokenGroupPricing)
    .values({
      ...values,
      createdAt: now,
    })
    .run();
}

async function deleteStoredRowsMissingFromUpstream(input: {
  siteId: number;
  accountId: number | null;
  sourceKey: string;
  groups: string[];
}) {
  const upstreamGroups = new Set(input.groups.map(normalizeGroup).filter(Boolean));
  const existingRows = await db.select({
    id: schema.tokenGroupPricing.id,
    group: schema.tokenGroupPricing.group,
  })
    .from(schema.tokenGroupPricing)
    .where(and(
      eq(schema.tokenGroupPricing.siteId, input.siteId),
      eq(schema.tokenGroupPricing.sourceKey, input.sourceKey),
      input.accountId === null
        ? isNull(schema.tokenGroupPricing.accountId)
        : eq(schema.tokenGroupPricing.accountId, input.accountId),
    ))
    .all();

  for (const row of existingRows) {
    if (upstreamGroups.has(normalizeGroup(row.group))) continue;
    await db.delete(schema.tokenGroupPricing)
      .where(eq(schema.tokenGroupPricing.id, row.id))
      .run();
  }
}

async function loadStoredGroupRows(
  tokensByAccountId: Map<number, TokenGroupPricingOverviewToken[]>,
): Promise<TokenGroupPricingOverviewGroupRow[]> {
  const rows = await db.select()
    .from(schema.tokenGroupPricing)
    .innerJoin(schema.sites, eq(schema.tokenGroupPricing.siteId, schema.sites.id))
    .leftJoin(schema.accounts, eq(schema.tokenGroupPricing.accountId, schema.accounts.id))
    .all();

  return rows
    .map((row) => {
    const stored = row.token_group_pricing;
    const account = row.accounts
      ? {
        id: row.accounts.id,
        username: row.accounts.username,
        status: row.accounts.status,
      }
      : null;
    const groupRow: TokenGroupPricingOverviewGroupRow = {
      id: buildStoredRowId({
        siteId: stored.siteId,
        accountId: stored.accountId,
        sourceKey: stored.sourceKey,
        group: stored.group,
      }),
      site: {
        id: row.sites.id,
        name: row.sites.name,
        url: row.sites.url,
        platform: row.sites.platform,
        status: row.sites.status,
      },
      account,
      group: stored.group,
      groupName: stored.groupName,
      description: stored.description,
      ratio: isStoredPricingAvailable(stored.pricingAvailable) && Number(stored.ratio) >= 0 ? Number(stored.ratio) : null,
      groupSource: normalizeStoredSource(stored.source),
      groupError: stored.lastError || undefined,
      pricingAvailable: isStoredPricingAvailable(stored.pricingAvailable),
      modelCount: stored.modelCount || 0,
      modelNames: [],
      refreshedAt: stored.refreshedAt,
      tokens: [],
    };
    return attachTokensToGroupRow(groupRow, tokensByAccountId);
  })
    .filter((row) => !(row.site.platform === 'sub2api' && row.group === 'default'))
    .filter((row) => !isStoredGroupAlias(row));
}

function mergeGroupRows(
  liveRows: TokenGroupPricingOverviewGroupRow[],
  storedRows: TokenGroupPricingOverviewGroupRow[],
): TokenGroupPricingOverviewGroupRow[] {
  const merged = new Map<string, TokenGroupPricingOverviewGroupRow>();
  for (const row of storedRows) merged.set(row.id, row);
  for (const row of liveRows) merged.set(row.id, row);
  return Array.from(merged.values()).sort((a, b) => (
    a.site.name.localeCompare(b.site.name)
    || (a.account?.username || '').localeCompare(b.account?.username || '')
    || a.group.localeCompare(b.group)
  ));
}

function removeUnauthenticatedRowsForLoggedInSites(
  rows: TokenGroupPricingOverviewGroupRow[],
): TokenGroupPricingOverviewGroupRow[] {
  const siteIdsWithAccounts = new Set(rows.filter((row) => row.account).map((row) => row.site.id));
  if (siteIdsWithAccounts.size === 0) return rows;
  return rows.filter((row) => row.account || !siteIdsWithAccounts.has(row.site.id));
}

function buildGroupRowsSummary(rows: TokenGroupPricingOverviewGroupRow[], tokenCount: number) {
  return {
    siteCount: new Set(rows.map((item) => item.site.id)).size,
    accountCount: new Set(rows.map((item) => item.account?.id).filter((id): id is number => typeof id === 'number')).size,
    tokenCount,
    groupCount: new Set(rows.map((item) => `${item.site.id}:${item.account?.id || 'site'}:${item.group}`)).size,
    pricingAvailableCount: rows.filter((item) => item.pricingAvailable).length,
    groupErrorCount: rows.filter((item) => item.groupError).length,
  };
}

async function loadTokenGroupsContext() {
  const tokenModelNamesByTokenId = await loadTokenModelNamesByTokenId();
  const tokenRows = await db.select()
    .from(schema.accountTokens)
    .innerJoin(schema.accounts, eq(schema.accountTokens.accountId, schema.accounts.id))
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .all();

  const tokensByAccountId = new Map<number, TokenGroupPricingOverviewToken[]>();
  for (const row of tokenRows) {
    const list = tokensByAccountId.get(row.accounts.id) || [];
    list.push({
      id: row.account_tokens.id,
      name: row.account_tokens.name,
      tokenMasked: maskToken(row.account_tokens.token, row.sites.platform),
      group: normalizeTokenGroup(row.account_tokens.tokenGroup),
      modelNames: tokenModelNamesByTokenId.get(row.account_tokens.id) || [],
      enabled: row.account_tokens.enabled === true,
      isDefault: row.account_tokens.isDefault === true,
      source: row.account_tokens.source,
      valueStatus: resolveAccountTokenValueStatus(row.account_tokens),
      createdAt: row.account_tokens.createdAt,
    });
    tokensByAccountId.set(row.accounts.id, list);
  }

  return { tokenRows, tokensByAccountId };
}

async function syncAccountTokensFromLoginRows(rows: Array<{ accounts: AccountRow; sites: SiteRow }>) {
  const summary = {
    total: rows.length,
    synced: 0,
    skipped: 0,
    failed: 0,
    created: 0,
    updated: 0,
    maskedPending: 0,
  };

  for (const row of rows) {
    const accessToken = row.accounts.accessToken?.trim();
    if (isSiteDisabled(row.sites.status) || !accessToken) {
      summary.skipped += 1;
      continue;
    }

    const adapter = getAdapter(row.sites.platform);
    if (!adapter) {
      summary.failed += 1;
      continue;
    }

    try {
      const platformUserId = resolvePlatformUserId(row.accounts.extraConfig, row.accounts.username);
      const accountProxyUrl = getProxyUrlFromExtraConfig(row.accounts.extraConfig);
      let tokens = await withTimeout(
        () => withAccountProxyOverride(accountProxyUrl,
          () => adapter.getApiTokens(row.sites.url, accessToken, platformUserId)),
        ACCOUNT_TOKEN_SYNC_TIMEOUT_MS,
        `token sync timeout (${formatAccountTokenSyncTimeout()})`,
      );

      if (tokens.length === 0) {
        summary.skipped += 1;
        continue;
      }

      const convergence = await convergeAccountMutation({
        accountId: row.accounts.id,
        upstreamTokens: tokens,
        continueOnError: true,
      });
      const tokenSync = convergence.tokenSync;
      if (!tokenSync) {
        summary.failed += 1;
        continue;
      }

      summary.synced += 1;
      summary.created += tokenSync.created || 0;
      summary.updated += tokenSync.updated || 0;
      summary.maskedPending += tokenSync.maskedPending || 0;
    } catch {
      summary.failed += 1;
    }
  }

  return summary;
}

export async function syncTokenGroupPricingCache() {
  const rows = await db.select()
    .from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .all();
  const tokenSync = await syncAccountTokensFromLoginRows(rows);
  const overview = await buildTokenGroupPricingOverview({ refresh: true });
  return {
    success: true,
    generatedAt: overview.generatedAt,
    summary: overview.summary,
    tokenSync,
  };
}

export async function refreshTokenGroupPricingForAccount(accountId: number) {
  const row = await db.select()
    .from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .where(eq(schema.accounts.id, accountId))
    .get();
  if (!row) return null;

  const { tokensByAccountId } = await loadTokenGroupsContext();
  const accountTokens = tokensByAccountId.get(accountId) || [];
  const localTokenGroups = accountTokens.map((token) => token.group);
  const groupResult = await fetchAccountGroups({
    ...row,
    localTokenGroups,
  }, true);
  const upstreamGroups = filterGroupsForPlatform(uniqueGroups(groupResult.groups), row.sites.platform);
  const groups = filterGroupsForPlatform(
    upstreamGroups.length > 0
      ? upstreamGroups
      : uniqueGroups([...groupResult.groups, ...localTokenGroups]),
    row.sites.platform,
  );

  if (groups.length === 0) {
    return {
      accountId,
      refreshed: false,
      reason: groupResult.error || 'no groups',
      pricingAvailableCount: 0,
    };
  }

  let catalog: ModelPricingCatalog | null = null;
  try {
    catalog = await refreshModelPricingCatalog({
      site: {
        id: row.sites.id,
        url: row.sites.url,
        platform: row.sites.platform,
        apiKey: row.sites.apiKey,
      },
      account: {
        id: row.accounts.id,
        accessToken: row.accounts.accessToken,
        apiToken: row.accounts.apiToken,
      },
      modelName: '',
    });
  } catch {
    catalog = null;
  }

  const groupDetailsByGroup = new Map(groupResult.details.map((item) => [normalizeGroup(item.group), item]));
  const accountOverview: TokenGroupPricingOverviewAccount = {
    account: {
      id: row.accounts.id,
      username: row.accounts.username,
      status: row.accounts.status,
    },
    site: {
      id: row.sites.id,
      name: row.sites.name,
      url: row.sites.url,
      platform: row.sites.platform,
      status: row.sites.status,
    },
    groups,
    groupSource: groupResult.source,
    groupError: groupResult.error,
    pricing: summarizePricing(
      catalog || null,
      groups,
      buildRatioOverride(groupResult.details),
      buildGroupAliases(groupResult.details),
    ),
    tokens: accountTokens.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)),
  };

  const accountGroupRows = createGroupRowsFromAccount(accountOverview).map((item) => {
    const detail = groupDetailsByGroup.get(item.group);
    return withCatalogGroupModels({
      ...item,
      groupName: detail?.name,
      description: detail?.description,
    }, catalog || null);
  });
  const aliasGroupRows = buildGroupAliasRows(
    accountGroupRows,
    groupResult.details,
    catalog || null,
    localTokenGroups,
  );

  if (upstreamGroups.length > 0) {
    await deleteStoredRowsMissingFromUpstream({
      siteId: row.sites.id,
      accountId,
      sourceKey: `account:${accountId}`,
      groups: [...upstreamGroups, ...aliasGroupRows.map((item) => item.group)],
    });
  }
  await Promise.all([...accountGroupRows, ...aliasGroupRows].map((item) => upsertStoredGroupRow({
    row: item,
    sourceKey: `account:${accountId}`,
  })));

  return {
    accountId,
    refreshed: true,
    pricingAvailableCount: [...accountGroupRows, ...aliasGroupRows].filter((item) => item.pricingAvailable).length,
  };
}

export async function listTokenGroupPricingGroups(options: TokenGroupPricingGroupsOptions = {}) {
  const { tokenRows, tokensByAccountId } = await loadTokenGroupsContext();
  const storedRows = await applyCatalogModelNamesToStoredRows(await loadStoredGroupRows(tokensByAccountId));
  const groupRows = filterAndSortGroupRows(removeUnauthenticatedRowsForLoggedInSites(storedRows), options);
  return {
    generatedAt: new Date().toISOString(),
    refreshed: false,
    summary: buildGroupRowsSummary(groupRows, tokenRows.length),
    groupRows,
  };
}

export async function buildTokenGroupPricingOverview(options: TokenGroupPricingOverviewOptions = {}) {
  const refresh = options.refresh === true;
  const siteRows = await db.select().from(schema.sites).all();
  const rows = await db.select()
    .from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .all();

  const { tokenRows, tokensByAccountId } = await loadTokenGroupsContext();

  const catalogByAccountId = new Map<number, ModelPricingCatalog | null>();
  const publicCatalogBySiteId = new Map<number, ModelPricingCatalog | null>();
  const accounts: TokenGroupPricingOverviewAccount[] = [];
  const groupRows: TokenGroupPricingOverviewGroupRow[] = [];
  const siteIdsWithAccounts = new Set<number>();
  for (const row of rows) {
    siteIdsWithAccounts.add(row.sites.id);
    const accountTokens = tokensByAccountId.get(row.accounts.id) || [];
    const groupResult = await fetchAccountGroups({
      ...row,
      localTokenGroups: accountTokens.map((token) => token.group),
    }, refresh);
    const upstreamGroups = filterGroupsForPlatform(uniqueGroups(groupResult.groups), row.sites.platform);
    const groups = filterGroupsForPlatform(
      refresh && groupResult.source === 'upstream'
        ? upstreamGroups
        : uniqueGroups([...groupResult.groups, ...accountTokens.map((token) => token.group)]),
      row.sites.platform,
    );
    const groupDetailsByGroup = new Map(groupResult.details.map((item) => [normalizeGroup(item.group), item]));

    let catalog = catalogByAccountId.get(row.accounts.id);
    if (catalog === undefined) {
      try {
        const input = {
          site: {
            id: row.sites.id,
            url: row.sites.url,
            platform: row.sites.platform,
            apiKey: row.sites.apiKey,
          },
          account: {
            id: row.accounts.id,
            accessToken: row.accounts.accessToken,
            apiToken: row.accounts.apiToken,
          },
          modelName: '',
        };
        catalog = refresh ? await refreshModelPricingCatalog(input) : await fetchModelPricingCatalog(input);
      } catch {
        catalog = null;
      }
      catalogByAccountId.set(row.accounts.id, catalog);
    }

    const accountOverview = {
      account: {
        id: row.accounts.id,
        username: row.accounts.username,
        status: row.accounts.status,
      },
      site: {
        id: row.sites.id,
        name: row.sites.name,
        url: row.sites.url,
        platform: row.sites.platform,
        status: row.sites.status,
      },
      groups,
      groupSource: groupResult.source,
      groupError: groupResult.error,
      pricing: summarizePricing(
        catalog || null,
        groups,
        buildRatioOverride(groupResult.details),
        buildGroupAliases(groupResult.details),
      ),
      tokens: accountTokens.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)),
    };
    accounts.push(accountOverview);
    const accountGroupRows = createGroupRowsFromAccount(accountOverview).map((item) => {
      const detail = groupDetailsByGroup.get(item.group);
      return withCatalogGroupModels({
        ...item,
        groupName: detail?.name,
        description: detail?.description,
      }, catalog || null);
    });
    groupRows.push(...accountGroupRows);
    if (refresh && groupResult.source === 'upstream') {
      const aliasGroupRows = buildGroupAliasRows(
        accountGroupRows,
        groupResult.details,
        catalog || null,
        accountTokens.map((token) => token.group),
      );
      await deleteStoredRowsMissingFromUpstream({
        siteId: row.sites.id,
        accountId: row.accounts.id,
        sourceKey: `account:${row.accounts.id}`,
        groups: [...upstreamGroups, ...aliasGroupRows.map((item) => item.group)],
      });
      await Promise.all([...accountGroupRows, ...aliasGroupRows].map((item) => upsertStoredGroupRow({
        row: item,
        sourceKey: `account:${row.accounts.id}`,
      })));
    }
  }

  for (const site of siteRows) {
    if (siteIdsWithAccounts.has(site.id)) continue;
    let catalog = publicCatalogBySiteId.get(site.id);
    if (catalog === undefined) {
      try {
        const input = {
          site: {
            id: site.id,
            url: site.url,
            platform: site.platform,
            apiKey: site.apiKey,
          },
          account: {
            id: 0,
            accessToken: null,
            apiToken: null,
          },
          modelName: '',
        };
        catalog = refresh ? await refreshModelPricingCatalog(input) : await fetchModelPricingCatalog(input);
      } catch {
        catalog = null;
      }
      publicCatalogBySiteId.set(site.id, catalog);
    }
    const groupResult = refresh ? await fetchPublicSiteGroups(site) : { groups: [], ratio: {}, source: 'default' as const };
    const siteGroupRows = createGroupRowsFromSite({
      site,
      groupResult,
      catalog: catalog || null,
    }).map((item) => withCatalogGroupModels(item, catalog || null));
    groupRows.push(...siteGroupRows);
    if (refresh && groupResult.source === 'upstream') {
      await deleteStoredRowsMissingFromUpstream({
        siteId: site.id,
        accountId: null,
        sourceKey: 'site',
        groups: groupResult.groups,
      });
      await Promise.all(siteGroupRows.map((item) => upsertStoredGroupRow({
        row: item,
        sourceKey: 'site',
      })));
    }
  }

  const storedGroupRows = await loadStoredGroupRows(tokensByAccountId);
  const mergedGroupRows = removeUnauthenticatedRowsForLoggedInSites(mergeGroupRows(groupRows, storedGroupRows));

  return {
    generatedAt: new Date().toISOString(),
    refreshed: refresh,
    summary: {
      accountCount: accounts.length,
      siteCount: new Set(mergedGroupRows.map((item) => item.site.id)).size,
      tokenCount: tokenRows.length,
      groupCount: new Set(mergedGroupRows.map((item) => `${item.site.id}:${item.group}`)).size,
      pricingAvailableCount: mergedGroupRows.filter((item) => item.pricingAvailable).length,
      groupErrorCount: mergedGroupRows.filter((item) => item.groupError).length,
    },
    accounts,
    groupRows: mergedGroupRows,
  };
}
