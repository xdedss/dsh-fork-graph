/**
 * dsh-fork-graph — Host half.
 *
 * A fork copies an exact prefix of its source session log, so two sessions that
 * descend from one point share a prefix. The browser never sees event bodies,
 * hence the lineage is computed here and published as JSON that the Client half
 * only draws.
 *
 * Two layouts are published per family: `all` (every session) and `active`
 * (archived sessions removed). The panel switches between them.
 *
 * Memory shape: a log is decoded **one zstd frame at a time** and reduced to
 * fixed-width arrays — event type id, time, seq and a 64-bit fingerprint — so
 * neither the payloads nor the decoded text are ever retained. Subagent and
 * Side Chat logs are rejected from their headers. Appends are parsed from the last consumed byte
 * instead of re-reading the whole file.
 */
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { logFrames } from './session-log.js'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const SESSIONS = join(HOME, 'sessions')

const ROUTE_REGISTRATION_MS = 250

const ROUTE = '/plugins/dsh-fork-graph/lineage.json'
const ROUTE_SUMMARY = '/plugins/dsh-fork-graph/lineage-summary.json'
const ROUTE_REBUILD = '/plugins/dsh-fork-graph/lineage-rebuild.json'

/** Events that carry conversation content; everything else is bookkeeping. */
const COUNTED_EVENTS = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/call',
  'tool/result',
  'compaction/summary',
])
const SEED_EVENT = 'session/end-seed'
const HEADER_EVENT = 'session'
const excludedOrigin = (origin) => origin === 'subagent' || origin === 'side'

// ---------------------------------------------------------------- identity

/** Session ids the host archived, without the `session-` prefix. */
async function archivedIds() {
  try {
    const state = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
    const ids = state?.global?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids.map((id) => String(id).replace(/^session-/, '')) : [])
  } catch {
    return new Set()
  }
}

/**
 * 64-bit fingerprint of one event, hashed from its own line in the log. A fork
 * copies lines verbatim, so equal text means equal fingerprint; keeping two
 * 32-bit words instead of a string keeps an event at 8 bytes in memory.
 */
function fingerprintInto(text, out, index) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ code, 0x85ebca6b)
  }
  out.fpLow[index] = h1 >>> 0
  out.fpHigh[index] = h2 >>> 0
}

/**
 * Sessions that share any prefix necessarily share their first event, so this
 * key is an exact pre-filter for every pairwise prefix comparison: pairs from
 * different buckets can never match.
 */
function bucketKey(session) {
  return session.count === 0 ? '' : session.fpLow[0] + ':' + session.fpHigh[0]
}

function commonPrefix(a, b) {
  const limit = Math.min(a.count, b.count)
  let length = 0
  while (length < limit && a.fpLow[length] === b.fpLow[length] && a.fpHigh[length] === b.fpHigh[length]) length += 1
  return length
}

/** Let the event loop breathe between expensive chunks. */
const breathe = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------- session records

/**
 * A session is a compact record: type names, then five parallel arrays. Nothing
 * here holds an event payload, and the arrays grow geometrically so an append
 * costs an amortized copy only.
 */
function createRecord() {
  return {
    names: [],
    nameIds: new Map(),
    types: new Uint16Array(0),
    times: new Float64Array(0),
    seqs: new Int32Array(0),
    fpLow: new Uint32Array(0),
    fpHigh: new Uint32Array(0),
    capacity: 0,
    count: 0,
  }
}

function ensureCapacity(record, extra) {
  if (record.count + extra <= record.capacity) return
  let capacity = Math.max(64, record.capacity)
  while (capacity < record.count + extra) capacity *= 2
  const grow = (current, Ctor) => {
    const next = new Ctor(capacity)
    next.set(current.subarray(0, record.count))
    return next
  }
  record.types = grow(record.types, Uint16Array)
  record.times = grow(record.times, Float64Array)
  record.seqs = grow(record.seqs, Int32Array)
  record.fpLow = grow(record.fpLow, Uint32Array)
  record.fpHigh = grow(record.fpHigh, Uint32Array)
  record.capacity = capacity
}

function typeIdOf(record, name) {
  let id = record.nameIds.get(name)
  if (id === undefined) {
    id = record.names.length
    record.names.push(name)
    record.nameIds.set(name, id)
  }
  return id
}

/** Append one event without keeping its payload. */
function pushEvent(record, name, time, seq, line) {
  ensureCapacity(record, 1)
  const index = record.count
  record.types[index] = typeIdOf(record, name)
  record.times[index] = time
  record.seqs[index] = seq
  fingerprintInto(line, record, index)
  record.count = index + 1
}

const nameAt = (record, index) => record.names[record.types[index]]
const countedAt = (record, index) => COUNTED_EVENTS.has(record.names[record.types[index]])

// ---------------------------------------------------------------- reading logs

/** Directory walks are syscall-heavy on Windows, so a periodic refresh reuses the list. */
const FILE_LIST_TTL_MS = 3000


async function sessionFiles(state, fresh) {
  if (!fresh && state.fileList !== undefined && Date.now() - state.fileList.at < FILE_LIST_TTL_MS) return { files: state.fileList.files, complete: false }
  const files = []
  let complete = true
  let workspaces
  try {
    workspaces = await readdir(SESSIONS, { withFileTypes: true })
  } catch {
    return { files: state.fileList?.files ?? [], complete: false }
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let sessions
    try {
      sessions = await readdir(join(SESSIONS, workspace.name), { withFileTypes: true })
    } catch {
      complete = false
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const dir = join(SESSIONS, workspace.name, session.name)
      let names
      try {
        names = await readdir(dir)
      } catch {
        complete = false
        continue
      }
      const file = names.find((name) => name.endsWith('.jsonl.zstd'))
      if (file !== undefined) files.push(join(dir, file))
    }
  }
  if (complete) state.fileList = { at: Date.now(), files }
  return { files: complete ? files : [...new Set([...(state.fileList?.files ?? []), ...files])], complete }
}

async function safeStat(file) {
  try {
    return await stat(file)
  } catch {
    return undefined
  }
}

