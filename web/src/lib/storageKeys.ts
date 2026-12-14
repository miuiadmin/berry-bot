/** Persisted names are independent of UI branding. Keep the same stores for
 * existing installs, in-flight tabs, and offline PWAs; never copy credentials. */
export const ACCESS_TOKEN_PREFIX = 'berry_access_token::'
export const PASSKEY_SESSION_PREFIX = 'berry_passkey_session::'
export const HUB_URL_KEY = 'berry_hub_url'
export const FALLBACK_ORIGINS_STORAGE_KEY = 'berry_fallback_origins'
export const VOICE_LANGUAGE_KEY = 'berry-voice-lang'
export const VOICE_PROACTIVE_KEY = 'berry-voice-proactive'

export const OFFLINE_CACHE_DB_NAME = 'berry-offline-cache'
export const TIMELINE_DB_NAME = 'berry-timeline-cache'
export const COMPOSER_DRAFTS_DB_NAME = 'berry-composer-drafts'
export const SHARE_TRANSFERS_DB_NAME = 'berry-share-transfers'
