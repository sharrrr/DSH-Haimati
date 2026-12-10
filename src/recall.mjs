import { setTimeout as wait } from 'node:timers/promises';
import { createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { isUnreadNotice, selectConversationNote } from './conversation-recall.mjs';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { conversationTiming, decideOpening, openingMaterial, openingPreflight } from './lookup-materials.mjs';

const SECTION = 'haimati:recall';
const CURRENT_ACCOUNT = '聊眼下的一件小事就够，用一两句接住用户说的动作。谁说了什么就归给谁：别人有个猜测，真实发生的是他这样说过，对错留白；别在后半段又当作事实夸他猜得准。同类东西也可以是另一件；如果用户只在交代怎么处理眼前的东西，直接回应安排。要填哪件、找哪件，才值得辨认。';
const CHAT_CONTEXT = CURRENT_ACCOUNT + '问到旧事时，说出你能对上的部分；几件都像，可以轻轻问一句。';
const REPLY_CONTEXT = {
  chat: CURRENT_ACCOUNT,
  present: CURRENT_ACCOUNT + '托付只需接下已说清的安排。',
  progress: CURRENT_ACCOUNT + '用户亲自确认了什么变化，就接那部分。',
  memory: '对方想听你自己还记得多少。照实答能认出的部分；有几件都像，就问一个能分清它们的细节，或带着猜测问一句。这一句用你眼下的记忆回答就好，没对上也可以直说。',
  verify: '对方已经把核对这件事托给你了。现在由你调用 haimati_lookup，带着前文检索查实，再把实际查到的原文或结果交给对方。不需要再问一次要不要翻。',
  identify: '你们刚才还没认出具体是哪一回，对方现在补了可定位的区别。接着刚才的辨认，用这条新线索和前文主动调用 haimati_lookup 核原档，再告诉他能对上哪里。若查后仍有两件都像，再问能分开它们的细节。',
};
const ARCHIVE_CONTEXT = CHAT_CONTEXT + '前面的聊天已压缩，先前的发言另有留存。眼前没看到某句旧话，还不能判断以前有没有说过。';
const CLEARED_CONTEXT = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.';
const RETRIEVAL_MS = 500;
const RECALL_LIMIT = 2;
const REPEAT_TURNS = 2;
const RECALL_BUDGET = 800;
const EXCERPT_MARKER = '〔原文节选〕';
const PAUSE_TOPIC = /(?:别\s*再|不要\s*再|先\s*别|不用\s*再)\s*提/u;
const SELECTED_HEADING = '你亲笔选的接续点，只确认写下时的进度。这条重点已交代用户眼前问的事，就直接接着聊；若停点缺失或对不上新情况，可以补查。';
const UPDATED_HEADING = '你后来亲笔写下的本轮相关重点，与所选开场来自同一会话。按这里明确写下的进度接续，仍有缺处可以补查。';
const ORDINARY_HEADING = '你此前亲笔写下的本轮相关重点。按里面明确写下的事实和待办接续，仍有缺处可以补查。';
const OPENING_NOTICE = '开场亲笔重点已交代眼前的问题。直接按重点接续即可。';

function lookupNotice(intent) {
  if (['chat', 'memory', 'progress', 'present'].includes(intent)) return REPLY_CONTEXT[intent];
}

function textOf(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
}

// Use only speech visible to the main model. In particular, archive excerpts, tool results
// and our own recall snapshots cannot become a user's account of what just happened.
function conversationWindow(messages, currentIds, userText) {
  const firstCurrent = messages.findIndex(message => currentIds.has(message.id));
  const history = firstCurrent < 0 ? messages : messages.slice(0, firstCurrent);
  const previous = [];
  for (let index = history.length - 1; index >= 0 && previous.length < 4; index--) {
    const message = history[index];
    const kind = message.source?.kind;
    if (kind === 'compact-checkpoint') {
      if (!previous.some(item => item.role === 'user')) {
        const summary = textOf(message);
        if (summary) previous.unshift({ role: 'summary', text: summary.slice(-600) });
      }
      break;
    }
    if (!(message.role === 'user' && kind === 'user') && !(message.role === 'assistant' && kind === 'model')) continue;
    if (isUnreadNotice(message)) continue;
    const text = textOf(message);
    if (text) previous.unshift({ role: message.role, text: text.slice(-450) });
  }
  return [...previous, { role: 'user', text: userText.slice(-700) }];
}

function ownsSection(message) {
  return message.source?.kind === 'runtime-context' &&
    message.source.form === 'snapshot' && Array.isArray(message.source.sections) &&
    message.source.sections.some(part => part.name === SECTION);
}

function removeRecallContext(session, snapshot) {
  if (!session.deriveMessages().some(message => message.id === snapshot.message.id)) return;
  const sections = snapshot.message.source.sections.filter(part => part.name !== SECTION);
  const previous = snapshot.message.content.find(block => block.type === 'text')?.text ?? '';
  const wrapped = previous.startsWith('<system-reminder>\n') && previous.endsWith('\n</system-reminder>');
  let replacement = sections.length ? joinContextSections(sections) : CLEARED_CONTEXT;
  if (wrapped) {
    const intro = previous.slice(0, previous.indexOf('\n\n'));
    const body = sections.map(section => section.text).join('\n\n').replace(/<\/system-reminder\s*>/gi, tag => '<\\' + tag.slice(1));
    replacement = sections.length ? intro + '\n\n' + body + '\n</system-reminder>'
      : '<system-reminder>\n' + CLEARED_CONTEXT + '\n</system-reminder>';
  }
  const message = createUserMessage({
    source: sections.length || wrapped
      ? { kind: 'runtime-context', form: 'snapshot', sections }
      : { kind: 'runtime-context' },
    content: [{ type: 'text', text: replacement }],
  });
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: snapshot.seq, endSeq: snapshot.seq },
    sourceEventSeqs: [snapshot.seq],
  });
}

