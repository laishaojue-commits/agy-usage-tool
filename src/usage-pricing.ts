import { createHash } from 'node:crypto';
import { atomicJson, readBoundedText, readOptionalJson, sanitizeError } from './files.js';
import {
  FEED_MODEL_KEYS,
  resetAndRegisterRemoteModelMetadata,
  sanitizeRemoteModelMetadata,
} from './model-catalog.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_GROUPS,
  PRICING_METADATA,
  isAllowedPricingFeedUrl,
  isInternalNonChatModelId,
  mergePricingEntries,
  resolvePricingFromTable,
  validateRawPrices,
  type ApiPricing,
  type ApiPricingEntry,
  type ApiPricingInterval,
} from './pricing.js';
import { assertSafeJson } from './safe-input.js';
import { bt } from './i18n.js';

export interface PricingSyncMutableState {
  lastRemoteSyncAt: number;
  lastSyncSuccess: boolean;
  lastCheckAt: number;
  lastCheckSuccess: boolean;
  nextAutoSyncAt: number;
  lastSyncError: string | null;
  lastSyncedSourceUrl: string;
  lastSyncedVersion: string;
  lastSyncedUpdatedAt?: string;
  lastSyncedEtag?: string;
  lastSyncedSha256?: string;
}

export function compareDatedFeedVersion(left: string, right: string): number | null {
  const pattern = /^(\d{4}-\d{2}-\d{2})(?:[.-]r?(\d+))?$/i;
  const leftMatch = left.trim().match(pattern);
  const rightMatch = right.trim().match(pattern);
  if (!leftMatch || !rightMatch) return null;
  const dateDiff = leftMatch[1]!.localeCompare(rightMatch[1]!);
  if (dateDiff !== 0) return dateDiff;
  const leftRev = leftMatch[2] ? Number.parseInt(leftMatch[2], 10) : 0;
  const rightRev = rightMatch[2] ? Number.parseInt(rightMatch[2], 10) : 0;
  return leftRev - rightRev;
}

export function compareFeedFreshness(
  incoming: { version?: string | null; updatedAt?: string | null },
  baseline: { version?: string | null; updatedAt?: string | null }
): number | null {
  const verDiff = compareDatedFeedVersion(String(incoming.version ?? ''), String(baseline.version ?? ''));
  if (verDiff === null) return null;
  if (verDiff !== 0) return verDiff;
  const inUpdated = typeof incoming.updatedAt === 'string' ? incoming.updatedAt.trim() : '';
  const baseUpdated = typeof baseline.updatedAt === 'string' ? baseline.updatedAt.trim() : '';
  if (inUpdated && baseUpdated) {
    const inMs = Date.parse(inUpdated);
    const baseMs = Date.parse(baseUpdated);
    if (Number.isFinite(inMs) && Number.isFinite(baseMs) && inMs !== baseMs) {
      return inMs > baseMs ? 1 : -1;
    }
  }
  return 0;
}

