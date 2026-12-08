import { randomUUID } from 'node:crypto';
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope';
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { subjectClues } from './passage-comparison.mjs';
import { isOriginalSpeech } from './archive.mjs';

export const LOOKUP_PRESET = 'haimati-lookup-reader';
export const SEARCH = 'haimati_lookup_search';
export const READ = 'haimati_lookup_read';
export const MAX_QUOTE_CODE_POINTS = 200;

export const name = 'haimati-lookup-reader';
export const inject = ['agents', 'agentPresets', 'tools', 'subagents'];

const readerScopes = new WeakSet();
const requests = new WeakMap();
const MAX_CALLS = 16;
const MAX_STEP = MAX_CALLS + 2;
const QUOTE_SIZE = 1200;
const SEARCH_PREVIEW = 320;
const SEARCH_PREVIEW_BUDGET = 3600;

export const jsonOutput = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export function lookupRequests(parent) {
  let active = requests.get(parent);
  if (!active) {
    active = new Map();
    requests.set(parent, active);
  }
  return active;
}

export function requestForChild(ctx, agent) {
  const parentId = agent.session.header.parentSession;
  const parent = parentId ? ctx.agents.get(parentId) : undefined;
  return parent && requests.get(parent)?.get(agent.id);
}

export function hasReaderScope(agent) {
  return scopeChainOf(scopeOf(agent.ctx)).some(key => readerScopes.has(key));
}

export function waitFor(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

function matchesDelegation(ctx, request, agent) {
  const { parent } = request;
  const header = agent.session.header;
  return request.authorize(parent)
    && ctx.agents.get(agent.id) === agent
    && header.id === agent.id
    && header.origin === 'subagent'
    && header.parentSession === parent.id;
}

function ownedBy(ctx, request, agent) {
  if (!matchesDelegation(ctx, request, agent)) return false;
  if (typeof ctx.subagents?.rootOf === 'function') {
    return ctx.subagents.rootOf(agent) === request.parent;
  }
  return ctx.agents.isOwnedBy(agent.id, request.parent);
}

function consume(request, ctx, exec) {
  const agent = exec.agent;
  if (!agent || agent !== request.child || !ownedBy(ctx, request, agent)) {
    throw new Error('Lookup evidence tools are available only to the active reader.');
  }
  const signal = AbortSignal.any([request.signal, exec.signal]);
  signal.throwIfAborted();
  if (request.calls >= MAX_CALLS) throw new Error('Lookup tool call limit reached.');
  request.calls++;
  return signal;
}

function boundedInteger(value, fallback, min, max) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error('Lookup integer argument is out of range.');
  }
  return number;
}

function boundedString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function validQuoteText(text) {
  return typeof text === 'string' && text.length <= MAX_QUOTE_CODE_POINTS * 2
    && text.trim() && text.isWellFormed() && [...text].length <= MAX_QUOTE_CODE_POINTS;
}

export function lookupPositionKey({ sessionId, seq, offset = 0 }) {
  return JSON.stringify(['position', sessionId, seq, offset]);
}

function archiveEntry(entry) {
  return entry && boundedString(entry.sessionId, 256) && Number.isSafeInteger(entry.seq) && entry.seq >= 0
    && boundedString(entry.role, 80) && boundedString(entry.sourceKind, 80)
    && (Number.isFinite(entry.time) || boundedString(entry.time, 80))
    && typeof entry.text === 'string';
}

