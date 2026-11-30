/* Channel list order: where people are comes first, dead channels sink. No build, no deps.
   A classic script: it sets globalThis.AgentPttChannels so index.html can use it
   and node tests can evaluate it directly.

   Tiers, top to bottom:
     0 live     someone is present (a seat that is not "offline"); the most
                recently active channel first (last message or last seat activity)
     1 quiet    no one present, but a message (or the channel's creation) in the
                last DEAD_AFTER_MS; newest last message first
     2 inactive no one present and nothing for DEAD_AFTER_MS; newest first. The UI
                dims these and folds them under a collapsible "Inactive" group.

   The order is sticky: while every channel stays in the same tier, a re-render
   keeps the previous order, so the list doesn't jump on every poll tick just
   because a message arrived somewhere. */
(function (root) {
  'use strict';
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DEAD_AFTER_MS = 7 * DAY_MS;
  const TIERS = ['live', 'quiet', 'inactive'];

  function toMs(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number') return value;
    let text = String(value).trim();
    // Server timestamps without an offset are UTC.
    if (/^\d{4}-\d{2}-\d{2}[ T]\d/.test(text) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) text = text.replace(' ', 'T') + 'Z';
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? 0 : ms;
  }

  function seats(channel) {
    return Object.values(channel?.participants || {});
  }

  // Distinct handles whose seat is live (restored seats nobody came back to are "offline").
  function presentCount(channel) {
    return new Set(seats(channel).filter((p) => (p?.state || 'active') !== 'offline').map((p) => p.handle)).size;
  }

  // Last message, or the transcript's tail when an older server sent messages instead.
  function lastMessageMs(channel) {
    if (!channel) return 0;
    if (channel.last_message_at) return toMs(channel.last_message_at);
    const messages = channel.messages || [];
    return messages.length ? toMs(messages[messages.length - 1].timestamp) : 0;
  }

  // Last sign of anything in the channel: a message, a seat's activity, or its creation.
  function recency(channel) {
    // Not ``since``: a restart stamps every restored seat with the same time.
    const seatTimes = seats(channel).map((p) => toMs(p?.last_active));
    return Math.max(lastMessageMs(channel), toMs(channel?.created_at), ...seatTimes);
  }

  function tierOf(channel, { now = Date.now(), deadAfterMs = DEAD_AFTER_MS } = {}) {
    if (presentCount(channel) > 0) return 0;
    const last = Math.max(lastMessageMs(channel), toMs(channel?.created_at));
    return now - last < deadAfterMs ? 1 : 2;
  }

  // Sorts ``channels`` into tiers; returns [{channel, tier}] in display order.
  // ``memo`` (an object kept between renders) makes the order sticky.
  function sortChannels(channels, { now = Date.now(), deadAfterMs = DEAD_AFTER_MS, memo = null } = {}) {
    const rows = channels.map((channel, index) => ({
      channel,
      index,
      key: String(channel.channel_id),
      tier: tierOf(channel, { now, deadAfterMs }),
      recency: recency(channel),
      name: String(channel.name || ''),
    }));
    const signature = rows.map((r) => `${r.key}\u0000${r.tier}`).sort().join('\u0001');
    if (memo && memo.signature === signature && Array.isArray(memo.order)) {
      const at = new Map(memo.order.map((key, i) => [key, i]));
      rows.sort((a, b) => at.get(a.key) - at.get(b.key));
    } else {
      rows.sort((a, b) => a.tier - b.tier || b.recency - a.recency || a.name.localeCompare(b.name) || a.index - b.index);
    }
    if (memo) {
      memo.signature = signature;
      memo.order = rows.map((r) => r.key);
    }
    return rows.map(({ channel, tier }) => ({ channel, tier }));
  }

  root.AgentPttChannels = { DEAD_AFTER_MS, TIERS, toMs, presentCount, lastMessageMs, recency, tierOf, sortChannels };
})(globalThis);
