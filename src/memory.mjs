import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { noteFile } from './identities.mjs';
import { isAbsolute } from 'node:path';
import { shortlistConversationNotes } from './conversation-recall.mjs';
import { groundingContext, groundNote } from './note-grounding.mjs';

const rememberName = 'haimati_remember';
const restoreName = 'haimati_restore';
const kinds = ['note', 'entrust'];
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const PROGRESS_CUE = /下一(?:步|件)|接下来|待办|尚未|还(?:没|需|要|差|得)|没(?:做完|定稿|排完)|先(?:搁|停)|等.{0,32}(?:到|好|完|来|后|再|才能)|\b(?:next step|pending|left to do|waiting for)\b/iu;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const success = (id, extra) => ({ ok: true, id, ...extra });
const failure = (code, error, id, details) => ({ ok: false, code, error, ...(id === undefined ? {} : { id }), ...details });
const hasPair = entry => nonempty(entry.object) && nonempty(entry.aspect);
const label = value => value.normalize('NFC').trim();
const samePair = (left, right) => hasPair(left) && hasPair(right)
  && label(left.object) === label(right.object) && label(left.aspect) === label(right.aspect);
const now = () => new Date().toISOString();

const output = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      id: { type: 'string' },
      supersedes: { type: 'string' },
      replacementId: { type: 'string' },
      candidateIds: { type: 'array', items: { type: 'string' } },
      sourceCandidateSeqs: { type: 'array', items: { type: 'integer' } },
      code: { type: 'string' },
      notice: { type: 'string' },
      error: { type: 'string' },
      savedText: { type: 'string' },
      quoteSource: { type: 'object', additionalProperties: false, required: ['sessionId', 'seq', 'messageId'],
        properties: { sessionId: { type: 'string' }, seq: { type: 'integer' }, messageId: { type: 'string' } } },
    },
  },
  render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
};

function pointer(sessionId, event, sourceKind, message) {
  return {
    sessionId, seq: event.seq, time: event.time, eventType: event.type, sourceKind,
    ...(message?.id === undefined ? {} : { messageId: message.id }),
  };
}

/** Record positions from accepted host events in the current turn. Tool arguments never supply provenance. */
function trackSources(ctx, isMain) {
  const turns = new WeakMap();
  const recentUsers = new WeakMap();
  ctx.on('session/event', (session, event) => {
    if (!isMain(session.id)) return;
    if (event.type === 'turn/start') {
      turns.set(session, { turn: event.data.turn, users: [], formation: null, calls: new Map(), receipts: new Map() });
      return;
    }
    if (event.type === 'turn/end') {
      turns.delete(session);
      return;
    }
    const current = turns.get(session);
    if (!current) return;

    if (event.type === 'user/message' && event.data.role === 'user' && event.data.source?.kind === 'user') {
      current.users.push(pointer(session.id, event, 'user', event.data));
      if (event.surfaceOp === 'append') {
        const rows = recentUsers.get(session) ?? new Map();
        rows.set(event.data.id, event);
        if (rows.size > 8) rows.delete(rows.keys().next().value);
        recentUsers.set(session, rows);
      }
    } else if (event.type === 'assistant/message') {
      current.calls.clear();
      const { message, step } = event.data;
      current.formation = message.source?.kind === 'model'
        ? { position: pointer(session.id, event, 'model', message), content: message.content, users: [...current.users], step }
        : null;
    } else if (event.type === 'tool/call' && event.data.turn === current.turn
        && event.data.step === current.formation?.step) {
      current.calls.set(event.data.callId, { name: event.data.name, position: pointer(session.id, event, 'tool') });
    }
  });

  return (exec, toolName) => {
    const session = exec.agent.session;
    const current = turns.get(session);
    const formation = current?.formation;
    const ownsCall = (id, name) => formation?.content.some(block =>
      block.type === 'tool-call' && block.id === id && block.name === name);
    const direct = ownsCall(exec.callId, toolName);
    const nested = !direct && exec.rootCallId !== exec.callId && ownsCall(exec.rootCallId, 'run_code');
    const invocation = current?.calls.get(exec.callId);
    const model = direct || nested ? formation.position : null;
    const users = direct || nested ? formation.users : [];
    const user = users.length === 1 ? users[0] : null;
    const source = {
      sessionId: session.id,
      callId: typeof exec.callId === 'string' ? exec.callId : null,
      user,
      formation: model,
      invocation: invocation?.name === toolName ? invocation.position : null,
      status: users.length > 1 ? 'ambiguous' : user ? 'located' : 'pending',
      ...(users.length > 1 ? { userCandidates: users } : {}),
    };
    return { source, receipts: model ? current.receipts : undefined, recentUsers: recentUsers.get(session) };
  };
}

