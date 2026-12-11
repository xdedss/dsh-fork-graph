import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const home = mkdtempSync(join(process.cwd(), '.fork-graph-test-'))
process.env.DSH_HOME = home
process.env.DSH_FORK_GRAPH_CACHE = join(home, 'cache.json')
const diagnostics = join(home, 'diagnostics')
process.env.DSH_FORK_GRAPH_DIAGNOSTICS_DIR = diagnostics
const base = 'session-base'
const hidden = 'session-hidden'
const leaf = 'session-leaf'
const other = 'session-other'
const archive = join(home, 'storages', 'workspace.json')
const event = (type, seq, data = {}) => ({ type, seq, time: 1000 + seq, data })
const frame = (...events) => zstdCompressSync(Buffer.from(events.map((entry) => JSON.stringify(entry)).join('\n') + '\n'))
const main = event('user/message', 0, { text: 'one' })
const follow = event('assistant/message', 1, { text: 'two' })
const seed = event('session/end-seed', 2)
const detour = event('user/message', 3, { text: 'three' })
const deepSeed = event('session/end-seed', 4)

function log(id, createdAt, events, origin) {
  const file = join(home, 'sessions', 'test', id, 'session.v4.jsonl.zstd')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, Buffer.concat([frame({ type: 'session', id, createdAt, origin }), ...events.map((entry) => frame(entry))]))
  return file
}

function mount(host) {
  const routes = new Map()
  const dispose = host.apply({ get: (name) => name === 'webServer' ? {
    register(route) { routes.set(route.path, route.resource); return () => routes.delete(route.path) },
  } : undefined })
  const request = async (name) => {
    const resource = routes.get('/plugins/dsh-fork-graph/' + name + '.json')
    assert.ok(resource, `missing route ${name}`)
    return (await resource()).json()
  }
  return { request, dispose }
}

