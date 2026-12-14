import assert from 'node:assert/strict'
import { createClientHarness } from './client-harness.mjs'

let archived = []
let sessions = { ids: ['root'], byId: { root: { title: 'Initial' } } }
const workspace = () => ({ archivedSessionIds: archived })
const archiveCalls = []
let selectStatus
const statuses = new Map([['root', { running: true }]])
const client = createClientHarness({ props: {
  useSessionStatus: (selector) => { selectStatus = selector; return selector(statuses) },
  useSessions: (selector) => selector(sessions),
  useWorkspaces: (selector) => selector(workspace()),
}, services: {
  sessions: { list: { getSnapshot: () => sessions } },
  uiWorkspace: {
    archiveSession: async (id, options) => {
      archiveCalls.push([id, options?.stopActivity])
      if (statuses.get(id)?.running && options?.stopActivity !== true) {
        throw Object.assign(new Error('workspace session archive failed: workspace/session-active: running work'), {
          name: 'WorkspaceArchiveError',
          rpcError: { code: 'workspace/session-active', message: 'running work' },
        })
      }
      archived = [...archived, id]
    },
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
  const title = () => client.find(({ props }) => props.className === 'dfg__trigger')?.props['aria-label']
  const summary = (members = 1, activeMembers = members) => ({ root: { archived: false, members, activeMembers } })
  const summaries = () => requestsFor('lineage-summary')
  client.requests[0].resolve(summary())
  await client.flush()
  assert.match(title(), /1 conversations/)

  sessions = { ids: ['root'], byId: { root: { title: 'Renamed' } } }
  client.update({})
  await client.flush()
  assert.equal(summaries().length, 1, 'a title edit does not change the count')

  sessions = { ids: ['root', 'fork'], byId: { root: sessions.byId.root, fork: { blank: true } } }
  client.update({})
  await client.flush()
  assert.equal(summaries().length, 1)
  sessions = { ...sessions, byId: { ...sessions.byId, fork: { title: 'Fork' } } }
  client.update({})
  await client.flush()
  assert.equal(summaries().length, 2)
  summaries().at(-1).resolve(summary())
  await client.advance(700)
  assert.equal(summaries().length, 3, 'a fork whose log is still being written is retried')
  summaries().at(-1).resolve({ ...summary(2), fork: { archived: false, members: 2, activeMembers: 2 } })
  await client.flush()
  assert.match(title(), /2 conversations/)

  archived = ['fork']
  client.update({})
  await client.flush()
  assert.equal(summaries().length, 4)
  summaries().at(-1).resolve({ ...summary(2), fork: { archived: false, members: 2, activeMembers: 2 } })
  await client.advance(700)
  assert.equal(summaries().length, 5, 'a delayed archive write is retried')
  const afterArchive = { ...summary(2, 1), fork: { archived: true, members: 2, activeMembers: 1 } }
  summaries().at(-1).resolve(afterArchive)
  await client.flush()
  assert.match(title(), /1 conversations/)
  await client.advance(30_000)
  assert.equal(summaries().length, 6)
  summaries().at(-1).resolve(afterArchive)
  assert.equal(rebuilds().length, 0, 'closed panel never requests a full rebuild')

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

  sessions = { ids: [...sessions.ids, 'side-chat'], byId: { ...sessions.byId, 'side-chat': { origin: 'side' } } }
  await client.advance(1500)
  assert.equal(rebuilds().length, 1, 'the open graph ignores new Side Chats in the native list')

  await client.advance(28_500)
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
  const clickArchive = () => {
    const archive = client.find(({ props }) => props['aria-label'] === 'Archive')
    assert.ok(archive)
    archive.props.onClick({ preventDefault() {}, stopPropagation() {} })
  }
  const archiveButton = (label) => client.find(({ type, props }) => type === 'button' && props.children === label)
  clickArchive()
  await client.flush()
  assert.ok(archiveButton('Stop and archive'), 'the DSH archive refusal opens the confirmation')
  assert.equal(client.find(({ props }) => props.className === 'dfg__error'), undefined)
  assert.deepEqual(archiveCalls, [['root', undefined]])
  archiveButton('Cancel').props.onClick()
  await client.flush()
  assert.equal(archiveButton('Stop and archive'), undefined)
  assert.deepEqual(archiveCalls, [['root', undefined]], 'cancelling leaves the running session alone')
  assert.equal(rebuilds().length, 3)

  clickArchive()
  await client.flush()
  archiveButton('Stop and archive').props.onClick()
  await client.flush()
  assert.deepEqual(archiveCalls, [['root', undefined], ['root', undefined], ['root', true]])
  assert.equal(archiveButton('Stop and archive'), undefined)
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
let visibleIds = ['root', 'other']
let archivedIds = []
const switching = createClientHarness({ props: {
  useSessions: (select) => select({ ids: visibleIds, byId: { 'child-agent': { origin: 'subagent' }, 'side-chat': { origin: 'side' } } }),
  useWorkspaces: (select) => select({ archivedSessionIds: archivedIds }),
} })
const countLabel = () => switching.find(({ props }) => props.className === 'dfg__trigger').props['aria-label']
const count = (members, activeMembers = members) => ({ archived: false, members, activeMembers })
const originalCounts = { root: count(3), other: count(2) }
try {
  const first = switching.requests[0]
  switching.remount('other')
  assert.equal(first.signal.aborted, false)
  assert.deepEqual(switching.requests.map(route), ['lineage-summary.json'])
  first.resolve(originalCounts)
  await switching.flush()
  assert.match(countLabel(), /2 conversations/)

  switching.remount('root')
  assert.match(countLabel(), /3 conversations/, 'a remounted header uses the last page snapshot on its first render')
  switching.update({ sessionId: 'other' })
  await switching.flush()
  assert.match(countLabel(), /2 conversations/)
  assert.equal(switching.requests.length, 1, 'ordinary navigation issues no request')
  visibleIds = [...visibleIds, 'child-agent', 'side-chat']
  switching.update({})
  await switching.flush()
  assert.equal(switching.requests.length, 1, 'subagents and Side Chats cannot change the graph count')

  await switching.advance(29_999)
  assert.equal(switching.requests.length, 1)
  await switching.advance(1)
  assert.equal(switching.requests.length, 2, 'navigation leaves the shared fallback deadline intact')
  visibleIds = [...visibleIds, 'new-fork']
  switching.update({})
  await switching.flush()
  assert.equal(switching.requests.length, 2, 'a fork arriving during a scan joins the in-flight request')
  switching.requests.at(-1).resolve(originalCounts)
  await switching.advance(700)
  assert.equal(switching.requests.length, 3, 'an older in-flight result must not lose a late fork')
  switching.requests.at(-1).resolve({ root: count(4), other: count(2), 'new-fork': count(4) })
  await switching.flush()
  switching.remount('new-fork')
  assert.match(countLabel(), /4 conversations/)
  assert.equal(switching.requests.length, 3)

  archivedIds = ['new-fork']
  switching.update({})
  await switching.flush()
  assert.equal(switching.requests.length, 4, 'a real archive invalidates the cached count')
  const stalled = switching.requests.at(-1)
  switching.remount('root')
  await switching.advance(60_700)
  assert.equal(stalled.signal.aborted, true, 'a stalled request cannot block the shared refresher')
  assert.equal(switching.requests.length, 5)
  const retry = switching.requests.at(-1)
  switching.unmount()
  assert.equal(retry.signal.aborted, true)
  assert.equal(switching.timers.size, 0)
  console.log('SWITCH CHECK OK — remount reuse, one polling deadline and topology updates')
} finally {
  switching.unmount()
}

let nativeList
const startup = createClientHarness({ props: { useSessions: (select) => select(nativeList) } })
try {
  startup.requests[0].resolve({})
  await startup.flush()
  nativeList = { ids: ['root'], byId: { root: {} } }
  startup.update({})
  await startup.flush()
  assert.equal(startup.requests.length, 2, 'native list hydration can recover a missing initial count')
  startup.requests.at(-1).resolve({ root: count(1) })
  await startup.flush()
  assert.match(startup.find(({ props }) => props.className === 'dfg__trigger').props['aria-label'], /1 conversations/)
} finally {
  startup.unmount()
}

let raceArchive = []
const archiveRace = createClientHarness({ props: {
  useSessions: (select) => select({ ids: ['root', 'child'], byId: {} }),
  useWorkspaces: (select) => select({ archivedSessionIds: raceArchive }),
} })
try {
  const initial = archiveRace.requests[0]
  archiveRace.click('dfg__trigger')
  await archiveRace.flush()
  const oldGraph = archiveRace.requests.at(-1)
  raceArchive = ['child']
  archiveRace.update({})
  await archiveRace.flush()
  initial.resolve({ root: count(2, 1), child: { ...count(2, 1), archived: true } })
  await archiveRace.flush()
  const two = { ...layout, members: 2 }
  oldGraph.resolve({ families: [{ all: two, active: two }], index: { ...graph.index, child: graph.index.root } })
  await archiveRace.flush()
  archiveRace.click('dfg__trigger')
  await archiveRace.flush()
  assert.match(archiveRace.find(({ props }) => props.className === 'dfg__trigger').props['aria-label'], /1 conversations/,
    'a later request using an older graph must preserve the confirmed archive count')
  assert.equal(archiveRace.requests.length, 2)
} finally {
  archiveRace.unmount()
}

const opened = []
const feedback = createClientHarness({ sessionId: 'missing', services: {
  uiWorkspace: { openSession: (id) => opened.push(id) },
} })
const statusText = () => feedback.find(({ props }) => props.role === 'status')?.props.children
try {
  const olderSummary = feedback.requests.at(-1)
  feedback.click('dfg__trigger')
  await feedback.flush()
  feedback.requests.at(-1).resolve(graph)
  await feedback.flush()
  assert.equal(statusText(), 'No fork data for this session')
  olderSummary.resolve({ missing: count(99) })
  await feedback.flush()
  feedback.click('dfg__trigger')
  await feedback.flush()
  assert.equal(feedback.find(({ props }) => props.className === 'dfg__trigger').props['aria-label'], 'Session fork graph',
    'an older summary cannot overwrite counts from a newer full graph')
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