const identityOf = (stamp) => `${stamp.dev}:${stamp.ino}:${stamp.birthtimeMs}`
const matchesStamp = (record, stamp) => record.size === stamp.size && record.mtimeMs === stamp.mtimeMs
  && (record.identity === undefined || record.identity === identityOf(stamp))

/** Check both ends of the consumed prefix before trusting an append checkpoint. */
async function checkpoint(file, end) {
  const size = Math.min(256, end)
  const sample = Buffer.alloc(size * 2)
  for (const [offset, position] of [[0, 0], [size, end - size]]) {
    const { bytesRead } = await file.read(sample, offset, size, position)
    if (bytesRead !== size) return undefined
  }
  return createHash('sha256').update(sample).digest('hex')
}

const TYPE_PREFIX = '{"type":"'
const SEQ_MARK = ',"seq":'
const TIME_MARK = ',"time":'

/**
 * Read `type`, `seq` and `time` from the first bytes of a record.
 *
 * Every event is written as `{"type":"…","seq":N,"time":N,…}`, and the payload
 * after that prefix is the bulk of the file (a 5 KB line on average). Parsing it
 * only to throw it away was most of the cold build's time and garbage; the three
 * fields the graph needs are in the first ~64 bytes. Anything unexpected falls
 * back to `JSON.parse`, so the result is unchanged.
 */
function quickEvent(line) {
  if (line.startsWith(TYPE_PREFIX) === false) return undefined
  let cursor = TYPE_PREFIX.length
  const quote = line.indexOf('"', cursor)
  if (quote === -1 || quote - cursor > 64) return undefined
  const type = line.substring(cursor, quote)
  if (type.indexOf('\\') !== -1) return undefined
  if (line.startsWith(SEQ_MARK, quote + 1) === false) return undefined
  cursor = quote + 1 + SEQ_MARK.length
  let value = 0
  let digits = 0
  while (cursor < line.length) {
    const code = line.charCodeAt(cursor)
    if (code < 48 || code > 57) break
    value = value * 10 + (code - 48)
    cursor += 1
    digits += 1
  }
  if (digits === 0) return undefined
  const seq = value
  if (line.startsWith(TIME_MARK, cursor) === false) return undefined
  cursor += TIME_MARK.length
  value = 0
  digits = 0
  while (cursor < line.length) {
    const code = line.charCodeAt(cursor)
    if (code < 48 || code > 57) break
    value = value * 10 + (code - 48)
    cursor += 1
    digits += 1
  }
  if (digits === 0) return undefined
  return { type, seq, time: value }
}
/** Fold complete JSONL records and leave a torn compressed tail for the next read. */
async function ingest(file, from, size, onHeader, onEvent, signal) {
  let consumed = from
  let pending = ''
  let endsOnLine = true
  let stopped = false

  const handleLine = (line, complete = true) => {
    if (line.length === 0) return
    const quick = complete ? quickEvent(line) : undefined
    if (quick !== undefined && quick.type !== HEADER_EVENT && quick.type !== 'session/title') {
      stopped = onEvent(quick, line) === 'stop'
      return
    }
    if (line.trim() === '') return
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    if (parsed.type === HEADER_EVENT) {
      if (onHeader(parsed) === 'stop') stopped = true
      return
    }
    if (typeof parsed.time === 'number') stopped = onEvent(parsed, line) === 'stop'
  }

  const handleText = (text) => {
    const chunk = pending.length === 0 ? text : pending + text
    const lines = chunk.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      handleLine(line)
      if (stopped) return true
    }
    return false
  }

  let sliceStarted = performance.now()
  for await (const { text, end, lineBoundary } of logFrames(file, from, size, signal)) {
    if (lineBoundary !== undefined) endsOnLine = lineBoundary
    consumed = end
    if (handleText(text)) break
    if (performance.now() - sliceStarted > 40) {
      await breathe()
      signal.throwIfAborted()
      sliceStarted = performance.now()
    }
  }

  if (!stopped && pending.length > 0) handleLine(pending, false)
  // A legacy frame may finish mid-line. Keep its complete records and reread on
  // growth, since a compressed-frame offset cannot resume within that line.
  return { consumed, resumable: endsOnLine && pending.length === 0 }
}

async function readSession(file, known, signal) {
  signal.throwIfAborted()
  const handle = await open(file, 'r')
  try {
    const stamp = await handle.stat()
    const identity = identityOf(stamp)
    const resumed = known?.checkpoint !== undefined && known.identity === identity
      && known.size < stamp.size && known.bytesConsumed > 0 && known.bytesConsumed <= known.size
      && known.checkpoint === await checkpoint(handle, known.bytesConsumed)
    const record = resumed ? { ...known, names: [...known.names], nameIds: new Map(known.nameIds) } : createRecord()
    const header = (parsed) => {
      // Only the initial session header governs classification and identity.
      if (record.id !== undefined) return
      record.id = String(parsed.id ?? '')
      record.cwd = parsed.cwd ?? ''
      record.createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : undefined
      record.origin = parsed.origin ?? null
      if (excludedOrigin(record.origin)) return 'stop'
    }

    const append = (event, line) => {
      pushEvent(record, String(event.type), event.time, typeof event.seq === 'number' ? event.seq : 0, line)
      if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title !== '') {
        record.title = event.data.title
      }
    }
    const { consumed, resumable } = await ingest(handle, resumed ? known.bytesConsumed : 0, stamp.size, header, append, signal)
    const metadata = { mtimeMs: stamp.mtimeMs, size: stamp.size, identity }
    if (excludedOrigin(record.origin) || record.id === undefined || record.count === 0) return { ...metadata, rejected: true }
    const archivedKey = record.id.replace(/^session-/, '')
    return Object.assign(record, metadata, {
      archivedKey,
      short: archivedKey.slice(0, 8),
      createdAt: record.createdAt ?? record.times[0],
      title: record.title ?? '(untitled)',
      bytesConsumed: consumed,
      checkpoint: resumable && consumed > 0 ? await checkpoint(handle, consumed) : undefined,
      resumed,
    })
  } finally {
    await handle.close()
  }
}

// ---------------------------------------------------------------- cache

