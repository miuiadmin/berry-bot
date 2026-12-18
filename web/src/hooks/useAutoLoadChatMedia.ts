import { useCallback, useEffect, useState } from 'react'

/**
 * 「对话页自动加载图片与附件预览」——默认开启，与今天的行为一致。
 *
 * 关掉之后，收到的图片预览与文件附件不会在滚动到视口时自动取回（流量、按量计费的出口、或单纯不想让一屏截图
 * 悄悄下几百 KB 的场合），每一条变成一个占位行加一个「加载」按钮；点一下才开始传，并显示进度。这是一个纯浏览器
 * 偏好（localStorage），与主题等显示设置一样按标签页共享。
 */
const AUTO_LOAD_CHAT_MEDIA_STORAGE_KEY = 'berry-auto-load-chat-media'
export const DEFAULT_AUTO_LOAD_CHAT_MEDIA = true

const sameTabListeners = new Set<(value: boolean) => void>()

function isBrowser(): boolean {
    return typeof window !== 'undefined' && typeof localStorage !== 'undefined'
}

function safeGetItem(key: string): string | null {
    if (!isBrowser()) return null
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function safeSetItem(key: string, value: string): void {
    if (!isBrowser()) return
    try {
        localStorage.setItem(key, value)
    } catch {
        // 存储不可用（隐私模式、配额）：偏好留在内存里，本次会话仍然生效。
    }
}

function safeRemoveItem(key: string): void {
    if (!isBrowser()) return
    try {
        localStorage.removeItem(key)
    } catch {
        // 同上。
    }
}

function parseAutoLoadChatMedia(raw: string | null): boolean {
    if (raw === 'false') return false
    if (raw === 'true') return true
    return DEFAULT_AUTO_LOAD_CHAT_MEDIA
}

export function getInitialAutoLoadChatMedia(): boolean {
    return parseAutoLoadChatMedia(safeGetItem(AUTO_LOAD_CHAT_MEDIA_STORAGE_KEY))
}

export function useAutoLoadChatMedia(): {
    autoLoadChatMedia: boolean
    setAutoLoadChatMedia: (value: boolean) => void
} {
    const [autoLoadChatMedia, setAutoLoadChatMediaState] = useState<boolean>(getInitialAutoLoadChatMedia)

    useEffect(() => {
        if (!isBrowser()) return
        const onStorage = (event: StorageEvent) => {
            if (event.key !== AUTO_LOAD_CHAT_MEDIA_STORAGE_KEY) return
            setAutoLoadChatMediaState(parseAutoLoadChatMedia(event.newValue))
        }
        sameTabListeners.add(setAutoLoadChatMediaState)
        window.addEventListener('storage', onStorage)
        return () => {
            sameTabListeners.delete(setAutoLoadChatMediaState)
            window.removeEventListener('storage', onStorage)
        }
    }, [])

    const setAutoLoadChatMedia = useCallback((value: boolean) => {
        for (const listener of sameTabListeners) listener(value)
        if (value === DEFAULT_AUTO_LOAD_CHAT_MEDIA) {
            safeRemoveItem(AUTO_LOAD_CHAT_MEDIA_STORAGE_KEY)
        } else {
            safeSetItem(AUTO_LOAD_CHAT_MEDIA_STORAGE_KEY, String(value))
        }
    }, [])

    return { autoLoadChatMedia, setAutoLoadChatMedia }
}
