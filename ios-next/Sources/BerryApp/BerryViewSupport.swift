import SwiftUI

// Small cross-platform helpers so the thin shell stays type-checkable on the
// macOS SDK (the real targets are iOS 16+).

extension View {
    /// iOS keyboard / autocorrect hints; no-op on macOS.
    func berryInputHints(url: Bool = false) -> some View {
        #if os(iOS)
        if url {
            return AnyView(
                self.textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
            )
        }
        return AnyView(self.textInputAutocapitalization(.never).autocorrectionDisabled())
        #else
        return AnyView(self.autocorrectionDisabled())
        #endif
    }

    /// Inline title on iOS; unchanged on macOS (iOS-only modifier).
    @ViewBuilder
    func berryInlineNavigationTitle() -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }
}