/** Bump when the record shape or the fingerprint changes. */
const CACHE_VERSION = 2
/**
 * One cache per host: desktop and `dsh web` may run at the same time, and two
 * hosts rewriting one file would occasionally read a half-written cache. The
 * profile name is used when the host exports it; the desktop app launches its
 * host directly, so fall back to the kind of host instead.
 */
const HOST_TAG = (process.env.DSH_PROFILE
  || (process.versions.electron === undefined ? 'cli' : 'desktop')).replace(/[^a-z0-9._-]/gi, '')
/** A directory holding one binary file per session: no base64, no giant JSON parse. */
const CACHE_ROOT = process.env.DSH_FORK_GRAPH_CACHE
  ?? join(HOME, 'storages', 'fork-graph-cache-' + HOST_TAG + '.json')
// the version is part of the directory name, so an upgrade never reuses stale entries
const CACHE_DIR = CACHE_ROOT.replace(/\.json$/i, '') + '-v' + CACHE_VERSION + '.d'
/** Rewriting the cache on every refresh would cost more than it saves. */
const CACHE_WRITE_INTERVAL_MS = 5 * 60 * 1000


const cachePathFor = (file) => join(CACHE_DIR, createHash('sha1').update(file).digest('hex').slice(0, 16) + '.bin')

/** Pad to an 8-byte boundary so every array view below it stays aligned. */
const align8 = (length) => (length + 7) & ~7

/** Serialize one session: a JSON header line, then the raw arrays (no base64). */
function encodeCache(entry) {
  const header = Buffer.from(JSON.stringify({
    version: CACHE_VERSION,
    file: entry.file,
    rejected: entry.rejected === true,
    mtimeMs: entry.mtimeMs,
    size: entry.size,
    bytesConsumed: entry.bytesConsumed,
    identity: entry.identity,
    checkpoint: entry.checkpoint,
    id: entry.id,
    origin: entry.origin,
    short: entry.short,
    cwd: entry.cwd,
    createdAt: entry.createdAt,
    title: entry.title,
    names: entry.names,
    count: entry.rejected === true ? 0 : entry.count,
  }) + '\n', 'utf8')
  if (entry.rejected === true) return header
  const padding = Buffer.alloc(align8(header.length) - header.length, 0x20)
  const parts = [header, padding]
  for (const array of [entry.types, entry.times, entry.seqs, entry.fpLow, entry.fpHigh]) {
    parts.push(Buffer.from(array.buffer, array.byteOffset, entry.count * array.BYTES_PER_ELEMENT))
  }
  return Buffer.concat(parts)
}

/** A view over the buffer when it is aligned, else a copy. */
function viewOrCopy(buffer, offset, Ctor, count) {
  const absolute = buffer.byteOffset + offset
  const bytes = count * Ctor.BYTES_PER_ELEMENT
  if (absolute % Ctor.BYTES_PER_ELEMENT === 0) return new Ctor(buffer.buffer, absolute, count)
  const copy = new Uint8Array(bytes)
  copy.set(new Uint8Array(buffer.buffer, absolute, bytes))
  return new Ctor(copy.buffer, 0, count)
}

/** Decode one cache file, or nothing when it does not describe this log. */
function decodeCache(buffer, file, stamp) {
  const newline = buffer.indexOf(0x0a)
  if (newline === -1) return undefined
  let header
  try {
    header = JSON.parse(buffer.subarray(0, newline).toString('utf8'))
  } catch {
    return undefined
  }
  if (header?.version !== CACHE_VERSION || header.file !== file) return undefined
  // the entry may describe a prefix of a log that has grown since it was written
  if (!Number.isSafeInteger(header.size) || header.size < 0 || header.size > stamp.size) return undefined
  if (header.identity !== undefined && header.identity !== identityOf(stamp)) return undefined
  if (header.bytesConsumed !== undefined && (!Number.isSafeInteger(header.bytesConsumed) || header.bytesConsumed < 0 || header.bytesConsumed > header.size)) return undefined
  if (header.size === stamp.size && header.mtimeMs !== stamp.mtimeMs) return undefined
  if (header.rejected === true) return { rejected: true, mtimeMs: header.mtimeMs, size: header.size, identity: header.identity }

  const count = Number(header.count)
  let offset = align8(newline + 1)
  if (!Number.isSafeInteger(count) || count <= 0 || count > (buffer.length - offset) / 22) return undefined
  const record = createRecord()
  record.mtimeMs = header.mtimeMs
  record.size = header.size
  record.bytesConsumed = header.bytesConsumed ?? header.size
  record.identity = header.identity
  record.checkpoint = header.checkpoint
  record.id = header.id
  record.origin = header.origin
  record.archivedKey = String(header.id ?? '').replace(/^session-/, '')
  record.short = header.short ?? record.archivedKey.slice(0, 8)
  record.cwd = header.cwd
  record.createdAt = header.createdAt
  record.title = header.title
  record.names = Array.isArray(header.names) ? header.names : []
  record.nameIds = new Map(record.names.map((name, index) => [name, index]))
  record.capacity = count
  record.count = count
  record.types = viewOrCopy(buffer, offset, Uint16Array, count)
  offset += count * 2
  record.times = viewOrCopy(buffer, offset, Float64Array, count)
  offset += count * 8
  record.seqs = viewOrCopy(buffer, offset, Int32Array, count)
  offset += count * 4
  record.fpLow = viewOrCopy(buffer, offset, Uint32Array, count)
  offset += count * 4
  record.fpHigh = viewOrCopy(buffer, offset, Uint32Array, count)
  offset += count * 4
  if (buffer.length < offset) return undefined
  return record
}

async function readCache(file, stamp, signal) {
  try {
    const record = decodeCache(await readFile(cachePathFor(file), { signal }), file, stamp)
    if (record === undefined || record.rejected) return record

    // Older entries omitted origin. Validate their headers before reusing event arrays.
    if (record.origin === undefined) {
      const handle = await open(file, 'r')
      try {
        const current = await handle.stat()
        if (identityOf(current) !== identityOf(stamp) || current.size !== stamp.size || current.mtimeMs !== stamp.mtimeMs) return undefined
        let header
        await ingest(handle, 0, current.size, (parsed) => { header = parsed; return 'stop' }, () => 'stop', signal)
        if (header === undefined || String(header.id ?? '') !== record.id) return undefined
        record.origin = header.origin ?? null
        record.cacheMigrated = true
      } finally {
        await handle.close()
      }
    }

    if (excludedOrigin(record.origin)) {
      return { size: stamp.size, mtimeMs: stamp.mtimeMs, identity: identityOf(stamp), rejected: true, cacheMigrated: true }
    }
    return record
  } catch {
    return undefined
  }
}

