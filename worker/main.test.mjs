import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import activate from './main.mjs'

test('session activity includes turns older than the 50-turn conversation preview', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-insights-test-'))
  const previousProfile = process.env.USERPROFILE
  const previousData = process.env.ORCA_USER_DATA_PATH
  const id = '01234567-89ab-cdef-0123-456789abcdef'
  try {
    process.env.USERPROFILE = root
    process.env.ORCA_USER_DATA_PATH = join(root, 'orca')
    const dir = join(root, '.codex', 'sessions')
    await mkdir(dir, { recursive: true })
    const records = []
    for (let i = 0; i < 51; i++) {
      const turn_id = `turn-${i}`
      records.push({ type: 'event_msg', timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), payload: { type: 'task_started', turn_id, model_context_window: 1000 } })
      records.push({ type: 'response_item', payload: { type: 'function_call', name: i === 0 ? 'old-tool' : 'exec', call_id: `call-${i}`, arguments: i === 0 ? JSON.stringify({ cmd: "Get-Content 'C:/project/skills/old-skill/SKILL.md'" }) : JSON.stringify({ cmd: "python -c \"print('C:/project/skills/fake-skill/SKILL.md')\"" }) } })
      records.push({ type: 'token_usage_record', payload: { response_id: `response-${i}`, model: i === 0 ? 'old-model' : 'current-model', usage: { input_tokens: i + 1, cached_input_tokens: 0, output_tokens: 1 } } })
      if (i === 0) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: { 'src/old.ts': { unified_diff: '+hello' } } } } })
      if (i === 0) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: { 'src/old.ts': { unified_diff: '-old\n+new' }, 'src/unknown.ts': {}, 'src/partial.ts': { unified_diff: '+one' } } } } })
      if (i === 0) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'unknown', changes: { 'src/partial.ts': { unified_diff: '+uncertain' } } } } })
      if (i === 0) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'failed', changes: { 'src/old.ts': { unified_diff: '+ignored' } } } } })
      if (i === 50) records.push({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-50', input: '*** Begin Patch\n*** Update File: C:/Project/latest.ts\n@@\n+one\n*** End Patch' } })
      if (i === 50) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: { 'C:\\Project\\latest.ts': { unified_diff: '+one' } } } } })
      if (i === 50) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: [{ path: 'C:/Project/latest.ts', unified_diff: '-old\n+new' }] } } })
      if (i === 0) records.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['cmd', '/c', 'exit 1'], exit_code: 1, status: 'failed' } } })
    }
    await writeFile(join(dir, `rollout-test-${id}.jsonl`), records.map((record) => JSON.stringify(record)).join('\n'))
    const handlers = {}
    activate({ panels: { handle(name, fn) { handlers[name] = fn } } })
    const result = await handlers['codex.metrics']({ sessionId: id })
    assert.equal(result.history.length, 50)
    assert.equal(result.historyTruncated, true)
    assert.deepEqual(result.sessionActivity.tools, [{ name: 'old-tool', count: 1 }, { name: 'exec', count: 50 }, { name: 'apply_patch', count: 1 }])
    assert.deepEqual(result.sessionActivity.skills, ['old-skill'])
    assert.equal(result.sessionActivity.failedCommands, 1)
    assert.equal(result.sessionActivity.failedActivities[0].exitCode, 1)
    assert.deepEqual(result.sessionActivity.models, ['old-model', 'current-model'])
    assert.equal(result.sessionActivity.llmRequests, 51)
    assert.deepEqual(result.sessionActivity.files, ['src/old.ts', 'src/unknown.ts', 'src/partial.ts', 'C:/Project/latest.ts'])
    assert.deepEqual(result.sessionActivity.recordedEdits, { 'src/old.ts': { added: 2, removed: 1 }, 'C:/Project/latest.ts': { added: 2, removed: 1 } })
    assert.deepEqual(result.history[0].files, ['C:/Project/latest.ts'])
    assert.deepEqual(result.history[0].fileStats['C:/Project/latest.ts'], { added: 2, removed: 1 })
    assert.equal(result.sessionActivity.durationMs, 50 * 60000)
    assert.deepEqual(result.context, { input: 51, capacity: 1000 })
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
    if (previousData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previousData
    await rm(root, { recursive: true, force: true })
  }
})

test('remote handlers reject invalid identifiers before invoking the CLI', async () => {
  const handlers = {}
  activate({ panels: { handle(name, fn) { handlers[name] = fn } } })
  await assert.rejects(() => handlers['remote.agents']({ environment: '--help' }), /Invalid remote identifier/)
  await assert.rejects(() => handlers['remote.read']({ environment: '11111111-1111-1111-1111-111111111111', session: '../bad' }), /Invalid remote identifier/)
})

test('remote metrics resolve the Orca session to the recorded Codex session', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'session-insights-metrics-'))
  const previousData = process.env.ORCA_USER_DATA_PATH
  const previousProfile = process.env.USERPROFILE
  const orcaId = '11111111-1111-1111-1111-111111111111'
  const codexId = '22222222-2222-2222-2222-222222222222'
  try {
    process.env.ORCA_USER_DATA_PATH = root
    process.env.USERPROFILE = root
    const db = new DatabaseSync(join(root, 'agent-session-domain.db'))
    db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(orcaId, JSON.stringify({ provider: 'codex', providerHandleChain: [{ handle: { threadId: codexId } }] }))
    db.close()
    const dir = join(root, '.codex', 'sessions')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `rollout-test-${codexId}.jsonl`), JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'one', model_context_window: 1000 } }) + '\n')
    const handlers = {}
    activate({ panels: { handle(name, fn) { handlers[name] = fn } }, host: { has(name) { return name === 'agent.listSessions' }, async call() { return { sessions: [{ sessionId: codexId, agent: 'codex', branch: 'main', messageCount: 7 }] } } } })
    const result = await handlers['metrics.byOrcaSession']({ session: orcaId })
    assert.equal(result.metrics.turns, 1)
    assert.equal(result.providerId, codexId)
    assert.equal(result.metadata.branch, 'main')
    assert.equal(result.metadata.messageCount, 7)
    assert.equal(await handlers['metrics.byOrcaSession']({ session: '33333333-3333-3333-3333-333333333333' }), null)
  } finally {
    if (previousData === undefined) delete process.env.ORCA_USER_DATA_PATH; else process.env.ORCA_USER_DATA_PATH = previousData
    if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile
    await rm(root, { recursive: true, force: true })
  }
})