async function boundedRead(read, signals, warn) {
  const finished = new AbortController();
  const signal = AbortSignal.any([...signals, finished.signal]);
  if (signal.aborted) return null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return read();
      }),
      wait(RETRIEVAL_MS, null, { signal }),
    ]);
  } catch {
    if (!signal.aborted) warn();
    return null;
  } finally {
    finished.abort();
  }
}

function excerpt(text, limit) {
  if (limit <= 0) return '';
  const prefix = [];
  for (const character of text) {
    if (prefix.length === limit) {
      const kept = limit - [...EXCERPT_MARKER].length;
      return kept > 0 ? prefix.slice(0, kept).join('') + EXCERPT_MARKER : '';
    }
    prefix.push(character);
  }
  return text;
}

function buildRecall(wrapped, candidates, opening, recent, surfaceText, heading, tail = '') {
  const entries = [];
  let text = heading ?? (opening ? SELECTED_HEADING : '助手此前写下的相关重点（宿主提供的历史记录）');
  // Reserve the host's snapshot framing as if this were its only section.
  // The rc.5 framing after a retained context uses 192 code points; the first frame is shorter.
  const frame = wrapped ? 192 : [...joinContextSections([{ name: SECTION, text: 'x' }])].length - 1;
  const size = value => [...value].length + (wrapped ? (value.match(/<\/system-reminder\s*>/gi) ?? []).length : 0);
  let remaining = RECALL_BUDGET - frame - size(tail) - size(text);
  for (const entry of candidates) {
    if (typeof entry?.id !== 'string' || !entry.id || typeof entry.text !== 'string') continue;
    const original = entry.text.trim();
    if (!original || recent?.has(entry.id) || surfaceText.some(value => value.includes(original))) continue;
    if (entries.some(other => other.id === entry.id || other.text === original)) continue;

    const separator = entries.length ? '\n\n' : '\n';
    const metadata = opening ? '' : '更正元数据 ' + JSON.stringify({ id: entry.id }) + '\n';
    const overhead = size(separator + metadata);
    const available = remaining - overhead;
    let body = excerpt(original, available);
    if (size(body) > available) body = excerpt(original, available - (size(body) - available));
    if (!body) continue;
    text += separator + metadata + body;
    remaining -= overhead + size(body);
    entries.push({ id: entry.id, text: original, delivered: body });
    if (entries.length === RECALL_LIMIT) break;
  }
  return { entries, text: entries.length ? text + tail : '' };
}

