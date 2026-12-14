/** Persisted names are independent of UI branding. Keep the same stores for
 * existing installs, in-flight tabs, and offline PWAs; never copy credentials. */
export const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
export const PASSKEY_SESSION_PREFIX = 'hapi_passkey_session::'
export const HUB_URL_KEY = 'hapi_hub_url'
export const FALLBACK_ORIGINS_STORAGE_KEY = 'hapi_fallback_origins'
export const VOICE_LANGUAGE_KEY = 'hapi-voice-lang'
export const VOICE_PROACTIVE_KEY = 'hapi-voice-proactive'

export const OFFLINE_CACHE_DB_NAME = 'hapi-offline-cache'
export const TIMELINE_DB_NAME = 'hapi-timeline-cache'
export const COMPOSER_DRAFTS_DB_NAME = 'hapi-composer-drafts'
export const SHARE_TRANSFERS_DB_NAME = 'hapi-share-transfers'
