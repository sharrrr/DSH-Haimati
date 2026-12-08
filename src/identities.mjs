import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { join } from 'node:path';

function ids(value, field) {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.isWellFormed() || !id.trim() || id !== id.trim())) {
    throw new TypeError(field + ' must be an array of nonempty IDs');
  }
  const result = new Set(value);
  if (result.size !== value.length) throw new Error('Duplicate ID in ' + field);
  return result;
}

export function identityScope(ctx, config) {
  if (config.identities === undefined) {
    if (config.legacyMemoryOwner !== undefined) throw new Error('legacyMemoryOwner requires identities');
    return;
  }
  if (!Array.isArray(config.identities) || !config.identities.length
    || config.mainPreset !== undefined || ids(config.mainSessionIds ?? [], 'mainSessionIds').size) {
    throw new Error('Set identities without a top-level main session or preset');
  }
  const identities = new Map();
  const sessions = new Map();
  for (const spec of config.identities) {
    const id = spec?.id;
    if (typeof id !== 'string' || !id.isWellFormed() || !id.trim() || id !== id.trim() || identities.has(id)) {
      throw new Error('A unique stable identity id is required');
    }
    if (Object.keys(spec).some(key => !['id', 'mainSessionIds', 'readOnlySessionIds'].includes(key))) {
      throw new Error('Unknown identity field for ' + id);
    }
    const owned = ids(spec.mainSessionIds, 'identity mainSessionIds');
    const shared = ids(spec.readOnlySessionIds === undefined ? [] : spec.readOnlySessionIds, 'readOnlySessionIds');
    if (!owned.size) throw new Error('An identity must own at least one main session');
    const identity = { id, owned, shared };
    for (const session of owned) {
      if (sessions.has(session) || shared.has(session)) throw new Error('Conflicting ownership for ' + session);
      sessions.set(session, identity);
    }
    identities.set(id, identity);
  }
  if (config.legacyMemoryOwner !== undefined && !identities.has(config.legacyMemoryOwner)) {
    throw new Error('legacyMemoryOwner must select one configured identity');
  }
  function identityFor(id) {
    const header = ctx.sessions.get(id)?.header;
    if (header?.origin === 'subagent' || header?.parentSession || header?.delegationDepth > 0) return;
    return sessions.get(id);
  }
  return { identities, identityFor, sessionIds: new Set(sessions.keys()), isMain: id => Boolean(identityFor(id)) };
}

export function noteFile(root, identity, legacyOwner) {
  if (!identity || identity.id === legacyOwner) return join(root, 'memory', 'notes.json');
  const digest = createHash('sha256').update(identity.id).digest('hex');
  return join(root, 'identities', digest, 'memory', 'notes.json');
}

export function archiveAccess(identity, state) {
  if (!identity) return 'full'; // Legacy instances use the original archive-wide view.
  const { header, sessionKind, parentSessionId } = state;
  if (sessionKind === 'child') {
    if (header.origin === 'subagent' && header.parentSession === parentSessionId && identity.owned.has(parentSessionId)) return 'full';
    return;
  }
  if (sessionKind !== 'main' || header.origin === 'subagent' || header.parentSession || header.delegationDepth > 0) return;
  if (identity.owned.has(header.id)) return 'full';
  if (identity.shared.has(header.id)) return 'speech';
}

export async function bindLegacyOwner(root, owner) {
  if (owner === undefined) return;
  const marker = join(root, 'identities', 'legacy-owner.json');
  let previous;
  try {
    previous = JSON.parse(await readFile(marker, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (previous !== undefined && previous !== owner) {
    throw new Error('Legacy memory is already bound to another identity in this dataRoot');
  }
  const separateStoreExists = await stat(noteFile(root, { id: owner })).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (separateStoreExists) throw new Error('Select the legacy owner before this identity writes separate notes');
  if (previous === undefined) {
    // The caller holds the data root's single-writer lease.
    await writeFileAtomic(marker, JSON.stringify(owner) + '\n', { mode: 0o600, dirMode: 0o700 });
  }
}