async function writeAtomically(path, contents, signal) {
  const temporary = path + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, contents, { signal })
    signal.throwIfAborted()
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

async function writeCache(state) {
  const { dirtyFiles, memoryCache, signal } = state
  try {
    await mkdir(CACHE_DIR, { recursive: true })
    for (const file of dirtyFiles) {
      signal.throwIfAborted()
      const entry = memoryCache.get(file)
      if (entry !== undefined) await writeAtomically(cachePathFor(file), encodeCache({ ...entry, file }), signal)
      dirtyFiles.delete(file)
    }
    state.warnedWriteFailure = false
  } catch (error) {
    if (!signal.aborted && !state.warnedWriteFailure) {
      state.warnedWriteFailure = true
      console.warn('[dsh-fork-graph] cache write failed:', error?.message ?? error)
    }
  }
}

async function pruneCache(files, signal) {
  const live = new Set(files.map(cachePathFor))
  const entries = await readdir(CACHE_DIR).catch(() => [])
  for (const name of entries) {
    signal.throwIfAborted()
    if (!/^[0-9a-f]{16}\.bin$/.test(name)) continue
    const path = join(CACHE_DIR, name)
    if (!live.has(path)) await unlink(path).catch(() => {})
  }
}

// ---------------------------------------------------------------- loading

async function loadSessions(state, fresh) {
  const { memoryCache, dirtyFiles, signal } = state
  const previous = state.fileList?.files
  const archived = await archivedIds()
  const scanStarted = performance.now()
  const { files, complete } = await sessionFiles(state, fresh)
  const scanMs = performance.now() - scanStarted
  signal.throwIfAborted()
  if (complete) {
    const live = new Set(files)
    for (const file of memoryCache.keys()) {
      if (live.has(file)) continue
      memoryCache.delete(file)
      dirtyFiles.delete(file)
    }
    if (previous === undefined || previous.some((file) => !live.has(file))) await pruneCache(files, signal)
  }

  const sessions = []
  const stats = { warm: 0, cold: 0, parsed: 0, skipped: 0, appended: 0, scanMs, statMs: 0, cacheMs: 0, readMs: 0, cacheWriteMs: 0, cacheWrites: 0 }
  for (const file of files) {
    signal.throwIfAborted()
    const warm = memoryCache.get(file)
    const statStarted = performance.now()
    const stamp = await safeStat(file)
    stats.statMs += performance.now() - statStarted
    if (stamp === undefined) {
      if (!complete && warm !== undefined && !warm.rejected) sessions.push(warm)
      continue
    }
    let known = warm
    if (known === undefined) {
      const started = performance.now()
      known = await readCache(file, stamp, signal)
      stats.cacheMs += performance.now() - started
    }
    signal.throwIfAborted()
    if (known !== undefined && matchesStamp(known, stamp)) {
      if (warm === undefined) {
        memoryCache.set(file, known)
        if (known.cacheMigrated) dirtyFiles.add(file)
      }
      if (!known.rejected) {
        stats[warm === undefined ? 'cold' : 'warm'] += 1
        sessions.push(known)
      }
      continue
    }

    const readStarted = performance.now()
    let record
    try {
      record = await readSession(file, known, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      if (warm !== undefined && !warm.rejected) sessions.push(warm)
      continue
    } finally {
      stats.readMs += performance.now() - readStarted
    }
    signal.throwIfAborted()
    memoryCache.set(file, record)
    dirtyFiles.add(file)
    if (record.rejected) {
      stats.skipped += 1
    } else {
      stats[record.resumed ? 'appended' : 'parsed'] += 1
      sessions.push(record)
    }
  }

  if (dirtyFiles.size > 0 && Date.now() - state.lastCacheWrite > CACHE_WRITE_INTERVAL_MS) {
    const started = performance.now()
    const dirtyBefore = dirtyFiles.size
    await writeCache(state)
    stats.cacheWriteMs = performance.now() - started
    stats.cacheWrites = dirtyBefore - dirtyFiles.size
    state.lastCacheWrite = Date.now()
  }
  for (const session of sessions) session.archived = archived.has(session.archivedKey)
  return { sessions, stats }
}

// ---------------------------------------------------------------- lineage

function bucketSessions(sessions) {
  const buckets = new Map()
  for (const session of sessions) {
    const key = bucketKey(session)
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = []
      buckets.set(key, bucket)
    }
    bucket.push(session)
  }
  return buckets
}

/** Share expensive comparisons across both layouts, without holding an unbounded pair table. */
function cachePrefixes() {
  const pairs = new Map()
  let entries = 0
  return (a, b) => {
    const saved = pairs.get(a.fpLow)?.get(b.fpLow) ?? pairs.get(b.fpLow)?.get(a.fpLow)
    if (saved !== undefined) return saved
    const length = commonPrefix(a, b)
    if (length >= 256 && entries < 32768) {
      let matches = pairs.get(a.fpLow)
      if (matches === undefined) pairs.set(a.fpLow, matches = new Map())
      matches.set(b.fpLow, length)
      entries += 1
    }
    return length
  }
}

/** Find the copied source and its end-seed marker within this set of sessions. */
async function resolveLineage(sessions, prefixLength, signal) {
  const byAge = [...sessions].sort((a, b) => a.createdAt - b.createdAt)
  const buckets = bucketSessions(byAge)
  let comparisons = 0
  let sliceStarted = performance.now()
  for (const session of byAge) {
    let shared = 0
    let source
    for (const candidate of buckets.get(bucketKey(session))) {
      if (candidate.createdAt > session.createdAt) break
      if (candidate === session) continue
      if (++comparisons % 64 === 0 && performance.now() - sliceStarted > 40) {
        await breathe()
        signal.throwIfAborted()
        sliceStarted = performance.now()
      }
      const length = prefixLength(session, candidate)
      // a candidate that was itself forked deeper cannot be this session's source
      if (length === 0 || length < candidate.forkDepth) continue
      if (length > shared) {
        shared = length
        source = candidate
      }
    }
    let marker = -1
    for (let index = shared; index >= Math.max(0, shared - 24); index -= 1) {
      if (nameAt(session, index) === SEED_EVENT) {
        marker = index
        break
      }
    }
    session.forkDepth = marker
    session.source = marker === -1 ? undefined : source
    // the marker must sit inside the source's own log, or the point it implies
    // cannot be reached in that session (a stale artefact of a recomputed subset)
    if (session.source !== undefined && marker > session.source.count) {
      session.forkDepth = -1
      session.source = undefined
    }
  }
}