export async function loadRawPricingTable(
  remotePricingCachePath: string,
  pricingCachePath: string
): Promise<{
  merged: Record<string, ApiPricingEntry>;
  billingPrices: Record<string, ApiPricingEntry>;
  warnings: string[];
  publicKeys: Set<string>;
}> {
  const warnings: string[] = [];
  const merged: Record<string, ApiPricingEntry> = Object.assign(Object.create(null), DEFAULT_API_PRICES);
  const publicKeys = new Set<string>(FEED_MODEL_KEYS);

  // 1. 尝试合并本地远程缓存（禁止早于内置目录日期的旧远端缓存降级覆盖较新的官方目录）
  resetAndRegisterRemoteModelMetadata({});
  try {
    const rawRemote = await readBoundedText(remotePricingCachePath, 2 * 1024 * 1024);
    const parsedRemote = JSON.parse(rawRemote);
    const remotePrices = parsedRemote && typeof parsedRemote === 'object' && parsedRemote.prices ? parsedRemote.prices : parsedRemote;
    const remoteVer = typeof parsedRemote?.feedVersion === 'string' ? parsedRemote.feedVersion.trim() : '';
    const remoteUpdatedAt = typeof parsedRemote?.feedUpdatedAt === 'string'
      ? parsedRemote.feedUpdatedAt.trim()
      : (typeof parsedRemote?.updatedAt === 'string' ? parsedRemote.updatedAt.trim() : '');
    const cmpToBuiltin = compareFeedFreshness(
      { version: remoteVer, updatedAt: remoteUpdatedAt },
      { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
    );
    const isOlderDatedFeed = cmpToBuiltin !== null && cmpToBuiltin < 0;
    resetAndRegisterRemoteModelMetadata(parsedRemote, {
      onlyNewEntries: isOlderDatedFeed,
      authoritativeSnapshot: !isOlderDatedFeed,
    });
    const remoteMeta = sanitizeRemoteModelMetadata(parsedRemote);
    const remotePriceObj = remotePrices && typeof remotePrices === 'object' && !Array.isArray(remotePrices)
      ? remotePrices as Record<string, unknown>
      : null;
    if (!isOlderDatedFeed && Array.isArray(remoteMeta.feedModels) && remoteMeta.feedModels.length > 0) {
      const remoteFeedSet = new Set(remoteMeta.feedModels);
      for (const builtinPublicKey of FEED_MODEL_KEYS) {
        if (!remoteFeedSet.has(builtinPublicKey) && (!remotePriceObj || !Object.hasOwn(remotePriceObj, builtinPublicKey))) {
          delete merged[builtinPublicKey];
        }
      }
      publicKeys.clear();
      for (const k of remoteMeta.feedModels) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
    if (remotePriceObj) {
      const filteredRemote = isOlderDatedFeed
        ? Object.fromEntries(Object.entries(remotePriceObj).filter(([k]) => !Object.hasOwn(merged, k)))
        : remotePriceObj;
      const remoteAccepted = new Set<string>();
      mergePricingEntries(merged, filteredRemote, bt('pricing.warn.remote_entry_prefix'), warnings, remoteAccepted);
      for (const k of remoteAccepted) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(bt('pricing.warn.remote_cache_unreadable'));
    }
  }

  // 2. 尝试合并用户自定义价格缓存（最高优先级）
  try {
    const rawCustom = await readBoundedText(pricingCachePath, 2 * 1024 * 1024);
    const cached = JSON.parse(rawCustom);
    if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
      const customAccepted = new Set<string>();
      mergePricingEntries(merged, cached, bt('pricing.warn.custom_entry_prefix'), warnings, customAccepted);
      for (const k of customAccepted) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(bt('pricing.warn.custom_unreadable'));
    }
  }

  const billingPrices: Record<string, ApiPricingEntry> = Object.assign(
    Object.create(null),
    DEFAULT_API_PRICES,
    merged
  );

  return { merged, billingPrices, warnings, publicKeys };
}

export function resolvePricingTableFromRaw(
  raw: Record<string, ApiPricingEntry>,
  timestampSeconds = Math.floor(Date.now() / 1000),
  allowedKeys?: Set<string>
): Record<string, ApiPricing> {
  const resolved: Record<string, ApiPricing> = Object.create(null);
  for (const key of Object.keys(raw)) {
    if (allowedKeys && !allowedKeys.has(key)) continue;
    const p = resolvePricingFromTable(raw, key, timestampSeconds);
    if (p) resolved[key] = p;
  }
  return resolved;
}

export async function loadPricingSyncState(
  remotePricingCachePath: string,
  pricingSyncStatePath: string,
  state: PricingSyncMutableState
): Promise<void> {
  if (!state.lastRemoteSyncAt) {
    const data = await readOptionalJson<{
      syncedAt?: string;
      sourceUrl?: string;
      feedVersion?: string;
      feedUpdatedAt?: string;
      updatedAt?: string;
      sha256?: string;
    }>(
      remotePricingCachePath,
      'remote-pricing-cache.json'
    );
    if (data?.syncedAt) {
      state.lastRemoteSyncAt = Date.parse(data.syncedAt) || 0;
      state.lastSyncSuccess = true;
      state.lastSyncedSourceUrl = data.sourceUrl ?? '';
      state.lastSyncedVersion = data.feedVersion ?? '';
      state.lastSyncedUpdatedAt = data.feedUpdatedAt ?? data.updatedAt ?? '';
      state.lastSyncedSha256 = typeof data.sha256 === 'string' ? data.sha256 : '';
    }
  }
  const checkData = await readOptionalJson<{
    lastCheckAt?: number;
    lastCheckSuccess?: boolean;
    lastSyncError?: string | null;
    lastSyncedVersion?: string;
    lastSyncedUpdatedAt?: string;
    lastSyncedSourceUrl?: string;
    lastSyncedEtag?: string;
    lastSyncedSha256?: string;
  }>(
    pricingSyncStatePath,
    'pricing-sync-state.json'
  );
  if (checkData && typeof checkData === 'object') {
    if (typeof checkData.lastCheckAt === 'number' && Number.isFinite(checkData.lastCheckAt)) {
      state.lastCheckAt = checkData.lastCheckAt;
    }
    if (typeof checkData.lastCheckSuccess === 'boolean') {
      state.lastCheckSuccess = checkData.lastCheckSuccess;
    }
    if (typeof checkData.lastSyncError === 'string' || checkData.lastSyncError === null) {
      state.lastSyncError = checkData.lastSyncError;
    }
    if (!state.lastSyncedVersion && typeof checkData.lastSyncedVersion === 'string') {
      state.lastSyncedVersion = checkData.lastSyncedVersion;
    }
    if (!state.lastSyncedUpdatedAt && typeof checkData.lastSyncedUpdatedAt === 'string') {
      state.lastSyncedUpdatedAt = checkData.lastSyncedUpdatedAt;
    }
    if (!state.lastSyncedSourceUrl && typeof checkData.lastSyncedSourceUrl === 'string') {
      state.lastSyncedSourceUrl = checkData.lastSyncedSourceUrl;
    }
    if (typeof checkData.lastSyncedEtag === 'string') {
      state.lastSyncedEtag = checkData.lastSyncedEtag;
    }
    if (!state.lastSyncedSha256 && typeof checkData.lastSyncedSha256 === 'string') {
      state.lastSyncedSha256 = checkData.lastSyncedSha256;
    }
  }
  if (!state.nextAutoSyncAt) {
    const lastAttemptAt = Math.max(state.lastCheckAt, state.lastRemoteSyncAt);
    if (lastAttemptAt > 0) {
      const cooldown = state.lastCheckAt > state.lastRemoteSyncAt && !state.lastCheckSuccess ? 300_000 : 86_400_000;
      state.nextAutoSyncAt = lastAttemptAt + cooldown;
    }
  }
}

export function buildPricingSyncStatus(options: {
  autoSyncEnabled: boolean;
  state: PricingSyncMutableState;
  remotePricingUrl: string;
  modelCount: number;
}) {
  const { autoSyncEnabled, state, remotePricingUrl, modelCount } = options;
  const rawVersion = state.lastSyncedVersion || PRICING_METADATA.version;
  const cmpRawToBuiltin = compareDatedFeedVersion(rawVersion, PRICING_METADATA.version);
  const effectiveVersion = cmpRawToBuiltin !== null && cmpRawToBuiltin < 0
    ? PRICING_METADATA.version
    : rawVersion;
  const effectiveCheckAt = Math.max(state.lastCheckAt, state.lastRemoteSyncAt);
  const usingRemoteCache = Boolean(
    state.lastRemoteSyncAt > 0 &&
    (cmpRawToBuiltin === null || cmpRawToBuiltin >= 0)
  );
  return {
    autoSyncEnabled,
    lastSyncAt: state.lastRemoteSyncAt,
    lastCheckAt: effectiveCheckAt,
    lastSyncSuccess: state.lastSyncSuccess,
    lastCheckSuccess: state.lastCheckAt ? state.lastCheckSuccess : state.lastSyncSuccess,
    lastSyncError: state.lastSyncError,
    feedVersion: effectiveVersion,
    builtinVersion: PRICING_METADATA.version,
    usingRemoteCache,
    sourceUrl: state.lastSyncedSourceUrl || remotePricingUrl,
    modelCount,
  };
}

export async function saveCustomPricingCache(
  pricingCachePath: string,
  table: Record<string, ApiPricing | ApiPricingInterval[]>
): Promise<void> {
  await atomicJson(pricingCachePath, validateRawPrices(table));
}

const MAX_REMOTE_PRICING_BYTES = 2 * 1024 * 1024;
const REMOTE_PRICING_FETCH_TIMEOUT_MS = 12_000;
const MAX_REMOTE_PRICING_REDIRECTS = 2;

export interface ParsedRemotePricingCandidate {
  sourceUrl: string;
  groupIndex: number;
  feedVersion: string;
  feedUpdatedAt: string;
  sha256: string;
  prices: Record<string, ApiPricingEntry>;
  aliases?: Record<string, string>;
  models?: Record<string, { displayName?: string; capacityTokens?: number }>;
  activeModels?: string[];
  feedModels?: string[];
}

export interface ManualPricingSyncResult {
  synced: boolean;
  unchanged?: boolean;
  error?: string;
  count?: number;
  sourceUrl?: string;
  version?: string;
  previousVersion?: string;
  updatedAt?: string;
  addedModels?: string[];
  healedCount?: number;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declaredLen = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new Error(`Remote pricing feed exceeds ${maxBytes} bytes`);
  }
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Remote pricing feed exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Remote pricing feed exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function fetchAllowlistedJson(
  initialUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<{ finalUrl: string; rawText: string }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REMOTE_PRICING_REDIRECTS; hop += 1) {
    if (!isAllowedPricingFeedUrl(currentUrl)) {
      throw new Error('Blocked non-allowlisted pricing feed URL');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Pricing feed request timed out')), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || hop === MAX_REMOTE_PRICING_REDIRECTS) {
          throw new Error(`Unexpected redirect (${response.status})`);
        }
        const resolvedNext = new URL(location, currentUrl).href;
        if (!isAllowedPricingFeedUrl(resolvedNext)) {
          throw new Error('Blocked redirect to non-allowlisted pricing host');
        }
        currentUrl = resolvedNext;
        continue;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const rawText = await readBoundedResponseText(response, MAX_REMOTE_PRICING_BYTES);
      return { finalUrl: currentUrl, rawText };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Too many redirects');
}

export function parseAndValidateRemotePricingFeed(
  rawText: string,
  sourceUrl: string,
  groupIndex: number
): ParsedRemotePricingCandidate {
  const parsed = JSON.parse(rawText);
  assertSafeJson(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid pricing feed JSON root');
  }
  const rec = parsed as Record<string, unknown>;
  const rawPrices = rec.prices && typeof rec.prices === 'object' && !Array.isArray(rec.prices)
    ? rec.prices
    : null;
  if (!rawPrices) {
    throw new Error('Pricing feed missing prices object');
  }
  const validatedPrices = validateRawPrices(rawPrices);
  if (Object.keys(validatedPrices).length === 0) {
    throw new Error('Pricing feed contains zero valid models');
  }
  const rawVersion =
    typeof rec.version === 'string' && rec.version.trim()
      ? rec.version.trim()
      : (typeof rec.feedVersion === 'string' && rec.feedVersion.trim() ? rec.feedVersion.trim() : '');
  if (!rawVersion || rawVersion.length > 64) {
    throw new Error('Pricing feed missing valid version');
  }
  const rawUpdatedAt =
    typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
      ? rec.updatedAt.trim()
      : (typeof rec.feedUpdatedAt === 'string' && rec.feedUpdatedAt.trim() ? rec.feedUpdatedAt.trim() : '');
  const meta = sanitizeRemoteModelMetadata(rec);
  const normalizedCanonical = JSON.stringify({
    version: rawVersion,
    updatedAt: rawUpdatedAt,
    prices: validatedPrices,
    aliases: meta.aliases ?? {},
    models: meta.models ?? {},
    activeModels: meta.activeModels ?? [],
    feedModels: meta.feedModels ?? [],
  });
  const sha256 = createHash('sha256').update(normalizedCanonical).digest('hex');
  return {
    sourceUrl,
    groupIndex,
    feedVersion: rawVersion,
    feedUpdatedAt: rawUpdatedAt,
    sha256,
    prices: validatedPrices,
    ...(meta.aliases ? { aliases: meta.aliases } : {}),
    ...(meta.models ? { models: meta.models } : {}),
    ...(meta.activeModels ? { activeModels: meta.activeModels } : {}),
    ...(meta.feedModels ? { feedModels: meta.feedModels } : {}),
  };
}

function selectFreshestCandidate(
  candidates: readonly ParsedRemotePricingCandidate[]
): ParsedRemotePricingCandidate | null {
  if (candidates.length === 0) return null;
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const next = candidates[i]!;
    const cmp = compareFeedFreshness(
      { version: next.feedVersion, updatedAt: next.feedUpdatedAt },
      { version: best.feedVersion, updatedAt: best.feedUpdatedAt }
    );
    if (cmp !== null && cmp > 0) {
      best = next;
    } else if (cmp === 0 && next.groupIndex < best.groupIndex) {
      best = next;
    }
  }
  return best;
}