function readState(filename) {
  return readFile(filename, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return { version: 1, openingId: null, notes: [] };
    throw error;
  }).then(state => {
    if (!object(state) || state.version !== 1 || !Array.isArray(state.notes)) {
      throw new Error('Invalid memory store.');
    }
    const ids = new Set();
    const replaced = new Set();
    for (const note of state.notes) {
      if (!object(note) || !nonempty(note.id) || ids.has(note.id) || !nonempty(note.text)
          || !kinds.includes(note.kind) || !nonempty(note.createdAt) || !object(note.source)
          || typeof note.inheritedOpening !== 'boolean'
          || ((note.object !== undefined || note.aspect !== undefined) && !hasPair(note))
          || (note.supersedes !== null && !ids.has(note.supersedes))
          || (note.reversal !== null && (!note.supersedes || !object(note.reversal)))) {
        throw new Error('Invalid memory note.');
      }
      if (note.supersedes && !note.reversal) {
        if (replaced.has(note.supersedes)) throw new Error('Conflicting replacements in memory store.');
        replaced.add(note.supersedes);
      }
      ids.add(note.id);
    }
    if (state.openingId !== null && (!ids.has(state.openingId) || replaced.has(state.openingId))) {
      throw new Error('Invalid opening selection.');
    }
    return state;
  });
}

function activeNotes(state) {
  const replaced = new Set(state.notes.filter(note => note.supersedes && !note.reversal).map(note => note.supersedes));
  return state.notes.filter(note => !replaced.has(note.id));
}

function sameInvocation(a, b) {
  return b.formation !== null && b.callId !== null && a?.sessionId === b.sessionId
    && a.callId === b.callId && a.formation?.seq === b.formation.seq;
}

function replacementTarget(state, args) {
  const { supersedes, replaceCurrent } = args;
  if (!replaceCurrent && supersedes === undefined) return {};

  const active = activeNotes(state);
  if (!replaceCurrent) {
    const target = active.find(note => note.id === supersedes);
    if (!target) {
      const exists = state.notes.some(note => note.id === supersedes);
      return { error: exists
        ? failure('already_superseded', '该重点已经被取代，请核对当前有效的重点。', supersedes)
        : failure('not_found', '找不到要更正的重点。', supersedes) };
    }
    if (hasPair(args) && hasPair(target) && !samePair(args, target)) {
      return { error: failure('target_conflict', '旧 ID 的对象或方面与本次不同。请核对旧 ID 和标签，或将这件事单独写入。', supersedes) };
    }
    return { target };
  }

  const candidates = active.filter(note => samePair(args, note));
  if (candidates.length === 0) {
    return { error: failure('not_found', '此对象和方面没有有效旧条。请核对标签，或查证后仅按旧 ID 更正。', supersedes) };
  }
  if (candidates.length > 1) {
    return { error: failure('ambiguous_target', '同一对象和方面有多条有效重点。请核对原话，确认后仅按旧 ID 更正。', supersedes,
      { candidateIds: candidates.map(note => note.id) }) };
  }

  const [target] = candidates;
  if (supersedes !== undefined && supersedes !== target.id) {
    return { error: failure('target_conflict', '旧 ID 与对象和方面指向不同条目。请核对后选定唯一目标。', supersedes,
      { candidateIds: [target.id] }) };
  }
  if (target.source.status !== 'located') {
    return { error: failure('target_source_unresolved', '旧条出处待核。请查原话并确认后，仅按旧 ID 更正。', target.id) };
  }
  return { target };
}

function savedReceipt(note) {
  if (note.grounding === 'user_quote') return success(note.id, {
    code: 'saved_user_quote', savedText: note.text, quoteSource: note.quoteSource,
    notice: note.methodMessageId ? '已分别保存助手当时的原句节选和用户随后答复的原话。'
      : '已单独保存 savedText 里的原话。回应时按这句话说清留下的事即可。',
  });
  if (note.grounding === 'excerpt') return success(note.id, { code: 'saved_excerpt', savedText: note.text });
  return success(note.id, note.supersedes ? { supersedes: note.supersedes } : undefined);
}

