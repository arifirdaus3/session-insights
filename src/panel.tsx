import { atom, Badge, Box, Button, Callout, CodeView, Collapsible, EmptyState, Grid, Heading, host, IconButton, List, ListItem, Markdown, on, plugin, read, Row, Select, Separator, set, Spinner, Stack, Text, type PanelContext } from 'orca'

type RemoteAgent = { orcaSessionId: string; workspace: string; worktreeId: string; title: string | null; state: string; agent: string }
type RemoteEntry = { kind: string; role?: string; text?: string; name?: string; state?: string }
type Agent = { terminalId: string | null; title: string | null; agent: string | null; state: string; stateStartedAt: number; sessionId?: string | null; task?: { title: string } | null }
type Activity = { kind: 'file' | 'command'; text: string; status: 'success' | 'failed' | 'unknown'; exitCode: number | null; duration: number | null; itemId?: string | null; hasOutput?: boolean; truncated?: boolean; stats?: { added: number; removed: number } | null }
type Turn = { id: string; startedAt: number | null; request: string; response: string; llmRequests: number; contextWindow: number | null; requests: { id: string; model: string | null; input: number | null; cached: number | null; output: number | null; total: number | null }[]; tools: { name: string; kind: string; summary: string; input: string; inputKind: string; status: 'success' | 'failed' | 'unknown'; exitCode: number | null }[]; activities: Activity[]; activityGroups: { name: string; activities: Activity[] }[]; files: string[]; fileStats: Record<string, { added: number; removed: number }>; skills: string[]; commands: { command: string; status: 'success' | 'failed' | 'unknown'; exitCode: number | null }[] }
type CodexMetrics = { turns: number; tokenUsage: { totalTokens: number; inputTokens: number; cachedTokens: number; outputTokens: number } | null; sessionActivity: { tools: { name: string; count: number }[]; skills: string[]; failedCommands: number; failedActivities: Activity[]; models: string[]; llmRequests: number; files: string[]; recordedEdits: Record<string, { added: number; removed: number }>; durationMs: number | null }; context: { input: number; capacity: number } | null; history: Turn[]; historyTruncated: boolean }
type Session = { sessionId: string; agent: string; title: string; workspaceId: string | null; hostId: string; branch: string | null; createdAt: number | null; updatedAt: number; messageCount: number; totalTokens: number; running: boolean }
declare module 'orca' {
  interface PluginRequests {
    'remote.environments': { input: undefined; output: { id: string; name: string }[] }
    'remote.agents': { input: { environment: string }; output: { agents: RemoteAgent[]; truncated: boolean } }
    'remote.metrics': { input: { environment: string; session: string }; output: Pick<CodexMetrics, 'tokenUsage' | 'context' | 'turns'> | null }
    'remote.read': { input: { environment: string; session: string }; output: { entries: RemoteEntry[]; limited: boolean } }
    'diagnostics.workspace': { input: { name: string }; output: { matches: number; agents: number | null } | null }
    'session.copy': { input: { sessionId: string }; output: { copied: boolean } }
    'sessions.list': { input: undefined; output: { sessions: Session[]; truncated: boolean } }
    'codex.metrics': { input: { sessionId: string }; output: CodexMetrics | null }
    'command.output': { input: { sessionId: string; itemId: string }; output: { output: string | null; truncated: boolean } | null }
    'command.detail': { input: { sessionId: string; itemId: string }; output: { command: string | null; truncated: boolean } | null }
    'text.copy': { input: { text: string }; output: { copied: boolean } }
  }
}
const remoteEnvironments = atom<{ id: string; name: string }[]>([])
const remoteEnvironment = atom('local')
const remoteAgents = atom<RemoteAgent[]>([])
const remoteWorkspace = atom('')
const remoteMetrics = atom<{ session: string; value: Pick<CodexMetrics, 'tokenUsage' | 'context' | 'turns'> | null } | null>(null)
const remoteConversation = atom<{ session: string; entries: RemoteEntry[]; limited: boolean } | null>(null)
const remoteError = atom<string | null>(null)
const remoteTruncated = atom(false)
const remoteDetail = atom<string | null>(null)
let remoteRequest = 0
const diagnostics = atom<string>('Not loaded')
const agents = atom<Agent[]>([])
const sessions = atom<Session[]>([])
const metrics = atom<Record<string, CodexMetrics | null>>({})
const metricsErrors = atom<Record<string, string>>({})
const error = atom<string | null>(null)
const historyError = atom<string | null>(null)
const truncated = atom(false)
const copyStatus = atom<{ sessionId: string; message: string; success: boolean } | null>(null)
const refreshStatus = atom<'idle' | 'loading' | 'done'>('idle')
const selectedActivity = atom<{ key: string; activity: Activity; sessionId: string | null } | null>(null)
const commandOutput = atom<{ key: string; loading: boolean; output: string | null; truncated: boolean; error: string | null } | null>(null)
const commandDetail = atom<{ key: string; loading: boolean; command: string | null; truncated: boolean; error: string | null } | null>(null)
const rawOutput = atom<string | null>(null)
const textCopyStatus = atom<{ key: string; message: string; error: boolean } | null>(null)
const openOutput = atom<string | null>(null)
const openSession = atom<string | null>(null)
const openConversation = atom<string | null>(null)
const openDetails = atom<string | null>(null)
const openSummaryFiles = atom<string | null>(null)
const openFailed = atom<string | null>(null)
let feedbackTimer: ReturnType<typeof setTimeout> | undefined
let copyTimer: ReturnType<typeof setTimeout> | undefined
let requestId = 0

