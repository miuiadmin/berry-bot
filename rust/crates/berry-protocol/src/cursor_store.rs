//! Cursor chat-store probe contract (`Berry 2.1` `2.1-W1-05` / `RC-M9`).
//!
//! Pure helpers and DTOs shared by the runner (which probes the machine's
//! `~/.cursor` store) and the hub (which answers
//! `GET /api/v1/sessions/{id}/cursor-chat-store`). The legacy contract lives
//! in `rust/docs/parity/fixtures/legacy-cursor-chat-store.json`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Which Cursor store holds (or held) a session's data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum CursorStoreKind {
    /// `~/.cursor/acp-sessions/<id>/store.db`
    Acp,
    /// `~/.cursor/chats/<md5(workspacePath)>/<id>/store.db` (or a unique
    /// match under `~/.cursor/chats/*/<id>/store.db`).
    Legacy,
    /// `~/.cursor/acp-sessions/<id>/meta.json` without a store yet.
    Empty,
    /// Catch-all for unknown wire values (G8); never produced on the wire.
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Answer of the `cursorChatStore` local op and the hub route: whether the
/// session's Cursor native data is still on disk, and which store holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CursorChatStoreStatus {
    pub on_disk: bool,
    /// `null` when nothing is on disk; the wire shape stays `store: null`.
    #[serde(default)]
    pub store: Option<CursorStoreKind>,
}

impl CursorChatStoreStatus {
    /// Nothing found on disk.
    pub fn absent() -> Self {
        Self {
            on_disk: false,
            store: None,
        }
    }
}

/// Whether a Cursor session id is safe to use as one path segment: the id
/// must start with an ASCII letter or digit and contain only ASCII letters,
/// digits, `.`, `_` or `-` (never `.` or `..`).
pub fn is_safe_cursor_session_id(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

/// `md5(workspacePath)` as the legacy `~/.cursor/chats/<hash>/` drawer name,
/// over the raw path bytes (never trimmed).
pub fn workspace_hash_from_path(workspace_path: &str) -> String {
    md5_hex(workspace_path.as_bytes())
}

/// Pure-Rust MD5 (no extra dependency; mirrors the legacy TS
/// `workspaceHashFromPath` and the importer's copy).
pub fn md5_hex(input: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut data = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;

    for chunk in data.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            m[i] = u32::from_le_bytes(*word);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let digest = [
        a0.to_le_bytes(),
        b0.to_le_bytes(),
        c0.to_le_bytes(),
        d0.to_le_bytes(),
    ];
    let mut out = String::with_capacity(32);
    for part in digest {
        for byte in part {
            out.push_str(&format!("{byte:02x}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_hashes_match_the_reference_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            workspace_hash_from_path("/work/alpha"),
            "fad3acf81dda8f0f13f3c9dcfff31bf8"
        );
    }

    #[test]
    fn session_id_safety_rejects_traversal_and_odd_shapes() {
        assert!(is_safe_cursor_session_id("abc-123"));
        assert!(is_safe_cursor_session_id("A1_b.c"));
        assert!(!is_safe_cursor_session_id(""));
        assert!(!is_safe_cursor_session_id("."));
        assert!(!is_safe_cursor_session_id(".."));
        assert!(!is_safe_cursor_session_id("../x"));
        assert!(!is_safe_cursor_session_id("-leading"));
        assert!(!is_safe_cursor_session_id("a/b"));
        assert!(!is_safe_cursor_session_id("a b"));
    }

    #[test]
    fn status_serializes_in_the_legacy_shape_and_decodes_unknown_store_values() {
        let absent = serde_json::to_value(CursorChatStoreStatus::absent()).unwrap();
        assert_eq!(absent, serde_json::json!({"onDisk": false, "store": null}));
        let acp = CursorChatStoreStatus {
            on_disk: true,
            store: Some(CursorStoreKind::Acp),
        };
        assert_eq!(
            serde_json::to_value(&acp).unwrap(),
            serde_json::json!({"onDisk": true, "store": "acp"})
        );
        let unknown: CursorChatStoreStatus =
            serde_json::from_value(serde_json::json!({"onDisk": true, "store": "future"})).unwrap();
        assert_eq!(unknown.store, Some(CursorStoreKind::Unknown));
    }
}
