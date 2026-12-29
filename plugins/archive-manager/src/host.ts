import { basename } from 'node:path';
import {
  deleteAllArchivedSessions, deleteArchivedSession, isValidSessionId, listArchivedSessions,
  titleFromEvents, type ArchivedSession,
} from './logic.js';

// Keep the legacy SDK build usable. 0.4 exposes environments and a backend-neutral
// session query, and owns deletion, including locks, descendants and UI updates.
interface Registry {
  readonly archivedSessionIds: readonly string[];
  unarchiveSession(id: string): Promise<void>;
  deleteSession?(id: string): Promise<readonly string[]>;
  resolveBySession(id: string): { id: string; title: string; defaultEnvironmentId: string } | undefined;
  readonly environments?: { mainDirectory(id: string): string };
}

interface Header { id: string; createdAt: number; cwd?: string }
interface Projection {
  values: { title?: string | null; sessionListMetadata?: { lastPromptAt?: number; blank?: boolean } };
}

export interface ArchiveHost {
  workspaceRegistry: Registry;
  sessionQuery: {
    filterSessions(filters: { kind: 'id'; values: readonly string[] }[]): Promise<{ header: Header }[]>;
    readSession(id: string): Promise<{ events: Parameters<typeof titleFromEvents>[0] }>;
  };
  sessions: { get(id: string): unknown };
  sessionProjections: {
    getProjections(session: unknown, keys: string[]): Projection;
    getProjectionsFromCache(header: Header, keys: string[], options?: { acceptLowerFormatVersion: boolean }): Projection | undefined;
  };
}

function summary(host: ArchiveHost, header: Header): Projection['values'] | undefined {
  const live = host.sessions.get(header.id);
  const projections = host.sessionProjections;
  const keys = ['title', 'sessionListMetadata'];
  try {
    if (live) return projections.getProjections(live, keys).values;
    return (projections.getProjectionsFromCache(header, keys)
      ?? projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true }))?.values;
  } catch {
    // An unavailable projection must not hide an archived conversation.
    return undefined;
  }
}

export async function listArchives(host: ArchiveHost): Promise<ArchivedSession[]> {
  const registry = host.workspaceRegistry;
  if (!registry.environments) return listArchivedSessions();
  const ids = registry.archivedSessionIds.filter(isValidSessionId);
  if (!ids.length) return [];
  const records = await host.sessionQuery.filterSessions([{ kind: 'id', values: ids }]);
  const rows: ArchivedSession[] = [];
  for (const { header } of records) {
    const { id } = header;
    const workspace = registry.resolveBySession(id);
    const projectPath = workspace ? registry.environments.mainDirectory(workspace.defaultEnvironmentId) : header.cwd ?? null;
    const values = summary(host, header);
    let title = values?.title?.trim();
    if (!title && !values?.sessionListMetadata?.blank) {
      try { title = titleFromEvents((await host.sessionQuery.readSession(id)).events); }
      catch { /* A damaged log may still be restored through the registry. */ }
    }
    rows.push({
      id, title: title || '未命名对话', projectId: workspace?.id, projectPath,
      projectTitle: workspace?.title.trim() || (projectPath ? basename(projectPath) : '无项目'),
      updatedAt: values?.sessionListMetadata?.lastPromptAt ?? header.createdAt,
    });
  }
  return rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export async function removeArchives(registry: Registry, id?: string): Promise<number> {
  if (id !== undefined && !isValidSessionId(id)) throw new Error('invalid session id');
  if (!registry.deleteSession) {
    if (registry.environments) throw new Error('当前 DSH 不支持安全删除会话');
    return id === undefined ? deleteAllArchivedSessions() : deleteArchivedSession(id);
  }
  const ids = id === undefined ? registry.archivedSessionIds.filter(isValidSessionId) : [id];
  let count = 0;
  for (const target of ids) {
    // The previous removal may have included this child, or the user may have restored it.
    if (!registry.archivedSessionIds.includes(target)) continue;
    try {
      count += (await registry.deleteSession(target)).length;
    } catch (error) {
      // Old releases retained archive markers even after removing a log.
      if (error instanceof Error && error.name === 'WorkspaceUnknownSessionError') continue;
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        throw new Error('会话仍被占用。请关闭其他正在使用它的 DSH 实例，或重启 Harness 后再试。', { cause: error });
      }
      throw error;
    }
  }
  return count;
}
