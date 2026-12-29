/** Compatibility boundary for DSH's legacy headers and handle-based persistence. */
import { dirname, isAbsolute } from 'node:path';

interface DirectoryService {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>;
  host?(session: unknown): { id: string } | undefined;
}

/** Follow the live checkout for local tool inputs. Storage stays tied to the original header. */
export async function localInputDirectory(
  service: unknown,
  exec: { agent?: { session: { header: { cwd?: string } } }; signal?: AbortSignal; host?: unknown },
): Promise<string | undefined> {
  const directory = service as DirectoryService | undefined;
  if (exec.host || (exec.agent && directory?.host?.(exec.agent.session))) {
    throw new Error('此工具只支持本机文件，无法读取远程主机上的输入文件。');
  }
  if (!exec.agent) return undefined;
  return directory ? directory.ensure(exec.agent, exec.signal) : exec.agent.session.header.cwd;
}

interface PersistenceView {
  // JSONL still exposes this diagnostic hook after its removal from the base
  // service. Other backends may omit it; never invent a disk location for them.
  locate?: (header: unknown) => { path: string } | undefined;
  stat?: (id: string, options: { signal: AbortSignal }) => Promise<{ header: unknown; location?: { kind: string; path: string } } | undefined>;
  list: (signal: AbortSignal) => Promise<readonly unknown[]>;
}

export function sessionArtifactDirectory(persistence: unknown, header: unknown): string | undefined {
  const backend = persistence as PersistenceView;
  const location = backend.locate?.(header);
  return location !== undefined && isAbsolute(location.path) ? dirname(location.path) : undefined;
}

/** Resolve through the backend, including after a restart when no Agent is loaded. */
export async function persistedSessionArtifactDirectory(
  persistence: unknown,
  sessionId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const backend = persistence as PersistenceView;
  let header: unknown;
  if (typeof backend.stat === 'function') {
    const snapshot = await backend.stat(sessionId, { signal });
    signal.throwIfAborted();
    const location = snapshot?.location;
    if (location?.kind === 'jsonl' && isAbsolute(location.path)) return dirname(location.path);
    header = snapshot?.header;
  } else {
    const entries = await backend.list(signal);
    header = entries.map((entry) => {
      if (entry !== null && typeof entry === 'object' && 'header' in entry) return entry.header;
      return entry;
    }).find((entry) => entry !== null && typeof entry === 'object' && 'id' in entry && entry.id === sessionId);
  }
  signal.throwIfAborted();
  return header === undefined ? undefined : sessionArtifactDirectory(backend, header);
}
