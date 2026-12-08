// Rank possible starting points. Only the reader can decide whether a passage answers the question.
const segmenter = new Intl.Segmenter('zh', {granularity: 'word'});

function clues(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(v => typeof v === 'string')
    .map(v => v.trim().toLowerCase().slice(0, 48)).filter(Boolean))].slice(0, 10);
}

// Recover short names shared by the actual question and the proposed subject. A generated
// description often includes words that no message contains as one literal string.
export function subjectClues(question, subject, search, supplied = []) {
  const seeds = clues([subject, ...supplied, search]);
  const source = (question ?? '').toLowerCase();
  const shared = [];
  for (const seed of seeds) {
    for (let index = 0; index < seed.length; index++) {
      let length = 0;
      while (length < 12 && index + length < seed.length &&
        /[\p{L}\p{N}]/u.test(seed[index + length]) &&
        source.includes(seed.slice(index, index + length + 1))) length++;
      if (length < 2) continue;
      shared.push(seed.slice(index, index + length));
      index += length - 1;
    }
  }
  // A copied phrase may include a grammatical suffix. Keep independently segmented
  // words as additional search anchors when the complete phrase is absent in the archive.
  const tokens = [];
  for (const part of shared) {
    for (const word of segmenter.segment(part)) {
      if (word.isWordLike && word.segment.length >= 2) tokens.push(word.segment);
    }
  }
  return clues([...supplied, ...shared, ...tokens, search, subject]);
}

function fragments(words) {
  const parts = new Map();
  for (const word of words) {
    parts.set(word, Math.max(parts.get(word) ?? 0, 2.5));
    for (const [run] of word.matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)) {
      const chars = [...run];
      for (let size = 1; size <= Math.min(3, chars.length); size++) {
        for (let i = 0; i + size <= chars.length; i++) {
          const part = chars.slice(i, i + size).join('');
          parts.set(part, Math.max(parts.get(part) ?? 0, size === 1 ? 0.12 : size * 0.65));
        }
      }
    }
  }
  return parts;
}

export function rankPassages(pairs, subjects, variants, limit = 8, retainSharedSubjects = false) {
  const actions = clues(variants);
  const supplied = clues(subjects);
  // A guessed action can appear among topic aliases. Keep subject names distinct when possible.
  const independent = supplied.filter(topic => !actions.some(action => action.length <= 12 && !/\s/u.test(action) && action.includes(topic)));
  const topics = !retainSharedSubjects && independent.length ? independent : supplied;
  const wording = fragments(actions);
  if (!topics.length || !wording.size) return [];
  const freq = new Map();
  const found = [];
  for (const pair of pairs) {
    // Score short windows per exchange so a distant occurrence in a long answer does not bind two topics.
    const user = pair.user.text.toLowerCase(), reply = pair.reply?.text.toLowerCase() ?? '';
    const spans = [];
    for (const [side, text] of [['user', user], ['reply', reply]]) {
      for (const topic of topics) {
        const index = text.indexOf(topic);
        if (index < 0) continue;
        const start = Math.max(0, index - 120);
        const near = text.slice(start, index + topic.length + 140);
        const opposing = side === 'user' ? reply.slice(0, 190) : user.slice(-190);
        spans.push({side, start, near, opposing, topic});
      }
    }
    if (!spans.length) continue;
    const seen = new Set();
    for (const span of spans) {
      span.matches = [];
      for (const [part, weight] of wording) {
        if (span.topic.includes(part)) continue;
        const same = span.near.includes(part);
        if (!same && !span.opposing.includes(part)) continue;
        seen.add(part);
        span.matches.push([part, weight * (same ? (span.opposing.includes(part) ? 1.8 : 1) : 0.5)]);
      }
    }
    for (const part of seen) freq.set(part, (freq.get(part) ?? 0) + 1);
    found.push({pair, spans});
  }
  const ranked = found.map(({pair, spans}) => {
    let score = -1, userScore = -1, best;
    for (const span of spans) {
      const sum = span.matches.reduce((total, [part, weight]) =>
        total + weight * Math.log1p(found.length / freq.get(part)), 0);
      const value = sum / (1 + Math.log1p(pair.user.text.length / 110) * 0.35);
      if (span.side === 'user' && span.topic === topics[0]) userScore = Math.max(userScore, value);
      if (value > score) { score = value; best = span; }
    }
    return { ...pair, score, side: best.side, start: best.start, userScore };
  });
  ranked.sort((a,b) => b.score - a.score || b.user.time - a.user.time);
  // Give exchanges where the requested speaker names the topic a share of the preview budget.
  const fromSpeaker = ranked.filter(hit => hit.userScore > 0).sort((a,b) => b.userScore - a.userScore).slice(0, Math.ceil(limit / 2));
  return [...new Set([...fromSpeaker, ...ranked])].slice(0, limit);
}