/** Content counters and the head timestamp; independent of lineage. */
function measureCounts(session) {
  if (session.countBefore?.length === session.count + 1) return
  const countBefore = new Int32Array(session.count + 1)
  let counted = 0
  let lastCountedTime

  for (let index = 0; index < session.count; index += 1) {
    if (countedAt(session, index)) {
      counted += 1
      lastCountedTime = session.times[index]
    }
    countBefore[index + 1] = counted
  }

  session.countBefore = countBefore
  session.countTotal = counted
  session.headTime = Math.max(session.createdAt, lastCountedTime ?? session.createdAt)
}

/** The time of the last content event before the fork point; needs forkDepth. */
function measureForkPoint(session) {
  session.prefixEndTime = undefined
  for (let index = session.forkDepth - 1; index >= 0; index -= 1) {
    if (countedAt(session, index)) {
      session.prefixEndTime = session.times[index]
      break
    }
  }
}

async function measureSessions(sessions) {
  let visited = 0
  for (const session of sessions) {
    // hundreds of sessions times their events add up
    if (visited++ % 16 === 0) await breathe()
    measureCounts(session)
    measureForkPoint(session)
  }
}

/** A matching first event is enough to share a family. Join each bucket in one pass. */
function groupFamilies(sessions) {
  const parent = new Map(sessions.map((session) => [session.id, session.id]))
  const find = (id) => {
    while (parent.get(id) !== id) {
      const next = parent.get(id)
      parent.set(id, parent.get(next))
      id = next
    }
    return id
  }
  for (const bucket of bucketSessions(sessions).values()) {
    if (bucket[0].count === 0) continue
    const representative = find(bucket[0].id)
    for (let index = 1; index < bucket.length; index += 1) {
      parent.set(find(bucket[index].id), representative)
    }
  }
  const grouped = new Map()
  for (const session of sessions) {
    const root = find(session.id)
    if (!grouped.has(root)) grouped.set(root, [])
    grouped.get(root).push(session)
  }
  return [...grouped.values()]
}

// ---------------------------------------------------------------- layout

/**
 * The seq of the `count`-th content event of a Session, i.e. the exact inclusive
 * boundary that reproduces its first `count` conversation events.
 */
function contentBoundarySeq(session, count) {
  if (count <= 0) return session.count > 0 ? session.seqs[0] : undefined
  let seen = 0
  for (let index = 0; index < session.count; index += 1) {
    if (!countedAt(session, index)) continue
    seen += 1
    if (seen === count) return session.seqs[index]
  }
  return undefined
}

/**
 * One point per conversation position. Two forks that land on the same amount
 * of content are the same split even when the bookkeeping events between them
 * differ, so the position is the key.
 */
function findForkPoints(members) {
  const points = new Map()
  for (const session of members) {
    if (session.forkDepth <= 0 || session.source === undefined) continue
    const prefix = session.countBefore[session.forkDepth]
    const key = String(prefix)
    let point = points.get(key)
    if (point === undefined) {
      point = { kind: 'fork', time: undefined, prefix, branches: [] }
      points.set(key, point)
    }
    if (session.prefixEndTime !== undefined) {
      point.time = point.time === undefined ? session.prefixEndTime : Math.min(point.time, session.prefixEndTime)
    }
    point.branches.push(session)
  }
  for (const point of points.values()) {
    point.owner = point.branches
      .map((branch) => branch.source)
      .reduce((best, candidate) => (candidate.forkDepth < best.forkDepth ? candidate : best))
    point.atSeq = contentBoundarySeq(point.owner, point.prefix)
  }
  return points
}

/**
 * Merge a head that stopped exactly on a fork point into that point, then order
 * every row newest-first. A point row owns both the split and the session that
 * ended there.
 */
function buildRows(points, members) {
  const heads = members.map((session) => ({ kind: 'head', time: session.headTime, session }))
  for (const point of points.values()) {
    const head = heads.find((entry) => entry.merged !== true
      && entry.session.countTotal === point.prefix
      && (point.branches.includes(entry.session)
        || point.branches.some((branch) => branch.source !== undefined && branch.source.id === entry.session.id)))
    if (head === undefined) continue
    head.merged = true
    point.kind = 'fork+head'
    point.head = head.session
  }

  const rows = [...points.values(), ...heads.filter((head) => head.merged !== true)]
  rows.sort((a, b) => (b.time - a.time) || (a.kind === 'head' ? -1 : 1))
  rows.forEach((row, index) => { row.index = index })

  const headRowOf = (session) => rows.find((row) => (row.kind === 'head' && row.session.id === session.id)
    || (row.kind === 'fork+head' && row.head.id === session.id))
  return { rows, headRowOf }
}

/**
 * Walk every session down from the virtual root, assigning a lane and emitting
 * the vertical segments. A fork point hands the lane to one child and starts a
 * new lane for every other branch.
 */
