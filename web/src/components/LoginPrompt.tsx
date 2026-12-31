import { useCallback, useEffect, useState } from 'react'
import { ApiClient, ApiError } from '@/api/client'
import { AUTH_PROXY_REDIRECT_MESSAGE, openAuthProxySignIn } from '@/api/authProxy'
import { LanguageSwitcher } from '@/components/LanguageSwitcher'
import { Spinner } from '@/components/Spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import { isPasskeyCancelled, isPasskeySupported, signInWithPasskey } from '@/lib/passkey'
import { isCoreModeEnabled } from '@/core-bridge/config'
import type { ServerUrlResult } from '@/hooks/useServerUrl'

type LoginPromptProps = {
    mode?: 'login' | 'bind' | 'reconnect'
    onReconnect?: () => void
    onChooseHub?: () => void
    onLogin?: (token: string) => void
    onBind?: (token: string) => Promise<void>
    onPasskeyLogin?: (passkeySession: string) => void
    baseUrl: string
    serverUrl: string | null
    setServerUrl: (input: string) => ServerUrlResult
    clearServerUrl: () => void
    requireServerUrl?: boolean
    error?: string | null
}

export function LoginPrompt(props: LoginPromptProps) {
    const { t } = useTranslation()
    const isBindMode = props.mode === 'bind'
    const isReconnecting = props.mode === 'reconnect'
    const [accessToken, setAccessToken] = useState('')
    const [authTab, setAuthTab] = useState<'token' | 'account' | 'register'>('token')
    const [username, setUsername] = useState('')
    const [password, setPassword] = useState('')
    const [inviteCode, setInviteCode] = useState('')
    const [isLoading, setIsLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [isServerDialogOpen, setIsServerDialogOpen] = useState(false)
    const [serverInput, setServerInput] = useState(props.serverUrl ?? '')
    const [serverError, setServerError] = useState<string | null>(null)
    const [isPasskeyLoading, setIsPasskeyLoading] = useState(false)
    // Berry 2.1 (`W4-5` / `CB-06`): hide the retired legacy Passkey button in Rust core mode.
    const canUsePasskey = !isCoreModeEnabled() && !isBindMode && Boolean(props.onPasskeyLogin) && isPasskeySupported()

    const handlePasskeyLogin = useCallback(async () => {
        if (!props.onPasskeyLogin) return
        if (props.requireServerUrl && !props.serverUrl) {
            setServerError(t('login.server.required'))
            setIsServerDialogOpen(true)
            return
        }
        setIsPasskeyLoading(true)
        setError(null)
        try {
            const session = await signInWithPasskey(props.baseUrl)
            props.onPasskeyLogin(session)
        } catch (e) {
            if (isPasskeyCancelled(e)) return
            const code = e instanceof ApiError ? e.code : undefined
            setError(code === 'passkey_popup_blocked'
                ? t('login.passkey.popupBlocked')
                : code === 'passkey_revoked'
                    ? t('login.passkey.revoked')
                    : t('login.passkey.failed'))
        } finally {
            setIsPasskeyLoading(false)
        }
    }, [props, t])

    const handleSubmit = useCallback(async (e: React.FormEvent) => {
        e.preventDefault()

        if (!isBindMode && (authTab === 'account' || authTab === 'register')) {
            const trimmedUser = username.trim()
            if (!trimmedUser || !password) {
                setError('Enter username and password.')
                return
            }
            if (props.requireServerUrl && !props.serverUrl) {
                setServerError(t('login.server.required'))
                setIsServerDialogOpen(true)
                return
            }
            setIsLoading(true)
            setError(null)
            try {
                const origin = (props.baseUrl || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '')
                if (authTab === 'register') {
                    const regRes = await fetch(`${origin}/api/v1/auth/register`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            username: trimmedUser,
                            password,
                            ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {})
                        })
                    })
                    if (!regRes.ok) {
                        const body = await regRes.json().catch(() => null) as { error?: { message?: string } } | null
                        throw new Error(body?.error?.message || `Registration failed (${regRes.status})`)
                    }
                }
                const loginRes = await fetch(`${origin}/api/v1/auth/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: trimmedUser, password })
                })
                const loginBody = await loginRes.json().catch(() => null) as {
                    accessToken?: string
                    error?: { message?: string }
                } | null
                if (!loginRes.ok || !loginBody?.accessToken) {
                    throw new Error(loginBody?.error?.message || `Sign in failed (${loginRes.status})`)
                }
                if (!props.onLogin) {
                    setError(t('login.error.loginUnavailable'))
                    return
                }
                props.onLogin(loginBody.accessToken)
            } catch (err) {
                setError(err instanceof Error ? err.message : t('login.error.authFailed'))
            } finally {
                setIsLoading(false)
            }
            return
        }

        const trimmedToken = accessToken.trim()
        if (!trimmedToken) {
            setError(t('login.error.enterToken'))
            return
        }

        if (!isBindMode && props.requireServerUrl && !props.serverUrl) {
            setServerError(t('login.server.required'))
            setIsServerDialogOpen(true)
            return
        }

        setIsLoading(true)
        setError(null)

        try {
            if (isBindMode) {
                if (!props.onBind) {
                    setError(t('login.error.bindingUnavailable'))
                    return
                }
                await props.onBind(trimmedToken)
            } else {
                // Validate token by attempting to authenticate
                const client = new ApiClient('', { baseUrl: props.baseUrl })
                await client.authenticate({ accessToken: trimmedToken })
                // If successful, pass token to parent
                if (!props.onLogin) {
                    setError(t('login.error.loginUnavailable'))
                    return
                }
                props.onLogin(trimmedToken)
            }
        } catch (e) {
            const fallbackMessage = isBindMode ? t('login.error.bindFailed') : t('login.error.authFailed')
            setError(e instanceof Error ? e.message : fallbackMessage)
        } finally {
            setIsLoading(false)
        }
    }, [accessToken, authTab, inviteCode, isBindMode, password, props, t, username])

    useEffect(() => {
        if (!isServerDialogOpen) {
            return
        }
        setServerInput(props.serverUrl ?? '')
    }, [isServerDialogOpen, props.serverUrl])

    const handleSaveServer = useCallback((e: React.FormEvent) => {
        e.preventDefault()
        const result = props.setServerUrl(serverInput)
        if (!result.ok) {
            setServerError(result.error)
            return
        }
        setServerError(null)
        setServerInput(result.value)
        setIsServerDialogOpen(false)
    }, [props, serverInput])

    const handleClearServer = useCallback(() => {
        props.clearServerUrl()
        setServerInput('')
        setServerError(null)
        setIsServerDialogOpen(false)
    }, [props])

    const handleServerDialogOpenChange = useCallback((open: boolean) => {
        setIsServerDialogOpen(open)
        if (!open) {
            setServerError(null)
        }
    }, [])

    const displayError = error || props.error
    // Opening the hub lets the browser follow the redirect that the cached app shell hides.
    const redirected = displayError === AUTH_PROXY_REDIRECT_MESSAGE
    const hubOrigin = new URL(props.baseUrl || window.location.origin, window.location.href).origin
    const serverSummary = props.serverUrl ?? `${props.baseUrl} ${t('login.server.default')}`
    const title = isReconnecting ? t('login.reconnect.title') : isBindMode ? t('login.bind.title') : t('login.title')
    const subtitle = isReconnecting ? t('login.reconnect.subtitle') : t('login.subtitle')
    const submitLabel = isBindMode ? t('login.bind.submit') : t('login.submit')

    return (
        <div className="relative h-full flex items-center justify-center p-4">
            {/* Language switcher */}
            <div className="absolute top-4 right-4">
                <LanguageSwitcher />
            </div>

            <div className="w-full max-w-sm space-y-6">
                {/* Header */}
                <div className="text-center space-y-2">
                    <div className="text-2xl font-semibold">{title}</div>
                    <div className="text-sm text-[var(--app-hint)]">
                        {subtitle}
                    </div>
                </div>

                {/* Form */}
                {isReconnecting ? (
                    <div className="space-y-4">
                        <p role="status" className="text-sm text-[var(--app-hint)] text-center">{props.error}</p>
                        <Button type="button" className="w-full" onClick={props.onReconnect}>{t('login.reconnect.retry')}</Button>
                        {props.onChooseHub ? <Button type="button" variant="secondary" className="w-full" onClick={props.onChooseHub}>{t('login.reconnect.chooseHub')}</Button> : null}
                    </div>
                ) : <form onSubmit={handleSubmit} className="space-y-4">
                    {!isBindMode && (
                        <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--app-border)] p-1 text-xs" role="tablist" aria-label="Sign-in method">
                            {(['token', 'account', 'register'] as const).map((tab) => (
                                <button
                                    key={tab}
                                    type="button"
                                    role="tab"
                                    aria-selected={authTab === tab}
                                    onClick={() => { setAuthTab(tab); setError(null) }}
                                    className={`rounded-md py-1.5 font-medium transition-colors ${authTab === tab ? 'bg-[var(--app-button)] text-[var(--app-button-text)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'}`}
                                >
                                    {tab === 'token' ? 'Token' : tab === 'account' ? 'Account' : 'Register'}
                                </button>
                            ))}
                        </div>
                    )}
                    {authTab === 'token' || isBindMode ? <div>
                        <input
                            type="password"
                            value={accessToken}
                            onChange={(e) => setAccessToken(e.target.value)}
                            placeholder={t('login.placeholder')}
                            autoComplete="current-password"
                            disabled={isLoading}
                            className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                        />
                    </div> : <div className="space-y-2.5">
                        <input
                            type="text"
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                            placeholder="Username"
                            autoComplete="username"
                            disabled={isLoading}
                            className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                        />
                        <input
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            placeholder="Password"
                            autoComplete={authTab === 'register' ? 'new-password' : 'current-password'}
                            disabled={isLoading}
                            className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                        />
                        {authTab === 'register' && (
                            <input
                                type="text"
                                value={inviteCode}
                                onChange={(e) => setInviteCode(e.target.value)}
                                placeholder="Invite code (optional)"
                                disabled={isLoading}
                                className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                            />
                        )}
                    </div>}

                    {displayError && (
                        <div className="text-sm text-red-500 text-center">
                            {redirected ? t('login.error.redirected') : displayError}
                        </div>
                    )}

                    {!isBindMode && redirected && (
                        <Button
                            type="button"
                            variant="secondary"
                            className="w-full"
                            onClick={() => openAuthProxySignIn(hubOrigin)}
                        >
                            {t('login.redirect.open', { host: new URL(hubOrigin).host })}
                        </Button>
                    )}

                    <button
                        type="submit"
                        disabled={
                            isLoading || isPasskeyLoading || (
                                authTab === 'token' || isBindMode
                                    ? !accessToken.trim()
                                    : (!username.trim() || !password)
                            )
                        }
                        aria-busy={isLoading}
                        className="w-full py-2.5 rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium disabled:opacity-50 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2"
                    >
                        {isLoading ? (
                            <>
                                <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />
                                {isBindMode ? t('login.bind.submitting') : t('login.submitting')}
                            </>
                        ) : (
                            submitLabel
                        )}
                    </button>

                    {canUsePasskey && (
                        <>
                            <div className="flex items-center gap-3 text-xs text-[var(--app-hint)]">
                                <div className="h-px flex-1 bg-[var(--app-border)]" />
                                {t('login.passkey.or')}
                                <div className="h-px flex-1 bg-[var(--app-border)]" />
                            </div>
                            <Button
                                type="button"
                                variant="secondary"
                                className="w-full"
                                disabled={isLoading || isPasskeyLoading}
                                aria-busy={isPasskeyLoading}
                                onClick={() => void handlePasskeyLogin()}
                            >
                                {isPasskeyLoading && <Spinner size="sm" label={null} />}
                                {t('login.passkey.submit')}
                            </Button>
                        </>
                    )}
                </form>}

                {/* Help links */}
                {!isBindMode && (
                    <div className="flex items-center justify-between text-xs text-[var(--app-hint)]">
                        <a href="https://github.com/miuiadmin/berry-bot#readme" target="_blank" rel="noopener noreferrer" className="underline hover:text-[var(--app-fg)]">
                            {t('login.help')}
                        </a>
                        {!isReconnecting && <Dialog open={isServerDialogOpen} onOpenChange={handleServerDialogOpenChange}>
                            <DialogTrigger asChild>
                                <button type="button" className="underline hover:text-[var(--app-fg)]">
                                    Hub {props.serverUrl ? `${t('login.server.custom')}` : `${t('login.server.default')}`}
                                </button>
                            </DialogTrigger>
                            <DialogContent className="max-w-md">
                                <DialogHeader>
                                    <DialogTitle>{t('login.server.title')}</DialogTitle>
                                    <DialogDescription>
                                        {t('login.server.description')}
                                    </DialogDescription>
                                </DialogHeader>
                                <form onSubmit={handleSaveServer} className="space-y-4">
                                    <div className="text-xs text-[var(--app-hint)]">
                                        {t('login.server.current')} {serverSummary}
                                    </div>
                                    <div className="space-y-2">
                                        <label className="text-xs font-medium">{t('login.server.origin')}</label>
                                        <input
                                            type="url"
                                            value={serverInput}
                                            onChange={(e) => {
                                                setServerInput(e.target.value)
                                                setServerError(null)
                                            }}
                                            placeholder={t('login.server.placeholder')}
                                            className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent"
                                        />
                                        <div className="text-[11px] text-[var(--app-hint)]">
                                            {t('login.server.hint')}
                                        </div>
                                    </div>

                                    {serverError && (
                                        <div className="text-sm text-red-500">
                                            {serverError}
                                        </div>
                                    )}

                                    <div className="flex items-center justify-end gap-2">
                                        {props.serverUrl && (
                                            <Button type="button" variant="outline" onClick={handleClearServer}>
                                                {t('login.server.useSameOrigin')}
                                            </Button>
                                        )}
                                        <Button type="submit">
                                            {t('login.server.save')}
                                        </Button>
                                    </div>
                                </form>
                            </DialogContent>
                        </Dialog>}
                    </div>
                )}
            </div>

            {/* Footer */}
            <div className="absolute bottom-4 left-0 right-0 text-center text-xs text-[var(--app-hint)] space-y-1">
                <div>{t('login.footer')} <span className="text-red-500">♥</span> {t('login.footer.for')}</div>
                <div>{t('login.footer.copyright')} {new Date().getFullYear()} Berry Bot</div>
            </div>
        </div>
    )
}
