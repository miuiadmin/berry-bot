import { Bot, Smartphone } from "lucide-react";
import { GITHUB_URL } from "../const";
import { useLocale } from "../locale";

export function StoreBadges({ className = "", size = "md" }: { className?: string; size?: "md" | "lg" }) {
    const { t } = useLocale();
    return (
        <div className={`store-badges store-badges-${size} ${className}`}>
            <a className="store-badge" href={`${GITHUB_URL}/blob/main/ios/README.md`}>
                <span className="store-logo">
                    <Smartphone size="100%" />
                </span>
                <span className="store-text">
                    <small>{t.stores.appStoreSmall}</small>
                    <b>iOS / macOS</b>
                </span>
            </a>
            <a className="store-badge" href={`${GITHUB_URL}/blob/main/android/README.md`}>
                <span className="store-logo">
                    <Bot />
                </span>
                <span className="store-text">
                    <small>{t.stores.googlePlaySmall}</small>
                    <b>Android</b>
                </span>
            </a>
        </div>
    );
}
