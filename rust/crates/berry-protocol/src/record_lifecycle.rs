//! Shared lifecycle rules for the non-tool thread records (`WorkflowRecord`,
//! `SubagentRecord`) and their display labels (Berry 2.0 Constitution G1/G6).
//!
//! The end of a turn must close every workflow/subagent left open by that
//! turn, the same way [`crate::tool_semantics::close_tool_record`] closes a
//! tool: an abrupt runner restart never gets to run the adapter's turn-end
//! `flush`, and without this rule a backgrounded workflow or a DRAFT agent
//! stayed `running` forever and the reader kept seeing "Agent working" rows
//! long after the answer had finished. Store projection, the client state
//! machine and snapshot reconciliation all call these functions instead of
//! carrying parallel copies.

use crate::records::{SubagentRecord, WorkflowRecord};

/// True when a workflow's status is one of the terminal states.
pub fn workflow_status_is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

/// True when a subagent's status is one of the terminal states.
pub fn subagent_status_is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

/// Close a workflow record left open when its turn ended.
///
/// Mirrors the runner's `WorkflowState::flush`: a foreground workflow becomes
/// `failed` ("turn ended before workflow settled") and a backgrounded one
/// becomes `cancelled` ("turn ended before the background workflow
/// finished"). A backgrounded workflow is left alone on a normal completed
/// turn (`close_background == false`): it was explicitly handed to the
/// background axis and may still finish; an abrupt restart or an abnormal
/// turn end closes it as well. Says whether the record changed.
pub fn close_workflow_record(
    record: &mut WorkflowRecord,
    ended_at: Option<i64>,
    close_background: bool,
) -> bool {
    if workflow_status_is_terminal(&record.status) {
        return false;
    }
    let backgrounded = record.status == "backgrounded";
    if backgrounded && !close_background {
        return false;
    }
    let status = if backgrounded { "cancelled" } else { "failed" };
    let error = if backgrounded {
        "turn ended before the background workflow finished"
    } else {
        "turn ended before workflow settled"
    };
    record.status = status.to_string();
    if record.error.is_none() {
        record.error = Some(error.to_string());
    }
    if ended_at.is_some() {
        record.updated_at = ended_at;
    }
    if record.completed_at.is_none() {
        record.completed_at = ended_at;
    }
    for phase in &mut record.phases {
        if phase.status.as_deref() != Some("completed") {
            phase.status = Some(status.to_string());
        }
    }
    for agent in &mut record.agents {
        if matches!(agent.state.as_deref(), Some("running") | Some("queued")) {
            agent.state = Some(status.to_string());
        }
    }
    true
}

/// Close a subagent record left open when its turn ended: `cancelled`, what
/// the child said so far kept as `result`, live fields cleared. Mirrors the
/// runner's `SubagentState::flush`. Says whether the record changed.
pub fn close_subagent_record(record: &mut SubagentRecord, ended_at: Option<i64>) -> bool {
    if subagent_status_is_terminal(&record.status) {
        return false;
    }
    record.status = "cancelled".to_string();
    if record.error.is_none() {
        record.error = Some("turn ended before subagent finished".to_string());
    }
    if record.completed_at.is_none() {
        record.completed_at = ended_at;
    }
    if record.result.is_none() {
        record.result = record.live_text.take();
    } else {
        record.live_text = None;
    }
    record.live_reasoning = None;
    true
}

/// True when a script-extracted label carries raw JS template interpolation
/// (`${...}`) or a backtick that cannot be statically evaluated. Such a label
/// is source code, not a name a person should read.
pub fn has_template_residue(raw: &str) -> bool {
    raw.contains("${") || raw.contains('`')
}

