import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import { createArchive } from './archive.mjs';
import { bindLegacyOwner, identityScope } from './identities.mjs';
import { createMemory } from './memory.mjs';
import { mountRecall } from './recall.mjs';
import { mountLookup } from './lookup.mjs';
import { LOOKUP_PRESET } from './lookup-reader.mjs';

export const name = 'haimati';
export const inject = [
  'agents', 'sessions', 'sessionPersistence', 'tools', 'systemPrompt',
];

function sessionScope(ctx, config) {
  const ids = config.mainSessionIds ?? [];
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('mainSessionIds must contain session IDs');
  }
  const sessionIds = new Set(ids);
  const preset = config.mainPreset;
  if (preset !== undefined && (typeof preset !== 'string' || !preset.trim())) {
    throw new TypeError('mainPreset must be a nonempty preset ID');
  }
  if (!sessionIds.size && !preset) throw new Error('Select at least one main session or a dedicated main preset');
  function isMain(id) {
    const header = ctx.sessions.get(id)?.header;
    if (header?.origin === 'subagent' || header?.parentSession || header?.delegationDepth > 0) return false;
    return sessionIds.has(id) || Boolean(preset && header?.agentPreset === preset);
  }
  return { sessionIds, isMain };
}

export async function apply(ctx, config = {}) {
  if (typeof config.dataRoot !== 'string' || !isAbsolute(config.dataRoot)) {
    throw new Error('Set dataRoot to the absolute path of the dedicated replica data directory');
  }
  const interval = config.archiveIntervalMs ?? 30_000;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2_147_483_647) {
    throw new RangeError('archiveIntervalMs must be a positive timer interval in milliseconds');
  }
  const scope = identityScope(ctx, config) ?? sessionScope(ctx, config);
  await mkdir(config.dataRoot, { recursive: true });
  const root = await realpath(config.dataRoot);
  let components;
  // Keep one writer across host processes; SQLite releases its lock on process exit.
  // Dispose the component scope (including its queued writes) before releasing the lease.
  ctx.effect(function* () {
    const lease = new DatabaseSync(join(root, 'writer-lock.sqlite'));
    try {
      lease.exec('BEGIN IMMEDIATE');
    } catch (cause) {
      lease.close();
      throw new Error('Cannot acquire the writer lock for this memory directory', { cause });
    }
    yield () => lease.close();
    components = ctx.plugin({
      name: 'haimati-memory-components',
      async apply(componentCtx) {
        await bindLegacyOwner(root, config.legacyMemoryOwner);
        const api = { root, ...scope };
        api.archive = await createArchive(componentCtx, api, { ...config, archiveIntervalMs: interval });
        api.memory = await createMemory(componentCtx, api, config);
        if (scope.identities) {
          const resources = new Map();
          for (const identity of scope.identities.values()) {
            resources.set(identity, { memory: api.memory.forIdentity(identity), archive: api.archive.forIdentity(identity) });
          }
          api.forSession = id => resources.get(scope.identityFor(id));
        }
        await mountRecall(componentCtx, api, config);
        // A host with no delegation service can still remember and carry on chatting.
        const reader = componentCtx.inject(['agentPresets', 'subagents'], async lookupCtx => {
          await lookupCtx.plugin(AgentPreset, {
            id: LOOKUP_PRESET,
            name: '海马体档案代查',
            plugins: [{ id: 'reader', name: new URL('./lookup-reader.mjs', import.meta.url).href }],
          }).await();
          await mountLookup(lookupCtx, api, config);
        });
        await reader.await().catch(error => componentCtx.logger.warn('档案代查暂不可用', error));
      },
    });
    yield components.dispose;
  }, 'haimati memory directory and components');
  await components.await();
}
