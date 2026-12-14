import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { restoreAgentDirectory, type AgentDirectorySection } from '@berry/protocol/agentDirectory'
import { projectAgentDirectory } from '../src/web/agentDirectory'

// Deterministic cross-language contract samples. The runner payload is the input;
// the actual production projector, not a hand-maintained JSON example, is the oracle.
const rows: Array<[string, AgentDirectorySection, object]> = [
    ['dsh', 'models', { catalogRevision: 8, availableModels: [
        { modelId: '["provider", "模型-α"]', name: '中文', sourceId: 'gateway-1', reasoningEfforts: [{ value: 'max' }] },
        { modelId: 'offline', available: false, unavailableReason: 'missing' }
    ], currentModelId: null, currentEffortId: null, effortOptions: [] }],
    ['codex', 'models', { models: [{ id: 'opaque', displayName: 'Demo', isDefault: true, supportedReasoningEfforts: ['low', 'high'], serviceTiers: ['fast'] }] }],
    ['claude', 'models', { availableModels: [{ value: 'src_abc:family-v1', effortLevels: [], displayName: 'Alias' }] }],
    ['pi', 'models', { availableModels: [{ modelId: 'same', provider: 'one', thinkingLevelMap: { low: null } }, { modelId: 'same', provider: 'two' }] }],
    ['cursor', 'models', { availableModels: [{ modelId: 'base' }], parameterized: true, cliModelSkus: [{ modelId: 'base[fast]' }] }],
    ['opencode', 'efforts', { currentModelId: 'old', targetModelId: 'new', options: [{ value: 'max', name: 'Max' }] }],
    ['opencode', 'variants', { variants: { 'provider/sku': ['low', 'high'] } }],
    ['kimi', 'efforts', { options: [], currentValue: null }],
    ['hermes', 'models', { success: false, error: 'unavailable' }]
]
const cases = rows.map(([flavor, section, value]) => {
    const scope = flavor === 'claude' || section === 'variants' ? 'machine' : 'session'
    const raw = { success: true, ...value }
    const directory = projectAgentDirectory(scope, 'fixture', flavor, section, raw)
    assert.deepEqual(restoreAgentDirectory(directory), raw)
    return { directory, raw }
})
const file = new URL('../../shared/src/agentDirectory.fixtures.json', import.meta.url)
const body = JSON.stringify(cases, null, 2) + '\n'
if (process.argv.includes('--check')) assert.equal(readFileSync(file, 'utf8'), body, 'Agent directory fixtures are stale')
else writeFileSync(file, body)