export async function fetchAndPersistRemotePricingFeed(options: {
  remotePricingCachePath: string;
  pricingSyncStatePath: string;
  state: PricingSyncMutableState;
  feedGroups?: readonly (readonly string[])[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  existingModelKeys?: ReadonlySet<string>;
}): Promise<ManualPricingSyncResult> {
  const groups = options.feedGroups && options.feedGroups.length > 0
    ? options.feedGroups
    : DEFAULT_PRICING_FEED_GROUPS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REMOTE_PRICING_FETCH_TIMEOUT_MS;
  const nowMs = Date.now();
  const previousVersion = options.state.lastSyncedVersion || PRICING_METADATA.version;
  const errors: string[] = [];

  const groupResults = await Promise.all(
    groups.map(async (urls, groupIndex): Promise<ParsedRemotePricingCandidate | null> => {
      for (const rawUrl of urls) {
        if (!isAllowedPricingFeedUrl(rawUrl)) {
          errors.push('non-allowlisted URL blocked');
          continue;
        }
        try {
          const { finalUrl, rawText } = await fetchAllowlistedJson(rawUrl, fetchImpl, timeoutMs);
          return parseAndValidateRemotePricingFeed(rawText, finalUrl, groupIndex);
        } catch (err) {
          errors.push(sanitizeError(err instanceof Error ? err.message : String(err)));
        }
      }
      return null;
    })
  );

  const validCandidates = groupResults.filter(
    (item): item is ParsedRemotePricingCandidate => item !== null
  );
  const winner = selectFreshestCandidate(validCandidates);

  if (!winner) {
    const errMsg = errors[0] || '所有允许的定价源均不可达或格式无效';
    options.state.lastCheckAt = nowMs;
    options.state.lastCheckSuccess = false;
    options.state.lastSyncError = errMsg;
    await atomicJson(options.pricingSyncStatePath, {
      lastCheckAt: options.state.lastCheckAt,
      lastCheckSuccess: false,
      lastSyncError: errMsg,
      lastSyncedVersion: options.state.lastSyncedVersion,
      lastSyncedUpdatedAt: options.state.lastSyncedUpdatedAt ?? '',
      lastSyncedSourceUrl: options.state.lastSyncedSourceUrl,
      lastSyncedSha256: options.state.lastSyncedSha256 ?? '',
    }).catch(() => {});
    return {
      synced: false,
      error: errMsg,
      previousVersion,
    };
  }

  const cmpToBuiltin = compareFeedFreshness(
    { version: winner.feedVersion, updatedAt: winner.feedUpdatedAt },
    { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
  );
  const isOlderThanBuiltin = cmpToBuiltin !== null && cmpToBuiltin < 0;
  const count = Object.keys(winner.prices).length;

  if (isOlderThanBuiltin) {
    options.state.lastCheckAt = nowMs;
    options.state.lastCheckSuccess = true;
    options.state.lastSyncError = null;
    await atomicJson(options.pricingSyncStatePath, {
      lastCheckAt: options.state.lastCheckAt,
      lastCheckSuccess: true,
      lastSyncError: null,
      lastSyncedVersion: options.state.lastSyncedVersion,
      lastSyncedUpdatedAt: options.state.lastSyncedUpdatedAt ?? '',
      lastSyncedSourceUrl: options.state.lastSyncedSourceUrl,
      lastSyncedSha256: options.state.lastSyncedSha256 ?? '',
    });
    return {
      synced: true,
      unchanged: true,
      count,
      sourceUrl: winner.sourceUrl,
      version: PRICING_METADATA.version,
      previousVersion,
      updatedAt: PRICING_METADATA.updatedAt,
      addedModels: [],
    };
  }

  const unchanged = Boolean(
    options.state.lastSyncedSha256 &&
    options.state.lastSyncedSha256 === winner.sha256 &&
    options.state.lastRemoteSyncAt > 0
  );

  const syncedAtIso = new Date(nowMs).toISOString();
  const existingKeys = options.existingModelKeys ?? new Set(Object.keys(DEFAULT_API_PRICES));
  const addedModels = Object.keys(winner.prices).filter((k) => !existingKeys.has(k));

  if (!unchanged) {
    await atomicJson(options.remotePricingCachePath, {
      schema: 1,
      syncedAt: syncedAtIso,
      sourceUrl: winner.sourceUrl,
      feedVersion: winner.feedVersion,
      feedUpdatedAt: winner.feedUpdatedAt,
      updatedAt: winner.feedUpdatedAt,
      sha256: winner.sha256,
      prices: winner.prices,
      ...(winner.aliases ? { aliases: winner.aliases } : {}),
      ...(winner.models ? { models: winner.models } : {}),
      ...(winner.activeModels ? { activeModels: winner.activeModels } : {}),
      ...(winner.feedModels ? { feedModels: winner.feedModels } : {}),
    });
    options.state.lastRemoteSyncAt = nowMs;
    options.state.lastSyncSuccess = true;
    options.state.lastSyncedSourceUrl = winner.sourceUrl;
    options.state.lastSyncedVersion = winner.feedVersion;
    options.state.lastSyncedUpdatedAt = winner.feedUpdatedAt;
    options.state.lastSyncedSha256 = winner.sha256;
  }

  options.state.lastCheckAt = nowMs;
  options.state.lastCheckSuccess = true;
  options.state.lastSyncError = null;

  await atomicJson(options.pricingSyncStatePath, {
    lastCheckAt: options.state.lastCheckAt,
    lastCheckSuccess: true,
    lastSyncError: null,
    lastSyncedVersion: options.state.lastSyncedVersion,
    lastSyncedUpdatedAt: options.state.lastSyncedUpdatedAt ?? '',
    lastSyncedSourceUrl: options.state.lastSyncedSourceUrl,
    lastSyncedSha256: options.state.lastSyncedSha256 ?? '',
  });

  return {
    synced: true,
    unchanged,
    count,
    sourceUrl: winner.sourceUrl,
    version: winner.feedVersion,
    previousVersion,
    updatedAt: winner.feedUpdatedAt,
    addedModels,
  };
}