function assignLanes(points, members, rows, headRowOf, root) {
  const forksOf = new Map(members.map((session) => [session.id, []]))
  for (const point of points.values()) {
    if (!forksOf.has(point.owner.id)) forksOf.set(point.owner.id, [])
    forksOf.get(point.owner.id).push(point)
  }

  let laneCount = 0
  const segments = []
  const rowLane = new Map()
  const headLane = new Map()
  const laneBase = new Map()
  const newLane = (base) => {
    const lane = laneCount++
    laneBase.set(lane, base)
    return lane
  }

  const walk = (session, lane, fromIndex, elbow) => {
    const head = headRowOf(session)
    if (head === undefined) return
    const forks = (forksOf.get(session.id) ?? [])
      .filter((point) => point.index <= fromIndex)
      .sort((a, b) => b.index - a.index)

    let current = fromIndex
    let pending = elbow
    for (const point of forks) {
      segments.push({ lane, from: current, to: point.index, elbow: pending })
      pending = undefined
      rowLane.set(point.index, lane)

      const sourceContinues = head.index < point.index
      // the branch that keeps this lane: the largest one when the source stopped here
      const heir = sourceContinues
        ? undefined
        : [...point.branches].sort((a, b) => (b.countTotal - a.countTotal) || (a.createdAt - b.createdAt))[0]

      for (const branch of point.branches) {
        const branchHead = headRowOf(branch)
        // a branch merged into this point has no line of its own
        if (branchHead !== undefined && branchHead.kind === 'fork+head' && branchHead.index === point.index) continue
        if (branch === heir) walk(branch, lane, point.index, undefined)
        else walk(branch, newLane(point.prefix), point.index, { lane, row: point.index })
      }

      if (!sourceContinues) {
        headLane.set(session.id, lane)
        return
      }
      current = point.index
    }
    segments.push({ lane, from: current, to: head.index, elbow: pending })
    headLane.set(session.id, lane)
  }

  const inFamily = new Set(members.map((session) => session.id))
  let rootLane
  for (const session of members) {
    // only sessions that did not fork from a member start a trunk
    if (session.forkDepth > 0 && session.source !== undefined && inFamily.has(session.source.id)) continue
    const lane = newLane(0)
    const elbow = rootLane === undefined ? undefined : { lane: rootLane, row: root.index }
    if (rootLane === undefined) rootLane = lane
    walk(session, lane, root.index, elbow)
  }

  return { segments, rowLane, headLane, laneCount: Math.max(1, laneCount), laneBase }
}

/**
 * Per lane, walk the rows downwards: `delta` is the content added since the
 * previous node on the same lane, and the first one starts at the lane base.
 */
function assignDeltas({ points, rows, rowLane, headLane, laneBase }) {
  const chains = new Map()
  const push = (lane, entry) => {
    if (!chains.has(lane)) chains.set(lane, [])
    chains.get(lane).push(entry)
  }
  for (const point of points.values()) {
    const lane = rowLane.get(point.index)
    if (lane !== undefined) push(lane, { index: point.index, cumulative: point.prefix, row: point })
  }
  for (const row of rows) {
    if (row.kind !== 'head') continue
    const lane = headLane.get(row.session.id)
    if (lane !== undefined) push(lane, { index: row.index, cumulative: row.session.countTotal, row })
  }
  for (const [lane, chain] of chains) {
    chain.push({ index: rows.length, cumulative: laneBase.get(lane) ?? 0 })
    chain.sort((a, b) => b.index - a.index)
    let previous = 0
    for (const entry of chain) {
      if (entry.row !== undefined) entry.row.delta = entry.cumulative - previous
      previous = entry.cumulative
    }
  }
}

/** Serialize one row for the client; it draws without any further analysis. */
function serializeRow(row, lanes) {
  if (row.kind === 'root') return { kind: 'root', index: row.index, time: row.time }
  if (row.kind === 'fork') {
    return {
      kind: 'fork',
      index: row.index,
      lane: lanes.rowLane.get(row.index) ?? 0,
      prefix: row.prefix,
      delta: row.delta ?? 0,
      time: row.time,
      forkFrom: { sessionId: row.owner.id, atSeq: row.atSeq },
    }
  }
  const point = row.kind === 'fork+head'
  const session = point ? row.head : row.session
  return {
    kind: row.kind,
    index: row.index,
    lane: (point ? lanes.rowLane.get(row.index) : lanes.headLane.get(session.id)) ?? 0,
    sessionId: session.id,
    title: session.title,
    short: session.short,
    archived: session.archived === true,
    total: session.countTotal,
    delta: row.delta ?? 0,
    time: row.time,
    ...(point ? { prefix: row.prefix, forkFrom: { sessionId: row.head.id, atSeq: row.atSeq } } : {}),
  }
}

/** One family → a serializable layout, with a virtual `root` row underneath. */
function layOutFamily(members) {
  const points = findForkPoints(members)
  const { rows, headRowOf } = buildRows(points, members)

  const earliest = members.reduce((time, session) => Math.min(time, session.count > 0 ? session.times[0] : session.createdAt), Infinity)
  const root = { kind: 'root', time: earliest, index: rows.length }
  rows.push(root)

  const lanes = assignLanes(points, members, rows, headRowOf, root)
  assignDeltas({ points, rows, ...lanes })

  return {
    members: members.length,
    lanes: lanes.laneCount,
    rows: rows.map((row) => serializeRow(row, lanes)),
    segments: lanes.segments,
  }
}

/**
 * The same family without its archived sessions.
 *
 * Hiding a session removes a node from the tree, so the children of that node
 * must re-parent: lineage is recomputed inside the subset instead of reusing the
 * full-set answer, which pointed at sessions that are no longer drawn. Clones
 * keep the full-set lineage intact for the `all` variant.
 */
async function layOutVisible(members, prefixLength, signal) {
  const visible = members.filter((session) => !session.archived)
  if (visible.length === 0) return undefined
  const clones = visible.map((session) => ({ ...session }))
  await resolveLineage(clones, prefixLength, signal)
  for (const session of clones) measureForkPoint(session)
  return layOutFamily(clones)
}

// ---------------------------------------------------------------- payload

const DEBUG = process.env.DSH_FORK_GRAPH_DEBUG === '1'
const DIAGNOSTICS_DIR = process.env.DSH_FORK_GRAPH_DIAGNOSTICS_DIR ?? join(CACHE_DIR, 'diagnostics')
const STATS_FILE = join(DIAGNOSTICS_DIR, `build-stats-${process.pid}.json`)
const LINEAGE_FILE = join(DIAGNOSTICS_DIR, `lineage-${process.pid}.json`)
const PREVIOUS_DIAGNOSTIC_RUNS = 4

