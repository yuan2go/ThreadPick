// Build-time policy. Never read unlockAll or feature prices from chrome.storage.
export const ENTITLEMENT_CONFIG = {
  unlockAll: true,
  showProBadgesWhenUnlocked: false,
  licenseEndpoint: '',
  features: {
    export_markdown: 'free',
    export_html: 'free',
    copy_markdown: 'free',
    include_thinking: 'free',
    assistant_filter: 'free',
    branch_select: 'pro',
    branch_all_export: 'pro',
    upstream_trace: 'pro',
    range_filter: 'pro',
    batch_export: 'pro',
    export_pdf: 'pro',
    export_obsidian: 'pro',
    export_zip: 'pro',
    export_notes: 'pro',
  },
};

export const EXPORT_FEATURES = {
  md: 'export_markdown', html: 'export_html', copy: 'copy_markdown',
  zip: 'export_zip', pdf: 'export_pdf', notes: 'export_notes',
};

export const PRESET_FEATURES = {
  standard: 'export_markdown', obsidian: 'export_obsidian', notion: 'export_notes',
};

// An open build grants access without manufacturing or persisting a license.
export function getEntitlementState({ unlockAll = ENTITLEMENT_CONFIG.unlockAll, plan, license, licenseTestMode } = {}) {
  const licenseActive = license?.plan === 'pro' && (license.mode === 'remote' ||
    (license.mode === 'test' && licenseTestMode === true));
  return { unlockAll, plan: unlockAll || licenseActive || plan === 'pro' ? 'pro' : 'free', licenseActive };
}

export function canUse(featureKey, state = getEntitlementState()) {
  return (state.unlockAll ?? ENTITLEMENT_CONFIG.unlockAll) || state.plan === 'pro' ||
    ENTITLEMENT_CONFIG.features[featureKey] === 'free';
}

export function isProFeature(featureKey) {
  return ENTITLEMENT_CONFIG.features[featureKey] === 'pro';
}

export function shouldShowUpgradePrompt(featureKey, state = getEntitlementState()) {
  return !canUse(featureKey, state);
}

export function showProBadge(featureKey, state = getEntitlementState()) {
  return isProFeature(featureKey) && (!state.unlockAll || ENTITLEMENT_CONFIG.showProBadgesWhenUnlocked);
}

export async function readEntitlements(storage) {
  if (ENTITLEMENT_CONFIG.unlockAll) return getEntitlementState();
  const { license, licenseTestMode } = await (storage ?? chrome.storage.local).get(['license', 'licenseTestMode']);
  return getEntitlementState({ license, licenseTestMode });
}
