import { TOOL_SEMANTICS_V1 } from '@berry/protocol/toolSemantics'

// Negotiate once per hub, not per row. REST, SSE and replayed cache hits
// share the same renderer without changing message hashes or view revisions.
export function toolSemanticsFeature() {
    return process.env.BERRY_TOOL_SEMANTICS === '1' ? { toolSemantics: TOOL_SEMANTICS_V1 } : {}
}