function retainedEventBytes(cache) {
  const buffers = new Set()
  for (const entry of cache.values()) {
    for (const array of [entry.types, entry.times, entry.seqs, entry.fpLow, entry.fpHigh, entry.countBefore]) {
      if (array !== undefined) buffers.add(array.buffer)
    }
  }
  let bytes = 0
  for (const buffer of buffers) bytes += buffer.byteLength
  return bytes
}

async function pruneDiagnostics(signal) {
  const previous = []
  for (const name of await readdir(DIAGNOSTICS_DIR)) {
    signal.throwIfAborted()
    const match = /^build-stats-(\d+)\.json$/.exec(name)
    if (match === null) continue
    const pid = Number(match[1])
    if (pid <= 0 || pid > 0x7fffffff || pid === process.pid) continue
    try { process.kill(pid, 0); continue } catch (error) { if (error.code !== 'ESRCH') continue }
    const path = join(DIAGNOSTICS_DIR, name)
    const stamp = await safeStat(path)
    if (stamp !== undefined) previous.push({ path, pid, time: stamp.mtimeMs })
  }
  previous.sort((a, b) => b.time - a.time)
  for (const { path, pid } of previous.slice(PREVIOUS_DIAGNOSTIC_RUNS)) {
    signal.throwIfAborted()
    await unlink(join(DIAGNOSTICS_DIR, `lineage-${pid}.json`)).catch(() => {})
    await unlink(path).catch(() => {})
  }
}

async function recordDiagnostics(state, stats) {
  const first = state.firstStats === undefined
  state.firstStats ??= stats
  const { signal, recentStats } = state
  recentStats.unshift(stats)
  if (recentStats.length > 10) recentStats.length = 10
  if (DEBUG) console.log('[dsh-fork-graph] build ' + Object.entries(stats).map(([key, value]) => key + '=' + value).join(' '))
  try {
    await mkdir(DIAGNOSTICS_DIR, { recursive: true })
    await writeAtomically(STATS_FILE, JSON.stringify({ first: state.firstStats, last: stats, recent: recentStats }, null, 2), signal)
    await writeAtomically(LINEAGE_FILE, state.latest, signal)
    if (first) await pruneDiagnostics(signal)
  } catch {
    // The diagnostic files are independent from the graph routes.
  }
}

/**
 * Structural invariants of a published layout. A failure means the drawing would
 * lie about the tree, so it travels in the payload instead of being drawn silently.
 */
function validate(label, layout, problems) {
  const visible = new Set(layout.rows.map((row) => row.sessionId).filter(Boolean))
  const incoming = new Set(layout.segments.map((segment) => segment.to))
  const branching = new Set(layout.segments.filter((segment) => segment.elbow !== undefined).map((segment) => segment.elbow.row))
  for (const row of layout.rows) {
    if (row.kind === 'root') continue
    if (!incoming.has(row.index)) problems.push(label + ': row ' + row.index + ' (' + row.kind + ') has no rail')
    if (row.kind === 'fork' && !branching.has(row.index)) problems.push(label + ': fork row ' + row.index + ' (prefix ' + row.prefix + ') has no branch')
    if (row.forkFrom !== undefined && !visible.has(row.forkFrom.sessionId)) problems.push(label + ': fork row ' + row.index + ' points outside the tree')
  }
}

/** Convert the serializable data into the payload the client draws. */
async function build(state, fresh, trigger) {
  const started = performance.now()
  const { sessions, stats: load } = await loadSessions(state, fresh)
  state.signal.throwIfAborted()
  const loaded = performance.now()

  const prefixLength = cachePrefixes()
  await resolveLineage(sessions, prefixLength, state.signal)
  const lineage = performance.now()
  await measureSessions(sessions)
  const measured = performance.now()
  const groups = groupFamilies(sessions)
  const grouped = performance.now()

  const families = []
  const problems = []
  for (const members of groups) {
    state.signal.throwIfAborted()
    // `all` keeps the full lineage; `active` recomputes it without archived sessions
    const all = layOutFamily(members)
    const active = await layOutVisible(members, prefixLength, state.signal)
    validate('all', all, problems)
    if (active !== undefined) validate('visible', active, problems)
    families.push({
      size: members.length,
      ids: members.map((session) => ({ id: session.id, archived: session.archived === true })),
      all,
      active,
    })
    // only large families are expensive enough to be worth yielding for
    if (members.length >= 2) await breathe()
  }
  families.sort((a, b) => b.size - a.size)

  const index = {}
  families.forEach((family, position) => {
    for (const entry of family.ids) index[entry.id] = { family: position, archived: entry.archived }
  })

  const laidOut = performance.now()
  const memory = process.memoryUsage()
  const eventArrayBytes = retainedEventBytes(state.memoryCache)
  const stats = {
    at: new Date().toISOString(),
    trigger: trigger ?? 'unknown',
    host: HOST_TAG,
    pid: process.pid,
    cache: basename(CACHE_DIR),
    sessions: sessions.length,
    families: families.length,
    drawn: families.length,
    problems: problems.length,
    warm: load.warm,
    cold: load.cold,
    parsed: load.parsed,
    appended: load.appended,
    skipped: load.skipped,
    scanMs: Math.round(load.scanMs),
    statMs: Math.round(load.statMs),
    readMs: Math.round(load.readMs),
    cacheMs: Math.round(load.cacheMs),
    cacheWriteMs: Math.round(load.cacheWriteMs),
    cacheWrites: load.cacheWrites,
    loadMs: Math.round(loaded - started),
    lineageMs: Math.round(lineage - loaded),
    measureMs: Math.round(measured - lineage),
    groupMs: Math.round(grouped - measured),
    layoutMs: Math.round(laidOut - grouped),
    totalMs: Math.round(laidOut - started),
    heapMB: Math.round(memory.heapUsed / 1048576),
    rssMB: Math.round(memory.rss / 1048576),
    externalBytes: memory.external,
    // Embedded runtimes can report zero even when typed arrays are allocated.
    arrayBufferBytes: memory.arrayBuffers === 0 && eventArrayBytes > 0 ? null : memory.arrayBuffers,
    cacheEntries: state.memoryCache.size,
    eventArrayBytes,
  }
  state.signal.throwIfAborted()
  return {
    stats,
    payload: {
      generatedAt: Date.now(),
      families: families.map((family) => ({ all: family.all, active: family.active })),
      index,
      ...(problems.length === 0 ? {} : { problems: problems.slice(0, 20) }),
    },
  }
}

