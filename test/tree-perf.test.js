import assert from 'node:assert/strict'
import test from 'node:test'
import { projectOctoWorkspaces } from '../src/web/components/octo-tree-projection.ts'

const labels = { dm: 'DM', group: 'Groups', mainArea: 'Main', topic: 'Topic', otherTopics: 'Other' }

// Interleave two accounts and several groups. Topic names and keys contain
// delimiters so matching on a raw prefix or an unescaped path would be wrong.
const rows = [
  ['t1', 'A', 5, 'x____1'],
  ['m2', 'A', 2, 'xx'],
  ['b1', 'B', 5, 'x____1'],
  ['dm', 'A', 1, 'private'],
  ['t2', 'A', 5, 'xx____2'],
  ['t3', 'A', 5, 'x____3/main'],
  ['b2', 'B', 2, 'x'],
  ['m1', 'A', 2, 'x'],
  ['t1', 'A', 5, 'x____1'],
  ['m3', 'A', 2, 'x'],
  ['orphan', 'A', 5, 'unknown'],
  ['alone', 'A', 2, 'y/topic:1'],
  ['removed', 'A', 5, 'y/topic:1____4'],
].map(([id, accountId, type, address], i) => ({
  id, accountId, accountLabel: accountId, type, address, name: id, updatedAt: i + 1,
}))
const sessions = Object.fromEntries(rows.slice(0, -1).map(({ id }) => [id, {}]))

for (const archivedOnly of [false, true]) {
  for (const multiBot of [false, true]) {
    test(`stable main/topic order, archive=${archivedOnly}, multiBot=${multiBot}`, () => {
      const { items, defaultExpansion } = projectOctoWorkspaces(rows, sessions, {
        multiBot, archivedOnly, labels, archivedIds: rows.map(({ id }) => id),
      })
      const leaves = items.filter((x) => x.sessionIds.length)
      assert.deepEqual(leaves.map((x) => x.sessionIds), multiBot
        ? [['m1', 'm3'], ['t1'], ['m2'], ['b2'], ['b1'], ['dm'], ['t2'], ['t3'], ['orphan'], ['alone']]
        : [['b2', 'm1', 'm3'], ['t1', 'b1'], ['m2'], ['dm'], ['t2'], ['t3'], ['orphan'], ['alone']])
      assert.equal(items.length, Object.keys(defaultExpansion).length)
      assert.ok(items.every(({ id }) => defaultExpansion[id]))
      assert.equal(items.length === leaves.length, archivedOnly)
      assert.equal(leaves[0].createdAt, new Date(multiBot ? 8 : 7).toISOString())
      assert.equal(leaves[0].title, archivedOnly ? (multiBot ? 'A / Groups / m1 / Main' : 'Groups / b2 / Main') : 'Main')
      assert.ok(leaves.at(-1).path.endsWith('/group%3Ay%2Ftopic%3A1'))
    })
  }
}

test('archiving only a topic or only its parent must not create phantom main folders', () => {
  for (const id of ['t1', 'm1']) {
    const { items } = projectOctoWorkspaces(rows, sessions, {
      multiBot: true, archivedOnly: true, labels, archivedIds: [id],
    })
    assert.deepEqual(items.map((x) => x.sessionIds), [[id]])
    assert.ok(!items[0].path.endsWith('/main'))
  }
})
