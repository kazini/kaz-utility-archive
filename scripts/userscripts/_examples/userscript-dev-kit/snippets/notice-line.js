// Transient status line: fixed order per type, each notice clears itself; the same code drives an emoji
// next to a label ("🔍 ⏳ Mod list | Copied 3 links").
const ORDER = ['run', 'done', 'copy', 'warn', 'error'];
function createNotices(onChange) {
  const m = new Map();
  return {
    set(type, emoji, text, color, ttl) {
      const old = m.get(type); if (old && old.timer) clearTimeout(old.timer);
      const n = { emoji, text, color };
      if (ttl) n.timer = setTimeout(() => { m.delete(type); onChange(); }, ttl);
      m.set(type, n); onChange();
    },
    clear(type) { const o = m.get(type); if (o && o.timer) clearTimeout(o.timer); m.delete(type); onChange(); },
    list() { return ORDER.filter((t) => m.has(t)).map((t) => m.get(t)); }
  };
}
// Layout lesson: reserve the notice area's width up front (fixed width/percent + ellipsis) and toggle content, not
// display, so neighbouring boxes never resize when a message appears. For show/hide without layout shift use
// `visibility`; but a child with its own `visibility: visible` overrides a hidden parent - use display:none + fixed
// parent height when children set their own visibility.