function inspectDraft(state, args, source) {
  const prior = state.notes.find(note => sameInvocation(note.source, source));
  if (prior) return savedReceipt(prior);

  const { target, error } = replacementTarget(state, args);
  if (error) return error;
  if (target && source.status === 'ambiguous') {
    return failure('source_ambiguous', '本轮有多条用户原话。请先核对来源，待用户在单独一轮明确改口后重试。', target.id,
      { sourceCandidateSeqs: source.userCandidates.map(candidate => candidate.seq) });
  }
  if (args.replaceCurrent && source.status !== 'located') {
    return failure('source_unresolved', '本轮缺少可定位的用户改口。请在用户明确改口后重试，或先单独记下待核内容。', target.id);
  }

  return { target };
}

function remember(state, args, source, target, reviewed) {
  const quoted = reviewed.decision === 'user_quote';
  if (quoted) {
    const prior = state.notes.find(note => note.grounding === 'user_quote'
      && note.quoteSource?.sessionId === reviewed.quoteSource.sessionId && note.quoteSource.seq === reviewed.quoteSource.seq
      && note.methodMessageId === reviewed.methodMessageId && note.method === reviewed.method);
    if (prior) return savedReceipt(prior);
    // The user's own words are a separate note, independent of every draft label and selector.
    args = { text: (reviewed.method ? '助手当时的原话（节选）：' + reviewed.method + '\n' : '') + '用户原话：' + reviewed.text };
    target = undefined;
  }
  const supersedes = target?.id ?? null;
  const labels = hasPair(args) ? args : target;

  const selectedOld = supersedes !== null && supersedes === state.openingId;
  const inheritedOpening = selectedOld && args.opening === undefined;
  const id = randomUUID();
  const note = {
    id,
    text: args.text,
    kind: args.kind ?? 'note',
    ...(quoted && { grounding: 'user_quote', quoteSource: reviewed.quoteSource }),
    ...(reviewed.method && { method: reviewed.method, methodMessageId: reviewed.methodMessageId }),
    ...(labels && hasPair(labels) ? { object: label(labels.object), aspect: label(labels.aspect) } : {}),
    createdAt: now(),
    source,
    supersedes,
    reversal: null,
    inheritedOpening,
  };
  state.notes.push(note);
  if (args.opening === true || inheritedOpening) state.openingId = id;
  else if (selectedOld) state.openingId = null;
  return { ...savedReceipt(note), changed: true };
}

function restore(state, id, source) {
  const alreadyDone = state.notes.find(note => note.supersedes === id && sameInvocation(note.reversal?.source, source));
  if (alreadyDone) return success(id, { replacementId: alreadyDone.id });
  if (!state.notes.some(note => note.id === id)) return failure('not_found', '找不到要恢复的旧重点。', id);

  const replacement = state.notes.find(note => note.supersedes === id && !note.reversal);
  if (!replacement) return failure('not_superseded', '该重点没有可以撤销的替代关系。', id);
  replacement.reversal = { at: now(), source };
  if (replacement.inheritedOpening && state.openingId === replacement.id) state.openingId = id;
  return { ...success(id, { replacementId: replacement.id }), changed: true };
}

function words(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  return new Set(Array.from(segmenter.segment(normalized))
    .filter(part => part.isWordLike).map(part => part.segment));
}

