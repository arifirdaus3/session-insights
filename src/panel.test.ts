import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mount, mockHost } from 'orca/testing'
import * as panel from './panel'

test('Negative Case: failed command shows output only after it is expanded', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'test-session', title: 'Test agent', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'command.output': { output: 'error details\nsecond line', truncated: true },
    'command.detail': { command: 'echo hello\nexit 1', truncated: false },
    'session.metrics': { turns: 1, sessionActivity: { tools: [{ name: 'exec', count: 4 }], skills: ['ui', 'typescript'], failedCommands: 1, failedActivities: [{ kind: 'command', text: 'echo hello', truncated: true, status: 'failed', exitCode: 1, duration: 0.2, itemId: 'exec-1', hasOutput: true }], models: ['example-model'], llmRequests: 51, files: ['src/old.ts'], recordedEdits: { 'src/old.ts': { added: 2, removed: 1 } }, durationMs: 7200000 }, context: { input: 80, capacity: 1000 }, tokenUsage: { totalTokens: 100, inputTokens: 80, cachedTokens: 30, outputTokens: 20 }, historyTruncated: false, history: [{ id: 'turn-1', startedAt: 1796650000000, request: 'Hello', response: 'Done', llmRequests: 1, contextWindow: 1000, requests: [{ id: 'request-1', input: 80, cached: 30, output: 20 }], tools: [], files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], fileStats: {}, skills: [], activities: [], activityGroups: [{ name: 'exec', activities: [{ kind: 'command', text: 'echo hello\nexit 1', status: 'failed', exitCode: 1, duration: 0.2, itemId: 'exec-1', hasOutput: true, stats: null }] }] }] }
  } })
  const view = await mount(panel, { host })

  await view.toggle({ type: 'Collapsible', text: /Test agent/ })

  assert.ok(view.find({ type: 'Text', text: '8.0%' }))
  assert.ok(view.find({ type: 'Badge', text: /exec.*4/ }))
  assert.ok(view.find({ type: 'Badge', text: 'typescript' }))
  assert.ok(view.find({ type: 'Badge', text: 'example-model' }))
  assert.ok(view.find({ type: 'Text', text: '51' }))
  assert.ok(view.find({ type: 'Text', text: '2h' }))
  assert.equal(view.find({ type: 'Text', text: /\+\s*2/ })?.props.tone, 'success')
  assert.equal(view.find({ type: 'Text', text: /−\s*1/ })?.props.tone, 'danger')
  await view.toggle({ type: 'Collapsible', label: 'Changed files · 1' })
  assert.ok(view.find({ type: 'Text', text: 'old.ts' }))
  assert.ok(view.find({ type: 'Text', text: 'src/' }))
  assert.ok(view.find({ type: 'Text', text: 'TS' }))
  assert.ok(view.find({ type: 'Text', text: 'Recorded edits · not final diff' }))
  assert.equal(view.find({ type: 'Button', text: /Non-zero exits.*1/ })?.props.tone, 'danger')
  await view.press({ type: 'Button', text: /Non-zero exits.*1/ })
  await view.press({ type: 'ListItem', text: /echo hello/ })
  assert.ok(view.find({ type: 'CodeView', text: /echo hello/ }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Output' }))
  await view.toggle({ type: 'Collapsible', label: 'Output' })
  assert.ok(view.find({ type: 'CodeView', text: /error details/ }))
  await view.press({ type: 'Button', text: /Non-zero exits.*1/ })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  assert.ok(view.find({ type: 'Text', text: /a\.ts · b\.ts · \+1 file/ }))
  assert.ok(view.find({ type: 'Text', text: '1 non-zero exit' }))
  assert.ok(view.find({ type: 'Text', text: /request · 0 tools · 3 files/ }))
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  await view.toggle({ type: 'Collapsible', label: 'Activity · 1 command' })
  assert.equal(view.find({ type: 'Collapsible', label: /Commands ·/ }), null)
  await view.press({ type: 'ListItem', text: /echo hello/ })
  assert.ok(view.find({ type: 'CodeView', text: /echo hello/ }))
  assert.equal(view.find({ type: 'CodeView', text: /error details/ }), null)
  assert.equal(host.callsOf('plugin.request').filter((call) => (call as { name?: string }).name === 'command.output').length, 1)
  await view.toggle({ type: 'Collapsible', label: 'Output' })
  assert.ok(view.find({ type: 'CodeView', text: /error details/ }))
  assert.ok(view.find({ type: 'Text', text: 'Output truncated; copying uses the available text.' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})



test('Edge Case: a long conversation opens without exceeding layout limits', async () => {
  const activity = { kind: 'command', text: 'echo hello', status: 'success', exitCode: 0, duration: 0.2, stats: null }
  const history = Array.from({ length: 50 }, (_, index) => ({ id: `turn-${index}`, request: 'Hello', response: 'Done', llmRequests: 1, contextWindow: 1000, requests: [{ id: `request-${index}`, input: 80, cached: 30, output: 20 }], tools: [], files: [], fileStats: {}, skills: [], activities: [], activityGroups: [{ name: 'exec', activities: Array.from({ length: 100 }, () => activity) }] }))
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'test-session', title: 'Long session', state: 'done', stateStartedAt: 0 }] } }, requests: { 'sessions.list': { sessions: [], truncated: false }, 'session.metrics': { turns: 73, tokenUsage: { totalTokens: 100, inputTokens: 80, cachedTokens: 30, outputTokens: 20 }, historyTruncated: true, history } } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /Long session/ })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · latest 50 of 73 turns' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})








