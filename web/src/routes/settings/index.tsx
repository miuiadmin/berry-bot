import { SettingsNav } from '@/components/settings/SettingsNav'
import SettingsDisplayPage from './display'

export default function SettingsHubPage() {
    return (
        <>
            <div className="lg:hidden">
                <SettingsNav mobile />
            </div>
            <div className="hidden lg:block">
                <SettingsDisplayPage />
            </div>
        </>
    )
}