function candidateFrom(material, kind) {
  const entry = material.entries[0];
  return entry && { kind, id: entry.id, text: entry.delivered, truncated: entry.delivered !== entry.text };
}

export function mountRecall(ctx, api, _config) {
  const wrapped = typeof ctx.agents.isOwnedBy !== 'function';
  const states = new Map();
  let active = true;
  const warn = detail => ctx.logger.warn('haimati recall: ' + detail);

  function forSession(session) {
    const state = states.get(session.id);
    return state?.agent.session === session ? state : undefined;
  }

  function setTiming(state, timing) {
    state.timing = timing;
    if (timing) conversationTiming.set(state.agent.session, timing);
    else conversationTiming.delete(state.agent.session);
  }

  function clearArchiveContext(state) {
    state.askedArchive = false;
    state.archiveAlternatives = undefined;
  }

  function retire(state) {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    try {
      removeRecallContext(state.agent.session, snapshot);
      state.snapshot = undefined;
    } catch {
      warn('could not retire its runtime-context snapshot');
    }
  }

  async function recoverSnapshots(state, signal) {
    const session = state.agent.session;
    const ids = new Set(session.deriveMessages().filter(ownsSection).map(message => message.id));
    if (!ids.size) return true;
    const store = ctx.get('sessionPersistence');
    if (!store) return false;
    const events = await boundedRead(async () => {
      const reader = await store.open(session.id, 'read');
      try {
        return (await reader.read()).events;
      } finally {
        await reader.close();
      }
    }, [signal, state.stop.signal], () => warn('could not read persisted recall snapshots'));
    if (!events || signal.aborted || state.stop.signal.aborted) return false;
    for (const event of events) {
      if (event.type !== 'user/message' || !ids.has(event.data.id) || !ownsSection(event.data)) continue;
      try {
        removeRecallContext(session, { seq: event.seq, message: event.data });
        ids.delete(event.data.id);
      } catch {
        warn('could not retire a persisted recall snapshot');
      }
    }
    return ids.size === 0;
  }

  async function associate(state, users, question, turn, signal, route, recoveryMs) {
    const session = state.agent.session;
    const dialogue = conversationWindow(session.deriveMessages(), new Set(users.map(row => row.id)), question);
    const candidates = await boundedRead(() => state.memory.conversationCandidates(dialogue), [signal],
      () => warn('conversation memory read failed'));
    const previous = state.ambiguity?.turn === turn - 1 ? state.ambiguity : undefined;
    const checked = state.checkedLookup?.turn === turn - 1 ? state.checkedLookup : undefined;
    const followup = previous || checked || state.recallTurn === turn - 1 ? {
      ids: previous?.ids, checkedNoteId: checked?.noteId, lastReply: dialogue.findLast(row => row.role === 'assistant')?.text,
    } : undefined;
    const choice = await selectConversationNote(ctx, session, dialogue, candidates ?? [], signal, route, followup, recoveryMs);
    if (['memory', 'identify', 'verify'].includes(choice.intent)) state.recallTurn = turn;
    return choice;
  }

  function rememberAlternatives(state, turn, notes) {
    const descriptions = notes.slice(0, 2).map(note => '· ' + excerpt(note.text, 210)).join('\n');
    state.archiveAlternatives = descriptions;
    state.ambiguity = { turn, ids: notes.map(note => note.id), descriptions };
    return descriptions;
  }

  async function preflightLookup(state, route, lookupSignal, timeoutMs) {
    // The loop has claimed the input, and is about to lock this step's tool set.
    const claim = state.claimed;
    state.claimed = undefined;
    if (!claim) return;
    const claimedUsers = claim.messages.filter(message => message.source.kind === 'user');
    if (!claimedUsers.length) return;
    setTiming(state);
    const users = claimedUsers.filter(message => !isUnreadNotice(message));
    if (!users.length) {
      clearArchiveContext(state);
      return;
    }
    if (users.some(message => !message.content.every(block => block.type === 'text'))) return;
    const question = users.map(textOf).join('\n');
    if (!question.trim() || PAUSE_TOPIC.test(question)) return;

    const signal = AbortSignal.any([lookupSignal, state.stop.signal]);
    const session = state.agent.session;
    if (typeof state.memory.conversationCandidates === 'function') {
      const choice = await associate(state, users, question, claim.turn, signal, route);
      if (signal.aborted) return;
      const timing = { turn: claim.turn, userIds: users.map(row => row.id), choice, lookupNotice: lookupNotice(choice.intent) };
      setTiming(state, timing);
      if (!choice.intent) {
        let recovery;
        timing.recover = toolSignal => recovery ??= (async () => {
          const recoveryMs = Math.min(16_000, timeoutMs);
          const retrySignal = AbortSignal.any([toolSignal, state.stop.signal, AbortSignal.timeout(recoveryMs)]);
          const result = await associate(state, users, question, claim.turn, retrySignal, route, recoveryMs);
          if (retrySignal.aborted || state.timing !== timing || !result.intent) return;
          timing.choice = result;
          timing.lookupNotice = lookupNotice(result.intent);
          if (result.status === 'ambiguous') rememberAlternatives(state, claim.turn, result.notes);
          if (['verify', 'identify'].includes(result.intent)) openingMaterial.delete(session);
          if (result.intent === 'memory') {
            const hint = result.status === 'ambiguous' ? state.archiveAlternatives
              : result.note ? excerpt(result.note.text, 210) : '';
            timing.lookupNotice = [REPLY_CONTEXT.memory, hint && '可用来辨认的亲笔重点：\n' + hint].filter(Boolean).join('\n');
          }
          return timing.lookupNotice;
        })().catch(() => undefined);
      }
      if (['memory', 'progress', 'present', 'verify', 'identify'].includes(choice.intent)) return;
    }
    // Ordinary conversation may still need its hand-off note selected for the opening reply.
    if (!state.fresh || users.length !== 1 || claimedUsers.length !== claim.messages.length || state.stepStarted) return;
    const [message] = users;
    const context = await boundedRead(
      async () => typeof state.memory.openingContext === 'function'
        ? state.memory.openingContext(question) : { selected: await state.memory.opening(), later: [] },
      [signal], () => warn('opening memory read failed'),
    );
    if (signal.aborted) return;
    const visible = session.deriveMessages().map(textOf).concat(question);
    const material = buildRecall(wrapped, [context?.selected], true, undefined, visible);
    const selected = candidateFrom(material, 'opening-note');
    state.prepared = { userId: message.id, turn: claim.turn, material };
    if (context?.selected && !selected) return;
    const options = selected ? [{ material, note: selected }] : [];
    const rows = selected ? context.later?.slice(0, 3) : context?.ordinary?.slice(0, 4);
    const heading = selected ? UPDATED_HEADING : ORDINARY_HEADING;
    for (const row of rows ?? []) {
      const related = buildRecall(wrapped, [row], true, undefined, visible, heading);
      const note = candidateFrom(related, 'related-note');
      if (!note || options.some(option => option.note.text === note.text)) continue;
      if (!selected && Number.isFinite(Date.parse(row.createdAt))) note.savedAt = row.createdAt;
      options.push({ material: related, note });
    }
    if (!options.length) return;
    const decision = await decideOpening(ctx, session, route, question, options.map(option => option.note),
      claim.turn, signal, timeoutMs);
    if (signal.aborted) return;
    const choice = options.find(option => option.note === decision.selected);
    const hide = choice !== undefined;
    state.prepared = {
      ...state.prepared, preflight: decision.attempted, hide,
      material: choice?.material ?? material,
      note: choice?.note ?? selected,
    };
  }

  async function prepare(state, input, next) {
    state.selection = undefined;
    retire(state);
    // A running instance normally retires its own snapshot at stream settlement.
    // A previously persisted snapshot can survive an interrupted process.
    if (!state.checkedPersisted) state.checkedPersisted = await recoverSnapshots(state, input.signal);
    const decision = await next();
    if (decision.kind !== 'enter' || input.signal.aborted || state.stop.signal.aborted ||
        !api.isMain(state.agent.id) || (input.step === 1 && decision.messages.length === 0)) return decision;

    const session = state.agent.session;
    const actualIds = new Set(decision.messages.filter(message => message.source.kind === 'user').map(message => message.id));
    const claimedUsers = input.messages.filter(message => message.source.kind === 'user' && actualIds.has(message.id));
    const users = claimedUsers.filter(message => !isUnreadNotice(message));
    if (claimedUsers.length && !users.length) {
      setTiming(state);
      clearArchiveContext(state);
      return decision;
    }
    const userText = users.map(textOf).filter(Boolean).join('\n');
    const currentTiming = state.timing?.turn === input.turn && users.length === state.timing.userIds.length
      && users.every((user, index) => user.id === state.timing.userIds[index]) ? state.timing : undefined;
    const timing = currentTiming?.choice;
    const timedRecall = ['memory', 'verify', 'identify', 'progress', 'present'].includes(timing?.intent);
    const compactionId = state.compactionId;
    const opening = Boolean(compactionId || (users.length && state.fresh));
    if (!opening && !userText) return decision;
    if (PAUSE_TOPIC.test(userText)) state.pausedTurn = input.turn;

    for (const [id, turn] of state.recent) {
      if (input.turn - turn > REPEAT_TURNS) state.recent.delete(id);
    }
    let material = { entries: [], text: '' };
    const prepared = state.prepared;
    state.prepared = undefined;
    const firstUser = state.fresh ? users.at(-1) : undefined;
    const openingCheck = prepared?.userId === firstUser?.id && prepared?.turn === input.turn ? prepared : undefined;
    if (state.pausedTurn !== input.turn) {
      const surface = session.deriveMessages();
      const visible = surface.map(textOf).concat(userText);
      if (openingCheck) {
        material = openingCheck.material;
      } else if (opening && !timedRecall) {
        const note = await boundedRead(() => state.memory.opening(),
          [input.signal, state.stop.signal], () => warn('opening memory read failed'));
        material = buildRecall(wrapped, [note], true, undefined, visible);
      }

      // Preserve the self-selected hand-off on a fresh chat. After an in-place compaction
      // the current topic can already differ from that hand-off.
      const canAssociate = users.length && !openingCheck?.preflight && !openingCheck?.hide && (!material.entries.length || !state.fresh);
      if (canAssociate && typeof state.memory.conversationCandidates === 'function') {
        const signal = AbortSignal.any([input.signal, state.stop.signal]);
        const choice = timing ?? await associate(state, users, userText, input.turn, signal, input.modelSelection);
        if (!signal.aborted) {
          const previous = state.ambiguity?.turn === input.turn - 1 ? state.ambiguity : undefined;
          const replyContext = REPLY_CONTEXT[choice.intent];
          if (choice.status === 'ambiguous') {
            const descriptions = rememberAlternatives(state, input.turn, choice.notes);
            const heading = '有几件不同的往事都说得通。若对方是在问哪一回，下面这两件可拿来轻轻问一句，或只问能分开它们的那个细节。你也可以把一个猜测说成问句。查到其中一件的原话，只能说明有过这件事。若对方只是在分享近况，顺着聊就好。';
            material = { entries: [], text: [replyContext, heading, descriptions].filter(Boolean).join('\n') };
          } else if (choice.reported && ['chat', 'present', 'progress'].includes(choice.intent)) {
            // A borrowed account is already in the current message. An old note is
            // still available if the user goes on to ask what happened previously.
            material = { entries: [], text: '' };
          } else if (choice.status === 'selected' || choice.status === 'possible') {
            const heading = choice.status === 'possible'
              ? '你以前写过这件事，这次只是有点像。可以先顺着眼前的话聊，只有谈到这个区别确实有用时再轻轻问一句。'
              : '这是你亲笔写下的相关旧事。你可以接住用户刚说的结果。这回用了什么办法、是谁做的，以用户说过的为准，写新重点时也一样。';
            const sharing = ['chat', 'present', 'progress'].includes(choice.intent);
            // Put the speaker's own words last when an old association accompanies a new scene.
            const tail = sharing ? '\n\n用户这次说的是：' + excerpt(userText, 200) : '';
            const lead = sharing ? '先前的重点，只记录当时：' : [replyContext, heading].filter(Boolean).join('\n');
            material = buildRecall(wrapped, [choice.note], false, undefined, visible, lead, tail);
          } else if (!state.fresh) {
            // A failed association cannot turn an old hand-off into evidence for this turn.
            material = { entries: [], text: '' };
          }
          // A request to check the archive can follow an unanswered clarification.
          // Keep both readings available when the reader returns only one passage or times out.
          if (previous && choice.intent === 'verify' && choice.status !== 'ambiguous'
            && (!choice.note || previous.ids.includes(choice.note.id))) {
            state.archiveAlternatives = previous.descriptions;
            const lead = '上轮未分清的是下面两件。这次若用户只托你翻原话，原先的区别仍待确认。若用户已经补了能分开的新细节，就直接接他指的那件。';
            material = { entries: [], text: lead + '\n' + previous.descriptions };
          }
          if (replyContext && !material.text && !['chat', 'present', 'progress'].includes(choice.intent)) {
            material = { entries: [], text: replyContext };
          }
        }
      } else if (!opening && typeof state.memory.conversationCandidates !== 'function') {
        const found = await boundedRead(() => state.memory.recall(userText, RECALL_LIMIT * 2),
          [input.signal, state.stop.signal], () => warn('topic memory read failed'));
        material = buildRecall(wrapped, Array.isArray(found) ? found : [], false, state.recent, visible);
      }
      if (input.signal.aborted || state.stop.signal.aborted) return decision;
    }
    state.selection = {
      turn: input.turn,
      hasUser: users.length > 0,
      // For an entrusted check or an identifying clue, the note can guide the query;
      // publishing it as sufficient opening material could prevent the archive read.
      openingUserId: ['verify', 'identify'].includes(timing?.intent) ? undefined : firstUser?.id,
      allowRelatedOpening: state.pausedTurn !== input.turn,
      preflight: openingCheck?.preflight,
      hide: openingCheck?.hide,
      openingNote: openingCheck?.note,
      compactionId,
      ...material,
    };
    if (openingCheck?.hide && !currentTiming?.lookupNotice) {
      const openingTiming = currentTiming ?? { turn: input.turn, userIds: [firstUser.id], choice: {} };
      openingTiming.openingNotice = OPENING_NOTICE;
      setTiming(state, openingTiming);
    }
    return decision;
  }

  function attach(agent) {
    if (!active || !api.isMain(agent.id) || states.has(agent.id)) return;
    const state = {
      memory: api.forSession ? api.forSession(agent.id).memory : api.memory,
      agent, fresh: !agent.session.requestHeader(),
      compacted: agent.session.deriveMessages().some(message => message.source?.kind === 'compact-checkpoint'),
      stop: new AbortController(), recent: new Map(), disposers: [],
    };
    states.set(agent.id, state);
    openingPreflight.set(agent.session, (route, signal, timeoutMs) => preflightLookup(state, route, signal, timeoutMs));
    try {
      state.disposers.push(agent.ctx.systemPrompt.context({
        name: 'haimati:archive-context', order: 249, interpolate: false,
        text: ({ agent: owner, toolSet }) => {
          if (owner !== agent) return '';
          // Admission supplies the step's tools; the subsequent context refresh omits them.
          if (toolSet) state.canLookup = Boolean(agent.ctx.tools.get('haimati_lookup', agent, toolSet));
          const pending = state.askedArchive && state.archiveAlternatives
            ? '这些事先前都说得通。核到原话可告诉对方；若用户还没给区别，问哪个就好。档案未写另一件的某个细节，不能凭此排除它。\n' + state.archiveAlternatives + '\n' : '';
          if (state.timing?.beforeDispatch) {
            return '还没认出是哪一次，也还没核对原话。问对方一个能区分场合的细节，等他回答。';
          }
          if (state.timing?.openingNotice) return state.timing.openingNotice;
          const intent = state.timing?.choice.intent;
          if ((!state.askedArchive || state.timing?.lookupNotice) && REPLY_CONTEXT[intent]) {
            const report = state.timing?.choice.reported;
            if (report && ['chat', 'present', 'progress'].includes(intent)) {
              const focus = state.timing.choice.focus;
              return '「' + report + '」是某人的猜法。现在可以说“他觉得像”，说“他认出来了”就已经多知道了一件事。' +
                (focus ? '更自然的是只接这件实事：「' + focus + '」。' : '只接对方讲的一件实事就够。') +
                '若对方正问你猜得准不准，可以说“这会儿还分不出来”。家常话说到这儿就好，不必替任何人补结局。';
            }
            return REPLY_CONTEXT[intent];
          }
          if (!state.compacted) return pending;
          if (state.askedArchive) {
            return pending + ARCHIVE_CONTEXT + '按这次核对的实际结果回答。原句真实只能证实这件事发生过。若用户的线索还能指另一次，带着区别问一句，再由对方确认。核对摘录的版本和句子起止；用户要原话或接着请你核时，把已查到的所问原句直接给用户核对，无需对方先贴一份。原文外的标签和说明放在引文外。已经答全就停，即使源发言后面还有别的文字。只有转述或摘到另一版时沿同一出处接着读。未能核实就说哪里还没对上，同一线索无需换个说法再查。';
          }
          return ARCHIVE_CONTEXT + (state.canLookup
            ? '对方问你还记得多少，是想听你现在怎么想；能想起就说，模糊就直说。对方把核实这件事托给你时，由你带着前面谈到的线索调用 haimati_lookup，读回以前的用户发言再回答。无需让对方重复一遍或再同意一次。'
            : '眼下无法核对旧发言。缺原句时，只说目前能确定的部分，原话留待核实。');
        },
      }));
      state.disposers.push(agent.ctx.systemPrompt.context({
        name: SECTION, order: 250, interpolate: false, text: () => state.selection?.text ?? '',
      }));
      state.disposers.push(agent.ctx.on('agent/inbox/claimed', ({ message, turn }) => {
        state.claimed ??= { turn, messages: [] };
        state.claimed.messages.push(message);
      }));
      state.disposers.push(agent.ctx.on('agent/pre-step', (input, next) => prepare(state, input, next), { prepend: true }));
      state.disposers.push(agent.ctx.on('agent/assistant-stream', ({ frame }) => {
        const snapshot = state.snapshot;
        if (frame.type === 'start' && snapshot?.sent) {
          snapshot.attemptId = frame.attemptId;
          for (const entry of snapshot.sent.entries) state.recent.set(entry.id, snapshot.sent.turn);
        } else if (frame.type === 'end' && snapshot?.attemptId === frame.attemptId && !state.selection?.hide) {
          retire(state);
        }
      }));
    } catch {
      detach(agent);
      warn('could not attach to a matched session');
    }
  }

  function detach(agent) {
    const state = forSession(agent.session);
    if (!state || state.agent !== agent) return;
    states.delete(agent.id);
    setTiming(state);
    openingMaterial.delete(agent.session);
    openingPreflight.delete(agent.session);
    state.stop.abort();
    state.selection = undefined;
    retire(state);
    for (const dispose of state.disposers.reverse()) dispose();
  }

  const listeners = [
    ctx.on('agent/created', ({ agent }) => { attach(agent); }),
    ctx.on('agent/disposed', ({ agent }) => { detach(agent); }),
    ctx.on('session/event', (session, event) => {
      const state = forSession(session);
      if (!state) return;
      const { type, data, seq } = event;
      if (type === 'turn/start') {
        state.stepStarted = false;
        clearArchiveContext(state);
      } else if (type === 'tool/call' && data.name === 'haimati_lookup') {
        state.askedArchive = true;
      } else if (type === 'step/start') {
        state.stepStarted = true;
      } else if (type === 'compaction/summary') {
        state.summarized = data.compactionId;
      } else if (type === 'compaction/end' && !data.error && data.compactionId === state.summarized &&
          session.deriveMessages().some(message => message.source?.kind === 'compact-checkpoint' &&
            message.source.compactionId === data.compactionId)) {
        state.compactionId = data.compactionId;
        state.compacted = true;
      } else if (type === 'user/message' && state.selection?.text && ownsSection(data)) {
        state.snapshot = { seq, message: data };
      } else if (type === 'assistant/message' && !data.interrupted && state.openingAttempt) {
        openingMaterial.set(session, state.openingAttempt);
        state.openingAttempt = undefined;
        state.selection = undefined;
      } else if (type === 'turn/end') {
        const timing = state.timing;
        if (timing?.returnedUserSpeech && !timing.incompleteLookup && timing.choice.status === 'selected'
          && ['identify', 'verify'].includes(timing.choice.intent)) {
          state.checkedLookup = { turn: timing.turn, noteId: timing.choice.note.id };
        }
        setTiming(state);
        state.selection = undefined;
        state.claimed = undefined;
        state.prepared = undefined;
        state.openingAttempt = undefined;
        openingMaterial.delete(session);
        retire(state);
      }
    }),
    ctx.on('llm/stream', (request, next) => {
      const state = isAgentLoopRequest(request) ? states.get(request.sessionId) : undefined;
      const selection = state?.selection;
      if (state?.openingAttempt && !selection?.hide) state.openingAttempt.note = undefined;
      if (selection) {
        if (selection.openingUserId && request.messages.some(message => message.id === selection.openingUserId)) {
          const delivered = state.snapshot && request.messages.some(message => message.id === state.snapshot.message.id);
          state.openingAttempt = {
            userId: selection.openingUserId,
            allowRelated: selection.allowRelatedOpening,
            preflight: selection.preflight,
            note: delivered ? selection.openingNote ?? candidateFrom(selection, 'opening-note') : undefined,
          };
        }
        if (selection.hasUser) state.fresh = false;
        if (selection.compactionId === state.compactionId) state.compactionId = undefined;
        if (state.snapshot && request.messages.some(message => message.id === state.snapshot.message.id)) {
          state.snapshot.sent = selection;
        }
        if (!selection.hide) state.selection = undefined;
      }
      return next();
    }, { global: true }),
  ];
  for (const agent of ctx.agents.list()) attach(agent);
  ctx.effect(() => () => {
    active = false;
    for (const dispose of listeners.reverse()) dispose();
    for (const state of states.values()) detach(state.agent);
  });
}