test('Positive Case: context thresholds use warning and danger tones', async () => {
  for (const [input, expected] of [[74, 'neutral'], [75, 'warning'], [90, 'danger']] as const) {
    const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'session', title: 'Threshold test', state: 'working', stateStartedAt: 0 }] } }, requests: { 'sessions.list': { sessions: [], truncated: false }, 'session.metrics': { turns: 0, tokenUsage: null, context: { input, capacity: 100 }, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], models: [], llmRequests: 0, files: [], recordedEdits: {}, durationMs: null }, history: [], historyTruncated: false } } })
    const view = await mount(panel, { host })
    assert.equal(view.find({ type: 'Text', text: 'Working' })?.props.tone, 'accent')
    assert.ok(view.find({ type: 'Spinner', label: 'Working' }))
    await view.toggle({ type: 'Collapsible', text: /Threshold test/ })
    assert.equal(view.find({ type: 'Text', text: `${input}.0%` })?.props.tone, expected)
    assert.deepEqual(view.errors, [])
    await view.unmount()
  }
})


test('Positive Case: blocked and waiting use attention tone instead of failure', async () => {
  for (const [state, label] of [['blocked', 'Blocked'], ['waiting', 'Waiting for input']] as const) {
    const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'status-session', title: 'Status test', state, stateStartedAt: 0 }] } }, requests: {
      'sessions.list': { sessions: [], truncated: false },
      'session.metrics': null
    } })
    const view = await mount(panel, { host })
    assert.equal(view.find({ type: 'Text', text: label })?.props.tone, 'warning')
    assert.equal(view.find({ type: 'Text', text: '?' })?.props.tone, 'warning')
    assert.deepEqual(view.errors, [])
    await view.unmount()
  }
})