async function refresh(): Promise<void> {
  const current = ++requestId
  const [agentResult, historyResult] = await Promise.allSettled([
    host.call('agents.list', {}),
    plugin.request('sessions.list')
  ])
  const contextResult = await Promise.allSettled([host.call('workspace.readContext', {})])
  const context = contextResult[0]
  let diagnostic = context.status === 'fulfilled' ? (context.value ? `Workspace: ${context.value.displayName}; workspace ID available: ${Boolean(context.value.workspaceId)}; terminals: ${context.value.terminals.length}` : 'Workspace: none') : 'Workspace context unavailable'
  if (context.status === 'fulfilled' && context.value?.workspaceId) {
    try {
      const explicit = await host.call('agents.list', { workspaceId: context.value.workspaceId })
      diagnostic += `; agents for workspace: ${explicit.agents.length}`
    } catch { diagnostic += '; explicit workspace lookup unavailable' }
  }
  if (context.status === 'fulfilled' && context.value?.displayName) {
    try {
      const lookup = await plugin.request('diagnostics.workspace', { name: context.value.displayName })
      if (lookup) diagnostic += `; matching workspaces: ${lookup.matches}; agents via worker: ${lookup.agents ?? 'unavailable'}`
    } catch { diagnostic += '; workspace lookup unavailable' }
  }
  diagnostic += `; agents from active workspace: ${agentResult.status === 'fulfilled' ? agentResult.value.agents.length : 'error'}; history sessions: ${historyResult.status === 'fulfilled' ? historyResult.value.sessions.length : 'error'}`
  if (current === requestId) set(diagnostics, diagnostic)
  if (current !== requestId) return
  if (agentResult.status === 'fulfilled') {
    set(agents, agentResult.value.agents)
    set(error, null)
    const codexAgents = agentResult.value.agents.filter((agent) => agent.agent === 'codex' && agent.sessionId)
    const results = await Promise.all(codexAgents.map(async (agent) => {
      if (!agent.sessionId) return null
      try { return { id: agent.sessionId, value: await plugin.request('codex.metrics', { sessionId: agent.sessionId }), error: null } }
      catch (cause) { return { id: agent.sessionId, value: read(metrics)[agent.sessionId] ?? null, error: cause instanceof Error ? cause.message : 'Failed to load session metrics.' } }
    }))
    if (current !== requestId) return
    set(metrics, Object.fromEntries(results.filter((result) => result !== null).map((result) => [result.id, result.value])))
    set(metricsErrors, Object.fromEntries(results.filter((result) => result?.error).map((result) => [result.id, result.error || 'Failed to load session metrics.'])))
  } else {
    set(agents, [])
    set(error, agentResult.reason instanceof Error ? agentResult.reason.message : 'Failed to load agent sessions.')
  }
  if (historyResult.status === 'fulfilled') {
    set(sessions, historyResult.value.sessions)
    set(truncated, historyResult.value.truncated)
    set(historyError, null)
  } else {
    set(sessions, [])
    set(truncated, false)
    set(historyError, historyResult.reason instanceof Error ? historyResult.reason.message : 'Failed to load session history.')
  }
}

async function refreshWithFeedback(): Promise<void> {
  if (read(refreshStatus) === 'loading') return
  if (feedbackTimer) clearTimeout(feedbackTimer)
  set(refreshStatus, 'loading')
  try {
    if (read(remoteEnvironment) !== 'local') await selectEnvironment(read(remoteEnvironment))
    else await refresh()
    set(refreshStatus, (read(remoteEnvironment) !== 'local' ? read(remoteError) : read(error) || read(historyError)) ? 'idle' : 'done')
    feedbackTimer = setTimeout(() => set(refreshStatus, 'idle'), 1600)
  } catch {
    set(refreshStatus, 'idle')
  }
}

async function loadEnvironments(): Promise<void> {
  try {
    const environments = await plugin.request('remote.environments')
    set(remoteEnvironments, environments)
    const context = await host.call('workspace.readContext', {})
    const local = await host.call('agents.list', {})
    if (!context?.displayName || local.agents.length || read(remoteEnvironment) !== 'local') return
    const candidates = await Promise.allSettled(environments.map(async (environment) => ({ environment, result: await plugin.request('remote.agents', { environment: environment.id }) })))
    const matches = candidates.flatMap((candidate) => candidate.status === 'fulfilled' ? candidate.value.result.agents.filter((agent) => agent.workspace === context.displayName).map((agent) => ({ environment: candidate.value.environment.id, workspace: agent.worktreeId, result: candidate.value.result })) : [])
    const identities = [...new Set(matches.map((match) => JSON.stringify([match.environment, match.workspace])))]
    if (identities.length === 1 && candidates.every((candidate) => candidate.status === 'fulfilled' && !candidate.value.result.truncated) && read(remoteEnvironment) === 'local') {
      const match = matches[0]
      set(remoteEnvironment, match.environment)
      set(remoteAgents, match.result.agents)
      set(remoteTruncated, match.result.truncated)
      set(remoteWorkspace, match.workspace)
    }
  } catch { set(remoteEnvironments, []) }
}

async function selectEnvironment(environment: string): Promise<void> {
  const current = ++remoteRequest
  const previousWorkspace = read(remoteEnvironment) === environment ? read(remoteWorkspace) : ''
  set(remoteEnvironment, environment)
  set(remoteAgents, [])
  set(remoteWorkspace, '')
  set(remoteConversation, null)
  set(remoteError, null)
  if (environment === 'local') return
  try {
    const result = await plugin.request('remote.agents', { environment })
    if (current !== remoteRequest) return
    set(remoteAgents, result.agents)
    if (previousWorkspace && result.agents.some((agent) => agent.worktreeId === previousWorkspace)) set(remoteWorkspace, previousWorkspace)
    set(remoteTruncated, result.truncated)
  } catch (cause) {
    if (current === remoteRequest) set(remoteError, cause instanceof Error ? cause.message : 'Could not load remote agents.')
  }
}