function splitsSurrogatePair(text, offset) {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function excerpt(row, offset, maxSize) {
  const { sessionId, seq, role, sourceKind, time, text, eventType, representation } = row;
  let start = Math.min(offset, text.length);
  if (splitsSurrogatePair(text, start)) start--;
  let end = Math.min(start + maxSize, text.length);
  if (splitsSurrogatePair(text, end)) end--;
  return {
    sessionId, seq, role, sourceKind, time, text: text.slice(start, end),
    ...(!isOriginalSpeech(row) && { recordKind: 'archive-record',
      ...(['user', 'assistant'].includes(role) && { role: 'event', recordedRole: role }),
      ...(row.recordedRole && { recordedRole: row.recordedRole }) }),
    offset: start, truncated: start > 0 || end < text.length,
    ...(typeof eventType === 'string' ? { eventType } : {}),
    ...(typeof representation === 'string' ? { representation } : {}),
  };
}

export function boundedReadCitation(row, offset, maxSize) {
  if (!archiveEntry(row) || offset >= row.text.length) return undefined;
  const citation = excerpt(row, offset, maxSize);
  const end = citation.offset + citation.text.length;
  return end < row.text.length ? { ...citation, nextOffset: end } : citation;
}

function sourceKey({ sessionId, seq }) {
  return lookupPositionKey({ sessionId, seq });
}

export async function searchOriginalSpeech(archive, query, limit) {
  const rows = await (archive.searchSpeech ?? archive.search).call(archive, query, limit);
  return rows.filter(row => archiveEntry(row) && isOriginalSpeech(row));
}

function searchHits(rows, query, request) {
  const literal = new RegExp(RegExp.escape(query), 'giu');
  let remaining = SEARCH_PREVIEW_BUDGET;
  let whole = 0;
  return rows.map((row, index) => {
    literal.lastIndex = 0;
    const first = literal.exec(row.text)?.index;
    let last = first;
    if (first !== undefined && row.text.length > QUOTE_SIZE) {
      for (let match; (match = literal.exec(row.text));) last = match.index;
    }
    const available = remaining - (rows.length - index - 1) * 120;
    const full = first !== undefined && isOriginalSpeech(row) && whole < 2
      && row.text.length <= QUOTE_SIZE && row.text.length <= available;
    if (full) whole++;
    const separateLast = last > first && last + query.length + 40 > Math.max(0, first - 80) + SEARCH_PREVIEW;
    const firstBudget = Math.min(SEARCH_PREVIEW, separateLast ? Math.floor(available / 2) : available);
    const preview = excerpt(row, full ? 0 : Math.max(0, (first ?? 0) - Math.floor(firstBudget / 4)),
      full ? row.text.length : firstBudget);
    remaining -= preview.text.length;
    const lastBudget = Math.min(SEARCH_PREVIEW, available - preview.text.length);
    let later;
    if (separateLast) {
      const part = excerpt(row, Math.max(0, last - Math.floor(lastBudget / 4)), lastBudget);
      later = { text: part.text, offset: part.offset, matchOffset: last };
      remaining -= later.text.length;
    }
    const key = sourceKey(row);
    const prior = request.searchViews.get(key);
    request.searchViews.set(key, {
      complete: (first !== undefined && !preview.truncated) || prior?.complete,
      wholeShortSpeech: first !== undefined && !preview.truncated && isOriginalSpeech(row) && validQuoteText(preview.text)
        ? preview.text : prior?.wholeShortSpeech,
      first: Math.min(first ?? Infinity, prior?.first ?? Infinity),
      last: Math.max(last ?? -1, prior?.last ?? -1),
    });
    return {
      ...preview, ...(first === undefined ? {} : { matchOffset: first }),
      ...(later ? { lastMatch: later } : {}),
    };
  });
}

function recordRead(row, offset, request) {
  const citation = boundedReadCitation(row, offset, QUOTE_SIZE);
  if (!citation) return [];
  request.sawRecords = true;
  const ref = randomUUID();
  request.evidence.set(ref, { citation, eventLength: row.text.length });
  return [{ ref, ...citation }];
}

// Only an explicit read of the complete original speech can nominate an exchange.
async function rememberExchange(request, row, start, result, exec, signal) {
  const key = sourceKey(row);
  if ((request.reviewRead || request.indexedReview) && request.comparing && request.userWords && start === 0
    && row.role === 'user' && isOriginalSpeech(row) && validQuoteText(row.text)
    && request.openedExchanges.get(key)?.reply && !request.checkedReads?.has(key)) {
    const entry = result.entries.find(item => sourceKey(item) === key && !item.truncated && item.text === row.text);
    if (entry) {
      const citation = { ...request.evidence.get(entry.ref).citation, endOffset: row.text.length };
      if (request.indexedReview && request.pairedReplies.size > 1 && !request.preparedQuotes.size) {
        const decision = await request.indexedReview(citation, signal);
        if (decision) {
          const receipt = { ...result, reason: decision.status === 'ok' ? 'exchange_delivered' : 'exchange_needs_clarification' };
          request.finalized = { callId: exec.callId, text: JSON.stringify(receipt), citations: decision.citations, reviewedOutcome: decision };
          exec.concludeTurn();
          return receipt;
        }
      }
      if (request.reviewRead) request.pendingRead = { key, ref: entry.ref, callId: exec.callId };
    }
  }
  return result;
}

// Reuse the same semantic comparison before this reader leaves a completed
// exchange. A failed comparison is provisional; the requested search continues.
export async function reviewPendingRead(request, signal, nextKey) {
  const pending = request.pendingRead;
  if (!pending || pending.key === nextKey || request.preparedQuotes.size) return;
  const committed = request.child.session.snapshotEvents().some(event => event.type === 'tool/result'
    && event.data.message.toolCallId === pending.callId && !event.data.message.isError);
  if (!committed) return;
  request.pendingRead = undefined;
  request.checkedReads.add(pending.key);
  const original = request.evidence.get(pending.ref).citation;
  const outcome = await request.reviewRead({ ...original, endOffset: original.text.length }, signal);
  signal.throwIfAborted();
  return outcome;
}

async function deliverPendingRead(request, exec, signal, nextKey) {
  if (request.finalized) return { entries: [], reason: 'already_selected' };
  const pending = request.pendingRead;
  const outcome = await reviewPendingRead(request, signal, nextKey);
  if (!outcome) return;
  const result = { reason: outcome.status === 'ok' ? 'exchange_delivered' : 'exchange_needs_clarification',
    entries: outcome.citations.map(citation => ({ ref: pending.ref, ...citation })) };
  request.finalized = { callId: exec.callId, text: JSON.stringify(result), citations: outcome.citations, reviewedOutcome: outcome };
  exec.concludeTurn();
  return result;
}

function reviewClippedHit(row, at, request) {
  const key = sourceKey(row);
  const view = request.searchViews.get(key);
  if (!view || view.complete || request.reviewedSources.has(key)) return undefined;
  request.reviewedSources.add(key);
  const first = view.first < view.last ? Math.max(0, view.first - 80) : 0;
  const last = Math.max(at, view.last);
  const starts = row.text.length <= QUOTE_SIZE ? [0] : [first];
  if (row.text.length > QUOTE_SIZE && last + 200 > first + QUOTE_SIZE) {
    starts.push(Math.max(0, last - 80));
  }
  return { entries: starts.flatMap(offset => recordRead(row, offset, request)), reason: 'review_source_before_selection' };
}

// Give the same reader a lead. A lead has no citation ref and is never a timeout receipt.
async function contextBeforeReply(anchor, request, signal) {
  if (!request.userWords || !anchor || anchor.role !== 'assistant' || !isOriginalSpeech(anchor)
    || request.preparedQuotes.size || !request.archive.previousUserOfReply) return {};
  const key = sourceKey(anchor);
  if (request.replyContexts.has(key)) return {};
  const [row] = await waitFor(request.archive.previousUserOfReply(anchor.sessionId, anchor.seq), signal);
  signal.throwIfAborted();
  request.replyContexts.set(key, undefined);
  if (!row || !archiveEntry(row) || !isOriginalSpeech(row) || row.role !== 'user'
    || row.sessionId !== anchor.sessionId || row.seq >= anchor.seq
    || (row.sessionId === request.parent.id && row.messageId === request.questionId)) return {};
  const preview = boundedReadCitation(row, 0, SEARCH_PREVIEW);
  if (!preview) return {};
  request.replyContexts.set(key, preview);
  return { beforeReply: { replySeq: anchor.seq, candidate: preview,
    notice: 'Nearest earlier user speech, not necessarily what prompted the reply. Check the requested topic and version. Read the candidate itself to cite it; if unrelated, keep looking or report no match.' } };
}

const userWordsParameter = { type: 'boolean', description: 'Set true when seeking the user’s earlier words. Opening a relevant assistant reply also shows the nearest preceding actual user speech for comparison.' };

function readerTools(ctx, request) {
  const search = defineTool({
    name: SEARCH,
    description: 'Find one continuous literal phrase. Search separate phrases separately. Hits may show the whole short event, a matchOffset, or a lastMatch for another occurrence. Compare versions. Use read for citations. allEvents includes host records.',
    parameters: {
      userWords: userWordsParameter,
      topics: { type: 'array', items: { type: 'string' }, description: 'For a paraphrased incident supply short names for its subject, including alternative names.' },
      wordings: { type: 'array', items: { type: 'string' }, description: 'Short alternative expressions for the independent action or dispute, as either speaker might phrase it. Supply with topics to compare exchanges.' },
      query: { type: 'string', required: true, description: 'One continuous phrase as it appeared in the archive, up to 512 UTF-16 code units.' },
      limit: { type: 'integer', description: 'Maximum results, from 1 to 12 (default 8).' },
      allEvents: { type: 'boolean', description: 'Include tool results and structured host events. Defaults to false.' },
    },
    output: jsonOutput,
    async execute({ query, limit, allEvents, userWords, topics, wordings }, exec) {
      if (userWords === true) request.userWords = true;
      const signal = consume(request, ctx, exec);
      const q = query.trim();
      if (!boundedString(q, 512)) throw new Error('Invalid archive search query.');
      const max = boundedInteger(limit, 8, 1, 12);
      const delivered = await deliverPendingRead(request, exec, signal);
      if (delivered) return delivered;
      if (!request.looked && !request.located && (request.subject || request.userWords) && request.archive.comparePassages) {
        topics = subjectClues(request.userQuestion, request.subject, q, Array.isArray(topics) ? topics : []);
        if (!wordings?.length) wordings = [request.wording || request.userQuestion].filter(Boolean);
      }
      if (!allEvents && !request.located && request.archive.comparePassages && topics?.length && wordings?.length) {
        request.comparing = true;
        if (request.questionState) request.questionState.compared = true;
        const { leaders, directory } = await waitFor(request.archive.comparePassages(topics, wordings, {
          childId: request.child.id, parentId: request.parent.id, questionId: request.questionId, userQuestion: request.userQuestion, directory: true,
        }), signal);
        signal.throwIfAborted();
        const passages = leaders.map(({ user, reply, side, start }) => ({
          user: boundedReadCitation(user, side === 'user' ? start : Math.max(0, user.text.length - 190), 300),
          ...(reply && { reply: boundedReadCitation(reply, side === 'reply' ? start : 0, 250) }),
        }));
        for (const pair of passages) {
          if (pair.reply) request.pairedReplies.set(sourceKey(pair.user), pair);
        }
        const otherUserSpeech = directory.map(({ user, start }) => boundedReadCitation(user, start, 70));
        for (const preview of [...passages.flatMap(pair => [pair.user, pair.reply]), ...otherUserSpeech]) {
          if (preview && !preview.truncated && validQuoteText(preview.text)) {
            request.searchViews.set(sourceKey(preview), { complete: true, wholeShortSpeech: preview.text });
          }
        }
        request.looked = true;
        if (passages.length) request.sawRecords = true;
        if (passages.length || otherUserSpeech.length) return { passages, otherUserSpeech, notice: 'Compare the exchanges AND the otherUserSpeech directory, which includes other wordings overlooked by the ranked matches. A directory item is an independent possible start; read a promising user item by position. Check subject, action, and speaker together. If a whole short speech matches, read that user position with final:true now. For part of a speech, include its exact quote. If none match, try other clues in this reader or return no citations.' };
      }
      if (allEvents && request.comparing && request.userWords) return { hits: [], notice: 'For this spoken quotation search original speech.' };
      const search = allEvents === true
        ? request.archive.search(q, max, { allEvents: true })
        : searchOriginalSpeech(request.archive, q, max);
      const rows = await waitFor(search, signal);
      signal.throwIfAborted();
      if (!Array.isArray(rows)) throw new Error('Archive search returned invalid data.');
      const admitted = rows.filter(row => archiveEntry(row)
        && row.sessionId !== request.child.id
        && !(request.questionId && row.sessionId === request.parent.id && row.messageId === request.questionId)).slice(0, max);
      if (allEvents === true) {
        for (const row of admitted) if (!isOriginalSpeech(row)) request.recordPositions.add(sourceKey(row));
      }
      const hits = searchHits(admitted, q, request);
      for (const hit of hits) {
        if (isOriginalSpeech(hit) && request.speechLocations.size < 8) request.speechLocations.set(sourceKey(hit), hit);
      }
      if (hits.length) request.sawRecords = true;
      request.looked = true;
      const passages = [];
      if (!allEvents && request.indexedReview && request.archive.followingReply) {
        for (const row of admitted.filter(row => row.role === 'user' && isOriginalSpeech(row)).slice(0, 4)) {
          const key = sourceKey(row);
          let pair = request.pairedReplies.get(key);
          if (!pair) {
            const [answer] = await waitFor(request.archive.followingReply(row.sessionId, row.seq), signal);
            if (!answer) continue;
            pair = {user: boundedReadCitation(row, 0, 240), reply: boundedReadCitation(answer, 0, 300)};
            if (!pair.user || !pair.reply) continue;
            request.pairedReplies.set(key, pair);
          }
          passages.push(pair);
        }
      }
      return { hits, ...(passages.length && {passages}), ...(hits.length === 1 ? await contextBeforeReply(hits[0], request, signal) : {}) };
    },
  });

  const read = defineTool({
    name: READ,
    description: 'Read an event page. Use nextOffset to continue. Pass the verbatim passage as quote for a verified short ref. Set final when the verified quotes finish the whole lookup.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Known archived session ID.' },
      userWords: userWordsParameter,
      seq: { type: 'integer', required: true, description: 'Known archived event sequence, a non-negative safe integer.' },
      radius: { type: 'integer', description: 'Adjacent archived events per side, from 0 to 2 (default 0).' },
      allEvents: { type: 'boolean', description: 'Set true only when inspecting a specific host or tool event by position. Admits the named event as an archive record, not as anyone’s spoken words.' },
      offset: { type: 'integer', description: 'UTF-16 starting offset, default 0. Use nextOffset to page, or the exact occurrence offset to disambiguate quote.' },
      quote: { type: 'string', description: 'Exact passage you intend to deliver, at most 200 Unicode code points. Format and punctuation must match the archive.' },
      final: { type: 'boolean', description: 'Finish with the chosen quote, or the whole short speech if already seen in full. Set only when all requested evidence is ready.' },
    },
    output: jsonOutput,
    async execute({ sessionId, seq, radius, allEvents, offset, quote, final, userWords }, exec) {
      if (userWords === true) request.userWords = true;
      const signal = consume(request, ctx, exec);
      if (!boundedString(sessionId, 256) || !Number.isSafeInteger(seq) || seq < 0) {
        throw new Error('Invalid archive event locator.');
      }
      const adjacent = boundedInteger(radius, 0, 0, 2);
      const start = boundedInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER);
      if (quote !== undefined && !validQuoteText(quote)) throw new Error('Invalid exact lookup quotation.');
      if (request.finalized) return { entries: [], reason: 'already_selected' };
      const window = quote === undefined ? adjacent : 0;
      const rows = await waitFor(request.archive.read(sessionId, seq, window), signal);
      signal.throwIfAborted();
      if (!Array.isArray(rows) || rows.length > window * 2 + 1) {
        throw new Error('Archive read returned an invalid window.');
      }
      // A different user position is evidence the reader is actively trying to
      // compare. Let it see that exchange before deciding the first is unique.
      const requested = rows.find(row => row.sessionId === sessionId && row.seq === seq);
      if (requested?.role !== 'user' || !isOriginalSpeech(requested)) {
        const delivered = await deliverPendingRead(request, exec, signal, sourceKey({sessionId, seq}));
        if (delivered) return delivered;
      }
      if (request.comparing && request.userWords && allEvents === true && !isOriginalSpeech(requested ?? {})) {
        return { entries: [], reason: 'not_original_speech', notice: 'This lookup is for spoken words. Select a matching speaker from the exchange previews.' };
      }
      if (allEvents === true) request.recordPositions.add(sourceKey({ sessionId, seq }));
      const entries = rows.filter(row => archiveEntry(row) && row.sessionId === sessionId
        && sessionId !== request.child.id && !(request.questionId && row.sessionId === request.parent.id && row.messageId === request.questionId)
        && (isOriginalSpeech(row) || request.recordPositions.has(sourceKey(row))));
      const anchor = entries.find(row => row.seq === seq);
      if (anchor && start !== 0 && (typeof anchor.text !== 'string' || start >= anchor.text.length)) {
        throw new Error('Archive text offset is out of range.');
      }
      request.looked = true;
      if (!anchor) {
        if (rows.some(row => row?.sessionId === sessionId && row.seq === seq)) {
          request.deniedRecord = true;
          return { entries: [], reason: 'not_original_speech', notice: 'For a spoken quotation search the original speaker. Only for an explicitly requested tool or host event use allEvents on its search or positioned read.' };
        }
        return { entries: [] };
      }
      if (request.indexedReview && request.archive.followingReply && anchor.role === 'user') {
        for (const other of entries) {
          if (other.seq === seq || other.role !== 'user' || !isOriginalSpeech(other)) continue;
          const key = sourceKey(other);
          if (request.pairedReplies.has(key)) continue;
          const [answer] = await waitFor(request.archive.followingReply(sessionId, other.seq), signal);
          if (answer) {
            const user = boundedReadCitation(other, 0, 240);
            const reply = boundedReadCitation(answer, 0, 300);
            if (user && reply) request.pairedReplies.set(key, {user, reply});
          }
        }
      }
      if (request.comparing && request.userWords && isOriginalSpeech(anchor) && anchor.role === 'user'
        && request.archive.followingReply && !request.openedExchanges.has(sourceKey(anchor))) {
        const key = sourceKey(anchor);
        const alreadyShown = request.pairedReplies.has(key);
        const [reply] = await waitFor(request.archive.followingReply(sessionId, seq), signal);
        signal.throwIfAborted();
        const exchange = { user: boundedReadCitation(anchor, start, 400),
          reply: reply ? boundedReadCitation(reply, 0, 400) : null };
        request.openedExchanges.set(key, exchange);
        if (reply) request.pairedReplies.set(key, exchange);
        if (!alreadyShown) {
          return rememberExchange(request, anchor, start, { entries: recordRead(anchor, start, request), exchange,
            notice: 'Review the words together with this reply before choosing the occasion. If several exchanges fit, leave the citation empty so the user can distinguish them. A null reply means the archive has no paired answer for this speech.' }, exec, signal);
        }
      }
      if (request.priorUserQuestion && isOriginalSpeech(anchor) && anchor.text.length <= 600) {
        request.shortSources.set(sourceKey(anchor), boundedReadCitation(anchor, 0, 600));
      }
      request.readPositions.add(lookupPositionKey({ sessionId, seq, offset: start }));
      if (final === true && quote === undefined && start === 0 && isOriginalSpeech(anchor)
        && validQuoteText(anchor.text) && (request.searchViews.get(sourceKey(anchor))?.wholeShortSpeech === anchor.text
          || [...request.replyContexts.values()].some(row => row && row.sessionId === sessionId && row.seq === seq
            && !row.truncated && row.text === anchor.text)
          || [...request.evidence.values()].some(({ citation }) => citation.sessionId === sessionId
            && citation.seq === seq && citation.offset === 0 && !citation.truncated && citation.text === anchor.text))) {
        quote = anchor.text;
      }
      if (quote !== undefined) {
        if (!archiveEntry(anchor)) return { entries: [] };
        if (anchor.text.length) request.sawRecords = true;
        const at = anchor.text.indexOf(quote, start);
        if (at < 0) return { entries: [], reason: 'quote_not_found' };
        if ((offset === undefined || at !== start) && anchor.text.indexOf(quote, at + 1) !== -1) {
          return { entries: [], reason: 'ambiguous_quote' };
        }
        const context = reviewClippedHit(anchor, at, request);
        if (context) return context;
        const endOffset = at + quote.length;
        const citation = {
          ...excerpt(anchor, at, quote.length), endOffset,
          ...(endOffset < anchor.text.length ? { nextOffset: endOffset } : {}),
        };
        const ref = randomUUID();
        request.evidence.set(ref, { citation });
        request.preparedQuotes.set(JSON.stringify([sessionId, seq, at, endOffset]), citation);
        const result = { entries: [{ ref, ...citation }] };
        if (final === true && request.preparedQuotes.size <= request.limit) {
          request.finalized = {
            callId: exec.callId,
            text: JSON.stringify(result),
            citations: [...request.preparedQuotes.values()],
          };
          exec.concludeTurn();
        }
        return result;
      }
      request.reviewedSources.add(sourceKey(anchor));
      return rememberExchange(request, anchor, start, { entries: entries.flatMap(row => recordRead(row, row.seq === seq ? start : 0, request)),
        ...(start === 0 ? await contextBeforeReply(anchor, request, signal) : {}) }, exec, signal);
    },
  });

  return [search, read];
}