const stable = ({ generatedAt, ...payload }) => payload
let instance
try {
  mkdirSync(dirname(archive), { recursive: true })
  writeFileSync(archive, JSON.stringify({ global: { archivedSessionIds: [hidden] } }))
  log(base, 1000, [main, follow])
  log(hidden, 1001, [main, follow, seed, detour, event('assistant/message', 4, { text: 'side' })])
  const growing = log(leaf, 1002, [main, follow, seed, detour, deepSeed, event('assistant/message', 5, { text: 'leaf' })])
  const removed = log(other, 1003, [event('user/message', 0, { text: 'unrelated' })])
  log('session-agent', 1004, [main], 'subagent')
  const moduleUrl = process.argv[2] === undefined ? new URL('../index.js', import.meta.url).href : pathToFileURL(process.argv[2]).href
  const host = await import(moduleUrl)
  instance = mount(host)
  if (process.argv[3] !== '--snapshot') {
    const cold = await instance.request('lineage-summary')
    assert.deepEqual(cold, {
      [base]: { archived: false, members: 3, activeMembers: 2 },
      [hidden]: { archived: true, members: 3, activeMembers: 2 },
      [leaf]: { archived: false, members: 3, activeMembers: 2 },
      [other]: { archived: false, members: 1, activeMembers: 1 },
    })
    const newId = 'session-new'
    const fork = log(newId, 1005, [])
    assert.equal((await instance.request('lineage-summary'))[newId], undefined, 'the header-only log is not in the graph yet')
    appendFileSync(fork, Buffer.concat([frame(main), frame(follow), frame(seed)]))
    assert.deepEqual((await instance.request('lineage-summary'))[base], { archived: false, members: 4, activeMembers: 3 })
    writeFileSync(archive, JSON.stringify({ global: { archivedSessionIds: [hidden, newId] } }))
    assert.deepEqual((await instance.request('lineage-summary'))[base], { archived: false, members: 4, activeMembers: 2 })
    rmSync(fork)
    writeFileSync(archive, JSON.stringify({ global: { archivedSessionIds: [hidden] } }))
    assert.deepEqual(await instance.request('lineage-summary'), cold)
    assert.deepEqual(readdirSync(home).sort(), ['sessions', 'storages'], 'summary never builds a full graph or writes its cache')
  }
  const initial = await instance.request('lineage-rebuild')
  if (process.argv[3] === '--snapshot') {
    console.log(JSON.stringify(stable(initial)))
  } else {
    assert.deepEqual(Object.keys(initial.index).sort(), [base, hidden, leaf, other].sort())
    assert.equal(initial.index[hidden].archived, true)
    const readStats = () => JSON.parse(readFileSync(join(diagnostics, `build-stats-${process.pid}.json`), 'utf8')).last
    const initialStats = readStats()
    assert.equal(initialStats.pid, process.pid)
    assert.equal(initialStats.cacheEntries, 5)
    assert.ok(initialStats.eventArrayBytes > 0)
    assert.ok(initialStats.arrayBufferBytes === null || initialStats.arrayBufferBytes >= initialStats.eventArrayBytes)
    assert.deepEqual(stable(JSON.parse(readFileSync(join(diagnostics, `lineage-${process.pid}.json`), 'utf8'))), stable(initial))
    assert.deepEqual((await instance.request('lineage-summary'))[hidden], { archived: true, members: 3, activeMembers: 2 })
    const { all, active } = initial.families[initial.index[leaf].family]
    assert.ok(all.rows.some((row) => row.forkFrom?.sessionId === hidden && row.forkFrom.atSeq === 3))
    assert.ok(active.rows.some((row) => row.forkFrom?.sessionId === base && row.forkFrom.atSeq === 1))
    assert.ok(active.rows.every((row) => row.sessionId !== hidden && row.forkFrom?.sessionId !== hidden))
    assert.deepEqual(stable(await instance.request('lineage-rebuild')), stable(initial))
    const sessionsDir = join(home, 'sessions')
    renameSync(sessionsDir, sessionsDir + '-offline')
    assert.deepEqual(stable(await instance.request('lineage-rebuild')), stable(initial))
    renameSync(sessionsDir + '-offline', sessionsDir)

    const tail = frame(event('user/message', 6, { text: 'after' }))
    const totalOfLeaf = (payload) => payload.families[payload.index[leaf].family].all.rows.find((row) => row.sessionId === leaf).total
    appendFileSync(growing, tail.subarray(0, 7))
    assert.equal(totalOfLeaf(await instance.request('lineage-rebuild')), totalOfLeaf(initial))
    appendFileSync(growing, tail.subarray(7))
    assert.equal(totalOfLeaf(await instance.request('lineage-rebuild')), totalOfLeaf(initial) + 1)

    const cacheDir = join(home, 'cache-v2.d')
    const entriesBefore = readdirSync(cacheDir).filter((name) => name.endsWith('.bin'))
    assert.equal(entriesBefore.length, 5)
    const stableEntry = entriesBefore.map((name) => join(cacheDir, name))
      .find((path) => readFileSync(path).subarray(0, 1024).includes(Buffer.from(base)))
    assert.ok(stableEntry)
    utimesSync(stableEntry, 1000, 1000)
    const stableStamp = statSync(stableEntry).mtimeMs
    const now = Date.now
    try {
      Date.now = () => now() + 310_000
      await instance.request('lineage-rebuild')
    } finally {
      Date.now = now
    }
    assert.equal(statSync(stableEntry).mtimeMs, stableStamp, 'flushing a changed log preserves unchanged cache files')
    assert.equal(readStats().cacheWrites, 1)
    rmSync(removed)
    const afterRemoval = await instance.request('lineage-rebuild')
    assert.equal(afterRemoval.index[other], undefined)
    const entries = readdirSync(cacheDir).filter((name) => name.endsWith('.bin'))
    assert.equal(entries.length, 4)
    assert.equal(readStats().cacheEntries, 4)
    assert.ok(entries.every((name) => !readFileSync(join(cacheDir, name)).subarray(0, 1024).includes(Buffer.from(other))))

    instance.dispose()
    instance = mount(host)
    assert.equal((await instance.request('lineage-summary'))[other], undefined)
    assert.deepEqual(stable(await instance.request('lineage-rebuild')), stable(afterRemoval))
    const oldSize = statSync(growing).size
    log(leaf, 1002, Array.from({ length: 40 }, (_, seq) => event('user/message', seq, { text: 'replacement' })))
    assert.ok(statSync(growing).size > oldSize)
    const rewritten = await instance.request('lineage-rebuild')
    assert.equal(totalOfLeaf(rewritten), 40, 'a larger replacement is not treated as an append')
    assert.notEqual(rewritten.index[leaf].family, rewritten.index[base].family)
    const pending = instance.request('lineage-rebuild')
    instance.dispose()
    assert.deepEqual(await pending, {}, 'a disposed Host never publishes an in-flight build')
    console.log('HOST CHECK OK — layouts, fork boundaries, archive, append, replacement, removal and remount')
  }
} finally {
  instance?.dispose()
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}
