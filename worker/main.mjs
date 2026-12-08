import { readdir, open } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
async function orcaCli(args) {
  const { stdout } = await execFileAsync('orca', [...args, '--json'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  const response = JSON.parse(stdout)
  if (!response.ok) throw new Error(response.error?.message || 'Orca request failed')
  return response.result
}
function remoteId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/i.test(value)) throw new Error('Invalid remote identifier')
  return value
}

async function findSession(root, id, depth = 0) {
  if (depth > 4) return null
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return null }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`${id}.jsonl`)) return join(root, entry.name)
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const match = await findSession(join(root, entry.name), id, depth + 1)
    if (match) return match
  }
  return null
}

async function codexMetrics(id, outputId = null, commandOnly = false) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return null
  const roots = [join(homedir(), '.codex', 'sessions')]
  const accounts = join(process.env.ORCA_USER_DATA_PATH || join(process.env.APPDATA || '', 'orca'), 'codex-accounts')
  try {
    for (const entry of await readdir(accounts, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(accounts, entry.name, 'home', 'sessions'))
    }
  } catch { /* No managed Codex accounts on this host. */ }
  let file = null
  for (const root of roots) {
    file = await findSession(root, id)
    if (file) break
  }
  if (!file) return null
  // Limit reads to the size observed at open, so an incomplete trailing record is ignored.
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    if (!size) return null
    const lines = createInterface({ input: createReadStream(file, { fd: handle.fd, autoClose: false, start: 0, end: size - 1 }), crlfDelay: Infinity })
    let turns = 0
    let tokenUsage = null
    let outputResult = null
    const history = []
    const turnsById = new Map()
    const callsById = new Map()
    const pendingCalls = new Map()
    let currentTurn = null
    let lastActivityAt = null
    const oneLine = (value) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
    const fileKey = (path) => {
      const normalized = path.replace(/\\/g, '/')
      return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized
    }
    const addTurnFile = (turn, path) => {
      const existing = turn.files.find((file) => fileKey(file) === fileKey(path))
      if (existing) return existing
      turn.files.push(path)
      return path
    }
    const textOf = (content) => Array.isArray(content) ? content.map((part) => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join(' ') : typeof content === 'string' ? content : ''
    const recordSkillReads = (turn, command) => {
      if (typeof command !== 'string') return
      for (const match of command.matchAll(/^\s*(?:Get-Content|cat|head|less)\s+(?:-Raw\s+)?['"]?[^\r\n'"\s;|]*[\\/]skills[\\/]([^\\/"'\s]+)[\\/]SKILL\.md(?=['"\s;|]|$)/gi)) {
        if (!turn.skills.includes(match[1])) turn.skills.push(match[1])
      }
    }
    for await (const line of lines) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      const payload = record.payload
      if (!payload || typeof payload !== 'object') continue
      if (outputId !== null) {
        const item = payload.item
        if (record.type === 'event_msg' && payload.type === 'item_completed' && item?.type === 'CommandExecution' && item.id === outputId) {
          const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : null
          const command = Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command
          outputResult = commandOnly ? { command: typeof command === 'string' ? command.slice(0, 32000) : null, truncated: typeof command === 'string' && command.length > 32000 } : { output: output ? output.slice(0, 32000) : null, truncated: output != null && output.length > 32000 }
        }
        continue
      }
      if (record.type === 'event_msg' && payload.type === 'task_started') {
        turns++
        const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
        currentTurn = { id: payload.turn_id || String(turns), startedAt: Number.isFinite(timestamp) ? timestamp : null, request: '', response: '', tools: [], activities: [], activityGroups: [], commands: [], files: [], fileStats: {}, nativeFileSeen: [], nativeFileIncomplete: [], skills: [], llmResponses: [], contextWindow: typeof payload.model_context_window === 'number' ? payload.model_context_window : null }
        history.push(currentTurn)
        if (payload.turn_id) turnsById.set(payload.turn_id, currentTurn)
      }
      const turn = turnsById.get(payload.turn_id || payload.internal_chat_message_metadata_passthrough?.turn_id) || currentTurn
      if (turn && typeof record.timestamp === 'string') {
        const timestamp = Date.parse(record.timestamp)
        if (Number.isFinite(timestamp) && (lastActivityAt == null || timestamp > lastActivityAt)) lastActivityAt = timestamp
      }
      if (turn && record.type === 'token_usage_record' && typeof payload.response_id === 'string' && !turn.llmResponses.some((entry) => entry.id === payload.response_id)) {
        const usage = payload.usage || {}
        const numberOrNull = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
        turn.llmResponses.push({ id: payload.response_id, model: typeof payload.model === 'string' ? payload.model : null, input: numberOrNull(usage.input_tokens), cached: numberOrNull(usage.cached_input_tokens), output: numberOrNull(usage.output_tokens), total: numberOrNull(usage.total_tokens) })
      }
      if (turn && record.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call')) {
        const args = typeof payload.arguments === 'string' ? payload.arguments : typeof payload.input === 'string' ? payload.input : ''
        let patchText = payload.name === 'apply_patch' ? args : ''
        if (!patchText && payload.name === 'exec') {
          const embedded = args.match(/tools\.apply_patch\(\s*("(?:[^"\\]|\\.)*")\s*\)/s)
          const assigned = args.match(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*("(?:[^"\\]|\\.)*")/s)
          const usesAssignedPatch = assigned && new RegExp('tools\\.apply_patch\\(\\s*' + assigned[1].replace(/[$]/g, '\\$&') + '\\s*\\)').test(args)
          const literal = embedded?.[1] || (usesAssignedPatch ? assigned[2] : null)
          if (literal) { try { patchText = JSON.parse(literal) } catch { /* Ignore malformed tool input. */ } }
        }
        const patchFiles = []
        for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)$/gm)) {
          const path = match[1].trim()
          if (path && !patchFiles.includes(path)) patchFiles.push(path)
          if (path) addTurnFile(turn, path)
        }
        let patchFile = null
        for (const line of patchText.split(/\r?\n/)) {
          const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/)
          if (header) {
            const path = header[2].trim()
            patchFile = header[1] === 'Delete' ? null : path
            if (patchFile && !turn.fileStats[patchFile]) turn.fileStats[patchFile] = { added: 0, removed: 0 }
          } else if (line.startsWith('*** ')) {
            if (!line.startsWith('*** Move to:')) patchFile = null
          } else if (patchFile && line.startsWith('+')) turn.fileStats[patchFile].added++
          else if (patchFile && line.startsWith('-')) turn.fileStats[patchFile].removed++
        }
        let command = null
        try {
          const parsed = JSON.parse(args)
          if (typeof parsed.cmd === 'string') command = parsed.cmd
          else if (typeof parsed.command === 'string') command = parsed.command
        } catch {
          const match = args.match(/\bcmd\s*:\s*("(?:[^"\\]|\\.)*")/)
          if (match) { try { command = JSON.parse(match[1]) } catch { /* Not a JSON string. */ } }
        }
        const kind = patchFiles.length && command ? 'File change and command' : patchFiles.length ? 'File change' : command ? 'Command' : oneLine(payload.name) || 'Tool'
        const summary = patchFiles.length ? patchFiles.map((path) => path.split(/[\\/]/).pop()).join(', ') : command ? oneLine(command) : ''
        const call = { name: oneLine(payload.name) || 'Tool', kind, summary, input: command ? oneLine(command) : oneLine(args), inputKind: command ? 'Command' : 'Tool input', status: 'unknown', exitCode: null }
        turn.tools.push(call)
        const activities = patchFiles.map((path) => ({ kind: 'file', text: path, status: 'unknown', exitCode: null, duration: null }))
        const commands = []
        if (payload.name === 'exec') {
          for (const match of args.matchAll(/tools\.exec_command\(\s*\{\s*cmd\s*:\s*("(?:[^"\\]|\\.)*")/gs)) {
            try { commands.push(JSON.parse(match[1])) } catch { /* Ignore malformed command. */ }
          }
        } else if (command) commands.push(command)
        for (const text of commands) activities.push({ kind: 'command', text, status: 'unknown', exitCode: null, duration: null })
        turn.activities.push(...activities)
        const group = { name: call.name, activities: [], fallback: activities }
        turn.activityGroups.push(group)
        if (typeof payload.call_id === 'string') {
          const entry = { call, activities, group, turn }
          callsById.set(payload.call_id, entry)
          pendingCalls.set(payload.call_id, entry)
        }
        for (const text of commands) recordSkillReads(turn, text)
        if (payload.name === 'exec' && /\.map\(\s*\w+\s*=>\s*tools\.exec_command\(\s*\{\s*cmd\s*:\s*`Get-Content\b/i.test(args)) {
          const array = args.match(/\[([^\]]*)\]\.map\(/s)
          if (array) for (const match of array[1].matchAll(/"([^"\r\n]+[\\/]skills[\\/][^\\/"\s]+[\\/]SKILL\.md)"/gi)) recordSkillReads(turn, `Get-Content '${match[1]}'`)
        }
      }
      if (record.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
        const entry = callsById.get(payload.call_id)
        if (entry) {
          const { call, activities } = entry
          const parts = typeof payload.output === 'string' ? [payload.output] : Array.isArray(payload.output) ? payload.output.map((part) => part?.text).filter((value) => typeof value === 'string') : []
          const outcomes = []
          const commandResults = []
          const collectOutcomes = (result) => {
            if (!result || typeof result !== 'object') return
            if (Array.isArray(result)) { for (const entry of result) collectOutcomes(entry); return }
            if (typeof result.exit_code === 'number' || typeof result.session_id === 'number') commandResults.push(result)
            if (typeof result.exit_code === 'number') outcomes.push(result.exit_code === 0 ? 'success' : 'failed')
            if (result.isError === true || result.status === 'rejected') outcomes.push('failed')
            if (result.status === 'fulfilled') collectOutcomes(result.value)
          }
          for (const part of parts) {
            try {
              const result = JSON.parse(part)
              collectOutcomes(result)
              if (result && typeof result.exit_code === 'number') call.exitCode = result.exit_code
            } catch { /* Text output does not prove a command exit status. */ }
          }
          if (outcomes.includes('failed')) call.status = 'failed'
          else if (outcomes.includes('success')) call.status = 'success'
          if (payload.is_error === true || payload.isError === true) call.status = 'failed'
          const commandActivities = activities.filter((activity) => activity.kind === 'command')
          if (commandResults.length === commandActivities.length) {
            for (let index = 0; index < commandActivities.length; index++) {
              const result = commandResults[index]
              const activity = commandActivities[index]
              if (typeof result.exit_code === 'number') {
                activity.exitCode = result.exit_code
                activity.status = result.exit_code === 0 ? 'success' : 'failed'
              }
              if (typeof result.wall_time_seconds === 'number') activity.duration = result.wall_time_seconds
            }
          }
          pendingCalls.delete(payload.call_id)
        }
      }
      if (turn && record.type === 'event_msg' && payload.type === 'item_completed') {
        const item = payload.item
        if (item?.type === 'CommandExecution' || item?.type === 'FileChange') {
          const normalizePath = (path) => path.replace(/\\/g, '/').toLowerCase()
          const commandText = Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command
          const changePaths = item.changes && typeof item.changes === 'object' ? (Array.isArray(item.changes) ? item.changes.map((change) => change?.path).filter((path) => typeof path === 'string') : Object.keys(item.changes)) : []
          const candidates = [...pendingCalls.values()].filter((entry) => entry.turn === turn && entry.activities.some((activity) => item.type === 'CommandExecution' ? activity.kind === 'command' && activity.text === commandText : activity.kind === 'file' && changePaths.some((path) => normalizePath(path) === normalizePath(activity.text))))
          let group
          if (candidates.length === 1) group = candidates[0].group
          else {
            group = { name: 'Other recorded activity', activities: [], fallback: [] }
            turn.activityGroups.push(group)
          }
          if (item.type === 'CommandExecution') {
            const text = Array.isArray(item.command) ? item.command.map((part) => typeof part === 'string' && /\s/.test(part) ? JSON.stringify(part) : part).join(' ') : typeof item.command === 'string' ? item.command : ''
            if (text) {
              const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null
              const duration = typeof item.duration?.secs === 'number' ? item.duration.secs + (item.duration.nanos || 0) / 1e9 : null
              group.activities.push({ kind: 'command', text: typeof commandText === 'string' ? commandText : text, itemId: typeof item.id === 'string' ? item.id : null, hasOutput: typeof item.aggregated_output === 'string' && item.aggregated_output.length > 0, exitCode, duration, status: exitCode == null ? 'unknown' : exitCode === 0 ? 'success' : 'failed', stats: null })
            }
          } else if (item.changes && typeof item.changes === 'object') {
            const changes = Array.isArray(item.changes) ? item.changes.filter((change) => typeof change?.path === 'string').map((change) => [change.path, change]) : Object.entries(item.changes)
            for (const [path, change] of changes) {
              if (!change || typeof change !== 'object') continue
              const turnPath = addTurnFile(turn, path)
              const diff = typeof change.unified_diff === 'string' ? change.unified_diff : null
              const lines = diff?.split(/\r?\n/) ?? []
              const stats = diff == null ? null : { added: lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length, removed: lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length }
              if (!turn.nativeFileSeen.includes(turnPath)) { turn.nativeFileSeen.push(turnPath); delete turn.fileStats[turnPath] }
              if (item.status !== 'failed' && (item.status !== 'completed' || !stats)) {
                if (!turn.nativeFileIncomplete.includes(turnPath)) turn.nativeFileIncomplete.push(turnPath)
                delete turn.fileStats[turnPath]
              }
              if (item.status === 'completed' && stats && !turn.nativeFileIncomplete.includes(turnPath)) {
                const previous = turn.fileStats[turnPath] || { added: 0, removed: 0 }
                turn.fileStats[turnPath] = { added: previous.added + stats.added, removed: previous.removed + stats.removed }
              }
              group.activities.push({ kind: 'file', text: path, status: item.status === 'completed' ? 'success' : item.status === 'failed' ? 'failed' : 'unknown', exitCode: null, duration: null, stats })
            }
          }
        }
        if (item?.type === 'UserMessage') turn.request = oneLine(textOf(item.content)) || turn.request
        if (item?.type === 'AgentMessage' && item.phase === 'final_answer') turn.response = oneLine(textOf(item.content)) || turn.response
        if (item?.type === 'CommandExecution') {
          const command = oneLine(item.command)
          if (command) {
            turn.commands.push({ command, status: item.exit_code == null ? 'unknown' : item.exit_code === 0 ? 'success' : 'failed', exitCode: typeof item.exit_code === 'number' ? item.exit_code : null })
            recordSkillReads(turn, item.command)
          }
        }
      }
      if (turn && record.type === 'event_msg' && payload.type === 'task_complete') turn.response = oneLine(payload.last_agent_message) || turn.response
      if (record.type !== 'event_msg') continue
      if (record.payload?.type !== 'token_count') continue
      const total = record.payload.info?.total_token_usage
      const input = total?.input_tokens
      const cached = total?.cached_input_tokens ?? total?.cache_read_input_tokens
      const output = total?.output_tokens
      const valid = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
      if (valid(input) && valid(cached) && valid(output) && cached <= input) {
        const totalTokens = valid(total.total_tokens) ? total.total_tokens : input + output
        tokenUsage = { totalTokens, inputTokens: input, cachedTokens: cached, outputTokens: output }
      }
    }
    if (outputId !== null) return outputResult
    const toolCounts = new Map()
    const skills = new Set()
    const models = new Set()
    const files = new Map()
    let llmRequests = 0
    let failedCommands = 0
    const failedActivities = []
    let context = null
    for (const turn of history) {
      for (const tool of turn.tools) toolCounts.set(tool.name, (toolCounts.get(tool.name) || 0) + 1)
      for (const skill of turn.skills) skills.add(skill)
      llmRequests += turn.llmResponses.length
      for (const request of turn.llmResponses) if (request.model) models.add(request.model)
      const addFile = (path) => {
        const normalized = path.replace(/\\/g, '/')
        const key = /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized
        if (!files.has(key)) files.set(key, { path, added: 0, removed: 0, seen: false, incomplete: false })
        return files.get(key)
      }
      for (const path of turn.files) addFile(path)
      for (const group of turn.activityGroups) {
        for (const activity of group.activities.length ? group.activities : group.fallback) {
          if (activity.kind === 'file') {
            const file = addFile(activity.text)
            if (activity.status === 'success' && activity.stats) {
              file.added += activity.stats.added
              file.removed += activity.stats.removed
              file.seen = true
            } else if (activity.status !== 'failed') file.incomplete = true
          }
          if (activity.kind === 'command' && activity.status === 'failed') {
            failedCommands++
            failedActivities.push({ kind: 'command', text: activity.text.slice(0, 1000), truncated: activity.text.length > 1000, status: 'failed', exitCode: activity.exitCode, duration: activity.duration, itemId: activity.itemId ?? null, hasOutput: activity.hasOutput ?? false })
          }
        }
      }
      if (turn.llmResponses.length) {
        const input = turn.llmResponses[turn.llmResponses.length - 1].input
        context = input != null && turn.contextWindow > 0 ? { input, capacity: turn.contextWindow } : null
      }
    }
    const firstStartedAt = history.find((turn) => turn.startedAt != null)?.startedAt ?? null
    const durationMs = firstStartedAt != null && lastActivityAt != null && lastActivityAt >= firstStartedAt ? lastActivityAt - firstStartedAt : null
    const fileEntries = [...files.values()]
    const recordedEdits = Object.fromEntries(fileEntries.filter((file) => file.seen && !file.incomplete).map((file) => [file.path, { added: file.added, removed: file.removed }]))
    return { turns, tokenUsage, sessionActivity: { tools: [...toolCounts].map(([name, count]) => ({ name, count })), skills: [...skills], failedCommands, failedActivities, models: [...models], llmRequests, files: fileEntries.map((file) => file.path), recordedEdits, durationMs }, context, history: history.slice(-50).reverse().map(({ llmResponses, nativeFileSeen, nativeFileIncomplete, ...turn }) => ({ ...turn, activityGroups: turn.activityGroups.map(({ fallback, ...group }) => ({ ...group, activities: group.activities.length ? group.activities : fallback })), llmRequests: llmResponses.length, requests: llmResponses })), historyTruncated: history.length > 50 }
  } finally { await handle.close() }
}

/** @type {import('orca/worker').Activate} */
export default function activate(orca) {
  orca.panels.handle('diagnostics.workspace', async (input) => {
    if (!input || typeof input.name !== 'string') return null
    const result = await orca.host.call('workspace.list', {})
    const matches = result.workspaces.filter((workspace) => workspace.name === input.name)
    if (matches.length !== 1) return { matches: matches.length, agents: null }
    try {
      const result = await orca.host.call('agents.list', { workspaceId: matches[0].id })
      return { matches: 1, agents: result.agents.length }
    } catch { return { matches: 1, agents: null } }
  })
  orca.panels.handle('metrics.byOrcaSession', async (input) => {
    const session = remoteId(input?.session)
    const root = process.env.ORCA_USER_DATA_PATH || (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'orca') : process.platform === 'win32' ? join(process.env.APPDATA || '', 'orca') : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca'))
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(root, 'agent-session-domain.db'), { readOnly: true })
    try {
      const row = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(session)
      if (!row || typeof row.record_json !== 'string') return null
      const record = JSON.parse(row.record_json)
      if (record.provider !== 'codex' || !Array.isArray(record.providerHandleChain)) return null
      const handle = record.providerHandleChain.at(-1)?.handle
      const providerId = handle?.nativeId || handle?.threadId || handle?.sessionId
      if (input.itemId != null) {
        if (typeof input.itemId !== 'string' || input.itemId.length > 256) return null
        return await codexMetrics(providerId, input.itemId, input.commandOnly === true)
      }
      const metrics = await codexMetrics(providerId)
      let metadata = null
      if (typeof providerId === 'string' && orca.host?.has('agent.listSessions')) {
        try {
          const history = await orca.host.call('agent.listSessions', { limit: 200 })
          metadata = history.sessions.find((entry) => entry.agent === 'codex' && entry.sessionId === providerId) ?? null
        } catch { /* Session history is optional. */ }
      }
      return { metrics, providerId: typeof providerId === 'string' ? providerId : null, metadata }
    } finally { db.close() }
  })
  async function remoteMetrics(input) {
    const environment = remoteId(input?.environment)
    const session = remoteId(input?.session)
    const request = { session, ...(typeof input.itemId === 'string' ? { itemId: input.itemId, commandOnly: input.commandOnly === true } : {}) }
    const result = await orcaCli(['plugin', 'dev', 'request', 'arifirdaus3.session-insights', 'metrics.byOrcaSession', '--environment', environment, '--data', JSON.stringify(request)])
    return result.result
  }
  orca.panels.handle('remote.metrics', remoteMetrics)
  orca.panels.handle('remote.command', remoteMetrics)
  orca.panels.handle('remote.environments', async () => {
    const result = await orcaCli(['environment', 'list'])
    return result.environments.map(({ id, name }) => ({ id, name }))
  })
  orca.panels.handle('remote.agents', async (input) => {
    const environment = remoteId(input?.environment)
    const result = await orcaCli(['agent', 'list', '--environment', environment])
    return { agents: result.agents.map(({ orcaSessionId, workspace, worktreeId, title, state, agent }) => ({ orcaSessionId, workspace, worktreeId, title, state, agent })), truncated: result.truncated }
  })
  orca.panels.handle('remote.read', async (input) => {
    const environment = remoteId(input?.environment)
    const session = remoteId(input?.session)
    const result = await orcaCli(['agent', 'read', `orca_session_id:${session}`, '--environment', environment, '--limit', '100'])
    return { entries: result.entries, limited: result.limited }
  })
  orca.panels.handle('sessions.list', async () => {
    if (!orca.host.has('agent.listSessions')) throw new Error('Agent session history is not available in this version of Orca.')
    return await orca.host.call('agent.listSessions', { limit: 200 })
  })
  async function copyText(text) {
    const command = process.platform === 'win32' ? 'clip.exe' : process.platform === 'darwin' ? 'pbcopy' : null
    if (!command) throw new Error('Copy is currently available on Windows and macOS only.')
    await new Promise((resolve, reject) => {
      const child = spawn(command, [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
      child.on('error', reject)
      child.stdin.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Could not copy to clipboard.')))
      child.stdin.end(text)
    })
    return { copied: true }
  }
  orca.panels.handle('session.copy', async (input) => {
    if (!input || typeof input !== 'object' || typeof input.sessionId !== 'string' || (input.sessionId.length === 0 || input.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(input.sessionId))) {
      throw new Error('Invalid session ID.')
    }
    return await copyText(input.sessionId)
  })
  orca.panels.handle('text.copy', async (input) => {
    if (!input || typeof input.text !== 'string' || !input.text.length || input.text.length > 32000 || input.text.includes('\0')) throw new Error('Invalid text.')
    return await copyText(input.text)
  })
  orca.panels.handle('codex.metrics', async (input) => {
    if (!input || typeof input !== 'object' || !('sessionId' in input)) return null
    return await codexMetrics(input.sessionId)
  })
  orca.panels.handle('command.output', async (input) => {
    if (!input || typeof input.sessionId !== 'string' || typeof input.itemId !== 'string' || input.itemId.length > 256) return null
    return await codexMetrics(input.sessionId, input.itemId)
  })
  orca.panels.handle('command.detail', async (input) => {
    if (!input || typeof input.sessionId !== 'string' || typeof input.itemId !== 'string' || input.itemId.length > 256) return null
    return await codexMetrics(input.sessionId, input.itemId, true)
  })
}
