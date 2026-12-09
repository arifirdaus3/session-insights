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
    const latestFiles = result.history[0].activityGroups.flatMap((group) => group.activities).filter((activity) => activity.kind === 'file')
    assert.ok(latestFiles.some((activity) => activity.output === '+one'))
    assert.ok(latestFiles.some((activity) => activity.output === '-old\n+new'))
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

test('opencode sessions expose metrics, activity, and command output', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'session-insights-opencode-'))
  const previousData = process.env.XDG_DATA_HOME
  const previousCache = process.env.XDG_CACHE_HOME
  const previousOrca = process.env.ORCA_USER_DATA_PATH
  const orcaId = '44444444-4444-4444-4444-444444444444'
  const id = 'ses_test0000000000000000000000'
  try {
    process.env.XDG_DATA_HOME = join(root, 'data')
    process.env.XDG_CACHE_HOME = join(root, 'cache')
    process.env.ORCA_USER_DATA_PATH = join(root, 'orca')
    await mkdir(join(root, 'data', 'opencode'), { recursive: true })
    await mkdir(join(root, 'cache', 'opencode'), { recursive: true })
    await mkdir(join(root, 'orca'), { recursive: true })
    await writeFile(join(root, 'cache', 'opencode', 'models.json'), JSON.stringify({ provider: { models: { model: { limit: { context: 1000 } } } } }))
    const db = new DatabaseSync(join(root, 'data', 'opencode', 'opencode.db'))
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, time_created INTEGER, time_updated INTEGER)')
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)')
    db.exec('CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(message_id, ordinal))')
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, 65, 19, 2, 190, 1000, 5000)
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-user', id, 'user', 1, 1000, 1000, JSON.stringify({ text: 'Do work' }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-a1', id, 'assistant', 2, 1500, 1500, JSON.stringify({ model: { id: 'model', providerID: 'provider' }, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 90 } }, time: { created: 1500, completed: 2000 } }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-a4', id, 'assistant', 3, 2050, 2050, JSON.stringify({ model: { id: 'model', providerID: 'provider' }, tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0 } }, time: { created: 2050, completed: 2100 } }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-a3', id, 'assistant', 4, 2100, 2100, JSON.stringify({ model: { id: 'model', providerID: 'provider' }, tokens: { input: 30, output: 3, reasoning: 0, cache: { read: 0 } }, time: { created: 2100, completed: 2500 } }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-a2', id, 'assistant', 5, 2600, 2600, JSON.stringify({ model: { id: 'model', providerID: 'provider' }, tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 100 } }, time: { created: 2600, completed: 3000 } }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg-idle', id, 'idle', 6, 3500, 3500, JSON.stringify({ time: { created: 3500 }, outcome: 'succeeded' }))
    const parts = [
      ['msg-a1', 0, 'text', null, { type: 'text', text: 'Working' }],
      ['msg-a1', 1, 'tool', 'call-1', { type: 'tool', id: 'call-1', name: 'shell', state: { status: 'completed', input: { command: 'echo hi' }, content: [{ type: 'text', text: 'hi' }], metadata: { exit: 0 } }, time: { created: 1500, completed: 1700 } }],
      ['msg-a1', 2, 'tool', 'call-2', { type: 'tool', id: 'call-2', name: 'edit', state: { status: 'completed', input: { path: 'C:/project/a.ts' }, metadata: { files: [{ file: 'C:/project/a.ts', patch: '@@\n-old\n+new\n+another' }] } } }],
      ['msg-a1', 3, 'tool', 'call-4', { type: 'tool', id: 'call-4', name: 'edit', state: { status: 'completed', input: { path: 'C:/project/b.ts' }, metadata: { files: [{ file: 'C:/project/b.ts', patch: '@@\n+line' }] } } }],
      ['msg-a4', 0, 'tool', 'call-3', { type: 'tool', id: 'call-3', name: 'skill', state: { status: 'completed', input: { id: 'ui' }, content: [{ type: 'text', text: '<skill_content name="ui">' }] } }],
      ['msg-a4', 1, 'tool', 'call-5', { type: 'tool', id: 'call-5', name: 'read', state: { status: 'completed', input: { path: 'C:/project/skills/foo/SKILL.md' }, content: [{ type: 'text', text: 'skill' }] } }],
      ['msg-a3', 0, 'tool', 'call-6', { type: 'tool', id: 'call-6', name: 'edit', state: { status: 'completed', input: { path: 'C:/project/c.ts' }, metadata: { files: [{ file: 'C:/project/c.ts', patch: '@@\n+x\n+y' }] } } }],
      ['msg-a2', 0, 'text', null, { type: 'text', text: 'Done' }],
    ]
    for (const [messageId, ordinal, type, callId, data] of parts) {
      db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(messageId, id, ordinal, type, callId, 1500, 1500, JSON.stringify(data))
    }
    db.close()
    const orca = new DatabaseSync(join(root, 'orca', 'agent-session-domain.db'))
    orca.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    orca.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(orcaId, JSON.stringify({ provider: 'opencode2', providerHandleChain: [{ handle: { nativeId: id } }] }))
    orca.close()
    const handlers = {}
    activate({ panels: { handle(name, fn) { handlers[name] = fn } }, host: { has(name) { return name === 'agent.listSessions' }, async call() { return { sessions: [{ sessionId: id, agent: 'opencode2', branch: 'main', messageCount: 4 }] } } } })
    const result = await handlers['session.metrics']({ sessionId: id, agent: 'opencode2' })
    assert.equal(result.turns, 1)
    assert.equal(result.history[0].request, 'Do work')
    assert.equal(result.history[0].response, 'Done')
    assert.equal(result.history[0].requests.length, 4)
    assert.deepEqual(result.history[0].requests[0], { id: 'msg-a1', model: 'provider/model', input: 100, cached: 90, output: 7, total: 107 })
    assert.deepEqual(result.history[0].requests[1], { id: 'msg-a4', model: 'provider/model', input: 5, cached: 0, output: 1, total: 6 })
    assert.deepEqual(result.history[0].requests[2], { id: 'msg-a3', model: 'provider/model', input: 30, cached: 0, output: 3, total: 33 })
    assert.deepEqual(result.history[0].requests[3], { id: 'msg-a2', model: 'provider/model', input: 120, cached: 100, output: 10, total: 130 })
    assert.deepEqual(result.history[0].files, ['C:/project/a.ts', 'C:/project/b.ts', 'C:/project/c.ts'])
    assert.deepEqual(result.history[0].fileStats['C:/project/a.ts'], { added: 2, removed: 1 })
    assert.deepEqual(result.history[0].fileStats['C:/project/b.ts'], { added: 1, removed: 0 })
    assert.deepEqual(result.history[0].fileStats['C:/project/c.ts'], { added: 2, removed: 0 })
    assert.deepEqual(result.history[0].activityGroups.map((group) => [group.name, group.activities.length]), [['shell, edit', 3], ['skill, read', 2], ['edit', 1]])
    assert.deepEqual(result.history[0].activityGroups[1].activities.map((activity) => [activity.kind, activity.text]), [['tool', 'ui'], ['tool', 'C:/project/skills/foo/SKILL.md']])
    assert.deepEqual(result.sessionActivity.tools, [{ name: 'shell', count: 1 }, { name: 'edit', count: 3 }, { name: 'skill', count: 1 }, { name: 'read', count: 1 }])
    assert.deepEqual(result.sessionActivity.skills, ['ui', 'foo'])
    assert.deepEqual(result.sessionActivity.files, ['C:/project/a.ts', 'C:/project/b.ts', 'C:/project/c.ts'])
    assert.deepEqual(result.sessionActivity.recordedEdits, { 'C:/project/a.ts': { added: 2, removed: 1 }, 'C:/project/b.ts': { added: 1, removed: 0 }, 'C:/project/c.ts': { added: 2, removed: 0 } })
    assert.equal(result.sessionActivity.failedCommands, 0)
    assert.equal(result.sessionActivity.llmRequests, 4)
    assert.deepEqual(result.sessionActivity.models, ['provider/model'])
    assert.deepEqual(result.context, { input: 120, capacity: 1000 })
    assert.deepEqual(result.tokenUsage, { totalTokens: 276, inputTokens: 255, cachedTokens: 190, outputTokens: 21 })
    assert.equal(result.sessionActivity.durationMs, 4000)
    const openCodeFiles = result.history[0].activityGroups.flatMap((group) => group.activities).filter((activity) => activity.kind === 'file')
    assert.ok(openCodeFiles.some((activity) => activity.text === 'C:/project/a.ts' && activity.output === '@@\n-old\n+new\n+another'))
    assert.deepEqual(await handlers['command.output']({ sessionId: id, itemId: 'call-1' }), { output: 'hi', truncated: false })
    assert.deepEqual(await handlers['command.output']({ sessionId: id, itemId: 'call-5' }), { output: 'skill', truncated: false })
    assert.deepEqual(await handlers['command.detail']({ sessionId: id, itemId: 'call-1' }), { command: 'echo hi', truncated: false })
    const mapped = await handlers['metrics.byOrcaSession']({ session: orcaId })
    assert.equal(mapped.metrics.turns, 1)
    assert.equal(mapped.providerId, id)
    assert.equal(mapped.metadata.agent, 'opencode2')
    assert.equal(await handlers['session.metrics']({ sessionId: 'ses_missing', agent: 'opencode2' }), null)
  } finally {
    if (previousData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previousData
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previousCache
    if (previousOrca === undefined) delete process.env.ORCA_USER_DATA_PATH; else process.env.ORCA_USER_DATA_PATH = previousOrca
    await rm(root, { recursive: true, force: true })
  }
})