/// A human-readable label, or `None` when the input is empty or carries
/// template-literal residue.
pub fn clean_thread_label(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_template_residue(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

/// Sanitize a workflow record in place so persisted events written before the
/// script scanner learned to skip dynamic template literals do not keep
/// showing `${slice.id}`-style source fragments in the UI. Dynamic phase
/// titles become empty (the card renders a localized "Stage N"), dynamic
/// agent labels fall back to the phase title or `Agent N`.
pub fn sanitize_workflow_record(record: &mut WorkflowRecord) {
    if let Some(name) = record.name.as_deref()
        && clean_thread_label(name).is_none()
    {
        record.name = None;
    }
    for phase in &mut record.phases {
        if clean_thread_label(&phase.title).is_none() {
            phase.title.clear();
        }
    }
    let phase_titles: Vec<String> = record
        .phases
        .iter()
        .map(|phase| phase.title.clone())
        .collect();
    for agent in &mut record.agents {
        match clean_thread_label(&agent.label) {
            Some(clean) => agent.label = clean,
            None => {
                let phase_title = agent
                    .phase_index
                    .and_then(|index| phase_titles.get(index as usize))
                    .filter(|title| !title.is_empty())
                    .cloned();
                agent.label = phase_title.unwrap_or_else(|| format!("Agent {}", agent.index + 1));
            }
        }
    }
}

/// Sanitize a subagent record's display title in place; a title with template
/// residue falls back to a clean agent type, or is dropped so the UI uses its
/// own generic label.
pub fn sanitize_subagent_record(record: &mut SubagentRecord) {
    if let Some(title) = record.title.as_deref()
        && clean_thread_label(title).is_none()
    {
        record.title = record.agent_type.as_deref().and_then(clean_thread_label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::records::WorkflowAgent;

    fn workflow(status: &str) -> WorkflowRecord {
        WorkflowRecord {
            workflow_id: "wf-1".into(),
            status: status.into(),
            phases: vec![crate::records::WorkflowPhase {
                index: 0,
                title: "Audit".into(),
                status: Some("in_progress".into()),
                ..Default::default()
            }],
            agents: vec![WorkflowAgent {
                index: 0,
                label: "audit".into(),
                state: Some("running".into()),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn closes_foreground_workflow_and_leaves_terminal_ones() {
        let mut record = workflow("running");
        assert!(close_workflow_record(&mut record, Some(42), false));
        assert_eq!(record.status, "failed");
        assert_eq!(
            record.error.as_deref(),
            Some("turn ended before workflow settled")
        );
        assert_eq!(record.completed_at, Some(42));
        assert_eq!(record.phases[0].status.as_deref(), Some("failed"));
        assert_eq!(record.agents[0].state.as_deref(), Some("failed"));
        assert!(!close_workflow_record(&mut record, Some(43), true));
        assert_eq!(record.completed_at, Some(42));
    }

    #[test]
    fn backgrounded_workflow_survives_completed_turn_but_not_restart() {
        let mut completed_turn = workflow("backgrounded");
        assert!(!close_workflow_record(&mut completed_turn, Some(10), false));
        assert_eq!(completed_turn.status, "backgrounded");

        let mut restarted = workflow("backgrounded");
        assert!(close_workflow_record(&mut restarted, Some(11), true));
        assert_eq!(restarted.status, "cancelled");
        assert_eq!(
            restarted.error.as_deref(),
            Some("turn ended before the background workflow finished")
        );
    }

    #[test]
    fn closes_open_subagent_and_keeps_live_text_as_result() {
        let mut record = SubagentRecord {
            agent_id: "a1".into(),
            status: "running".into(),
            live_text: Some("partial answer".into()),
            ..Default::default()
        };
        assert!(close_subagent_record(&mut record, Some(7)));
        assert_eq!(record.status, "cancelled");
        assert_eq!(record.result.as_deref(), Some("partial answer"));
        assert!(record.live_text.is_none());
        assert_eq!(record.completed_at, Some(7));
        assert!(!close_subagent_record(&mut record, Some(8)));
    }

    #[test]
    fn sanitizes_template_literal_labels_and_titles() {
        let mut record = workflow("running");
        record.agents[0].label = "audit:${slice.id}".into();
        record.phases[0].title = "Phase ${idx}".into();
        sanitize_workflow_record(&mut record);
        assert_eq!(record.agents[0].label, "Agent 1");
        assert_eq!(record.phases[0].title, "");

        let mut subagent = SubagentRecord {
            agent_id: "wf-1:audit".into(),
            status: "running".into(),
            title: Some("audit:${slice.id}".into()),
            agent_type: Some("berry-audit".into()),
            ..Default::default()
        };
        sanitize_subagent_record(&mut subagent);
        assert_eq!(subagent.title.as_deref(), Some("berry-audit"));
    }
}
