//! Event-stream fault injection (drop / duplicate / reorder / seq gap).
//!
//! Applied to a [`crate::trace::golden_trace`] or any `Vec<BerryEvent>` so
//! every consumer (store, client-core, wasm) is exercised on the same
//! damaged streams. Faults are applied sequentially by index on the stream's
//! *current* shape, so a plan is deterministic.

use berry_protocol::BerryEvent;

/// One fault operation, addressed by position in the current stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FaultControl {
    /// Remove the event at `index`.
    Drop { index: usize },
    /// Duplicate the event at `index` right after itself (same `event_id` —
    /// a consumer's idempotency / dedup gate must ignore the second copy).
    Duplicate { index: usize },
    /// Swap the events at `a` and `b`.
    Swap { a: usize, b: usize },
    /// Move the event at `from` so it lands at `to` (`to` in 0..=len-1).
    Move { from: usize, to: usize },
    /// Increase `seq` of the event at `index` by `gap` (leaves a hole for the
    /// cursor gap / `needs_resync` path).
    SeqGap { index: usize, gap: i64 },
    /// Clear `epoch` and `seq` of the event at `index` (producer-shaped
    /// event that must apply without moving the cursor).
    StripCursor { index: usize },
}

/// Apply `faults` in order to a cloned copy of `events`.
///
/// Out-of-range indices are ignored (tests stay panic-free when a prior fault
/// removed an element).
pub fn apply_faults(events: &[BerryEvent], faults: &[FaultControl]) -> Vec<BerryEvent> {
    let mut out = events.to_vec();
    for fault in faults {
        match *fault {
            FaultControl::Drop { index } => {
                if index < out.len() {
                    out.remove(index);
                }
            }
            FaultControl::Duplicate { index } => {
                if index < out.len() {
                    let copy = out[index].clone();
                    out.insert(index + 1, copy);
                }
            }
            FaultControl::Swap { a, b } => {
                if a < out.len() && b < out.len() {
                    out.swap(a, b);
                }
            }
            FaultControl::Move { from, to } => {
                if from < out.len() && to < out.len() {
                    let item = out.remove(from);
                    out.insert(to, item);
                }
            }
            FaultControl::SeqGap { index, gap } => {
                if let Some(event) = out.get_mut(index)
                    && let Some(seq) = event.seq
                {
                    event.seq = Some(seq + gap);
                }
            }
            FaultControl::StripCursor { index } => {
                if let Some(event) = out.get_mut(index) {
                    event.epoch = None;
                    event.seq = None;
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trace::golden_trace;

    #[test]
    fn duplicate_keeps_the_same_event_id_adjacent() {
        let trace = golden_trace();
        let damaged = apply_faults(&trace, &[FaultControl::Duplicate { index: 2 }]);
        assert_eq!(damaged.len(), trace.len() + 1);
        assert_eq!(damaged[2].event_id, damaged[3].event_id);
        assert_eq!(damaged[2].seq, damaged[3].seq);
    }

    #[test]
    fn drop_removes_the_indexed_event_and_swap_reorders() {
        let trace = golden_trace();
        let dropped = apply_faults(&trace, &[FaultControl::Drop { index: 0 }]);
        assert_eq!(dropped.len(), trace.len() - 1);
        assert_eq!(dropped[0].seq, Some(2));

        let swapped = apply_faults(&trace, &[FaultControl::Swap { a: 0, b: 1 }]);
        assert_eq!(swapped[0].seq, Some(2));
        assert_eq!(swapped[1].seq, Some(1));
    }

    #[test]
    fn seq_gap_and_strip_cursor_mutate_only_the_selected_event() {
        let trace = golden_trace();
        let gapped = apply_faults(&trace, &[FaultControl::SeqGap { index: 3, gap: 5 }]);
        assert_eq!(gapped[3].seq, Some(trace[3].seq.unwrap() + 5));
        assert_eq!(gapped[2].seq, trace[2].seq);

        let stripped = apply_faults(&trace, &[FaultControl::StripCursor { index: 4 }]);
        assert_eq!(stripped[4].epoch, None);
        assert_eq!(stripped[4].seq, None);
    }

    #[test]
    fn move_lifts_one_event_to_a_new_position() {
        let trace = golden_trace();
        let moved = apply_faults(&trace, &[FaultControl::Move { from: 0, to: 2 }]);
        assert_eq!(moved[0].seq, Some(2));
        assert_eq!(moved[1].seq, Some(3));
        assert_eq!(moved[2].seq, Some(1));
    }
}
