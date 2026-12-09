import { access, readdir, readFile, stat, open } from 'node:fs/promises'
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

const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/
const numberOrNull = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const positiveOrNull = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
const oneLine = (value) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
function parseJson(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try { return JSON.parse(value) } catch { return null }
}
function pathKey(path) {
  const normalized = path.replace(/\\/g, '/')
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized
}
function recordSkillReads(turn, command) {
  if (typeof command !== 'string') return
  for (const match of command.matchAll(/^\s*(?:Get-Content|cat|head|less)\s+(?:-Raw\s+)?['"]?[^\r\n'"\s;|]*[\\/]skills[\\/]([^\\/"'\s]+)[\\/]SKILL\.md(?=['"\s;|]|$)/gi)) {
    if (!turn.skills.includes(match[1])) turn.skills.push(match[1])
  }
}
function addTurnFile(turn, path) {
  const existing = turn.files.find((file) => pathKey(file) === pathKey(path))
  if (existing) return existing
  turn.files.push(path)
  return path
}
function patchLineStats(patch) {
  let added = 0
  let removed = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}
function patchFileSection(patch, path) {
  const target = pathKey(path)
  const sections = []
  let current = null
  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/)
    if (header) {
      current = { path: header[1].trim(), lines: [line] }
      sections.push(current)
      continue
    }
    if (line === '*** Begin Patch' || line === '*** End Patch') {
      current = null
      continue
    }
    if (current) current.lines.push(line)
  }
  const section = sections.find((entry) => pathKey(entry.path) === target)
  return section ? section.lines.join('\n').trim() : null
}
function toolTarget(name, input) {
  if (!input || typeof input !== 'object') return ''
  if (name === 'skill' && typeof input.id === 'string') return oneLine(input.id)
  if ((name === 'read' || name === 'write' || name === 'edit') && typeof input.path === 'string') return oneLine(input.path)
  if (name === 'grep') return oneLine([typeof input.pattern === 'string' ? input.pattern : '', typeof input.path === 'string' ? input.path : ''].filter(Boolean).join(' · '))
  if ((name === 'glob' || name === 'list') && typeof input.pattern === 'string') return oneLine(input.pattern)
  if (name === 'webfetch' && typeof input.url === 'string') return oneLine(input.url)
  if (typeof input.command === 'string') return oneLine(input.command)
  if (typeof input.code === 'string') return oneLine(input.code)
  if (typeof input.query === 'string') return oneLine(input.query)
  return oneLine(JSON.stringify(input))
}

function openCodeDbCandidates() {
  const home = homedir()
  const dataHome = process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  const candidates = [join(dataHome, 'opencode', 'opencode.db')]
  if (process.platform === 'darwin') candidates.push(join(home, 'Library', 'Application Support', 'opencode', 'opencode.db'))
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db'))
  return candidates
}

async function findOpenCodeDb() {
  for (const path of openCodeDbCandidates()) {
    try { await access(path); return path } catch { /* Try the next known data directory. */ }
  }
  return null
}