test('codex maps image, extension, and nested tools to tool activities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-insights-codex-tools-'))
  const previousProfile = process.env.USERPROFILE
  const previousData = process.env.ORCA_USER_DATA_PATH
  const id = '01234567-89ab-cdef-0123-456789abcdef'
  try {
    process.env.USERPROFILE = root
    process.env.ORCA_USER_DATA_PATH = join(root, 'orca')
    const dir = join(root, '.codex', 'sessions')
    await mkdir(dir, { recursive: true })
    const records = [
      { type: 'event_msg', timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0)).toISOString(), payload: { type: 'task_started', turn_id: 'turn-1', model_context_window: 1000 } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call-1', input: 'const r = await tools.view_image({path:"C:/project/contact.jpg"}); text(r)' } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ImageView', id: 'img-1', path: 'file:///C:/project/contact.jpg' } } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'ok' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call-2', input: 'const r = await tools.web__run({search_query:[{"q":"hello"}]}); text(r)' } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', id: 'ext-1', query: 'hello', results: [{}, {}] } } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: 'ok' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call-3', input: 'const r = await tools.update_goal({status:"complete"}); text(r)' } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-3', output: 'ok' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call-4', input: 'text(ALL_TOOLS.filter(x => true))' } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-4', output: 'ok' } },
      { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done' } },
    ]
    await writeFile(join(dir, `rollout-test-${id}.jsonl`), records.map((record) => JSON.stringify(record)).join('\n'))
    const handlers = {}
    activate({ panels: { handle(name, fn) { handlers[name] = fn } } })
    const result = await handlers['session.metrics']({ sessionId: id, agent: 'codex' })
    assert.equal(result.turns, 1)
    assert.equal(result.history[0].response, 'Done')
    assert.deepEqual(result.history[0].activityGroups.map((group) => [group.name, group.activities.map((activity) => [activity.kind, activity.name ?? null, activity.text, activity.status])]), [
      ['exec', [['tool', 'view_image', 'C:/project/contact.jpg', 'success']]],
      ['exec', [['tool', 'web.search', 'hello', 'success']]],
      ['exec', [['tool', 'update_goal', 'complete', 'success']]],
      ['exec', []],
    ])
    assert.deepEqual(result.sessionActivity.tools, [{ name: 'exec', count: 4 }])
    assert.deepEqual(await handlers['command.output']({ sessionId: id, itemId: 'ext-1' }), { output: '[\n  {},\n  {}\n]', truncated: false })
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
    if (previousData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previousData
    await rm(root, { recursive: true, force: true })
  }
})
