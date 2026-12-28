import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { LoginPrompt } from './LoginPrompt'

afterEach(() => {
    cleanup()
    localStorage.clear()
})
it('shows recovery without asking for a saved credential and permits an explicit retry', () => {
    const retry = vi.fn()
    const chooseHub = vi.fn()
    render(<I18nProvider><LoginPrompt mode="reconnect" onReconnect={retry} onChooseHub={chooseHub} error="Cannot reach the hub."
        baseUrl="https://hub.test" serverUrl={null} setServerUrl={vi.fn()} clearServerUrl={vi.fn()} /></I18nProvider>)
    expect(screen.getByText('Reconnecting to hub')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Cannot reach the hub.')
    expect(document.querySelector('input[type="password"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }))
    expect(retry).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out and choose hub' }))
    expect(chooseHub).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: /^Hub / })).toBeNull()
    expect(document.querySelector('input[type="url"]')).toBeNull()
})
it('retains the credential form for a real authentication rejection', () => {
    render(<I18nProvider><LoginPrompt error="Unauthorized" onLogin={vi.fn()}
        baseUrl="https://hub.test" serverUrl={null} setServerUrl={vi.fn()} clearServerUrl={vi.fn()} /></I18nProvider>)
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
    expect(screen.queryByText('Reconnecting to hub')).toBeNull()
})
it('speaks the active locale throughout the reconnect recovery screen', () => {
    localStorage.setItem('berry-lang', 'zh-CN')
    const retry = vi.fn()
    const chooseHub = vi.fn()
    render(<I18nProvider><LoginPrompt mode="reconnect" onReconnect={retry} onChooseHub={chooseHub} error="无法连接 Hub，请检查网络连接或确认 Hub 是否可用。"
        baseUrl="https://hub.test" serverUrl={null} setServerUrl={vi.fn()} clearServerUrl={vi.fn()} /></I18nProvider>)
    expect(screen.getByText('正在重新连接 Hub')).toBeInTheDocument()
    expect(screen.getByText('正在自动重试已保存的登录。')).toBeInTheDocument()
    expect(screen.queryByText('Reconnecting to hub')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '立即重试' }))
    expect(retry).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '退出登录并选择 Hub' }))
    expect(chooseHub).toHaveBeenCalledOnce()
})