// ---------------------------------------------------------------- serving

/** Family membership uses the first event. Counts only need that fingerprint and the session ID. */
async function readSummarySession(file, signal) {
  const handle = await open(file, 'r')
  try {
    const stamp = await handle.stat()
    const record = { size: stamp.size, mtimeMs: stamp.mtimeMs, identity: identityOf(stamp), count: 0, fpLow: [], fpHigh: [] }
    let excluded = false
    await ingest(handle, 0, stamp.size, (header) => {
      if (record.id !== undefined) return
      record.id = String(header.id ?? '')
      excluded = excludedOrigin(header.origin)
      if (excluded || record.count > 0) return 'stop'
    }, (_event, line) => {
      if (record.count === 0) fingerprintInto(line, record, record.count++)
      if (record.id !== undefined) return 'stop'
    }, signal)
    record.rejected = excluded || record.id === undefined || record.count === 0
    return record
  } finally {
    await handle.close()
  }
}

async function summaryRecord(state, file, complete) {
  const { signal } = state
  signal.throwIfAborted()
  const previous = state.summary.records.get(file)
  const stamp = await safeStat(file)
  if (stamp === undefined) return complete ? undefined : previous
  if (previous !== undefined && matchesStamp(previous, stamp)) return previous

  const full = state.memoryCache.get(file) ?? (previous === undefined ? await readCache(file, stamp, signal) : undefined)
  if (full !== undefined && matchesStamp(full, stamp)) {
    // Hold just the first fingerprint, so the summary never retains the full log arrays.
    const { id, size, mtimeMs, identity, rejected } = full
    return { id, size, mtimeMs, identity, rejected, count: rejected ? 0 : 1,
      fpLow: [full.fpLow?.[0]], fpHigh: [full.fpHigh?.[0]] }
  }
  try {
    return await readSummarySession(file, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (!['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
    return previous
  }
}

const SUMMARY_READ_BATCH = 8

async function buildSummary(state) {
  const { summary, signal } = state
  const { files, complete } = await sessionFiles(summary, true)
  const archived = await archivedIds()
  const records = []
  const live = new Map()
  for (let start = 0; start < files.length; start += SUMMARY_READ_BATCH) {
    const batch = files.slice(start, start + SUMMARY_READ_BATCH)
    const found = await Promise.all(batch.map((file) => summaryRecord(state, file, complete)))
    for (const [index, record] of found.entries()) {
      if (record === undefined) continue
      live.set(batch[index], record)
      if (!record.rejected) records.push(record)
    }
  }
  signal.throwIfAborted()
  summary.records = live

  const result = Object.create(null)
  for (const family of groupFamilies(records)) {
    const flags = family.map(({ id }) => archived.has(id.replace(/^session-/, '')))
    const activeMembers = flags.filter((flag) => !flag).length
    family.forEach(({ id }, index) => { result[id] = { archived: flags[index], members: family.length, activeMembers } })
  }
  return result
}

const jsonResponse = (body) => new Response(body || '{}', {
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

/** Rebuild once at a time; concurrent callers share the same promise. */
function requestBuild(state, fresh, trigger) {
  if (state.signal.aborted) return Promise.resolve('')
  if (state.building !== undefined) return state.building
  state.building = build(state, fresh === true, trigger)
    .then(async ({ payload, stats }) => {
      state.signal.throwIfAborted()
      state.latest = JSON.stringify(payload)
      await recordDiagnostics(state, stats)
      return state.latest
    })
    .catch((error) => {
      if (!state.signal.aborted) console.error('[dsh-fork-graph] lineage build failed:', error)
      return state.latest
    })
    .finally(() => { state.building = undefined })
  return state.building
}

function mount(ctx) {
  const controller = new AbortController()
  const summary = { records: new Map(), pending: undefined }
  const state = { signal: controller.signal, memoryCache: new Map(), dirtyFiles: new Set(), recentStats: [], latest: '', lastCacheWrite: 0, summary }
  const disposers = []
  let registered = false
  let registrationTimer

  const answer = async () => {
    if (state.latest === '') await requestBuild(state, false, 'first-request')
    return jsonResponse(state.latest)
  }

  const answerSummary = async () => {
    summary.pending ??= buildSummary(state).finally(() => { summary.pending = undefined })
    try {
      return jsonResponse(JSON.stringify(await summary.pending))
    } catch (error) {
      if (!state.signal.aborted) console.error('[dsh-fork-graph] summary scan failed:', error)
      return new Response(null, { status: 503 })
    }
  }

  /** Claim one exact route once the web carrier exists (it composes after plugins). */
  const claim = (webServer, path, resource) => {
    disposers.push(webServer.register({ kind: 'exact', path, resource }))
  }
  const ensureRoutes = () => {
    if (registered) return
    const webServer = ctx?.get?.('webServer')
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return
    registered = true
    clearInterval(registrationTimer)
    claim(webServer, ROUTE, answer)
    claim(webServer, ROUTE_SUMMARY, answerSummary)
    // an action or a freshly opened panel must see the current directory
    claim(webServer, ROUTE_REBUILD, async () => {
      await requestBuild(state, true, 'route')
      return jsonResponse(state.latest)
    })
  }

  ensureRoutes()
  if (!registered && typeof ctx?.get === 'function') {
    registrationTimer = setInterval(ensureRoutes, ROUTE_REGISTRATION_MS)
    registrationTimer.unref?.()
  }

  return () => {
    if (controller.signal.aborted) return
    controller.abort()
    state.memoryCache.clear()
    state.dirtyFiles.clear()
    state.fileList = undefined
    state.latest = ''
    summary.records.clear()
    summary.fileList = undefined
    clearInterval(registrationTimer)
    for (const dispose of disposers) {
      if (typeof dispose === 'function') dispose()
    }
  }
}

export function apply(ctx) {
  return typeof ctx?.effect === 'function' ? ctx.effect(() => mount(ctx), 'dsh-fork-graph: Host') : mount(ctx)
}

export const name = 'dsh-fork-graph'
