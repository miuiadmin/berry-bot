import BerryProtocol
import BerryUI
import SwiftUI

/// An amber card above the thread — the shape of the home screen's offline
/// card (`SessionConnectionNotice`): a title, the body, and the way to
/// close it for the record it was closed on.
struct ModelNoticeBanner: View {
    @Environment(\.berryTheme) private var theme
    let notice: SessionModelNotice
    let onDismiss: () -> Void

    private var attentionColor: Color {
        theme.isDark ? theme.warning : Color(hex: 0x9A6700)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .foregroundStyle(attentionColor)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(ModelNoticeLocalization.title(notice))
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(attentionColor)
                Text(ModelNoticeLocalization.body(notice))
                    .font(.caption)
                    .foregroundStyle(theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Dismiss", action: onDismiss)
                .font(.footnote.weight(.semibold))
                .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(attentionColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.model-notice-\(notice.kind.rawValue)")
    }
}
