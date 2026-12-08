/**
 * Детерминированный ГПСЧ (Mulberry32) для воспроизводимых сценариев и тестов причинности.
 */

export function createRng(seed = 20261208) {
  let state = (Number(seed) >>> 0) || 1;

  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function int(min, max) {
    const low = Math.ceil(min);
    const high = Math.floor(max);
    if (high <= low) return low;
    return low + Math.floor(next() * (high - low + 1));
  }

  function pickWeighted(entries) {
    let total = 0;
    for (const entry of entries) {
      if (entry.weight > 0) total += entry.weight;
    }
    if (total <= 0) return entries[0] ? entries[0].item : null;
    let target = next() * total;
    for (const entry of entries) {
      if (entry.weight <= 0) continue;
      target -= entry.weight;
      if (target <= 0) return entry.item;
    }
    return entries[entries.length - 1]?.item ?? null;
  }

  return { next, int, pickWeighted };
}
