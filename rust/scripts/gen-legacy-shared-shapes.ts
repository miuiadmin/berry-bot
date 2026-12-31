// Generate the frozen legacy shared-contract shape fixture for Berry 2.1 `2.1-W0-06`.
//
// Reads the still-present `shared/src/agentDirectory.ts` (AgentProfile /
// AgentDirectory runtime capability contract → `PR-P2`, `WB-P2`) and
// `shared/src/modelCatalog.ts` (gateway/model catalog shapes → `WB-P2`,
// `HB-P5`) and writes `rust/docs/parity/fixtures/legacy-shared-shapes.json`.
//
// Run from the repo root (needs `shared/node_modules` for `zod`, i.e. `bun install`):
//   bun rust/scripts/gen-legacy-shared-shapes.ts

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as A from '../../shared/src/agentDirectory.ts'
import * as M from '../../shared/src/modelCatalog.ts'

const root = resolve(import.meta.dir, '../..')

const keysOf = (schema: unknown): string[] | null => {
    const shape = (schema as { shape?: Record<string, unknown> } | null)?.shape
    return shape ? Object.keys(shape) : null
}

const flavors = ['claude', 'codex', 'dsh', 'pi', 'opencode', 'agy', 'grok', 'kimi', 'cursor', 'copilot', 'hermes', 'zcode', 'berry']
const directoryFields: Record<string, readonly (string | null)[]> = {}
for (const flavor of flavors) {
    for (const section of ['models', 'efforts', 'variants'] as const) {
        directoryFields[`${flavor}.${section}`] = A.directoryFields(flavor, section)
    }
}

const out = {
    kind: 'berry-2.1-legacy-shared-shapes-fixture',
    generatedBy: 'rust/scripts/gen-legacy-shared-shapes.ts',
    sources: ['shared/src/agentDirectory.ts', 'shared/src/modelCatalog.ts'],
    note: 'Frozen pre-Rust contract shapes (W0-06 salvage). Rust counterpart: 2.1-W1-06 runtime capability set / agent-profile (PR-P2) and the model catalog / directory work (WB-P2, HB-P5). Never hand-edit; regenerate while shared/ exists.',
    agentDirectory: {
        schemaKeys: {
            AgentCapabilities: keysOf(A.AgentCapabilitiesSchema),
            AgentProfile: keysOf(A.AgentProfileSchema),
            AgentDirectory: keysOf(A.AgentDirectorySchema),
        },
        constants: {
            sections: ['models', 'efforts', 'variants'],
            scopes: ['session', 'machine'],
            contract: 1,
        },
        directoryFields,
        semantics: {
            'capabilities': 'hints for presenting existing controls, never grants or client-supplied policy',
            'profile': 'contract=1 + flavor + capabilities + sessionId',
            'directory': 'contract + flavor + capabilities + scope + id + section + success + hasItems + items[{id,label?,extra}] + meta',
            'restoreAgentDirectory': 'bridge existing pickers without a second copy of the native response on the wire',
            'directoryFields': '[listKey, valueKey, nameKey] per flavor+section (null listKey = no list)',
        },
    },
    modelCatalog: {
        constants: {
            sourceIdPattern: String(M.MODEL_SOURCE_ID_PATTERN),
            catalogIdPattern: String(M.MODEL_CATALOG_ID_PATTERN),
            dshRoutePrefix: M.CATALOG_DSH_ROUTE_PREFIX,
            dshRoutePattern: String(M.CATALOG_DSH_ROUTE_PATTERN),
            dshKeyEnvPrefix: M.CATALOG_DSH_KEY_ENV_PREFIX,
            dshKeyEnvPattern: String(M.CATALOG_DSH_KEY_ENV_PATTERN),
            agents: [...M.MODEL_CATALOG_AGENTS],
            protocols: [...M.DSH_PROTOCOLS],
            defaultProtocol: M.DSH_DEFAULT_PROTOCOL,
            readVersion: M.MODEL_CATALOG_READ_VERSION,
        },
        schemaKeys: {
            ModelCatalogSource: keysOf(M.ModelCatalogSourceSchema),
            ModelCatalogModel: keysOf(M.ModelCatalogModelSchema),
            ModelCatalogMachineAgent: keysOf(M.ModelCatalogMachineAgentSchema),
            ModelCatalogMachine: keysOf(M.ModelCatalogMachineSchema),
            ModelCatalog: keysOf(M.ModelCatalogSchema),
            CollectModelSetupRequest: keysOf(M.CollectModelSetupRequestSchema),
            CollectModelSetupResponse: keysOf(M.CollectModelSetupResponseSchema),
        },
    },
}

const path = resolve(root, 'rust/docs/parity/fixtures/legacy-shared-shapes.json')
writeFileSync(path, JSON.stringify(out, null, 2) + '\n')
console.log(`ok -> ${path.slice(root.length + 1)}`)