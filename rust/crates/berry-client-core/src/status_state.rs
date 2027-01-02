//! Derived unified session status projection for [`crate::state::SessionState`]
//! (W5-6 / `2.2-W1-01`). Status is derived on demand from the shared
//! `berry_domain::SessionProjection`; the client no longer mirrors the 10
//! facet maps inside `SessionStatusState` (only the notice registry lives in
//! `status_state.notices`).

use crate::state::SessionState;

impl SessionState {
    /// Rebuild the shared projection from the persisted mirror fields (used
    /// after loading state from storage or after a snapshot overlay).
    pub(crate) fn rebuild_status_state(&mut self) {
        self.rebuild_projection_from_mirrors();
    }
}
