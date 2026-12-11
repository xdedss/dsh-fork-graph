import assert from 'node:assert/strict'
import { createClientHarness } from './client-harness.mjs'

const client = createClientHarness()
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
  assert.ok(client.find(({ props }) => props.className?.includes('dfg__row--current')))

  await client.advance(30_000)
  assert.equal(rebuilds().length, 2)
  rebuilds()[1].resolve(graph)
  client.click('dfg__trigger')
  await client.advance(180_000)
  assert.equal(rebuilds().length, 2)
  assert.equal(client.find(({ props }) => props.role === 'dialog'), undefined)
  console.log('CLIENT CHECK OK — the full graph refreshes only with the panel open')
} finally {
  client.unmount()
}
