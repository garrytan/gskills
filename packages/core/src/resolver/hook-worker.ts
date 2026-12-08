import { parentPort, workerData } from 'node:worker_threads';
import { parsePins, sessionStartPinnedBlock } from './pinned-block.js';
import { resolveSkills } from './resolve.js';

import type { HostAdapters, HostRuntimeData } from '../host.js';

export interface LaneWorkerData { stall?: string }
export interface LaneWorkerTurn { input: unknown; runtime: HostRuntimeData; catalogs: string[]; deadlineMs: number; router: boolean; preloaded?: readonly string[] }
export interface LaneWorkerPins { pins: unknown; harness: 'claude-code' | 'codex'; runtime: HostRuntimeData }

export async function startHookWorker(adapters: HostAdapters = {}): Promise<void> {
  const { stall } = (workerData ?? {}) as LaneWorkerData;
  if (stall === 'load-error') throw new Error('forced worker load failure');
  if (stall === 'slow-start') await new Promise(r => setTimeout(r, 1500));
  if (stall === 'start-hang') await new Promise(() => setInterval(() => {}, 60_000));
  parentPort!.postMessage({ ready: true });
  const message = await new Promise<LaneWorkerTurn | LaneWorkerPins>(resolve => parentPort!.once('message', resolve));

  if (stall === 'block') { const end = Date.now() + 10_000; while (Date.now() < end) { /* forced synchronous stall */ } }
  if (stall === 'hang') await new Promise(() => setInterval(() => {}, 60_000));
  if (stall === 'exit') await new Promise(() => {});
  if (stall === 'late') await new Promise(r => setTimeout(r, 300));

  try {
    if ('pins' in message) {
      parentPort!.postMessage({ pinned: sessionStartPinnedBlock(message.runtime.paths.stateRoot, message.harness, parsePins(message.pins), message.runtime.paths.claudeUserSkillsDir).block });
    } else {
      const r = await resolveSkills(message.input, { runtime: message.runtime, adapters, catalogs: message.catalogs, deadlineMs: message.deadlineMs, failOpen: true, router: message.router, ...(message.preloaded?.length ? { preloaded: message.preloaded } : {}) });
      parentPort!.postMessage({ output: r.output, pending: r.pending ?? null });
    }
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    parentPort!.postMessage({ error: { code: typeof code === 'string' ? code : 'skill_resolver_internal' } });
  }
}
