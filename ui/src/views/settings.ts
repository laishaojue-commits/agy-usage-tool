import type { PricingSyncStatus, RuntimeInfo, StatusSnapshot } from '../api/types';
import { t } from '../i18n/l10n';
import type { UiCapabilities } from '../ui/capabilities';
import { escapeHtml, formatTimestamp } from '../utils/format';

export type ThemePreference = 'system' | 'light' | 'dark';

function formatPricingSourceLabel(url: string | undefined): string {
  const raw = (url || '').trim();
  if (!raw) return '白名单定价源';
  if (/laishaojue-commits\/agy-usage-tool/i.test(raw)) {
    return raw.includes('jsdelivr') ? 'agy-usage-tool (jsDelivr)' : 'agy-usage-tool (GitHub)';
  }
  if (/Enzoo404\/gravitybox/i.test(raw)) {
    return raw.includes('jsdelivr') ? 'gravitybox (jsDelivr)' : 'gravitybox (GitHub)';
  }
  try {
    return new URL(raw).hostname;
  } catch {
    return '白名单定价源';
  }
}

export function renderSettingsView(state: {
  status: StatusSnapshot | null;
  runtimeInfo: RuntimeInfo | null;
  theme: ThemePreference;
  pricingStatus?: PricingSyncStatus | null;
  busyAction?: string | null;
  capabilities?: UiCapabilities;
}): string {
  const { status, runtimeInfo, theme, pricingStatus = null, busyAction = null } = state;
  const readOnly = status?.readOnlyMode ?? runtimeInfo?.readOnlyMode ?? true;
  const readonlyDesc = readOnly
    ? t('win.settings.readonly_mcp_on')
    : t('win.settings.readonly_off');
  const isRefreshingPricing = busyAction === 'pricing';
  const versionText = pricingStatus?.feedVersion || '--';
  const countText = pricingStatus?.modelCount ?? '--';

  let pricingDetailText = t('win.settings.pricing_meta_builtin');
  if (pricingStatus?.lastSyncError && pricingStatus.lastCheckSuccess === false && pricingStatus.lastCheckAt > 0) {
    pricingDetailText = t('win.settings.pricing_meta_failed', {
      time: formatTimestamp(pricingStatus.lastCheckAt),
      error: pricingStatus.lastSyncError,
    });
  } else if (pricingStatus && pricingStatus.lastCheckAt > 0) {
    pricingDetailText = t('win.settings.pricing_meta_synced', {
      time: formatTimestamp(pricingStatus.lastCheckAt),
      source: formatPricingSourceLabel(pricingStatus.sourceUrl),
    });
  }

  return `
    <div class="gb-view-header">
      <div>
        <h1 class="gb-view-title">${escapeHtml(t('settings.title'))}</h1>
      </div>
    </div>

    <div class="gb-section-kicker">${escapeHtml(t('win.settings.general_title'))}</div>
    <div class="gb-card gb-list-card">
      <div class="gb-row">
        <div class="gb-row-main">
          <div class="gb-row-title">${escapeHtml(t('win.settings.theme_title'))}</div>
          <div class="gb-row-sub">${escapeHtml(t('win.settings.theme_sub'))}</div>
        </div>
        <div class="gb-row-right">
          <select class="gb-select" data-setting-theme aria-label="${escapeHtml(t('win.settings.theme_title'))}">
            <option value="system" ${theme === 'system' ? 'selected' : ''}>${escapeHtml(t('win.settings.theme_system'))}</option>
            <option value="light" ${theme === 'light' ? 'selected' : ''}>${escapeHtml(t('win.settings.theme_light'))}</option>
            <option value="dark" ${theme === 'dark' ? 'selected' : ''}>${escapeHtml(t('win.settings.theme_dark'))}</option>
          </select>
        </div>
      </div>
    </div>

    <div class="gb-section-kicker">${escapeHtml(t('win.settings.pricing_section'))}</div>
    <div class="gb-card gb-list-card">
      <div class="gb-row">
        <div class="gb-row-main">
          <div class="gb-row-title">${escapeHtml(t('win.settings.pricing_title'))}</div>
          <div class="gb-row-sub">
            ${escapeHtml(
              t('win.settings.pricing_sub', {
                version: versionText,
                count: countText,
              })
            )}
          </div>
          <div class="gb-row-sub" style="margin-top:4px">${escapeHtml(pricingDetailText)}</div>
        </div>
        <div class="gb-row-right">
          <button
            class="gb-btn"
            data-action="refresh-pricing"
            ${isRefreshingPricing ? 'disabled' : ''}
          >
            ${escapeHtml(
              isRefreshingPricing
                ? t('win.settings.pricing_refreshing_btn')
                : t('win.settings.pricing_refresh_btn')
            )}
          </button>
        </div>
      </div>
    </div>

    <div class="gb-section-kicker">${escapeHtml(t('win.settings.security_title'))}</div>
    <div class="gb-card gb-list-card">
      <div class="gb-row">
        <div class="gb-row-main">
          <div class="gb-row-title">${escapeHtml(t('win.settings.readonly_label'))}</div>
          <div class="gb-row-sub">${escapeHtml(readonlyDesc)}</div>
        </div>
        <div class="gb-row-right">
          <span class="gb-badge ${readOnly ? 'ok' : 'warn'}">${escapeHtml(readOnly ? 'READ_ONLY' : 'WRITABLE')}</span>
        </div>
      </div>
      <div class="gb-row">
        <div class="gb-row-main">
          <div class="gb-row-title">${escapeHtml(t('win.settings.data_isolation_title'))}</div>
          <div class="gb-row-sub">${escapeHtml(t('win.settings.data_isolation_sub'))}</div>
        </div>
        <div class="gb-row-right">
          <span class="gb-badge ok">${escapeHtml(t('win.settings.data_isolation_badge'))}</span>
        </div>
      </div>
    </div>
  `;
}
