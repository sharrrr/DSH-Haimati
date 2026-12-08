import { archiveAccess } from './identities.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'

import { rankPassages, subjectClues } from './passage-comparison.mjs'

const questionWords = new Intl.Segmenter('zh', {granularity: 'word'})
const STORE_VERSION = 1
const DEFAULT_INTERVAL = 30_000
const EVENT_DELAY = 250
const LOOKUP_PRESET = 'haimati-lookup-reader'
const MISSING_SOURCE = Symbol('missing source')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const utf8 = new TextDecoder('utf-8', { fatal: true })

async function ifMissing(action, fallback) {
  try {
    return await action()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return fallback
  }
}

async function writeSynced(path, mode, write) {
  const file = await open(path, mode)
  try {
    await write(file)
    await file.sync()
  } finally {
    await file.close()
  }
}

async function replace(path, content) {
  const temp = path + '.' + randomUUID() + '.next'
  try {
    await writeSynced(temp, 'wx', (file) => file.writeFile(content))
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

function validEvent(event, seq) {
  return event?.seq === seq && typeof event.type === 'string' && Number.isFinite(event.time)
}

function readPrefix(bytes) {
  const events = []
  let offset = 0
  for (let lf = bytes.indexOf(0x0a); lf !== -1; lf = bytes.indexOf(0x0a, offset)) {
    try {
      const event = JSON.parse(utf8.decode(bytes.subarray(offset, lf)))
      if (!validEvent(event, events.length)) throw new Error('invalid event or sequence')
      events.push(event)
    } catch (cause) {
      return { events, corrupt: new Error('Invalid complete archive record at byte ' + offset, { cause }) }
    }
    offset = lf + 1
  }
  return { events, completeBytes: offset, tail: bytes.subarray(offset) }
}

function isSpeech(eventType) {
  return eventType === 'user/message' || eventType === 'assistant/message'
}

function entryOf(event, state, includeEventData = false) {
  const message = deriveEventMessage(event) ?? event.data?.message
  const originalText = message?.content?.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? ''
  const source = message?.source ?? event.data?.source
  return {
    sessionId: state.header.id,
    seq: event.seq,
    role: message?.role ?? 'event',
    sourceKind: source?.kind ?? 'host-event',
    time: event.time,
    text: includeEventData && !originalText ? JSON.stringify(event.data ?? null) : originalText,
    sessionKind: state.sessionKind,
    parentSessionId: state.parentSessionId,
    inherited: event.seq < state.inheritedEventCount,
    eventType: event.type,
    messageId: message?.id ?? null,
    representation: includeEventData && !originalText ? 'event-json' : 'text',
    ...(includeEventData ? { eventData: event.data } : {}),
  }
}

function mdCell(input) {
  return String(input ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\r\n]+/g, ' ').replace(/[\\|\x60[\]*_!]/g, '\\$&')
}

function indexText(state, events) {
  const { header, sessionKind, parentSessionId, confirmedThrough, gap } = state
  const coverage = gap
    ? '缺口 ' + gap.fromSeq + '–' + gap.throughSeq + ' · ' + gap.reason
    : '当前未发现已知缺口'
  const lines = [
    '# 会话归档', '',
    '| 会话 | 类型 | 父会话 | 已确认末序号 | 当前覆盖状态 |',
    '| --- | --- | --- | --- | --- |',
    '| ' + [header.id, sessionKind, parentSessionId, confirmedThrough, coverage].map(mdCell).join(' | ') + ' |',
    '', '完整原事件见同目录的 events.jsonl。', '',
    '## 发言索引', '',
    '| 事件序号 | 角色 | 来源 | 正文摘要 |',
    '| --- | --- | --- | --- |',
  ]
  for (const event of events) {
    if (!isSpeech(event.type) || event.seq < state.inheritedEventCount) continue
    const entry = entryOf(event, state)
    if (!entry.text) continue
    const preview = [...entry.text].slice(0, 100).join('')
    lines.push('| ' + [entry.seq, entry.role, entry.sourceKind, preview].map(mdCell).join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}

function checkedInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(name + ' must be a non-negative safe integer')
  return value
}

function validateState(state) {
  if (state?.version !== STORE_VERSION || typeof state.header?.id !== 'string'
    || !['main', 'child'].includes(state.sessionKind) || !Number.isSafeInteger(state.inheritedEventCount)
    || state.inheritedEventCount < 0 || !Number.isSafeInteger(state.confirmedThrough) || state.confirmedThrough < -1
    || (state.pendingThrough !== null && (!Number.isSafeInteger(state.pendingThrough) || state.pendingThrough < 0))) {
    throw new Error('Invalid archive state')
  }
  return state
}

function position(state, confirmedThrough, requiredThrough, reason) {
  const unresolved = requiredThrough > confirmedThrough
  return {
    ...state,
    confirmedThrough,
    pendingThrough: unresolved ? requiredThrough : null,
    gap: unresolved && reason ? { fromSeq: confirmedThrough + 1, throughSeq: requiredThrough, reason } : null,
  }
}

function isLookupChild(header) {
  return header.origin === 'subagent' && header.agentPreset === LOOKUP_PRESET
    && typeof header.parentSession === 'string' && header.parentSession !== header.id
}

function selectedLookupPreset(events, inheritedEventCount) {
  const own = events.slice(inheritedEventCount)
  const descriptor = own.find((event) => event.type === 'subagent/descriptor')
  if (descriptor?.data?.provider !== 'spawn') return false
  const selections = own.filter((event) => event.type === 'agent-preset/selected')
  return selections.length === 1 && selections[0].seq < descriptor.seq
    && selections[0].data?.agentPreset === LOOKUP_PRESET
}

export function isOriginalSpeech(row) {
  return row.sessionKind !== 'child' && !row.inherited && row.representation !== 'event-json' && !row.recordKind
    && ((row.role === 'user' && row.sourceKind === 'user' && (!row.eventType || row.eventType === 'user/message'))
      || (row.role === 'assistant' && row.sourceKind === 'model' && (!row.eventType || row.eventType === 'assistant/message')))
}

export function createArchive(ctx, api, config = {}) {
  if (!isAbsolute(api.root)) throw new TypeError('Archive data root must be absolute')
  const root = join(api.root, 'archive')
  const interval = config.archiveIntervalMs ?? DEFAULT_INTERVAL
  if (!Number.isInteger(interval) || interval < 1 || interval > 2_147_483_647) {
    throw new TypeError('archiveIntervalMs must be a positive timer interval')
  }
  const queues = new Map()
  const scheduled = new Map()
  const tracked = new Set()
  const checkedRevisions = new Map()
  let loadedArchives = false
  let stopped = false
  let reconciliation

  function paths(id) {
    const dir = join(root, hash(id))
    return { dir, state: join(dir, 'state.json'), raw: join(dir, 'events.jsonl'), index: join(dir, 'index.md') }
  }

  function warn(error) {
    ctx.logger?.warn('archive: ' + String(error))
  }

  function serialize(id, operation) {
    const result = (queues.get(id) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    queues.set(id, settled)
    void settled.then(() => {
      if (queues.get(id) === settled) queues.delete(id)
    })
    return result
  }

  async function readState(path) {
    const content = await ifMissing(() => readFile(path, 'utf8'), undefined)
    return content === undefined ? undefined : validateState(JSON.parse(content))
  }

  async function ownStates() {
    const entries = await ifMissing(() => readdir(root, { withFileTypes: true }), [])
    const found = await Promise.all(entries.filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
      .map(async (entry) => {
        try {
          const state = await readState(join(root, entry.name, 'state.json'))
          if (state && hash(state.header.id) !== entry.name) throw new Error('Archive directory identity mismatch')
          return state
        } catch (error) {
          warn(error)
          return undefined
        }
      }))
    return found.filter(Boolean)
  }

  async function readLocal(id, identity) {
    const location = paths(id)
    const state = await readState(location.state)
    if (!state || !archiveAccess(identity, state)) return undefined
    if (state.header.id !== id) throw new Error('Archive session identity mismatch')
    const bytes = await ifMissing(() => readFile(location.raw), Buffer.alloc(0))
    return { state, ...readPrefix(bytes) }
  }

  function main(id, header) {
    if (header?.origin === 'subagent' || header?.parentSession || header?.delegationDepth > 0) return false
    if (api.sessionIds.has(id)) return true
    if (!header || header.origin !== undefined || header.parentSession != null
      || (header.delegationDepth ?? 0) !== 0 || header.agentPreset === LOOKUP_PRESET) return false
    return api.isMain(id) || (typeof config.mainPreset === 'string' && header.agentPreset === config.mainPreset)
  }

  async function scope(header) {
    const parentSessionId = header.parentSession ?? null
    if (main(header.id, header)) return { sessionKind: 'main', parentSessionId }
    if (!isLookupChild(header)) return undefined
    const liveParent = ctx.sessions?.get(parentSessionId)?.header
    const parent = liveParent ?? (await ctx.sessionPersistence.stat(parentSessionId))?.header
    if (main(parentSessionId, parent)) return { sessionKind: 'child', parentSessionId }
    return undefined
  }

  async function readSource(id, archived) {
    let handle
    try {
      handle = await ctx.sessionPersistence.open(id, 'read')
    } catch (error) {
      if (error?.name !== 'SessionPersistenceNotFoundError') throw error
      return { missing: true }
    }
    if (!handle) return { missing: true }
    try {
      const { header, inheritedEventCount } = handle
      if (header.id !== id) throw new Error('Host returned a different session')
      const ownership = await scope(header)
      if (!ownership) return { excluded: true }
      if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) {
        throw new Error('Invalid host inherited event count for ' + id)
      }
      const archivedState = archived?.state
      if (archivedState && (archivedState.header.createdAt !== header.createdAt
        || archivedState.header.version !== header.version
        || archivedState.inheritedEventCount !== inheritedEventCount
        || archivedState.sessionKind !== ownership.sessionKind
        || archivedState.parentSessionId !== ownership.parentSessionId)) {
        throw new Error('Host session identity or lineage changed for ' + id)
      }
      const last = archived?.events.at(-1)
      const first = last?.seq ?? 0
      const { events } = await handle.read(first)
      if (last && !isDeepStrictEqual(last, events[0])) {
        throw new Error('Host no longer agrees with the confirmed archive position for ' + id)
      }
      for (const [index, event] of events.entries()) {
        if (!validEvent(event, first + index)) throw new Error('Non-contiguous host event stream for ' + id)
      }
      const added = last ? events.slice(1) : events
      if (ownership.sessionKind === 'child'
        && !selectedLookupPreset((archived?.events ?? []).concat(added), inheritedEventCount)) {
        return { excluded: true }
      }
      return { header, inheritedEventCount, ...ownership, events: added }
    } finally {
      await handle.close()
    }
  }

  async function rebuildIndex(location, state, events) {
    const text = indexText(state, events)
    if (await ifMissing(() => readFile(location.index, 'utf8'), undefined) !== text) {
      await replace(location.index, text)
    }
  }

  async function append(location, events) {
    await writeSynced(location.raw, 'a', async (file) => {
      for (let index = 0; index < events.length; index += 128) {
        const batch = events.slice(index, index + 128).map((event) => JSON.stringify(event)).join('\n')
        await file.writeFile(batch + '\n')
      }
    })
  }

  async function runSync(id) {
    const location = paths(id)
    const archived = await readLocal(id)
    let state = archived?.state
    if (state) tracked.add(id)
    const durable = archived?.events ?? []
    const confirmed = durable.at(-1)?.seq ?? -1
    let required = Math.max(confirmed, state?.confirmedThrough ?? -1, state?.pendingThrough ?? -1)
    async function publish(next) {
      if (!isDeepStrictEqual(state, next)) {
        await replace(location.state, JSON.stringify(next) + '\n')
        state = next
        tracked.add(id)
      }
    }
    if (archived?.corrupt) {
      required = Math.max(required, confirmed + 1)
      await publish(position(state, confirmed, required, 'invalid-complete-record'))
      await rebuildIndex(location, state, durable)
      throw archived.corrupt
    }
    if (archived?.tail.length) {
      required = Math.max(required, confirmed + 1)
      const quarantine = join(location.dir, 'tail-' + hash(archived.tail) + '.bin')
      if (await ifMissing(() => readFile(quarantine), undefined) === undefined) {
        await replace(quarantine, archived.tail)
      }
      await publish(position(state, confirmed, required, 'torn-tail'))
      await writeSynced(location.raw, 'r+', (file) => file.truncate(archived.completeBytes))
    } else if (state && confirmed > state.confirmedThrough) {
      // The last process may have completed rows before publishing its checkpoint.
      await writeSynced(location.raw, 'r+', () => {})
    }

    let source
    try {
      source = await readSource(id, archived)
    } catch (error) {
      if (state) {
        await publish(position(state, confirmed, required, 'source-unreadable'))
        await rebuildIndex(location, state, durable)
      }
      throw error
    }
    if (source.missing || source.excluded) {
      if (state) {
        const reason = source.missing ? 'source-not-found' : 'source-out-of-scope'
        await publish(position(state, confirmed, required, reason))
        await rebuildIndex(location, state, durable)
      }
      return
    }

    const basis = state ?? {
      version: STORE_VERSION,
      header: source.header,
      inheritedEventCount: source.inheritedEventCount,
      sessionKind: source.sessionKind,
      parentSessionId: source.parentSessionId,
    }
    await mkdir(location.dir, { recursive: true })
    const end = source.events.at(-1)?.seq ?? confirmed
    if (source.events.length > 0) {
      required = Math.max(required, end)
      await publish(position(basis, confirmed, required, 'append-pending'))
      await append(location, source.events)
    }
    await publish(position(basis, end, required, 'source-short'))
    await rebuildIndex(location, state, durable.concat(source.events))
  }

  async function sync(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('A session ID is required')
    if (stopped) return
    return serialize(sessionId, () => runSync(sessionId))
  }

  function inspect(identity, id, project) {
    return serialize(id, async () => {
      const archived = await readLocal(id, identity)
      if (!archived) return []
      const { events, state } = archived
      return project(events, state, Math.min(state.confirmedThrough + 1, events.length))
    })
  }

  async function searchRows(identity, query, limit, allEvents, speechOnly) {
    if (typeof query !== 'string') throw new TypeError('Search query must be a string')
    checkedInteger(limit, 'limit')
    const needle = query.toLowerCase()
    if (!needle.trim() || !limit) return []
    const states = await ownStates()
    const results = await Promise.all(states.filter(state => archiveAccess(identity, state)).map(async ({ header }) => {
      try {
        return await inspect(identity, header.id, (events, state, end) => {
          const shared = archiveAccess(identity, state) === 'speech'
          const includeData = allEvents && !shared
          const matches = []
          for (let index = state.inheritedEventCount; index < end; index++) {
            const event = events[index]
            if (!includeData && !isSpeech(event.type)) continue
            const entry = entryOf(event, state, includeData)
            if ((shared || speechOnly) && !isOriginalSpeech(entry)) continue
            if (entry.text.toLowerCase().includes(needle)
              || (includeData && (event.type.toLowerCase().includes(needle)
                || (entry.representation === 'text'
                  && JSON.stringify(event.data ?? null).toLowerCase().includes(needle))))) {
              matches.push(entry)
            }
          }
          return matches
        })
      } catch (error) {
        warn(error)
        return []
      }
    }))
    return results.flat().sort((left, right) =>
      Number(isOriginalSpeech(right)) - Number(isOriginalSpeech(left))
      || right.time - left.time || left.sessionId.localeCompare(right.sessionId) || right.seq - left.seq).slice(0, limit)
  }

  async function comparePassages(identity, subjects, variants, exclude) {
    const sessions = await ownStates()
    const parts = await Promise.all(sessions.filter(state => archiveAccess(identity, state) && state.header.id !== exclude.childId).map(({header}) =>
      inspect(identity, header.id, (events, state, end) => {
        const turns = []
        let pair
        for (let i = state.inheritedEventCount; i < end; i++) {
          const event = events[i]
          if (!isSpeech(event.type)) continue
          const row = entryOf(event, state)
          if (!isOriginalSpeech(row)) continue
          if (row.role === 'user') {
            pair = undefined
            if (!row.text || (row.sessionId === exclude.parentId && row.messageId === exclude.questionId)) continue
            pair = {user: row}
            turns.push(pair)
          } else if (pair && !pair.reply && row.text.trim()) pair.reply = row
        }
        return turns
      })))
    const pairs = parts.flat()
    let leaders = rankPassages(pairs, subjects, variants)
    if (exclude.userQuestion && leaders.length < 2) {
      const terms = [...questionWords.segment(exclude.userQuestion)].filter(word => word.isWordLike && word.segment.length >= 2)
      const supplement = rankPassages(pairs, terms.map(word => word.segment), variants, 8, true)
      leaders = [...leaders, ...supplement.filter(hit => !leaders.some(item => item.user === hit.user))].slice(0, 8)
    }
    if (exclude.userQuestion && leaders.length === 1 && pairs.length > 1) {
      // Recover topic words that the model omitted from its search formulation.
      const first = leaders[0]
      const common = subjectClues(exclude.userQuestion, first.user.text.slice(0, 80), '')
        .filter(term => exclude.userQuestion.includes(term) && first.user.text.includes(term))
      if (common.length) {
        const peers = rankPassages(pairs, common, variants)
        leaders = [first, ...peers.filter(pair => pair.user !== first.user)].slice(0, 8)
      }
    }
    if (!exclude.directory) return leaders
    const listed = new Set(leaders.map(hit => hit.user))
    const directory = []
    let remaining = 3600
    // Let the reader inspect other utterances under the same subject even when its
    // guessed action shares no words with the original. No transcript is sent to the parent.
    for (const term of subjects.slice(0, 5)) {
      if (typeof term !== 'string' || term.trim().length < 2) continue
      const key = term.trim().toLowerCase()
      const matching = []
      for (const {user, reply} of pairs) {
        if (listed.has(user)) continue
        const at = user.text.toLowerCase().indexOf(key)
        if (at !== -1) matching.push({user, reply, at})
      }
      matching.sort((a,b) => a.user.text.length - b.user.text.length || b.user.time - a.user.time)
      for (const {user, reply, at} of matching) {
        if (remaining < 55 || directory.length >= 64) return {leaders, directory}
        const start = Math.max(0, at - 22)
        directory.push({user, reply, start})
        remaining -= Math.min(70, user.text.length - start)
        listed.add(user)
      }
    }
    return {leaders, directory}
  }

  async function read(identity, sessionId, seq, radius = 0) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('A session ID is required')
    checkedInteger(seq, 'seq')
    checkedInteger(radius, 'radius')
    return inspect(identity, sessionId, (events, state, end) => {
      if (seq >= end) return []
      const shared = archiveAccess(identity, state) === 'speech'
      return events.slice(Math.max(0, seq - radius), Math.min(end, seq + radius + 1))
        .map(event => entryOf(event, state, !shared))
        .filter(row => !shared || (isOriginalSpeech(row) && row.text.trim()))
    })
  }

  // Find the first substantive model speech before the next real user turn.
  async function followingReply(identity, sessionId, seq) {
    checkedInteger(seq, 'seq')
    return inspect(identity, sessionId, (events, state, end) => {
      if (seq < state.inheritedEventCount || seq >= end || events[seq].type !== 'user/message'
        || !isOriginalSpeech(entryOf(events[seq], state))) return []
      for (let i = seq + 1; i < end; i++) {
        if (!isSpeech(events[i].type)) continue
        const row = entryOf(events[i], state)
        if (!isOriginalSpeech(row)) continue
        if (row.role === 'user') break
        if (row.role === 'assistant' && row.text.trim()) return [row]
      }
      return []
    })
  }

  // Stay inside this session's own confirmed history, skipping injected user-role events.
  async function previousUserOfReply(identity, sessionId, seq) {
    checkedInteger(seq, 'seq')
    return inspect(identity, sessionId, (events, state, end) => {
      if (seq >= end || events[seq].type !== 'assistant/message' || !isOriginalSpeech(entryOf(events[seq], state))) return []
      for (let n = seq - 1; n >= state.inheritedEventCount; n--) {
        if (events[n].type !== 'user/message') continue
        const row = entryOf(events[n], state)
        if (isOriginalSpeech(row)) return [row]
      }
      return []
    })
  }

  async function backgroundSync(id, revision) {
    if (stopped || (revision !== undefined && checkedRevisions.get(id) === revision)) return
    try {
      await sync(id)
      if (revision !== undefined) checkedRevisions.set(id, revision)
    } catch (error) {
      checkedRevisions.delete(id)
      warn(error)
    }
  }

  function reconcile() {
    if (stopped || reconciliation) return
    reconciliation = (async () => {
      if (!loadedArchives) {
        for (const state of await ownStates()) {
          if (!api.identities || api.sessionIds.has(state.sessionKind === 'child' ? state.parentSessionId : state.header.id)) {
            tracked.add(state.header.id)
          }
        }
        loadedArchives = true
      }
      const snapshots = await ctx.sessionPersistence.list()
      const mains = new Set(api.sessionIds)
      for (const { header } of snapshots) {
        if (main(header.id, header)) mains.add(header.id)
        else if (header.origin === 'subagent') mains.delete(header.id)
      }
      const archiveCandidates = new Map([...tracked].map((id) => [id, MISSING_SOURCE]))
      for (const { header, revision } of snapshots) {
        if (tracked.has(header.id) || mains.has(header.id)
          || (isLookupChild(header) && mains.has(header.parentSession))) {
          archiveCandidates.set(header.id, revision)
        }
      }
      for (const [id, revision] of archiveCandidates) {
        if (stopped) break
        await backgroundSync(id, revision)
      }
      for (const id of checkedRevisions.keys()) {
        if (!archiveCandidates.has(id)) checkedRevisions.delete(id)
      }
    })().catch(warn).finally(() => { reconciliation = undefined })
  }

  function onMainEvent(session) {
    try {
      if (stopped || !main(session.id, session.header) || scheduled.has(session.id)) return
      const timer = setTimeout(() => {
        scheduled.delete(session.id)
        void ctx.sessionPersistence.stat(session.id)
          .then((snapshot) => backgroundSync(session.id, snapshot ? snapshot.revision : MISSING_SOURCE)).catch(warn)
      }, EVENT_DELAY)
      timer.unref()
      scheduled.set(session.id, timer)
    } catch (error) {
      warn(error)
    }
  }

  ctx.effect(function* () {
    const timer = setInterval(reconcile, interval).unref()
    yield async () => {
      stopped = true
      clearInterval(timer)
      for (const job of scheduled.values()) clearTimeout(job)
      scheduled.clear()
      await reconciliation
      await Promise.all(queues.values())
    }
    yield ctx.on('session/created', onMainEvent)
    yield ctx.on('session/event', onMainEvent)
    reconcile()
  }, 'haimati archive reconciliation')

  function forIdentity(identity) {
    if (api.identities && (!identity || api.identities.get(identity.id) !== identity)) throw new Error('Unknown archive identity')
    return {
      // The lookup parent can reject an out-of-scope locator before dispatching a reader.
      async canReadSession(id) {
        if (!identity || identity.owned.has(id)) return true
        const state = await readState(paths(id).state)
        return Boolean(state && state.header.id === id && archiveAccess(identity, state))
      },
      search: (query, limit = 20, options) => searchRows(identity, query, limit, options?.allEvents === true, false),
      searchSpeech: (query, limit = 20) => searchRows(identity, query, limit, false, true),
      comparePassages: comparePassages.bind(null, identity),
      read: read.bind(null, identity),
      followingReply: followingReply.bind(null, identity),
      previousUserOfReply: previousUserOfReply.bind(null, identity),
    }
  }
  return api.identities ? { forIdentity, sync } : { ...forIdentity(), sync }
}
