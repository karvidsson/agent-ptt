// Channel list order (agent_ptt/static/channelsort.js): tiers, recency, stickiness.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../agent_ptt/static/channelsort.js', import.meta.url), 'utf8');
vm.runInThisContext(source);
const {DEAD_AFTER_MS, presentCount, lastMessageMs, tierOf, sortChannels} = globalThis.AgentPttChannels;

const NOW = Date.UTC(2026, 10, 30, 12, 0);
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const DAY = 24 * 60;
const seat = (handle, state = 'active', lastMin = 5) => ({handle, state, last_active: ago(lastMin), since: ago(lastMin)});
const ch = (id, {seats = [], last = null, created = 30 * DAY} = {}) => ({
  channel_id: id,
  name: id,
  created_at: ago(created),
  last_message_at: last === null ? null : ago(last),
  participants: Object.fromEntries(seats.map((s, i) => [`${id}-${i}`, s])),
});
const ids = (rows) => rows.map((r) => r.channel.channel_id);

test('present counts distinct handles on seats that are not offline', () => {
  assert.equal(presentCount(ch('a', {seats: [seat('Ann'), seat('Ann'), seat('Bo', 'away')]})), 2);
  assert.equal(presentCount(ch('b', {seats: [seat('Ann', 'offline')]})), 0, 'a restored seat nobody came back to');
  assert.equal(presentCount({}), 0);
});

test('tiers: live, quiet within 7 days, inactive after', () => {
  assert.equal(tierOf(ch('a', {seats: [seat('Ann', 'away')], last: 60 * DAY}), {now: NOW}), 0, 'someone present beats an old transcript');
  assert.equal(tierOf(ch('b', {last: 6 * DAY}), {now: NOW}), 1);
  assert.equal(tierOf(ch('c', {last: 8 * DAY}), {now: NOW}), 2);
  assert.equal(tierOf(ch('d', {created: 60}), {now: NOW}), 1, 'a new empty channel is not dead yet');
  assert.equal(tierOf(ch('e', {}), {now: NOW}), 2, 'old, empty, no messages');
  assert.equal(tierOf(ch('f', {seats: [seat('Ann', 'offline')], last: 30 * DAY}), {now: NOW}), 2);
  assert.equal(DEAD_AFTER_MS, 7 * 24 * 60 * 60 * 1000);
});

test('last message falls back to the transcript tail from older servers', () => {
  const old = {channel_id: 'x', messages: [{timestamp: '2026-11-01 10:00:00'}, {timestamp: '2026-11-02T10:00:00Z'}]};
  assert.equal(lastMessageMs(old), Date.UTC(2026, 10, 2, 10));
  assert.equal(lastMessageMs({channel_id: 'y', messages: []}), 0);
});

test('order: live by latest activity, then quiet and inactive by last message', () => {
  const channels = [
    ch('dead-new', {last: 9 * DAY}),
    ch('quiet-old', {last: 5 * DAY}),
    ch('live-stale', {seats: [seat('Ann', 'active', 120)], last: 3 * DAY}),
    ch('dead-old', {last: 40 * DAY}),
    ch('quiet-new', {last: 10}),
    ch('live-busy', {seats: [seat('Bo', 'active', 30)], last: 1}),
    ch('live-seat', {seats: [seat('Cy', 'active', 2)], last: 90}),
  ];
  const rows = sortChannels(channels, {now: NOW});
  assert.deepEqual(ids(rows), ['live-busy', 'live-seat', 'live-stale', 'quiet-new', 'quiet-old', 'dead-new', 'dead-old']);
  assert.deepEqual(rows.map((r) => r.tier), [0, 0, 0, 1, 1, 2, 2]);
});

test('sticky: new messages alone do not reorder, a tier change does', () => {
  const memo = {};
  const a = ch('a', {seats: [seat('Ann')], last: 1});
  const b = ch('b', {seats: [seat('Bo')], last: 50});
  const q = ch('q', {last: 3 * DAY});
  assert.deepEqual(ids(sortChannels([a, b, q], {now: NOW, memo})), ['a', 'b', 'q']);

  b.last_message_at = ago(0);
  assert.deepEqual(ids(sortChannels([b, q, a], {now: NOW, memo})), ['a', 'b', 'q'], 'same tiers: previous order kept');

  q.participants = {q0: seat('Cy', 'active', 0)};
  q.last_message_at = ago(0);
  assert.deepEqual(ids(sortChannels([a, b, q], {now: NOW, memo})), ['b', 'q', 'a'], 'q went live: fresh sort by activity');
});

test('ties fall back to the name, so equal channels keep a stable order', () => {
  const rows = sortChannels([ch('zeta', {}), ch('alpha', {})], {now: NOW});
  assert.deepEqual(ids(rows), ['alpha', 'zeta']);
});