export function apply(ctx) {
  const scope = scopeOf(ctx);
  if (!scope) throw new Error('The lookup reader must be mounted inside its dedicated agent preset.');
  ctx.effect(() => {
    readerScopes.add(scope);
    return () => readerScopes.delete(scope);
  });

  ctx.on('agent/created', ({ agent, source }) => {
    const request = requestForChild(ctx, agent);
    if (source !== 'startup' || !request || request.signal.aborted || request.child
      || ctx.agentPresets.composedPreset(agent.ctx) !== LOOKUP_PRESET || !matchesDelegation(ctx, request, agent)
      || (typeof ctx.subagents.rootOf !== 'function' && !ctx.agents.isOwnedBy(agent.id, request.parent))) {
      throw new Error('This lookup reader accepts only a new, owned one-time delegation.');
    }

    // rc.5 registers the live owner after agent/created. The first model step and
    // every archive tool execution below require that live owner before any read.
    const local = agent.ctx;
    local.tools.restrict({ allow: [] });
    local.tools.setExecutor(new NativeToolExecutor(local, () => 1));
    const definitions = readerTools(ctx, request);
    for (const definition of definitions) local.tools.register(definition);
    request.child = agent;

    local.on('agent/pre-step', ({ turn, step, messages }, next) => {
      const current = local.tools.definitions(agent);
      const hasOtherInput = messages.some(message => message.source?.kind === 'agent-message'
        || (message.source?.kind === 'user' && (step !== 1
          || message.content.length !== 1 || message.content[0].text !== request.prompt)));
      if (request.signal.aborted || !ownedBy(ctx, request, agent) || turn !== 1 || step > MAX_STEP
        || hasOtherInput || current.length !== definitions.length
        || definitions.some(definition => !current.includes(definition))) {
        return { kind: 'reject' };
      }
      return next();
    });
  });
}
