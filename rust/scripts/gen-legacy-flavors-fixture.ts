// Generate the frozen legacy flavor-capability fixture for Berry 2.1 `2.1-W0-06`.
//
// Reads `shared/src/flavors.ts` (the pre-Rust flavor trait table) and writes
// `rust/docs/parity/fixtures/legacy-flavors.json`. This is the static input
// for `2.1-W1-06`'s `agent-profile` / runtime capability set (PR-P2) and the
// `WB-P2` flavor availability table.
//
// Run from the repo root:
//   bun rust/scripts/gen-legacy-flavors-fixture.ts

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as F from '../../shared/src/flavors.ts'

const root = resolve(import.meta.dir, '../..')
const targets: Record<string, unknown> = {}

for (const key of F.AGENT_FLAVORS) {
    const t = F.Flavors[key]
    targets[key] = {
        label: t.label,
        creatable: t.creatable,
        steering: t.steering
            ? {
                  activeTurnState: t.steering.activeTurnState,
                  supportsSessionGate: typeof t.steering.supportsSession === 'function',
              }
            : null,
        capabilities: [...t.capabilities],
        permissionModes: [...t.permissionModes],
        permissionReplyStyle: t.permissionReplyStyle,
        decisionToolNamePrefix: t.decisionToolNamePrefix,
        permissionCreateFormModeSource: t.permissionCreateFormModeSource,
        yoloPermissionMode: t.yoloPermissionMode,
        yoloToggleMigrationMode: t.yoloToggleMigrationMode,
        effort: t.effort
            ? {
                  wireField: t.effort.wireField,
                  valueSource: t.effort.valueSource,
                  hasCreateField: t.effort.field !== null,
                  displayWireField: t.effort.displayWireField,
                  defaultWhenUnset: t.effort.defaultWhenUnset,
                  withModelChange: t.effort.withModelChange,
              }
            : null,
        modelField: t.modelField
            ? { kind: (t.modelField as { kind?: string }).kind ?? null }
            : null,
        settingsFieldCount: t.settingsFields.length,
    }
}

const out = {
    kind: 'berry-2.1-legacy-flavors-fixture',
    generatedBy: 'rust/scripts/gen-legacy-flavors-fixture.ts',
    source: 'shared/src/flavors.ts',
    note: 'Frozen pre-Rust flavor capability table (W0-06 salvage). Rust counterpart: rust/crates/berry-runner/src/flavors.rs (launch recipes) + the 2.1-W1-06 runtime capability set. Never hand-edit; regenerate from shared/src/flavors.ts until shared/ retires.',
    order: [...F.AGENT_FLAVORS],
    creatable: [...F.CREATABLE_AGENT_FLAVORS],
    steeringSupported: [...F.STEERING_SUPPORTED_FLAVORS],
    flavors: targets,
}

const path = resolve(root, 'rust/docs/parity/fixtures/legacy-flavors.json')
writeFileSync(path, JSON.stringify(out, null, 2) + '\n')
console.log(`ok: ${F.AGENT_FLAVORS.length} flavors -> ${path.slice(root.length + 1)}`)