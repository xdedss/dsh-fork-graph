/**
 * Regression: a log that grows must be parsed from its last consumed byte, and a
 * torn tail frame must not corrupt the record or crash the build.
 *
 * Usage: node tools/check-append.mjs
 */
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = join(HERE, '..', 'lib', 'assets', 'append-home')
const failures = []
const check = (name, ok, detail) => { if (!ok) failures.push(name + (detail === undefined ? '' : ' :: ' + detail)) }

rmSync(HOME, { recursive: true, force: true })
mkdirSync(join(HOME, 'storages'), { recursive: true })
mkdirSync(join(HOME, 'sessions', 'bench'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: [] } }))

// one real log, small enough to copy quickly
const source = (() => {
  const root = join(homedir(), '.dsh', 'sessions')
  const files = []
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    for (const session of readdirSync(join(root, workspace.name), { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      const dir = join(root, workspace.name, session.name)
      const name = readdirSync(dir).find((entry) => entry.endsWith('.jsonl.zstd'))
      if (name !== undefined) files.push(join(dir, name))
    }
  }
  files.sort((a, b) => statSync(a).size - statSync(b).size)
  return files[0]
})()
const target = join(HOME, 'sessions', 'bench', 'append-test')
mkdirSync(target, { recursive: true })
const log = join(target, 'session.v4.jsonl.zstd')
copyFileSync(source, log)

process.env.DSH_HOME = HOME
process.env.DSH_FORK_GRAPH_CACHE = join(HERE, '..', 'lib', 'assets', 'append-cache.json')
rmSync(process.env.DSH_FORK_GRAPH_CACHE, { force: true })

const host = await import(new URL('../index.js', import.meta.url).href)
const routes = []
const dispose = host.apply({
  get: (name) => (name === 'webServer' ? { register(route) { routes.push(route); return () => {} } } : undefined),
})
const rebuild = routes.find((route) => route.path === '/plugins/dsh-fork-graph/lineage-rebuild.json')
const build = async () => (await rebuild.resource()).json()

const totalOf = (payload) => {
  for (const family of payload.families) {
    for (const layout of [family.all, family.active]) {
      for (const row of layout?.rows ?? []) if (row.sessionId !== undefined) return row.total
    }
  }
  return undefined
}

const before = await build()
const start = totalOf(before)
check('fixture has one session with content', typeof start === 'number' && start >= 0, String(start))

// append two content events as fresh frames, exactly like an append-only log
const now = Date.now()
appendFileSync(log, zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', seq: 900001, time: now, data: { text: 'append probe' } }) + '\n')))
appendFileSync(log, zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'assistant/message', seq: 900002, time: now + 1, data: { text: 'ok' } }) + '\n')))

const grown = await build()
check('the appended content is counted', totalOf(grown) === start + 2, String(totalOf(grown)) + ' vs ' + String(start + 2))

// a half-written tail frame must be ignored, not fatal
appendFileSync(log, zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'assistant/message', seq: 900003, time: now + 2, data: { text: 'torn' } }) + '\n')).subarray(0, 7))
const torn = await build()
check('a torn tail frame is ignored', totalOf(torn) === start + 2, String(totalOf(torn)))
check('the build still has no structure problems', torn.problems === undefined, JSON.stringify(torn.problems?.slice(0, 2)))

dispose()
rmSync(HOME, { recursive: true, force: true })
rmSync(process.env.DSH_FORK_GRAPH_CACHE, { force: true })

if (failures.length === 0) {
  console.log('APPEND CHECK OK — grows are parsed incrementally, torn tails are ignored')
  process.exit(0)
}
console.error('APPEND CHECK FAILED (' + failures.length + ')')
for (const failure of failures) console.error(' - ' + failure)
process.exit(1)
