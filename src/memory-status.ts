/** Explicit revision links, shared by automatic recall and manual memory search. */
import { memoryFingerprint, type MemoryEvidence } from './memory-evidence.js';

export interface MemoryRevision {
  id?: number;
  content: string;
  project?: string | null;
  evidence?: MemoryEvidence;
}
export interface MemoryRevisionScope { branch?: string; sessionId?: string; asOf?: string; }

export function memoryRevisionKey(project: string | null | undefined, fingerprint: string): string {
  return JSON.stringify([project ?? null, fingerprint]);
}

/** A revision never supersedes an identical note in another project or task. */
export function collectMemoryRevisions(entries: MemoryRevision[], scope: MemoryRevisionScope = {}): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const cutoff = scope.asOf ? Date.parse(scope.asOf) : NaN;
  for (const entry of entries) {
    const evidence = entry.evidence;
    if (!evidence?.supersedes?.length) continue;
    if (evidence.scope === 'branch' && (!scope.branch || evidence.branch !== scope.branch)) continue;
    if (evidence.scope === 'task' && (!scope.sessionId || evidence.sessionId !== scope.sessionId)) continue;
    if (Number.isFinite(cutoff) && evidence.observedAt && Date.parse(evidence.observedAt) > cutoff) continue;
    const ownKey = memoryFingerprint(entry.content);
    for (const fingerprint of evidence.supersedes) {
      if (fingerprint === ownKey) continue;
      const key = memoryRevisionKey(entry.project, fingerprint);
      const ids = result.get(key) ?? [];
      if (entry.id !== undefined && !ids.includes(entry.id)) ids.push(entry.id);
      result.set(key, ids);
    }
  }
  return result;
}