async function readRemote(session: string): Promise<void> {
  const environment = read(remoteEnvironment)
  const current = ++remoteRequest
  set(remoteConversation, null)
  set(remoteMetrics, null)
  set(remoteError, null)
  const metricsPromise = plugin.request('remote.metrics', { environment, session }).catch(() => null)
  try {
    const result = await plugin.request('remote.read', { environment, session })
    if (current === remoteRequest) set(remoteConversation, { session, ...result })
    const metrics = await metricsPromise
    if (current === remoteRequest) set(remoteMetrics, { session, value: metrics })
  } catch (cause) {
    if (current === remoteRequest) set(remoteError, cause instanceof Error ? cause.message : 'Could not load conversation.')
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    on('agent.status.changed', () => { void refresh() }),
    on('workspace.changed', () => { void refresh(); set(remoteEnvironment, 'local'); set(remoteWorkspace, ''); set(remoteConversation, null); void loadEnvironments() })
  )
  void refresh()
  void loadEnvironments()
  ctx.signal.addEventListener('abort', () => { requestId++; if (feedbackTimer) clearTimeout(feedbackTimer); if (copyTimer) clearTimeout(copyTimer) }, { once: true })
}

async function copySession(sessionId: string): Promise<void> {
  try {
    await plugin.request('session.copy', { sessionId })
    set(copyStatus, { sessionId, message: 'Session ID copied', success: true })
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => set(copyStatus, null), 1600)
  } catch (cause) {
    if (copyTimer) clearTimeout(copyTimer)
    set(copyStatus, { sessionId, message: cause instanceof Error ? cause.message : 'Could not copy session ID', success: false })
  }
}
async function loadCommandOutput(selection: { key: string; activity: Activity; sessionId: string | null }): Promise<void> {
  if (!selection.sessionId || !selection.activity.itemId) return
  set(commandOutput, { key: selection.key, loading: true, output: null, truncated: false, error: null })
  try {
    const result = await plugin.request('command.output', { sessionId: selection.sessionId, itemId: selection.activity.itemId })
    if (read(selectedActivity)?.key === selection.key) set(commandOutput, { key: selection.key, loading: false, output: result?.output ?? null, truncated: result?.truncated ?? false, error: null })
  } catch (cause) {
    if (read(selectedActivity)?.key === selection.key) set(commandOutput, { key: selection.key, loading: false, output: null, truncated: false, error: cause instanceof Error ? cause.message : 'Unable to load output.' })
  }
}
async function selectCommand(key: string, activity: Activity, sessionId: string | null): Promise<void> {
  set(openOutput, null)
  set(rawOutput, null)
  set(textCopyStatus, null)
  if (read(selectedActivity)?.key === key) { set(selectedActivity, null); return }
  set(selectedActivity, { key, activity, sessionId })
  if (!sessionId || !activity.itemId || !activity.truncated) return
  set(commandDetail, { key, loading: true, command: null, truncated: false, error: null })
  try {
    const result = await plugin.request('command.detail', { sessionId, itemId: activity.itemId })
    if (read(selectedActivity)?.key === key) set(commandDetail, { key, loading: false, command: result?.command ?? null, truncated: result?.truncated ?? false, error: null })
  } catch (cause) {
    if (read(selectedActivity)?.key === key) set(commandDetail, { key, loading: false, command: null, truncated: false, error: cause instanceof Error ? cause.message : 'Unable to load command.' })
  }
}
async function copyRawText(key: string, value: string, kind: 'command' | 'output'): Promise<void> {
  try {
    await plugin.request('text.copy', { text: value })
    if (read(selectedActivity)?.key === key) set(textCopyStatus, { key: `${key}:${kind}`, message: 'Copied', error: false })
  } catch (cause) {
    if (read(selectedActivity)?.key === key) set(textCopyStatus, { key: `${key}:${kind}`, message: cause instanceof Error ? cause.message : 'Copy failed.', error: true })
  }
}
function formatJsonOutput(value: string, truncated: boolean): string | null {
  if (truncated || !/^[\s]*[\[{]/.test(value)) return null
  try { JSON.parse(value) } catch { return null }
  let result = ''
  let depth = 0
  let inString = false
  let escaped = false
  for (const char of value) {
    if (inString) {
      result += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') { inString = true; result += char }
    else if (char === '{' || char === '[') { depth++; result += char + '\n' + '  '.repeat(depth) }
    else if (char === '}' || char === ']') { depth--; result = result.trimEnd() + '\n' + '  '.repeat(depth) + char }
    else if (char === ',') result += ',\n' + '  '.repeat(depth)
    else if (char === ':') result += ': '
    else if (!/\s/.test(char)) result += char
    if (result.length > 64000) return null
  }
  return result
}
function formatDate(value: number | null | undefined): string {
  return value != null ? new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Not available'
}

function formatCount(value: number | null | undefined): string {
  return value != null ? value.toLocaleString() : 'Not available'
}
function formatDuration(value: number | null): string {
  if (value == null) return 'Not available'
  const minutes = Math.floor(value / 60000)
  if (minutes < 1) return '<1 min'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor(minutes % 1440 / 60)
  const remainingMinutes = minutes % 60
  return [days ? `${days}d` : '', hours ? `${hours}h` : '', remainingMinutes ? `${remainingMinutes}m` : ''].filter(Boolean).join(' ')
}
function contextTone(input: number | null | undefined, capacity: number | null | undefined): 'neutral' | 'warning' | 'danger' {
  if (input == null || capacity == null || capacity <= 0) return 'neutral'
  const ratio = input / capacity
  return ratio >= 0.9 ? 'danger' : ratio >= 0.75 ? 'warning' : 'neutral'
}

function TokenSummary({ input, cached, output, total }: { input: number | null | undefined; cached: number | null | undefined; output: number | null | undefined; total?: number | null }) {
  const cachePercent = input != null && input > 0 && cached != null ? ' (' + (cached / input * 100).toFixed(1) + '%)' : ''
  return <Grid columns={2} gap="sm">
    {total != null ? <Stack gap="none"><Text muted size="xs">Total tokens</Text><Text weight="semibold">{formatCount(total)}</Text></Stack> : null}
    <Stack gap="none"><Text muted size="xs">Input / cached</Text><Text size="sm" weight="medium">{input != null && cached != null ? formatCount(input) + ' / ' + formatCount(cached) + cachePercent : 'Not available'}</Text></Stack>
      <Stack gap="none"><Text muted size="xs">Uncached input</Text><Text size="sm" weight="medium">{formatCount(input != null && cached != null && cached <= input ? input - cached : null)}</Text></Stack>
      <Stack gap="none"><Text muted size="xs">Output tokens</Text><Text size="sm" weight="medium">{formatCount(output)}</Text></Stack>
  </Grid>
}

function ChangedFileRows({ files, stats }: { files: string[]; stats?: Record<string, { added: number; removed: number }> }) {
  return <List label="Changed files">{files.map((path) => {
    const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    const name = path.slice(separator + 1)
    const directory = separator >= 0 ? path.slice(0, separator + 1) : ''
    const extension = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toUpperCase() : ''
    const change = stats?.[path]
    return <ListItem icon="file-text">
      <Row gap="sm" align="center" justify="between">
        <Box grow minWidth={0}><Text size="xs" weight="semibold" truncate>{name}</Text></Box>
        <Box minWidth={0}><Text muted size="xs" truncate>{directory}</Text></Box>
        <Box shrink={false}><Row gap="xs" align="center">
          {change && change.added > 0 ? <Text tone="success" size="xs">+{change.added}</Text> : null}
          {change && change.removed > 0 ? <Text tone="danger" size="xs">-{change.removed}</Text> : null}
          {stats && !change ? <Text muted size="xs">—</Text> : null}
          {extension ? <Text muted size="xs">{extension}</Text> : null}
        </Row></Box>
      </Row>
    </ListItem>
  })}</List>
}

function CommandEntry({ activity, entryKey, sessionId }: { activity: Activity; entryKey: string; sessionId: string | null }) {
  const selected = read(selectedActivity)?.key === entryKey
  const detail = read(commandDetail)?.key === entryKey ? read(commandDetail) : null
  const output = read(commandOutput)?.key === entryKey ? read(commandOutput) : null
  const selection = { key: entryKey, activity, sessionId }
  const status = activity.exitCode != null ? `exit ${activity.exitCode}` : activity.status === 'unknown' ? 'unknown' : activity.status === 'failed' ? 'failed' : ''
  const duration = activity.duration != null ? activity.duration < 1 ? `${Math.round(activity.duration * 1000)}ms` : `${activity.duration.toFixed(1)}s` : ''
  const command = detail?.command ?? activity.text
  const formatted = output?.output ? formatJsonOutput(output.output, output.truncated) : null
  const showRaw = read(rawOutput) === entryKey
  const copyStatus = read(textCopyStatus)
  return <Stack gap="xs">
    <List label="Command"><ListItem icon="terminal" onPress={() => { void selectCommand(entryKey, activity, sessionId) }}>
      <Row gap="sm" align="center"><Box grow minWidth={0}><Text size="xs" truncate>{activity.text.replace(/\s+/g, ' ')}</Text></Box><Box shrink={false}><Row gap="xs"><Text tone={activity.exitCode != null && activity.exitCode !== 0 ? 'danger' : 'neutral'} size="xs">{status}</Text>{duration ? <Text muted size="xs">{duration}</Text> : null}</Row></Box></Row>
    </ListItem></List>
    {selected ? <Stack gap="xs">
      <Row justify="end" align="center"><IconButton icon="copy" label="Copy raw command" tooltip="Copy raw command" variant="ghost" size="xs" disabled={detail?.loading || !command || command.length > 32000 || command.includes('\0')} onPress={() => copyRawText(entryKey, command, 'command')} /></Row>
      {detail?.loading ? <Spinner label="Loading command" /> : <CodeView code={command} label="Command" wrap maxHeight="sm" />}
      {copyStatus?.key === `${entryKey}:command` ? <Text tone={copyStatus.error ? 'danger' : 'neutral'} size="xs">{copyStatus.message}</Text> : null}
      {detail?.error ? <Text tone="danger" size="xs">{detail.error}</Text> : null}
      {(detail?.truncated || (activity.truncated && !detail?.command)) && !detail?.loading ? <Text muted size="xs">Command preview truncated.</Text> : null}
      {activity.hasOutput && activity.itemId && sessionId ? <Collapsible title={activity.status === 'failed' ? 'Output (non-zero exit)' : 'Output'} open={read(openOutput) === entryKey} onChange={(open) => { set(openOutput, open ? entryKey : null); if (open && !output?.loading && !output?.output) void loadCommandOutput(selection) }}>
        <Stack gap="xs">{output?.loading ? <Spinner label="Loading output" /> : output?.error ? <Text tone="danger" size="xs">{output.error}</Text> : output?.output ? <Stack gap="xs">
          <Row justify="end" align="center" gap="xs">{formatted ? <Button variant="ghost" size="xs" onPress={() => set(rawOutput, showRaw ? null : entryKey)}>{showRaw ? 'Format JSON' : 'Show raw'}</Button> : null}<IconButton icon="copy" label="Copy raw output" tooltip="Copy raw output" variant="ghost" size="xs" disabled={output.output.includes('\0')} onPress={() => copyRawText(entryKey, output.output || '', 'output')} /></Row>
          <CodeView code={formatted && !showRaw ? formatted : output.output} language={formatted && !showRaw ? 'json' : undefined} label="Command output" wrap maxHeight="sm" />
          {copyStatus?.key === `${entryKey}:output` ? <Text tone={copyStatus.error ? 'danger' : 'neutral'} size="xs">{copyStatus.message}</Text> : null}
        </Stack> : <Text muted size="xs">Output unavailable.</Text>}{output?.truncated ? <Text muted size="xs">Output truncated; copying uses the available text.</Text> : null}</Stack>
      </Collapsible> : <Text muted size="xs">Output unavailable.</Text>}
    </Stack> : null}
  </Stack>
}

function remoteTurns(entries: RemoteEntry[]): { request: string; response: string; tools: number }[] {
  const turns: { request: string; response: string; tools: number }[] = []
  for (const entry of entries) {
    if (entry.kind === 'message' && entry.role === 'user' && entry.text) turns.push({ request: entry.text, response: '', tools: 0 })
    else if (entry.kind === 'message' && entry.role === 'assistant' && entry.text) {
      if (!turns.length) turns.push({ request: '', response: '', tools: 0 })
      const turn = turns[turns.length - 1]
      turn.response = [turn.response, entry.text].filter(Boolean).join('\n\n')
    } else if (entry.kind === 'tool' && turns.length) turns[turns.length - 1].tools++
  }
  return turns.reverse()
}

export default function Panel() {
  const list = read(agents)
  const history = read(sessions)
  const usageBySession = read(metrics)
  const remote = read(remoteEnvironment) !== 'local'
  const workspace = read(remoteWorkspace)
  const remoteList = read(remoteAgents)
  const workspaces = [...new Map(remoteList.map((agent) => [agent.worktreeId, agent.workspace])).entries()]
  const conversation = read(remoteConversation)
  const remoteUsage = read(remoteMetrics)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Stack gap="xs">
          <Heading>Session Insights</Heading>
          <Text muted size="sm">Sessions in your active workspace</Text>
        </Stack>
        {read(refreshStatus) === 'loading' ? <Spinner label="Refreshing sessions" labelHidden /> : <IconButton icon={read(refreshStatus) === 'done' ? 'check' : 'refresh'} label={read(refreshStatus) === 'done' ? 'Sessions refreshed' : 'Refresh sessions'} tooltip={read(refreshStatus) === 'done' ? 'Sessions refreshed' : 'Refresh sessions'} variant="ghost" onPress={refreshWithFeedback} />}
      </Row>
      {read(remoteEnvironments).length ? <Select label="Source" value={read(remoteEnvironment)} options={[{ value: 'local', label: 'This computer' }, ...read(remoteEnvironments).map((item) => ({ value: item.id, label: item.name }))]} onChange={(value) => { void selectEnvironment(value) }} /> : null}
      {remote ? <Stack gap="sm">
        {read(remoteError) ? <Callout tone="warning" title="Remote data unavailable">{read(remoteError)}</Callout> : null}
        {workspaces.length ? <Select label="Workspace" value={workspace || undefined} placeholder="Choose a workspace" options={workspaces.map(([id, name]) => ({ value: id, label: name }))} onChange={(value) => { remoteRequest++; set(remoteWorkspace, value); set(remoteConversation, null) }} /> : <Text muted size="sm">No remote agents found.</Text>}
        {read(remoteTruncated) ? <Text muted size="xs">Some remote agents may be missing.</Text> : null}
        {remoteList.filter((agent) => agent.worktreeId === workspace).map((agent) => {
          const expanded = read(openSession) === agent.orcaSessionId
          const statusTone = agent.state === 'working' ? 'accent' : agent.state === 'done' ? 'success' : agent.state === 'blocked' ? 'danger' : 'warning'
          return <Box border radius="md" padding="sm"><Stack gap="sm">
            <Row gap="xs" align="center"><Box grow minWidth={0}><Collapsible title={agent.title || agent.agent} description={agent.agent} open={expanded} onChange={(open) => { set(openSession, open ? agent.orcaSessionId : null); if (open) void readRemote(agent.orcaSessionId) }} /></Box><Text tone={statusTone} size="xs">{`● ${agent.state}`}</Text></Row>
            {expanded ? <Stack gap="sm">{remoteUsage?.session === agent.orcaSessionId && remoteUsage.value ? <Box background="muted" radius="sm" padding="sm"><Stack gap="sm">{TokenSummary({ input: remoteUsage.value.tokenUsage?.inputTokens, cached: remoteUsage.value.tokenUsage?.cachedTokens, output: remoteUsage.value.tokenUsage?.outputTokens, total: remoteUsage.value.tokenUsage?.totalTokens })}<Grid columns={2} gap="sm"><Stack gap="none"><Text muted size="xs">Context · last request</Text><Text size="sm" weight="semibold">{remoteUsage.value.context ? `${(remoteUsage.value.context.input / remoteUsage.value.context.capacity * 100).toFixed(1)}%` : 'Not available'}</Text></Stack><Stack gap="none"><Text muted size="xs">Turns</Text><Text size="sm" weight="medium">{formatCount(remoteUsage.value.turns)}</Text></Stack></Grid></Stack></Box> : <Text muted size="xs">Token and context metrics unavailable. The remote computer needs the approved development plugin.</Text>}{conversation?.session === agent.orcaSessionId ? <Collapsible title={conversation.limited ? 'Conversation · latest entries' : 'Conversation'}>
              <Stack gap="sm">{remoteTurns(conversation.entries).map((turn, index) => {
                const key = `${agent.orcaSessionId}:${index}`
                return <Box border radius="md" padding="sm"><Stack gap="xs">
                  <Text size="sm" truncate>{`You · ${turn.request || 'Request unavailable'}`}</Text>
                  <Text size="sm" truncate>{`Agent · ${turn.response || 'Response unavailable'}`}</Text>
                  <Text muted size="xs">{`${turn.tools} tools`}</Text>
                  <Collapsible title="Details" open={read(remoteDetail) === key} onChange={(open) => set(remoteDetail, open ? key : null)}>{read(remoteDetail) === key ? <Stack gap="sm"><Text size="xs" weight="semibold">You</Text><Markdown content={(turn.request || 'Request unavailable').slice(0, 12000)} /><Text size="xs" weight="semibold">Agent</Text><Markdown content={(turn.response || 'Response unavailable').slice(0, 12000)} /></Stack> : null}</Collapsible>
                </Stack></Box>
              })}</Stack>
            </Collapsible> : <Text muted size="xs">Loading conversation…</Text>}</Stack> : null}
          </Stack></Box>
        })}
      </Stack> : null}
      {!remote && read(error) ? <Callout tone="danger" title="Unable to load agents">{read(error)}</Callout> : null}
      {!remote && read(historyError) ? <Callout tone="warning" title="Session history unavailable">{read(historyError)}</Callout> : null}
      {!remote && !read(error) && list.length === 0 ? <Text size="xs" muted>{`Diagnostics: ${read(diagnostics)}`}</Text> : null}
      {!remote && !read(error) && list.length === 0 ? <EmptyState icon="agent" title="No sessions found" description="Open an agent in this workspace to see its details here." /> : null}
      {(!remote ? list : []).map((agent) => {
        const session = history.find((item) => agent.sessionId && item.sessionId === agent.sessionId && item.agent === agent.agent)
        const usage = agent.sessionId ? usageBySession[agent.sessionId] : null
        const tokens = usage?.tokenUsage
        const sessionKey = agent.sessionId || agent.terminalId || agent.title || 'agent'
        const sessionFiles = usage?.sessionActivity?.files ?? []
        const sessionEdits = usage?.sessionActivity?.recordedEdits ?? {}
        const completeSessionEdits = sessionFiles.length > 0 && sessionFiles.every((path) => sessionEdits[path] != null)
        const recordedTotals = sessionFiles.reduce((total, path) => ({ added: total.added + (sessionEdits[path]?.added ?? 0), removed: total.removed + (sessionEdits[path]?.removed ?? 0) }), { added: 0, removed: 0 })
        const statusTone = agent.state === 'working' ? 'accent' : agent.state === 'done' ? 'success' : agent.state === 'blocked' ? 'danger' : agent.state === 'waiting' ? 'warning' : 'neutral'
        return (
          <Box border radius="md" padding="sm">
            <Stack gap="sm">
            <Row gap="xs" align="center"><Box grow minWidth={0}><Collapsible title={session?.title || agent.title || agent.agent || 'Agent'} description={agent.agent || 'Agent'} open={read(openSession) === sessionKey} onChange={(open) => set(openSession, open ? sessionKey : null)} /></Box><Box shrink={false}><Text tone={statusTone} size="xs">● {agent.state.charAt(0).toUpperCase() + agent.state.slice(1)}</Text></Box></Row>
              {read(openSession) === sessionKey ? (
              <Stack gap="md">
              {agent.sessionId && read(metricsErrors)[agent.sessionId] ? <Callout tone="warning" title="Unable to refresh session metrics">{read(metricsErrors)[agent.sessionId]}</Callout> : null}
              <Grid columns={2} gap="sm">
                <Stack gap="none"><Text muted size="xs">Created</Text><Text size="xs" weight="medium">{formatDate(session?.createdAt)}</Text></Stack>
                <Stack gap="none"><Text muted size="xs">Last activity</Text><Text size="xs" weight="medium">{formatDate(session?.updatedAt)}</Text></Stack>
              </Grid>
              <Stack gap="none">
                <Row justify="between" align="center" gap="xs">
                  <Box grow minWidth={0}><Text muted size="xs" truncate>{session?.branch || 'Branch unavailable'} · Session: {agent.sessionId || 'Not available'}</Text></Box>
                  <IconButton icon={read(copyStatus)?.sessionId === agent.sessionId && read(copyStatus)?.success ? 'check' : 'copy'} label={read(copyStatus)?.sessionId === agent.sessionId && read(copyStatus)?.success ? 'Session ID copied' : 'Copy session ID'} tooltip={read(copyStatus)?.sessionId === agent.sessionId && read(copyStatus)?.success ? 'Session ID copied' : agent.sessionId ? `Copy session ID: ${agent.sessionId}` : 'Session ID unavailable'} variant="ghost" size="xs" disabled={!agent.sessionId} onPress={() => agent.sessionId && copySession(agent.sessionId)} />
                </Row>
                {read(copyStatus)?.sessionId === agent.sessionId && !read(copyStatus)?.success ? <Text tone="danger" size="xs">{read(copyStatus)?.message}</Text> : null}
              </Stack>

              <Box background="muted" radius="sm" padding="sm">
                <Stack gap="sm">
                  {TokenSummary({ input: tokens?.inputTokens, cached: tokens?.cachedTokens, output: tokens?.outputTokens, total: tokens?.totalTokens ?? session?.totalTokens })}
                  <Grid columns={2} gap="sm">
                    <Stack gap="none"><Text muted size="xs">Context · last request</Text><Text tone={contextTone(usage?.context?.input, usage?.context?.capacity)} size="sm" weight="semibold">{usage?.context ? `${(usage.context.input / usage.context.capacity * 100).toFixed(1)}%` : 'Not available'}</Text>{usage?.context ? <Text muted size="xs">{formatCount(usage.context.input)} / {formatCount(usage.context.capacity)} tokens</Text> : null}</Stack>
                    <Stack gap="none"><Text muted size="xs">Turns / messages</Text><Text size="sm" weight="medium">{formatCount(usage?.turns)} / {formatCount(session?.messageCount)}</Text></Stack>
                  </Grid>
                  {usage?.sessionActivity ? <Stack gap="xs">
                    <Separator />
                    <Text size="xs" weight="semibold">Session activity</Text>
                    {usage.sessionActivity.failedCommands ? <Stack gap="xs">
                      <Row><Button variant="ghost" tone="danger" size="xs" icon={read(openFailed) === sessionKey ? 'collapse' : 'expand'} onPress={() => set(openFailed, read(openFailed) === sessionKey ? null : sessionKey)}>Non-zero exits · {usage.sessionActivity.failedCommands}</Button></Row>
                      {read(openFailed) === sessionKey ? <Box maxHeight={220} scroll="y"><Stack gap="xs">{(usage.sessionActivity.failedActivities ?? []).map((activity, index) => CommandEntry({ activity, entryKey: `${sessionKey}:nonzero:${index}`, sessionId: agent.sessionId || null }))}</Stack></Box> : null}
                    </Stack> : null}
                    <Grid columns={2} gap="sm">
                      <Stack gap="none"><Text muted size="xs">LLM requests</Text><Text size="sm" weight="medium">{formatCount(usage.sessionActivity.llmRequests)}</Text></Stack>
                      <Stack gap="none"><Text muted size="xs">Session span</Text><Text size="sm" weight="medium">{formatDuration(usage.sessionActivity.durationMs)}</Text></Stack>
                    </Grid>
                    <Stack gap="xs">
                      <Text muted size="xs">Models · {usage.sessionActivity.models.length}</Text>
                      {usage.sessionActivity.models.length ? <Row gap="xs" wrap>{usage.sessionActivity.models.map((model) => <Badge>{model}</Badge>)}</Row> : <Text muted size="xs">—</Text>}
                    </Stack>
                    <Stack gap="xs">
                      <Text muted size="xs">Tools · {usage.sessionActivity.tools.reduce((total, tool) => total + tool.count, 0)} calls</Text>
                      {usage.sessionActivity.tools.length ? <Row gap="xs" wrap>{usage.sessionActivity.tools.map((tool) => <Badge>{`${tool.name}  ${formatCount(tool.count)}`}</Badge>)}</Row> : <Text muted size="xs">—</Text>}
                    </Stack>
                    <Stack gap="xs">
                      <Text muted size="xs">Skills · {usage.sessionActivity.skills.length}</Text>
                      {usage.sessionActivity.skills.length ? <Row gap="xs" wrap>{usage.sessionActivity.skills.map((skill) => <Badge>{skill}</Badge>)}</Row> : <Text muted size="xs">—</Text>}
                    </Stack>
                    {usage.sessionActivity.files.length ? <Stack gap="xs">
                      <Row gap="sm" align="center"><Box grow minWidth={0}><Collapsible title={`Changed files · ${usage.sessionActivity.files.length}`} open={read(openSummaryFiles) === sessionKey} onChange={(open) => set(openSummaryFiles, open ? sessionKey : null)} /></Box>{completeSessionEdits ? <Box shrink={false}><Row gap="xs"><Text tone="success" size="xs">+{recordedTotals.added}</Text><Text tone="danger" size="xs">−{recordedTotals.removed}</Text></Row></Box> : null}</Row>
                      {read(openSummaryFiles) === sessionKey ? <Stack gap="xs"><Text muted size="xs">Recorded edits · not final diff{!completeSessionEdits ? ' · — means incomplete or unavailable' : ''}</Text>{ChangedFileRows({ files: usage.sessionActivity.files, stats: sessionEdits })}</Stack> : null}
                    </Stack> : <Text muted size="xs">Changed files · 0 recorded</Text>}
                  </Stack> : null}
                </Stack>
              </Box>
              {usage ? (
                <Collapsible title={usage.historyTruncated ? `Conversation · latest ${usage.history.length} of ${usage.turns} turns` : `Conversation · ${usage.history.length} turns`} open={read(openConversation) === sessionKey} onChange={(open) => set(openConversation, open ? sessionKey : null)}>
                  {read(openConversation) === sessionKey ? (
                  <Stack gap="md">
                    {usage.history.map((turn) => {
                      const sum = (field: 'input' | 'cached' | 'output') => turn.requests.length && turn.requests.every((request) => request[field] != null) ? turn.requests.reduce((total, request) => total + (request[field] ?? 0), 0) : null
                      const input = sum('input')
                      const cached = sum('cached')
                      const output = sum('output')
                      const lastInput = turn.requests.length ? turn.requests[turn.requests.length - 1].input : null
                      const contextCapacity = turn.contextWindow != null && turn.contextWindow > 0 ? turn.contextWindow : null
                      const contextPercent = lastInput != null && contextCapacity != null ? (lastInput / contextCapacity * 100).toFixed(1) + '%' : null
                      const uncached = input != null && cached != null && cached <= input ? input - cached : null
                      const toolCounts = new Map<string, number>()
                      for (const tool of turn.tools) toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + 1)
                      const uniqueSkills = [...new Set(turn.skills)]
                      const activityGroups = turn.activityGroups
                      const allActivities = activityGroups.flatMap((group) => group.activities)
                      const totalCommands = allActivities.filter((activity) => activity.kind === 'command').length
                      const totalFiles = allActivities.filter((activity) => activity.kind === 'file').length
                      const failedCommands = allActivities.filter((activity) => activity.kind === 'command' && activity.status === 'failed').length
                      const fileNames = turn.files.slice(0, 2).map((path) => path.split(/[\\/]/).pop() || path)
                      const extraFiles = turn.files.length - fileNames.length
                      const started = turn.startedAt != null && Number.isFinite(turn.startedAt) ? new Date(turn.startedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null
                      const completeFileStats = turn.files.every((path) => turn.fileStats[path] != null)
                      const fileTotals = turn.files.reduce((total, path) => ({ added: total.added + (turn.fileStats[path]?.added ?? 0), removed: total.removed + (turn.fileStats[path]?.removed ?? 0) }), { added: 0, removed: 0 })
                      return (
                      <Box border radius="md" padding="sm">
                      <Stack gap="sm">
                          <Text size="sm" truncate>{`You · ${turn.request || 'Request unavailable'}`}</Text>
                          <Text size="sm" truncate>{`Agent · ${turn.response || 'Response pending or unavailable'}`}</Text>
                        <Text muted size="xs">{`${started ? started + ' · ' : ''}${turn.llmRequests} requests · ${turn.tools.length} tools · ${turn.files.length} files · ${uniqueSkills.length} skills`}</Text>
                        <Row gap="xs" wrap><Text muted size="xs">{`${formatCount(uncached)} uncached in · ${formatCount(output)} out ·`}</Text><Text tone={contextTone(lastInput, contextCapacity)} size="xs">{`Context ${contextPercent ?? '—'}`}</Text></Row>
                        {fileNames.length || failedCommands ? <Row gap="xs" align="center" wrap>
                          {fileNames.length ? <Text muted size="xs">{fileNames.join(' · ')}{extraFiles ? ` · +${extraFiles} files` : ''}</Text> : null}
                          {failedCommands ? <Text tone="danger" size="xs">{failedCommands} non-zero {failedCommands === 1 ? 'exit' : 'exits'}</Text> : null}
                        </Row> : null}
                        <Collapsible title="Details" open={read(openDetails) === `${sessionKey}:${turn.id}`} onChange={(open) => set(openDetails, open ? `${sessionKey}:${turn.id}` : null)}>
                        {read(openDetails) === `${sessionKey}:${turn.id}` ? (
                        <Stack gap="sm">
                          <Separator />
                          <Stack gap="sm">
                            <Row justify="between" align="center" gap="xs" wrap>
                              <Text muted size="xs" weight="semibold">ACTIVITY</Text>
                              <Text size="xs" weight="medium">{turn.llmRequests} LLM requests</Text>
                            </Row>
                            <Stack gap="xs">
                              <Text muted size="xs">{toolCounts.size ? `Tools · ${toolCounts.size} types / ${turn.tools.length} calls` : 'Tools · —'}</Text>
                              {toolCounts.size ? <Row gap="xs" wrap>{[...toolCounts].map(([name, count]) => <Badge>{`${name} ×${count}`}</Badge>)}</Row> : null}
                            </Stack>
                            <Stack gap="xs">
                              <Text muted size="xs">{uniqueSkills.length ? `Skills · ${uniqueSkills.length}` : 'Skills · —'}</Text>
                              {uniqueSkills.length ? <Row gap="xs" wrap>{uniqueSkills.map((skill) => <Badge>{skill}</Badge>)}</Row> : null}
                            </Stack>
                          </Stack>
                          <Box background="muted" radius="sm" padding="sm">
                            <Stack gap="sm">
                              {TokenSummary({ input, cached, output })}
                              <Stack gap="none">
                                <Text muted size="xs">Context window · last request</Text>
                                <Text tone={contextTone(lastInput, contextCapacity)} size="sm" weight="medium">{lastInput != null && contextCapacity != null ? `${formatCount(lastInput)} / ${formatCount(contextCapacity)} tokens · ${contextPercent}` : 'Not available'}</Text>
                              </Stack>
                            </Stack>
                          </Box>
                          {activityGroups.length ? <Collapsible title={`Activity · ${totalCommands} ${totalCommands === 1 ? 'command' : 'commands'} · ${totalFiles} file ${totalFiles === 1 ? 'change' : 'changes'}${failedCommands ? ` · ${failedCommands} non-zero ${failedCommands === 1 ? 'exit' : 'exits'}` : ''}`}>
                            <Stack gap="sm">{activityGroups.map((group, groupIndex) => {
                              const files = group.activities.filter((activity) => activity.kind === 'file').length
                              const commands = group.activities.filter((activity) => activity.kind === 'command').length
                              const failed = group.activities.filter((activity) => activity.kind === 'command' && activity.status === 'failed').length
                              const summary = [commands ? `${commands} ${commands === 1 ? 'command' : 'commands'}` : '', files ? `${files} file ${files === 1 ? 'change' : 'changes'}` : ''].filter(Boolean).join(' · ')
                              return <Stack gap="xs">
                                <Row gap="xs" wrap><Text muted size="xs" weight="medium">{group.name}{summary ? ` · ${summary}` : ' · No recorded activity'}</Text>{failed ? <Text tone="danger" size="xs">{failed} non-zero {failed === 1 ? 'exit' : 'exits'}</Text> : null}</Row>
                                <Stack gap="xs">{group.activities.map((activity, activityIndex) => {
                                  const key = `${turn.id}:${groupIndex}:${activityIndex}`
                                  if (activity.kind === 'command') return CommandEntry({ activity, entryKey: key, sessionId: agent.sessionId || null })
                                  const name = activity.text.split(/[\\/]/).pop() || activity.text
                                  return <Stack gap="xs"><List label="File changes"><ListItem icon="file-text" title={`Edited ${name}`} description={activity.stats ? `+${activity.stats.added} −${activity.stats.removed}` : undefined} onPress={() => set(selectedActivity, read(selectedActivity)?.key === key ? null : { key, activity, sessionId: agent.sessionId || null })} /></List>{read(selectedActivity)?.key === key ? <CodeView code={activity.text} label="File path" wrap maxHeight="sm" /> : null}</Stack>
                                })}</Stack>

                              </Stack>
                            })}</Stack>
                          </Collapsible> : null}
                          {turn.files.length ? <Collapsible title={`Changed files · ${turn.files.length}`}>
                            <Stack gap="xs">
                              <Box border background="muted" radius="md" padding="sm">
                                <Row gap="xs" wrap>
                                  <Text muted size="xs">{turn.files.length} changed {turn.files.length === 1 ? 'file' : 'files'}</Text>
                                  {completeFileStats && fileTotals.added > 0 ? <Text tone="success" size="xs">+{fileTotals.added}</Text> : null}
                                  {completeFileStats && fileTotals.removed > 0 ? <Text tone="danger" size="xs">-{fileTotals.removed}</Text> : null}
                                </Row>
                                {ChangedFileRows({ files: turn.files, stats: turn.fileStats })}
                              </Box>
                              <Text muted size="xs">Line counts are summed from recorded patches and may not reflect the final diff.</Text>
                            </Stack>
                          </Collapsible> : <Text muted size="xs">Changed files · 0</Text>}
                          {turn.commands.length ? <Collapsible title={`Commands · ${turn.commands.length}`}>
                            <Stack gap="sm">
                              {turn.commands.map((command) => <Stack gap="xs">
                                <Text size="xs" tone={command.status === 'failed' ? 'danger' : 'neutral'}>{command.status === 'failed' ? `Non-zero exit · ${command.exitCode}` : command.status === 'success' ? 'Succeeded' : 'Status unknown'}</Text>
                                <CodeView code={command.command} label="Command" wrap maxHeight="sm" />
                              </Stack>)}
                            </Stack>
                          </Collapsible> : null}
                        </Stack>
                        ) : null}
                        </Collapsible>
                      </Stack>
                      </Box>
                    )})}
                    <Text muted size="xs">Request counts and skills are based on recorded session data.</Text>
                  </Stack>
                  ) : null}
                </Collapsible>
              ) : null}

              </Stack>
              ) : null}
            </Stack>
          </Box>
        )
      })}
      {!remote && read(truncated) ? <Text muted size="xs">Older sessions may be missing from history.</Text> : null}
    </Stack>
  )
}
