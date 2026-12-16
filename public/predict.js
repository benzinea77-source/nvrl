'use strict';

/*
 * Colour tool logic. Shared by the server (require) and the browser (window.NVRLPredict).
 * It blends signals used by open-source dice trackers:
 *   1. repeat rule from the userscript (two equal colours -> missing colour)
 *   2. pattern match: what followed earlier 3-dice windows with the same shape
 *   3. hot colour in the last 30 dice
 *   4. overdue colour (longest gap since it last showed)
 *   5. recency-weighted frequency (half-life 20 dice)
 * Every blend is still a guess on a fair roll: each colour stays 1 in 6.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NVRLPredict = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

  function validRows(history) {
    const rows = [];
    if (!Array.isArray(history)) return rows;
    for (const item of history) {
      const row = item && Array.isArray(item.row) ? item.row : null;
      if (!row) continue;
      const clean = [];
      for (const v of row) {
        if (Number.isInteger(v) && v >= 0 && v < COLORS.length) clean.push(v);
      }
      if (clean.length) rows.push(clean);
    }
    return rows;
  }

  function tally(stream) {
    const counts = new Array(COLORS.length).fill(0);
    for (const c of stream) counts[c] += 1;
    return counts;
  }

  function topIndex(counts) {
    let pick = 0;
    for (let c = 1; c < counts.length; c += 1) if (counts[c] > counts[pick]) pick = c;
    return pick;
  }

  function shapeOf(a, b, c) {
    if (a === b && b === c) return 'aaa';
    if (a === b || a === c || b === c) return 'aab';
    return 'abc';
  }

  function predictColor(inputs, history) {
    const dice = [];
    for (const v of Array.isArray(inputs) ? inputs : []) {
      const i = COLORS.indexOf(String(v || '').toLowerCase());
      if (i >= 0) dice.push(i);
    }

    const stream = [];
    for (const row of validRows(history)) stream.push(...row);
    const counts = tally(stream);
    const signals = [];

    /* 1. userscript repeat rule */
    const inCounts = new Array(COLORS.length).fill(0);
    for (const d of dice) inCounts[d] += 1;
    const majority = inCounts.findIndex((n) => n >= 2);
    let patternPick = null;
    if (majority >= 0) {
      let best = -1;
      for (let c = 0; c < COLORS.length; c += 1) {
        if (inCounts[c] === 0 && (best < 0 || counts[c] < counts[best])) best = c;
      }
      patternPick = best >= 0 ? best : majority;
      signals.push({
        key: 'pattern',
        label: 'Repeat rule',
        pick: COLORS[patternPick],
        weight: 2,
        detail: 'two or more dice match, so it picks the missing colour',
      });
    } else if (dice.length === 3) {
      if (stream.length) {
        let best = 0;
        for (let c = 1; c < COLORS.length; c += 1) if (counts[c] < counts[best]) best = c;
        patternPick = best;
        signals.push({
          key: 'pattern',
          label: 'Repeat rule',
          pick: COLORS[patternPick],
          weight: 2,
          detail: 'all three differ, so it picks the least seen colour in your history',
        });
      } else {
        patternPick = dice[0];
        signals.push({
          key: 'pattern',
          label: 'Repeat rule',
          pick: COLORS[patternPick],
          weight: 2,
          detail: 'all three differ and there is no history yet, so it picks die 1',
        });
      }
    }

    /* 2. pattern match on earlier rolls with the same shape */
    if (stream.length >= 4 && dice.length === 3) {
      const target = shapeOf(dice[0], dice[1], dice[2]);
      const nextCounts = new Array(COLORS.length).fill(0);
      let windows = 0;
      for (let i = 0; i + 3 < stream.length; i += 1) {
        if (shapeOf(stream[i], stream[i + 1], stream[i + 2]) !== target) continue;
        nextCounts[stream[i + 3]] += 1;
        windows += 1;
      }
      if (windows >= 3) {
        const pick = topIndex(nextCounts);
        const total = nextCounts.reduce((a, b) => a + b, 0);
        signals.push({
          key: 'markov',
          label: 'Pattern match',
          pick: COLORS[pick],
          weight: 2,
          detail: `${nextCounts[pick]} of ${total} earlier ${target} windows were followed by ${COLORS[pick]}`,
        });
      }
    }

    if (stream.length) {
      /* 3. hot colour in the last 30 dice */
      const recent = stream.slice(-30);
      const recentCounts = tally(recent);
      const hot = topIndex(recentCounts);
      signals.push({
        key: 'hot',
        label: 'Hot colour',
        pick: COLORS[hot],
        weight: 1,
        detail: `${recentCounts[hot]} of the last ${recent.length} dice`,
      });

      /* 4. overdue colour: longest gap since it last showed */
      let bestGap = -1;
      let overdue = 0;
      for (let c = 0; c < COLORS.length; c += 1) {
        let gap = stream.length;
        for (let i = stream.length - 1; i >= 0; i -= 1) {
          if (stream[i] === c) { gap = stream.length - 1 - i; break; }
        }
        if (gap > bestGap || (gap === bestGap && counts[c] < counts[overdue])) {
          bestGap = gap;
          overdue = c;
        }
      }
      signals.push({
        key: 'overdue',
        label: 'Overdue colour',
        pick: COLORS[overdue],
        weight: 1,
        detail: `not seen for ${bestGap} dice`,
      });

      /* 5. recency-weighted frequency, half-life 20 dice */
      const weights = new Array(COLORS.length).fill(0);
      for (let i = stream.length - 1; i >= 0; i -= 1) {
        weights[stream[i]] += 0.5 ** ((stream.length - 1 - i) / 20);
      }
      const recency = topIndex(weights);
      signals.push({
        key: 'recency',
        label: 'Recent weight',
        pick: COLORS[recency],
        weight: 1,
        detail: `most weighted colour over ${stream.length} dice`,
      });
    }

    const scores = new Array(COLORS.length).fill(0);
    for (const s of signals) scores[COLORS.indexOf(s.pick)] += s.weight;
    let pick = topIndex(scores);
    if (patternPick !== null && scores[patternPick] === scores[pick]) pick = patternPick;

    const agree = signals.filter((s) => s.pick === COLORS[pick]).length;
    const names = signals.filter((s) => s.pick === COLORS[pick]).map((s) => s.label.toLowerCase());
    const rule = signals.length
      ? `${agree} of ${signals.length} signals point to ${COLORS[pick]} (${names.join(', ')})`
      : 'no data yet, so it picks red';

    return {
      guess: COLORS[pick],
      rule,
      signals: signals.map((s) => ({ key: s.key, label: s.label, pick: s.pick })),
      agreement: { agree, total: signals.length },
      chance: 1 / 6,
    };
  }

  return { predictColor, COLORS };
});