function matchingNotes(notes, text, limit, textOf = note => note.text) {
  const query = words(text);
  if (query.size === 0) return [];
  return notes.map((note, order) => {
    const terms = words(textOf(note));
    let score = 0;
    for (const term of query) {
      if (terms.has(term)) score += term.length;
    }
    return { note, order, score };
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.order - a.order)
    .slice(0, limit)
    .map(entry => entry.note);
}

function ordinaryOpeningNotes(state, question) {
  const notes = activeNotes(state);
  const limit = 4;
  if (notes.length <= limit) return notes;
  const matches = matchingNotes(notes, question, 2,
    note => [note.text, note.object, note.aspect].filter(Boolean).join('\n'));
  const latestOnTopic = notes.findLast(note => hasPair(note)
    && matches.some(match => hasPair(match) && label(note.object) === label(match.object)));
  const progress = notes.filter(note => PROGRESS_CUE.test(note.text)).slice(-2).reverse();
  // Keep recent updates and pending tasks in view even without a shared word.
  const priority = [
    matches[0], latestOnTopic, progress[0], notes.at(-1), matches[1], progress[1], ...notes.slice(-limit).reverse(),
  ];
  const candidates = new Set();
  for (const note of priority) {
    if (note) candidates.add(note);
    if (candidates.size === limit) break;
  }
  return notes.filter(note => candidates.has(note));
}

function openingContext(state, question, owned) {
  const selectedIndex = state.notes.findIndex(note => note.id === state.openingId);
  if (selectedIndex === -1) return { selected: null, ordinary: ordinaryOpeningNotes(state, question) };
  const selected = state.notes[selectedIndex];
  const sessionId = selected.source.sessionId;
  if (!nonempty(sessionId)) return { selected, later: [] };
  const active = new Set(activeNotes(state));
  // The store appends in commit order. Do not infer succession from clocks or IDs.
  const later = state.notes.slice(selectedIndex + 1)
    .filter(note => active.has(note) && (note.source.sessionId === sessionId || owned?.has(note.source.sessionId)));
  if (later.length <= 3) return { selected, later };
  const relevant = matchingNotes(later, question + '\n' + selected.text, 2);
  const candidates = new Set([...relevant, later.at(-1)]);
  return { selected, later: later.filter(note => candidates.has(note)) };
}

export function createMemory(ctx, api, config = {}) {
  if (!isAbsolute(api.root)) throw new TypeError('Memory data root must be absolute.');
  function fileFor(identity) {
    if (api.identities && (!identity || api.identities.get(identity.id) !== identity)) throw new Error('Unknown memory identity');
    return noteFile(api.root, identity, config.legacyMemoryOwner);
  }
  const sourceFor = trackSources(ctx, id => api.isMain(id));
  const shutdown = new AbortController();
  let disposed = false;
  const writes = new Map();

  function isMainAgent(agent) {
    const session = agent?.session;
    return !disposed && typeof session?.id === 'string'
      && session.header?.origin !== 'subagent'
      && (session.header?.delegationDepth ?? 0) === 0
      && (agent.options?.subagentDepth ?? 0) === 0
      && api.isMain(session.id);
  }

  function transaction(exec, id, change) {
    if (!isMainAgent(exec?.agent)) {
      return Promise.resolve(failure('not_main', '只有主会话可以操作重点记忆。', id));
    }
    const filename = fileFor(api.identityFor?.(exec.agent.session.id));
    const previous = writes.get(filename) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (!isMainAgent(exec.agent) || exec.signal?.aborted) {
        return failure('cancelled', '本次操作在提交前已取消。', id);
      }
      try {
        const state = await readState(filename);
        const { changed, ...result } = change(state);
        if (changed) {
          if (!isMainAgent(exec.agent) || exec.signal?.aborted) return failure('cancelled', '本次操作在提交前已取消。', id);
          await writeFileAtomic(filename, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, dirMode: 0o700 });
        }
        return result;
      } catch {
        return failure('storage_failed', '未能读取或提交重点存储，请核查后重试。', id);
      }
    });
    writes.set(filename, operation.then(() => {}, () => {}));
    return operation;
  }

  function writeNote(exec, args) {
    if (!isMainAgent(exec?.agent)) return failure('not_main', '只有主会话可以操作重点记忆。', args.supersedes);
    const { source, receipts, recentUsers } = sourceFor(exec, rememberName);
    const evidence = groundingContext(exec.agent.session, source, recentUsers);
    const key = JSON.stringify([source.user?.seq, source.userCandidates?.map(row => row.seq), evidence.archivedUserQuotes,
      args.text, args.kind ?? 'note', args.opening, args.object, args.aspect, args.supersedes, args.replaceCurrent]);
    if (receipts?.has(key)) return receipts.get(key);
    const operation = (async () => {
      const initial = await transaction(exec, args.supersedes, state => inspectDraft(state, args, source));
      if (initial.ok !== undefined) return initial;
      const signal = exec.signal ? AbortSignal.any([exec.signal, shutdown.signal]) : shutdown.signal;
      const reviewed = source.formation ? await groundNote(ctx, { agent: exec.agent, signal }, args, evidence, initial.target)
        : { decision: 'skip' };
      if (signal.aborted || reviewed.decision === 'cancelled') return failure('cancelled', '本次操作在提交前已取消。');
      if (reviewed.decision === 'skip' || reviewed.decision === 'unavailable') {
        return failure(reviewed.decision === 'skip' ? 'not_grounded' : 'grounding_unavailable',
          '这条重点本轮未写入，现有记录保留。继续正常接话即可，无需重试或另请用户确认。');
      }
      // The model call holds no file transaction. Verify the current entity again at commit.
      return transaction(exec, args.supersedes, state => {
        const current = inspectDraft(state, args, source);
        if (current.ok !== undefined) return current;
        if (current.target?.id !== initial.target?.id) {
          return failure('target_conflict', '核对期间对应旧条已变化，本次未写入。');
        }
        return remember(state, args, source, current.target, reviewed);
      });
    })();
    if (receipts) {
      if (receipts.size >= 32) receipts.delete(receipts.keys().next().value);
      receipts.set(key, operation);
      operation.then(result => {
        if (!result.ok && !['not_grounded', 'grounding_unavailable'].includes(result.code)
          && receipts.get(key) === operation) receipts.delete(key);
      });
    }
    return operation;
  }

  const when = ({ agent }) => isMainAgent(agent);
  ctx.tools.register({
    name: rememberName,
    description: '你可以主动写下值得接续的事实、自己的承诺和下一步，也可记下用户的明确托付。用户确认对象就记对象；当他自己说清这次的做法，你可以当场记住。分清上一次的行动、当时的打算和本次已做的事。可给出对象和方面。用户明确改口时，用旧重点 id，或给对象、方面并设 replaceCurrent=true。若作为开场，请写一句自己的话，包含承诺、停点与已说过的下一步。回执的 savedText 是实际保存的正文，quoteSource 定位用户原话。若同时保留了你提出的做法，正文会把你的原句节选和用户的答复分开注明；未写入时继续正常接话。',
    parameters: {
      text: { type: 'string', required: true, description: '助手亲笔写下的重点正文。' },
      kind: { type: 'string', enum: kinds, description: 'note 为亲笔重点，entrust 为用户托付。默认 note。' },
      opening: { type: 'boolean', description: '是否选作开场的一句。更正已经选中的重点时，省略即随更正更新，false 则清除旧选择。' },
      supersedes: { type: 'string', description: '被更正的当前有效重点 id。' },
      object: { type: 'string', description: '重点涉及的对象，与 aspect 一起提供。' },
      aspect: { type: 'string', description: '对象的具体方面，例如交付日期或交付方式。' },
      replaceCurrent: { type: 'boolean', description: '用户明确改口时设为 true，按对象和方面查找唯一且出处明确的有效旧条。' },
    },
    output,
    execute(args, exec) {
      if (!object(args) || !nonempty(args.text)
          || (args.kind !== undefined && !kinds.includes(args.kind))
          || (args.opening !== undefined && typeof args.opening !== 'boolean')
          || (args.supersedes !== undefined && !nonempty(args.supersedes))
          || (args.replaceCurrent !== undefined && typeof args.replaceCurrent !== 'boolean')) {
        return failure('invalid_arguments', 'text 必须是非空正文，kind、opening、supersedes 和 replaceCurrent 须符合工具参数。');
      }
      if ((args.object !== undefined || args.aspect !== undefined || args.replaceCurrent) && !hasPair(args)) {
        return failure('invalid_arguments', '请同时提供非空的 object（对象）和 aspect（方面），或省略标签并关闭 replaceCurrent。');
      }
      return writeNote(exec, args);
    },
  }, { when });
  ctx.tools.register({
    name: restoreName,
    description: '按旧重点 id 撤销一次误替代并恢复旧重点。两条正文、各自出处和撤销记录都会保留。',
    parameters: {
      id: { type: 'string', required: true, description: '要恢复的旧重点 id。' },
    },
    output,
    execute(args, exec) {
      if (!object(args) || !nonempty(args.id)) return failure('invalid_arguments', '请提供要恢复的旧重点 id。');
      if (!isMainAgent(exec?.agent)) return failure('not_main', '只有主会话可以操作重点记忆。', args.id);
      const { source } = sourceFor(exec, restoreName);
      return transaction(exec, args.id, state => restore(state, args.id, source));
    },
  }, { when });
  ctx.effect(() => () => {
    disposed = true;
    shutdown.abort();
    // Keep the directory lease until an atomic replacement already underway settles.
    return Promise.all(writes.values());
  });

  function forIdentity(identity) {
    const filename = fileFor(identity);
    async function read(action, fallback) {
      try {
        await writes.get(filename);
        return action(await readState(filename));
      } catch {
        // A storage error must not block preparing an ordinary chat turn.
        return fallback;
      }
    }

    return {
      opening: () => read(state => state.notes.find(note => note.id === state.openingId) ?? null, null),
      knownNoteIds: ids => read(state => state.notes.filter(note => ids.has(note.id)).map(note => note.id), []),
      openingContext: question => read(state => openingContext(state, question, identity?.owned), null),
      conversationCandidates: dialogue => read(state => shortlistConversationNotes(activeNotes(state), dialogue), []),
      recall: (text, limit = 3) => {
        if (!nonempty(text) || !Number.isSafeInteger(limit) || limit <= 0) return Promise.resolve([]);
        return read(state => matchingNotes(activeNotes(state), text, limit), []);
      },
    };
  }
  return api.identities ? { forIdentity } : forIdentity();
}