test('Positive Case: output copy follows the visible formatted or raw text', async () => {
  const raw = '{"id":9007199254740993,"text":"a  b"}'
  const formattedText = '{\n  "id": 9007199254740993,\n  "text": "a  b"\n}'
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'session', title: 'JSON test', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'command.output': { output: raw, truncated: false },
    'text.copy': { copied: true },
    'session.metrics': { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 1, failedActivities: [{ kind: 'command', text: 'test', status: 'failed', exitCode: 1, duration: 1, itemId: 'exec-1', hasOutput: true }], models: [], llmRequests: 0, files: [], recordedEdits: {}, durationMs: null }, history: [], historyTruncated: false }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /JSON test/ })
  await view.press({ type: 'Button', text: /Non-zero exits/ })
  await view.press({ type: 'ListItem', text: /test/ })
  await view.toggle({ type: 'Collapsible', label: 'Output' })
  const formatted = view.find({ type: 'CodeView', text: /9007199254740993/ })
  assert.equal(formatted?.props.code, formattedText)
  assert.equal(formatted?.props.language, 'json')
  const copyCalls = () => host.callsOf('plugin.request').filter((call) => (call as { name?: string }).name === 'text.copy').map((call) => (call as { input?: { text?: string } }).input?.text)
  await view.press({ type: 'IconButton', label: 'Copy output' })
  assert.deepEqual(copyCalls(), [formattedText])
  assert.ok(view.find({ type: 'IconButton', label: 'Copied' }))
  await view.press({ type: 'Button', text: 'Show raw' })
  assert.equal(view.find({ type: 'CodeView', text: /9007199254740993/ })?.props.code, raw)
  await view.press({ type: 'IconButton', label: 'Copied' })
  assert.deepEqual(copyCalls(), [formattedText, raw])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Positive Case: remote source displays selected workspace conversation', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] }, 'workspace.readContext': null }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'remote.environments': [{ id: '11111111-1111-1111-1111-111111111111', name: 'PC' }],
    'remote.agents': { agents: [{ orcaSessionId: '22222222-2222-2222-2222-222222222222', workspace: 'Project', worktreeId: 'workspace-1', title: 'Remote session', state: 'done', agent: 'codex' }], truncated: false },
    'remote.read': { entries: [{ kind: 'message', role: 'user', text: 'Remote hello' }], limited: true },
    'remote.metrics': { providerId: 'codex-provider-id', metadata: { sessionId: 'codex-provider-id', agent: 'codex', branch: 'feature-branch', createdAt: 1796650000000, updatedAt: 1796650000000, messageCount: 8, totalTokens: 100 }, metrics: { tokenUsage: { totalTokens: 100, inputTokens: 80, cachedTokens: 30, outputTokens: 20 }, context: { input: 80, capacity: 1000 }, turns: 1, historyTruncated: false, history: [{ id: 'remote-turn', request: 'Remote hello', response: 'Done', requests: [], tools: [], files: [], fileStats: {}, skills: [], activities: [], activityGroups: [], llmRequests: 0 }] } }
  } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Select', label: 'Source' }, '11111111-1111-1111-1111-111111111111')
  await view.select({ type: 'Select', label: 'Workspace' }, 'workspace-1')
  await view.toggle({ type: 'Collapsible', label: 'Remote session' })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  assert.ok(view.find({ type: 'Text', text: /Remote hello/ }))
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  assert.ok(view.find({ type: 'Text', text: /Remote hello/ }))
  assert.ok(view.find({ type: 'Text', text: '8.0%' }))
  assert.ok(view.find({ type: 'Text', text: /feature-branch.*codex-provider-id/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Positive Case: a uniquely matching remote workspace is selected automatically', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] }, 'workspace.readContext': { displayName: 'Project', branch: 'main', terminals: [] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'diagnostics.workspace': { matches: 0, agents: null },
    'remote.environments': [{ id: '11111111-1111-1111-1111-111111111111', name: 'PC' }],
    'remote.agents': { agents: [{ orcaSessionId: '22222222-2222-2222-2222-222222222222', workspace: 'Project', worktreeId: 'workspace-1', title: 'Remote session', state: 'done', agent: 'codex' }], truncated: false }
  } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Collapsible', label: 'Remote session' }))
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Negative Case: remote preview remains readable when detailed metrics are unavailable', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] }, 'workspace.readContext': null }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'remote.environments': [{ id: '11111111-1111-1111-1111-111111111111', name: 'PC' }],
    'remote.agents': { agents: [{ orcaSessionId: '22222222-2222-2222-2222-222222222222', workspace: 'Project', worktreeId: 'workspace-1', title: 'Remote session', state: 'done', agent: 'codex' }], truncated: false },
    'remote.metrics': null,
    'remote.read': { entries: [{ kind: 'message', role: 'user', text: 'Fallback request' }, { kind: 'message', role: 'assistant', text: '**Fallback answer**' }], limited: true }
  } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Select', label: 'Source' }, '11111111-1111-1111-1111-111111111111')
  await view.select({ type: 'Select', label: 'Workspace' }, 'workspace-1')
  await view.toggle({ type: 'Collapsible', label: 'Remote session' })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · latest 1 turn' })
  assert.ok(view.find({ type: 'Text', text: /Fallback request/ }))
  assert.ok(view.find({ type: 'Text', text: 'Detailed activity unavailable' }))
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  assert.ok(view.find({ type: 'Markdown' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Positive Case: opencode2 sessions use the shared metrics request', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'opencode2', terminalId: null, sessionId: 'ses_test', title: 'OpenCode session', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'session.metrics': { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], models: [], llmRequests: 0, files: [], recordedEdits: {}, durationMs: null }, history: [], historyTruncated: false }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /OpenCode session/ })
  const request = host.callsOf('plugin.request').find((call) => (call as { name?: string }).name === 'session.metrics')
  assert.equal((request as { input?: { agent?: string } } | undefined)?.input?.agent, 'opencode2')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Positive Case: tool activities and empty groups both stay in the timeline', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'opencode2', terminalId: null, sessionId: 'ses_skill', title: 'Skill session', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'session.metrics': { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [{ name: 'exec', count: 1 }, { name: 'skill', count: 1 }], skills: ['git-commit-message'], failedCommands: 0, failedActivities: [], models: [], llmRequests: 2, files: [], recordedEdits: {}, durationMs: null }, historyTruncated: false, history: [{ id: 'turn-skill', startedAt: 1, request: 'Commit', response: 'Done', llmRequests: 2, contextWindow: null, requests: [], tools: [{ name: 'exec', kind: 'tool', summary: '', input: '', inputKind: 'Tool input', status: 'success', exitCode: null }, { name: 'skill', kind: 'skill', summary: '', input: 'git-commit-message', inputKind: 'Tool input', status: 'success', exitCode: null }], activities: [], activityGroups: [{ name: 'exec', activities: [{ kind: 'tool', name: 'view_image', text: 'C:/project/contact.jpg', status: 'success', exitCode: null, duration: null, itemId: 'img-1', hasOutput: false, stats: null }] }, { name: 'skill', activities: [] }], files: [], fileStats: {}, skills: ['git-commit-message'] }] }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /Skill session/ })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  await view.toggle({ type: 'Collapsible', label: 'Activity · 1 tool call' })
  assert.ok(view.find({ type: 'ListItem', text: /C:\/project\/contact\.jpg/ }))
  assert.ok(view.find({ type: 'Text', text: 'skill · No recorded activity' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Positive Case: activity rows keep failed status and count unique files', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'opencode2', terminalId: null, sessionId: 'ses_activity', title: 'Activity edge', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'command.output': { output: '# Notes\n\nHello', truncated: false },
    'session.metrics': { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], models: [], llmRequests: 1, files: ['src/a.ts'], recordedEdits: { 'src/a.ts': { added: 1, removed: 0 } }, durationMs: null }, historyTruncated: false, history: [{ id: 'turn-activity', startedAt: 1, request: 'Check activity', response: 'Done', llmRequests: 1, contextWindow: null, requests: [], tools: [], files: ['src/a.ts'], fileStats: { 'src/a.ts': { added: 1, removed: 0 } }, skills: [], activities: [], activityGroups: [{ name: 'exec', activities: [
      { kind: 'command', text: 'echo ok', status: 'success', exitCode: 0, duration: 0.1, itemId: null, hasOutput: false, stats: null },
      { kind: 'tool', name: 'read', text: 'README.md', status: 'failed', exitCode: null, duration: null, itemId: 'tool-1', hasOutput: true, stats: null },
      { kind: 'file', text: 'src/a.ts', status: 'failed', exitCode: null, duration: null, stats: null },
      { kind: 'file', text: 'src/a.ts', status: 'success', exitCode: null, duration: null, stats: { added: 1, removed: 0 }, output: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch', outputTruncated: false, hasOutput: true }
    ] }] }] }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /Activity edge/ })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  await view.toggle({ type: 'Collapsible', label: 'Activity · 1 command · 1 file change · 1 tool call' })
  assert.ok(view.find({ type: 'Text', text: 'README.md' }))
  assert.ok(view.find({ type: 'Text', text: 'read' }))
  assert.ok(view.find({ type: 'Text', text: 'failed' }))
  assert.equal(view.find({ type: 'Text', text: '−0' }), null)
  await view.press({ type: 'ListItem', text: /Edited a\.ts \+ 1/ })
  await view.toggle({ type: 'Collapsible', label: 'Diff' })
  const diff = view.find({ type: 'CodeView', text: /\+new/ })
  assert.equal(diff?.props.language, 'diff')
  await view.press({ type: 'ListItem', text: /README\.md/ })
  await view.toggle({ type: 'Collapsible', label: 'Output' })
  assert.ok(view.findAll({ type: 'Markdown' }).some((element) => typeof element.props.content === 'string' && element.props.content.includes('Notes')))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Negative Case: older metrics without activity arrays still render', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'legacy-session', title: 'Legacy metrics', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'session.metrics': { turns: 0, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], llmRequests: 2, files: [], recordedEdits: {}, durationMs: null }, history: [], historyTruncated: false }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /Legacy metrics/ })
  assert.ok(view.find({ type: 'Text', text: 'Models · 0' }))
  assert.ok(view.find({ type: 'Text', text: 'Skills · 0' }))
  assert.ok(view.find({ type: 'Text', text: 'Changed files · 0 recorded' }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Conversation · 0 turns' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Negative Case: turns without activity arrays still render', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [{ agent: 'codex', terminalId: null, sessionId: 'legacy-turn-session', title: 'Legacy turn', state: 'done', stateStartedAt: 0 }] } }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'session.metrics': { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], models: [], llmRequests: 0, files: [], recordedEdits: {}, durationMs: null }, historyTruncated: false, history: [{ id: 'legacy-turn', startedAt: null, request: 'Legacy request', response: 'Legacy response', llmRequests: 0 }] }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', text: /Legacy turn/ })
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  assert.ok(view.find({ type: 'Text', text: /0 requests · 0 tools · 0 files · 0 skills/ }))
  await view.toggle({ type: 'Collapsible', label: 'Details' })
  assert.ok(view.findAll({ type: 'Markdown' }).some((element) => typeof element.props.content === 'string' && element.props.content.includes('Legacy request')))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Negative Case: remote metrics from an older worker still render', async () => {
  const host = mockHost({ results: { 'agents.list': { agents: [] }, 'workspace.readContext': null }, requests: {
    'sessions.list': { sessions: [], truncated: false },
    'remote.environments': [{ id: '11111111-1111-1111-1111-111111111111', name: 'PC' }],
    'remote.agents': { agents: [{ orcaSessionId: '22222222-2222-2222-2222-222222222222', workspace: 'Project', worktreeId: 'workspace-1', title: 'Legacy remote', state: 'done', agent: 'codex' }], truncated: false },
    'remote.read': { entries: [], limited: false },
    'remote.metrics': { providerId: 'legacy-provider-id', metadata: null, metrics: { turns: 1, tokenUsage: null, context: null, sessionActivity: { tools: [], skills: [], failedCommands: 0, failedActivities: [], llmRequests: 0, files: [], recordedEdits: {}, durationMs: null }, historyTruncated: false, history: [{ id: 'remote-legacy-turn', request: 'Remote legacy', response: 'Done', llmRequests: 0 }] } }
  } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Select', label: 'Source' }, '11111111-1111-1111-1111-111111111111')
  await view.select({ type: 'Select', label: 'Workspace' }, 'workspace-1')
  await view.toggle({ type: 'Collapsible', label: 'Legacy remote' })
  assert.ok(view.find({ type: 'Text', text: 'Models · 0' }))
  await view.toggle({ type: 'Collapsible', label: 'Conversation · 1 turn' })
  assert.ok(view.find({ type: 'Text', text: /Remote legacy/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