let openCodeModels = null
let openCodeModelsStamp = null
async function openCodeContextLimit(providerId, modelId) {
  if (!providerId || !modelId) return null
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  const path = join(cacheHome, 'opencode', 'models.json')
  try {
    const info = await stat(path)
    const stamp = `${path}:${info.mtimeMs}:${info.size}`
    if (openCodeModelsStamp !== stamp) {
      const parsed = parseJson(await readFile(path, 'utf8'))
      openCodeModels = parsed && typeof parsed === 'object' ? parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : parsed : null
      openCodeModelsStamp = openCodeModels ? stamp : null
    }
  } catch { /* Model metadata is optional; context capacity stays unknown. */ }
  const context = openCodeModels?.[providerId]?.models?.[modelId]?.limit?.context
  return positiveOrNull(context)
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
    const textOf = (content) => Array.isArray(content) ? content.map((part) => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join(' ') : typeof content === 'string' ? content : ''
    const addToolActivity = (turn, activity) => {
      if (!turn) return
      const group = turn.activityGroups.at(-1)
      if (!group) {
        turn.activityGroups.push({ name: activity.name, activities: [], fallback: [], tools: [activity] })
        return
      }
      const tools = group.tools ?? (group.tools = [])
      const pending = tools.find((entry) => entry.name === activity.name && !entry.text && activity.text)
      if (pending) {
        pending.text = activity.text
        pending.status = activity.status
        pending.itemId = activity.itemId ?? pending.itemId
        return
      }
      if (tools.some((entry) => entry.name === activity.name && entry.text === activity.text)) return
      tools.push(activity)
    }
    const nestedTarget = (name, args) => {
      if (name === 'write_stdin') {
        const match = args.match(/session_id\s*:\s*(\d+)/)
        return match ? `session ${match[1]}` : ''
      }
      if (name === 'update_goal') {
        const match = args.match(/status\s*:\s*"([^"]+)"/)
        return match ? match[1] : ''
      }
      return ''
    }
    for await (const line of lines) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      const payload = record.payload
      if (!payload || typeof payload !== 'object') continue
      if (outputId !== null) {
        const item = payload.item
        if (record.type === 'event_msg' && payload.type === 'item_completed' && item?.id === outputId) {
          if (item.type === 'CommandExecution') {
            const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : null
            const command = Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command
            outputResult = commandOnly ? { command: typeof command === 'string' ? command.slice(0, 32000) : null, truncated: typeof command === 'string' && command.length > 32000 } : { output: output ? output.slice(0, 32000) : null, truncated: output != null && output.length > 32000 }
          } else {
            const output = typeof item.aggregated_output === 'string'
              ? item.aggregated_output
              : typeof item.output === 'string'
                ? item.output
                : Array.isArray(item.content)
                  ? textOf(item.content)
                  : Array.isArray(item.results)
                    ? JSON.stringify(item.results, null, 2)
                    : null
            if (output != null) outputResult = { output: output ? output.slice(0, 32000) : null, truncated: output.length > 32000 }
          }
        }
        continue
      }
      if (record.type === 'event_msg' && payload.type === 'task_started') {
        turns++
        const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
        currentTurn = { id: payload.turn_id || String(turns), startedAt: Number.isFinite(timestamp) ? timestamp : null, request: '', response: '', tools: [], activities: [], activityGroups: [], files: [], fileStats: {}, nativeFileSeen: [], nativeFileIncomplete: [], skills: [], llmResponses: [], contextWindow: typeof payload.model_context_window === 'number' ? payload.model_context_window : null }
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
        const activities = patchFiles.map((path) => {
          const diff = patchFileSection(patchText, path)
          return { kind: 'file', text: path, status: 'unknown', exitCode: null, duration: null, output: diff ? diff.slice(0, 32000) : null, outputTruncated: diff != null && diff.length > 32000, hasOutput: Boolean(diff) }
        })
        const commands = []
        if (payload.name === 'exec') {
          for (const match of args.matchAll(/tools\.exec_command\(\s*\{\s*cmd\s*:\s*("(?:[^"\\]|\\.)*")/gs)) {
            try { commands.push(JSON.parse(match[1])) } catch { /* Ignore malformed command. */ }
          }
        } else if (command) commands.push(command)
        for (const text of commands) activities.push({ kind: 'command', text, status: 'unknown', exitCode: null, duration: null })
        turn.activities.push(...activities)
        const group = { name: call.name, activities: [], fallback: activities, tools: [] }
        turn.activityGroups.push(group)
        const nestedNames = [...args.matchAll(/tools\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1])
        for (const nestedName of nestedNames) {
          if (nestedName === 'exec_command' || nestedName === 'apply_patch') continue
          const name = nestedName === 'web__run' ? 'web.search' : nestedName
          group.tools.push({ kind: 'tool', name, text: nestedTarget(name, args), status: 'unknown', exitCode: null, duration: null, itemId: null, hasOutput: false, stats: null })
        }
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
          for (const activity of entry.group.tools ?? []) if (activity.status === 'unknown') activity.status = call.status === 'failed' ? 'failed' : 'success'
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
              group.activities.push({ kind: 'file', text: path, status: item.status === 'completed' ? 'success' : item.status === 'failed' ? 'failed' : 'unknown', exitCode: null, duration: null, stats, output: diff ? diff.slice(0, 32000) : null, outputTruncated: diff != null && diff.length > 32000, hasOutput: Boolean(diff) })
            }
          }
        }
        if (item?.type === 'ImageView') {
          const path = typeof item.path === 'string' ? item.path.replace(/^file:\/\/\//i, '') : ''
          addToolActivity(turn, { kind: 'tool', name: 'view_image', text: path, status: 'success', exitCode: null, duration: null, itemId: typeof item.id === 'string' ? item.id : null, hasOutput: false, stats: null })
        } else if (item?.type === 'Extension') {
          const name = typeof item.kind === 'string' ? item.kind : 'extension'
          const query = typeof item.query === 'string' ? item.query : Array.isArray(item.action?.queries) ? item.action.queries[0] : ''
          const results = Array.isArray(item.results) ? item.results.length : 0
          const text = typeof query === 'string' && query ? query : results ? `${results} result${results === 1 ? '' : 's'}` : ''
          addToolActivity(turn, { kind: 'tool', name, text, status: 'success', exitCode: null, duration: null, itemId: typeof item.id === 'string' ? item.id : null, hasOutput: results > 0, stats: null })
        }
        if (item?.type === 'UserMessage') turn.request = oneLine(textOf(item.content)) || turn.request
        if (item?.type === 'AgentMessage' && item.phase === 'final_answer') turn.response = oneLine(textOf(item.content)) || turn.response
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
        const groupActivities = [...(group.activities.length ? group.activities : group.fallback), ...(group.tools ?? [])]
        for (const activity of groupActivities) {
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
    return { turns, tokenUsage, sessionActivity: { tools: [...toolCounts].map(([name, count]) => ({ name, count })), skills: [...skills], failedCommands, failedActivities, models: [...models], llmRequests, files: fileEntries.map((file) => file.path), recordedEdits, durationMs }, context, history: history.slice(-50).reverse().map(({ llmResponses, nativeFileSeen, nativeFileIncomplete, ...turn }) => ({ ...turn, activityGroups: turn.activityGroups.map(({ fallback, tools, ...group }) => ({ ...group, activities: [...(group.activities.length ? group.activities : fallback), ...(tools ?? [])] })), llmRequests: llmResponses.length, requests: llmResponses })), historyTruncated: history.length > 50 }
  } finally { await handle.close() }
}

function readOpenCodePart(db, sessionId, itemId, commandOnly) {
  let row = db.prepare('SELECT data FROM session_part WHERE session_id = ? AND call_id = ? LIMIT 1').get(sessionId, itemId)
  if (!row) {
    try { row = db.prepare("SELECT data FROM session_part WHERE session_id = ? AND json_extract(data, '$.id') = ? LIMIT 1").get(sessionId, itemId) } catch { row = null }
  }
  if (!row) return null
  const data = parseJson(row.data)
  if (!data) return null
  const state = data.state && typeof data.state === 'object' ? data.state : {}
  const command = typeof state.input?.command === 'string' ? state.input.command : null
  if (commandOnly) return { command: command ? command.slice(0, 32000) : null, truncated: command != null && command.length > 32000 }
  const text = Array.isArray(state.content) ? state.content.map((part) => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n') : ''
  const error = typeof state.error?.message === 'string' ? state.error.message : ''
  const output = text || error
  return { output: output ? output.slice(0, 32000) : null, truncated: output.length > 32000 }
}

async function openCodeMetrics(id, outputId = null, commandOnly = false) {
  if (typeof id !== 'string' || !OPENCODE_SESSION_ID.test(id)) return null
  const file = await findOpenCodeDb()
  if (!file) return null
  const { DatabaseSync } = await import('node:sqlite')
  let db
  try { db = new DatabaseSync(file, { readOnly: true }) } catch { return null }
  try {
    if (outputId !== null) return readOpenCodePart(db, id, outputId, commandOnly)
    const session = db.prepare('SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, time_created, time_updated FROM session_v2 WHERE id = ?').get(id)
    if (!session) return null
    const messages = db.prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq').all(id)
    if (!messages.length) return null
    const parts = new Map()
    for (const row of db.prepare('SELECT message_id, ordinal, type, call_id, data FROM session_part WHERE session_id = ? ORDER BY ordinal').all(id)) {
      const list = parts.get(row.message_id) ?? []
      list.push(row)
      parts.set(row.message_id, list)
    }
    const history = []
    const contextLimits = new Map()
    let currentTurn = null
    let firstStartedAt = null
    let lastActivityAt = null
    const contextLimit = async (providerId, modelId) => {
      const key = `${providerId ?? ''}/${modelId ?? ''}`
      if (!contextLimits.has(key)) contextLimits.set(key, await openCodeContextLimit(providerId, modelId))
      return contextLimits.get(key)
    }
    const ensureTurn = (message, timestamp) => {
      const data = parseJson(message.data) ?? {}
      currentTurn = { id: message.id, startedAt: Number.isFinite(timestamp) ? timestamp : null, request: oneLine(typeof data.text === 'string' ? data.text : ''), response: '', tools: [], activities: [], activityGroups: [], files: [], fileStats: {}, skills: [], llmResponses: [], contextWindow: null }
      history.push(currentTurn)
      if (firstStartedAt == null) firstStartedAt = currentTurn.startedAt
      return currentTurn
    }
    const addTool = (turn, part, data, batch) => {
      const state = data.state && typeof data.state === 'object' ? data.state : {}
      const name = oneLine(data.name) || 'Tool'
      const input = state.input && typeof state.input === 'object' ? state.input : {}
      const command = typeof input.command === 'string' ? input.command : null
      const exitCode = numberOrNull(state.metadata?.exit)
      let status = state.status === 'completed' ? 'success' : state.status === 'error' ? 'failed' : 'unknown'
      if (exitCode != null && exitCode !== 0) status = 'failed'
      if (state.error && typeof state.error === 'object' && status !== 'failed') status = 'failed'
      const duration = typeof data.time?.completed === 'number' && typeof data.time?.created === 'number' ? (data.time.completed - data.time.created) / 1000 : null
      const itemId = typeof data.id === 'string' ? data.id : typeof part.call_id === 'string' ? part.call_id : null
      const content = Array.isArray(state.content) ? state.content.map((entry) => typeof entry?.text === 'string' ? entry.text : '').filter(Boolean).join('\n') : ''
      const errorText = typeof state.error?.message === 'string' ? state.error.message : ''
      const hasOutput = content.length > 0 || errorText.length > 0
      const changes = Array.isArray(state.metadata?.files) ? state.metadata.files.filter((change) => change && typeof change.file === 'string') : []
      const directPath = (name === 'edit' || name === 'write') && typeof input.path === 'string' ? input.path : null
      const paths = []
      for (const change of changes) if (!paths.some((path) => pathKey(path) === pathKey(change.file))) paths.push(change.file)
      if (directPath && !paths.some((path) => pathKey(path) === pathKey(directPath))) paths.push(directPath)
      for (const change of changes) {
        const path = addTurnFile(turn, change.file)
        if (typeof change.patch === 'string' && status === 'success') {
          const stats = patchLineStats(change.patch)
          const previous = turn.fileStats[path] ?? { added: 0, removed: 0 }
          turn.fileStats[path] = { added: previous.added + stats.added, removed: previous.removed + stats.removed }
        }
      }
      if (directPath) addTurnFile(turn, directPath)
      const activities = paths.map((path) => {
        const patch = changes.find((change) => pathKey(change.file) === pathKey(path))?.patch
        return { kind: 'file', text: path, status, exitCode: null, duration: null, stats: typeof patch === 'string' ? patchLineStats(patch) : null, output: typeof patch === 'string' ? patch.slice(0, 32000) : null, outputTruncated: typeof patch === 'string' && patch.length > 32000, hasOutput: typeof patch === 'string' && patch.length > 0 }
      })
      if (command) {
        activities.push({ kind: 'command', text: command, status, exitCode, duration, itemId, hasOutput, stats: null })
        recordSkillReads(turn, command)
      }
      const kind = paths.length && command ? 'File change and command' : paths.length ? 'File change' : command ? 'Command' : name
      const summary = paths.length ? paths.map((path) => path.split(/[\\/]/).pop()).join(', ') : command ? oneLine(command) : ''
      turn.tools.push({ name, kind, summary, input: command ? oneLine(command) : oneLine(JSON.stringify(input)), inputKind: command ? 'Command' : 'Tool input', status, exitCode })
      if (!activities.length) activities.push({ kind: 'tool', name, text: toolTarget(name, input) || name, status, exitCode, duration, itemId, hasOutput, stats: null })
      turn.activities.push(...activities)
      batch.activities.push(...activities)
      if (!batch.names.includes(name)) batch.names.push(name)
      if (name === 'skill' && typeof input.id === 'string' && !turn.skills.includes(input.id)) turn.skills.push(input.id)
      if ((name === 'read' || name === 'edit' || name === 'write') && typeof input.path === 'string') {
        const skill = input.path.match(/[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i)?.[1]
        if (skill && !turn.skills.includes(skill)) turn.skills.push(skill)
      }
    }
    for (const message of messages) {
      const timestamp = numberOrNull(message.time_created)
      if (timestamp != null && (lastActivityAt == null || timestamp > lastActivityAt)) lastActivityAt = timestamp
      if (message.type === 'user') { ensureTurn(message, timestamp); continue }
      if (message.type !== 'assistant') {
        if (message.type === 'idle') {
          const completed = parseJson(message.data)?.time?.completed
          if (typeof completed === 'number' && (lastActivityAt == null || completed > lastActivityAt)) lastActivityAt = completed
        }
        continue
      }
      if (!currentTurn) continue
      const turn = currentTurn
      const data = parseJson(message.data)
      if (!data) continue
      const batch = { names: [], activities: [] }
      for (const part of parts.get(message.id) ?? []) {
        const partData = parseJson(part.data)
        if (!partData) continue
        if (part.type === 'text' && typeof partData.text === 'string') turn.response = oneLine(partData.text) || turn.response
        else if (part.type === 'tool') addTool(turn, part, partData, batch)
      }
      if (batch.names.length) turn.activityGroups.push({ name: batch.names.join(', '), activities: batch.activities, fallback: [] })
      const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens : null
      if (!tokens) continue
      const rawInput = numberOrNull(tokens.input)
      const cached = numberOrNull(tokens.cache?.read)
      const rawOutput = numberOrNull(tokens.output)
      const reasoning = numberOrNull(tokens.reasoning)
      const input = rawInput != null || cached != null ? (rawInput ?? 0) + (cached ?? 0) : null
      const output = rawOutput != null || reasoning != null ? (rawOutput ?? 0) + (reasoning ?? 0) : null
      const modelData = data.model && typeof data.model === 'object' ? data.model : null
      const model = modelData ? [modelData.providerID, modelData.id].filter(Boolean).join('/') || null : null
      if (modelData) {
        const limit = await contextLimit(typeof modelData.providerID === 'string' ? modelData.providerID : null, typeof modelData.id === 'string' ? modelData.id : null)
        if (limit != null) turn.contextWindow = limit
      }
      turn.llmResponses.push({ id: message.id, model, input, cached, output, total: input != null || output != null ? (input ?? 0) + (output ?? 0) : null })
      const completed = data.time?.completed
      if (typeof completed === 'number' && (lastActivityAt == null || completed > lastActivityAt)) lastActivityAt = completed
    }
    const toolCounts = new Map()
    const skills = new Set()
    const models = new Set()
    const files = new Map()
    let llmRequests = 0
    let failedCommands = 0
    let context = null
    let sumInput = 0
    let sumCached = 0
    let sumOutput = 0
    let sawUsage = false
    const failedActivities = []
    const addFile = (path) => {
      const key = pathKey(path)
      if (!files.has(key)) files.set(key, { path, added: 0, removed: 0, seen: false, incomplete: false })
      return files.get(key)
    }
    for (const turn of history) {
      for (const tool of turn.tools) toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + 1)
      for (const skill of turn.skills) skills.add(skill)
      llmRequests += turn.llmResponses.length
      for (const request of turn.llmResponses) {
        if (request.model) models.add(request.model)
        if (request.input != null) { sawUsage = true; sumInput += request.input }
        if (request.cached != null) sumCached += request.cached
        if (request.output != null) sumOutput += request.output
      }
      if (turn.llmResponses.length) {
        const last = turn.llmResponses[turn.llmResponses.length - 1]
        context = last.input != null && turn.contextWindow ? { input: last.input, capacity: turn.contextWindow } : null
      }
      for (const path of turn.files) addFile(path)
      for (const group of turn.activityGroups) {
        for (const activity of group.activities) {
          if (activity.kind === 'file') {
            const entry = addFile(activity.text)
            if (activity.status === 'success' && activity.stats) {
              entry.added += activity.stats.added
              entry.removed += activity.stats.removed
              entry.seen = true
            } else if (activity.status !== 'failed') entry.incomplete = true
          } else if (activity.kind === 'command' && activity.status === 'failed') {
            failedCommands++
            failedActivities.push({ kind: 'command', text: activity.text.slice(0, 1000), truncated: activity.text.length > 1000, status: 'failed', exitCode: activity.exitCode, duration: activity.duration, itemId: activity.itemId ?? null, hasOutput: activity.hasOutput ?? false })
          }
        }
      }
    }
    const sessionInput = numberOrNull(session.tokens_input)
    const sessionCached = numberOrNull(session.tokens_cache_read)
    const sessionOutput = numberOrNull(session.tokens_output)
    const sessionReasoning = numberOrNull(session.tokens_reasoning)
    const aggregateInput = (sessionInput ?? 0) > 0 || (sessionCached ?? 0) > 0 ? (sessionInput ?? 0) + (sessionCached ?? 0) : sumInput
    const aggregateCached = (sessionInput ?? 0) > 0 || (sessionCached ?? 0) > 0 ? sessionCached ?? 0 : sumCached
    const aggregateOutput = (sessionOutput ?? 0) > 0 || (sessionReasoning ?? 0) > 0 ? (sessionOutput ?? 0) + (sessionReasoning ?? 0) : sumOutput
    const tokenUsage = sawUsage || aggregateInput || aggregateOutput ? { totalTokens: aggregateInput + aggregateOutput, inputTokens: aggregateInput, cachedTokens: aggregateCached, outputTokens: aggregateOutput } : null
    const lastActivity = Math.max(lastActivityAt ?? 0, numberOrNull(session.time_updated) ?? 0)
    const durationMs = firstStartedAt != null && lastActivity >= firstStartedAt ? lastActivity - firstStartedAt : null
    const fileEntries = [...files.values()]
    return {
      turns: history.length,
      tokenUsage,
      sessionActivity: {
        tools: [...toolCounts].map(([name, count]) => ({ name, count })),
        skills: [...skills],
        failedCommands,
        failedActivities,
        models: [...models],
        llmRequests,
        files: fileEntries.map((entry) => entry.path),
        recordedEdits: Object.fromEntries(fileEntries.filter((entry) => entry.seen && !entry.incomplete).map((entry) => [entry.path, { added: entry.added, removed: entry.removed }])),
        durationMs,
      },
      context,
      history: history.slice(-50).reverse().map(({ llmResponses, ...turn }) => ({ ...turn, activityGroups: turn.activityGroups.map(({ fallback, ...group }) => ({ ...group, activities: group.activities.length ? group.activities : fallback })), llmRequests: llmResponses.length, requests: llmResponses })),
      historyTruncated: history.length > 50,
    }
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* Ignore close errors on read-only databases. */ }
  }
}

async function sessionMetrics(id, agent, itemId = null, commandOnly = false) {
  const opencode = agent === 'opencode2' || agent === 'opencode' || (typeof id === 'string' && OPENCODE_SESSION_ID.test(id))
  return opencode ? await openCodeMetrics(id, itemId, commandOnly) : await codexMetrics(id, itemId, commandOnly)
}

/** @type {import('orca/worker').Activate} */
export default function activate(orca) {
  orca.panels.handle('metrics.byOrcaSession', async (input) => {
    const session = remoteId(input?.session)
    const root = process.env.ORCA_USER_DATA_PATH || (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'orca') : process.platform === 'win32' ? join(process.env.APPDATA || '', 'orca') : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca'))
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(root, 'agent-session-domain.db'), { readOnly: true })
    try {
      const row = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(session)
      if (!row || typeof row.record_json !== 'string') return null
      const record = JSON.parse(row.record_json)
      const provider = record.provider
      if ((provider !== 'codex' && provider !== 'opencode2' && provider !== 'opencode') || !Array.isArray(record.providerHandleChain)) return null
      const handle = record.providerHandleChain.at(-1)?.handle
      const providerId = handle?.nativeId || handle?.threadId || handle?.sessionId
      if (input.itemId != null) {
        if (typeof input.itemId !== 'string' || input.itemId.length > 256) return null
        return await sessionMetrics(providerId, provider, input.itemId, input.commandOnly === true)
      }
      const metrics = await sessionMetrics(providerId, provider)
      let metadata = null
      if (typeof providerId === 'string' && orca.host?.has('agent.listSessions')) {
        try {
          const history = await orca.host.call('agent.listSessions', { limit: 200 })
          metadata = history.sessions.find((entry) => entry.agent === provider && entry.sessionId === providerId) ?? null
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
  orca.panels.handle('session.metrics', async (input) => {
    if (!input || typeof input !== 'object' || typeof input.sessionId !== 'string') return null
    return await sessionMetrics(input.sessionId, typeof input.agent === 'string' ? input.agent : null)
  })
  orca.panels.handle('codex.metrics', async (input) => {
    if (!input || typeof input !== 'object' || !('sessionId' in input)) return null
    return await sessionMetrics(input.sessionId, typeof input.agent === 'string' ? input.agent : null)
  })
  orca.panels.handle('command.output', async (input) => {
    if (!input || typeof input.sessionId !== 'string' || typeof input.itemId !== 'string' || input.itemId.length > 256) return null
    return await sessionMetrics(input.sessionId, typeof input.agent === 'string' ? input.agent : null, input.itemId)
  })
  orca.panels.handle('command.detail', async (input) => {
    if (!input || typeof input.sessionId !== 'string' || typeof input.itemId !== 'string' || input.itemId.length > 256) return null
    return await sessionMetrics(input.sessionId, typeof input.agent === 'string' ? input.agent : null, input.itemId, true)
  })
}
