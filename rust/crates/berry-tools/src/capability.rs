//! Fine-grained capability & approval policy for Berry tools (Wave 4 / T1-4).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

/// Where a tool actually executes (Constitution G6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionSite {
    /// Executed by Berry Hub via a scoped session-capability route.
    Hub,
    /// Executed locally on the runner machine (skills, local media, local files).
    Local,
}

/// Session identity class determining default capabilities & approval policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    Ordinary,
    BotHome,
    Worker,
}

/// Fine-grained capabilities minted into a session's tool token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    SelfRead,
    SelfTitle,
    SelfNotify,
    SelfTasks,
    SelfGoal,
    PeerList,
    PeerRead,
    PeerMessage,
    PeerSpawn,
    PeerAnswer,
    BotLedger,
    BotSchedule,
    MachinesList,
    SessionSearch,
    LocalSkills,
    LocalMedia,
    LocalFilesRead,
    LocalHealth,
}

/// Approval requirement derived centrally from tool annotations + session kind
/// (never left solely to each agent client's allowlist).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalPolicy {
    /// Safe to execute automatically for this session kind.
    Auto,
    /// Requires explicit user approval before execution.
    Prompt,
    /// Must be enforced by the Hub itself (closes ACP yolo/auto bypass).
    HubEnforcedPrompt,
    /// Denied for this session kind.
    Deny,
}

/// Set of capabilities granted to a session token.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitySet {
    caps: BTreeSet<Capability>,
}

impl CapabilitySet {
    pub fn for_session_kind(kind: SessionKind) -> Self {
        use Capability::*;
        let list: &[Capability] = match kind {
            SessionKind::Ordinary => &[
                SelfRead,
                SelfTitle,
                SelfNotify,
                SelfTasks,
                SelfGoal,
                PeerList,
                PeerRead,
                PeerMessage,
                PeerSpawn,
                MachinesList,
                SessionSearch,
                LocalSkills,
                LocalMedia,
                LocalFilesRead,
                LocalHealth,
            ],
            SessionKind::BotHome => &[
                SelfRead,
                SelfTitle,
                SelfNotify,
                SelfTasks,
                SelfGoal,
                PeerList,
                PeerRead,
                PeerMessage,
                PeerSpawn,
                PeerAnswer,
                BotLedger,
                BotSchedule,
                MachinesList,
                SessionSearch,
                LocalSkills,
                LocalMedia,
                LocalFilesRead,
                LocalHealth,
            ],
            SessionKind::Worker => &[
                SelfRead,
                SelfTitle,
                SelfNotify,
                PeerList,
                LocalSkills,
                LocalMedia,
                LocalHealth,
            ],
        };
        Self {
            caps: list.iter().copied().collect(),
        }
    }

    pub fn contains(&self, cap: Capability) -> bool {
        self.caps.contains(&cap)
    }

    pub fn len(&self) -> usize {
        self.caps.len()
    }

    pub fn is_empty(&self) -> bool {
        self.caps.is_empty()
    }
}
