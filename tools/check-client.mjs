import assert from 'node:assert/strict'
import { createClientHarness } from './client-harness.mjs'

let archived = []
let selectStatus
const statuses = new Map([['root', { running: true }]])
const client = createClientHarness({ props: {
  useSessionStatus: (selector) => { selectStatus = selector; return selector(statuses) },
}, services: {
  sessions: { list: { getSnapshot: () => ({ ids: ['root'], byId: { root: { title: 'Initial' } } }) } },
  uiWorkspace: {
    archiveSession: async (id) => { archived = [id] },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: archived }) } },
  },
} })
const route = (request) => request.url.split('?')[0].split('/').at(-1)
const requestsFor = (name) => client.requests.filter((request) => route(request) === name + '.json')
const rebuilds = () => requestsFor('lineage-rebuild')
const row = { kind: 'head', index: 0, sessionId: 'root', title: 'Initial', lane: 0, total: 1, delta: 1, time: 1 }
const layout = { members: 1, lanes: 1, rows: [row, { kind: 'root', index: 1, time: 1 }], segments: [{ from: 1, to: 0, lane: 0 }] }
const graph = { families: [{ all: layout, active: layout }], index: { root: { family: 0, archived: false } } }

try {
  assert.deepEqual(client.requests.map(route), ['lineage-summary.json'])
  assert.ok(client.find(({ props }) => props.className === 'dfg__trigger'))
  assert.equal(client.find(({ props }) => props.role === 'dialog'), undefined)
  client.requests[0].resolve({})
  await client.advance(180_000)
  assert.equal(client.requests.length, 1)

  client.click('dfg__trigger')
  await client.flush()
  assert.equal(rebuilds().length, 1)
  rebuilds()[0].resolve(graph)
  await client.flush()
  assert.ok(client.find(({ props }) => props.role === 'dialog'))
  const currentRow = () => client.find(({ props }) => props.className?.includes('dfg__row--current'))
  const current = currentRow()
  assert.ok(current)
  assert.ok(client.find(({ props }) => props.className === 'dfg__spin'))
  const flags = selectStatus(statuses)
  statuses.set('unrelated', { completionUnread: true })
  assert.equal(selectStatus(statuses), flags)
  const rail = client.find(({ props }) => props.className === 'dfg__railwrap')
  rail.props.onMouseMove({ currentTarget: { getBoundingClientRect: () => ({ top: 0 }) }, clientY: 26 })
  await client.flush()
  assert.equal(currentRow(), current, 'hover reuses the existing session rows')
  assert.ok(client.find(({ props }) => props.className === 'dfg__hover'))

  await client.advance(30_000)
  assert.equal(rebuilds().length, 2)
  client.click('dfg__trigger')
  await client.advance(180_000)
  assert.equal(rebuilds()[1].signal.aborted, true)
  assert.equal(rebuilds().length, 2)
  assert.equal(client.find(({ props }) => props.role === 'dialog'), undefined)
  assert.equal(currentRow(), undefined)
  assert.equal(selectStatus(statuses), '')

  client.click('dfg__trigger')
  await client.flush()
  rebuilds().at(-1).resolve(graph)
  await client.flush()
  const archive = client.find(({ props }) => props['aria-label'] === 'Archive')
  assert.ok(archive)
  archive.props.onClick({ preventDefault() {}, stopPropagation() {} })
  await client.flush()
  assert.equal(rebuilds().length, 4)
  await client.advance(1500)
  assert.equal(rebuilds().length, 4, 'native and explicit operations share one request')
  const unrelatedUpdate = { ...graph, families: [{ all: { ...layout, rows: [{ ...row, total: 2 }, layout.rows[1]] }, active: layout }] }
  rebuilds().at(-1).resolve(unrelatedUpdate)
  await client.advance(700)
  assert.equal(rebuilds().length, 5, 'a change to conversation content does not satisfy archive')
  const archivedGraph = { ...graph, index: { root: { family: 0, archived: true } } }
  rebuilds().at(-1).resolve(archivedGraph)
  await client.advance(1400)
  assert.equal(rebuilds().length, 5)
  assert.ok(client.find(({ props }) => props.className === 'dfg__locked'))

  client.document.hidden = true
  client.document.dispatchEvent(new Event('visibilitychange'))
  await client.advance(180_000)
  assert.equal(rebuilds().length, 5)
  client.document.hidden = false
  client.document.dispatchEvent(new Event('visibilitychange'))
  await client.flush()
  assert.equal(rebuilds().length, 6)
  const inFlight = rebuilds().at(-1)
  const count = rebuilds().length
  client.unmount()
  assert.equal(inFlight.signal.aborted, true)
  await client.advance(180_000)
  assert.equal(rebuilds().length, count)
  assert.equal(client.timers.size, 0)
  console.log('CLIENT CHECK OK — on-demand graph, coalesced action retries and teardown')
} finally {
  client.unmount()
}
const opened = []
const feedback = createClientHarness({ sessionId: 'missing', services: {
  uiWorkspace: { openSession: (id) => opened.push(id) },
} })
const statusText = () => feedback.find(({ props }) => props.role === 'status')?.props.children
try {
  feedback.requests.at(-1).resolve({})
  feedback.click('dfg__trigger')
  await feedback.flush()
  feedback.requests.at(-1).resolve(graph)
  await feedback.flush()
  assert.equal(statusText(), 'No fork data for this session')
  feedback.click('dfg__trigger')
  await feedback.flush()
  feedback.click('dfg__trigger')
  await feedback.flush()
  assert.equal(statusText(), 'Building fork graph…', 'unrelated cached data does not imply a missing tree during loading')
  feedback.requests.at(-1).resolve({}, 500)
  await feedback.flush()
  assert.equal(statusText(), 'Could not read fork data')
  feedback.click('dfg__trigger')
  await feedback.flush()
  feedback.update({ sessionId: 'root' })
  await feedback.flush()
  feedback.click('dfg__trigger')
  await feedback.flush()

  const two = { ...layout, members: 2, rows: [row, { ...row, index: 1, sessionId: 'other', title: 'Other' }, { ...layout.rows[1], index: 2 }] }
  feedback.requests.at(-1).resolve({ families: [{ all: two, active: two }], index: { ...graph.index, other: { family: 0, archived: false } } })
  await feedback.flush()
  const other = feedback.find(({ props }) => props.title?.startsWith('Open conversation: Other'))
  assert.ok(other)
  const control = feedback.find(({ props }) => props['aria-label'] === 'Rename')
  other.props.onKeyDown({ key: 'Enter', target: control, currentTarget: other, preventDefault: () => assert.fail('nested button activation was blocked') })
  assert.deepEqual(opened, [])
  other.props.onKeyDown({ key: 'Enter', target: other, currentTarget: other, preventDefault() {} })
  await feedback.flush()
  assert.deepEqual(opened, ['other'])
  assert.match(feedback.find(({ props }) => props.className === 'dfg__trigger').props['aria-label'], /2 conversations/)
  console.log('FEEDBACK CHECK OK — loading, retry feedback, keyboard actions and summary continuity')
} finally {
  feedback.unmount()
}
