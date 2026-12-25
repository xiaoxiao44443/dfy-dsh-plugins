import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace';

// The bridge also runs on hosts predating the 0.4 environment API.
type SessionWorkspace = Pick<Workspace, 'id' | 'title' | 'attachSession'> & {
  readonly path?: string;
  readonly defaultEnvironmentId?: string;
};

interface SessionWorkspaceRegistry {
  get(id: WorkspaceId): SessionWorkspace | undefined;
  resolveByPath(path: string): Promise<SessionWorkspace | undefined>;
  create(path: string): Promise<SessionWorkspace>;
  resolveBySession?(id: SessionId): SessionWorkspace | undefined;
  findByMainDirectory?(path: string): Promise<readonly SessionWorkspace[]>;
  readonly environments?: { mainDirectory(id: string): string };
}

function mainDirectory(registry: SessionWorkspaceRegistry, workspace: SessionWorkspace): string {
  const cwd = workspace.defaultEnvironmentId === undefined
    ? workspace.path
    : registry.environments?.mainDirectory(workspace.defaultEnvironmentId);
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error(`无法确定 Harness 工作区的主目录：${workspace.id}`);
  }
  return cwd;
}

export async function resolveSessionWorkspace(
  registry: SessionWorkspaceRegistry,
  { workspaceId, cwd, template }: { workspaceId?: string; cwd?: string; template?: Agent },
): Promise<{ workspace: SessionWorkspace; cwd: string }> {
  // A session's original cwd can outlive a change to the project's main directory.
  const preferred = workspaceId !== undefined
    ? registry.get(WorkspaceId(workspaceId))
    : template && registry.resolveBySession?.(template.id);
  if (workspaceId !== undefined && preferred === undefined) {
    throw new Error(`Harness 工作区不存在：${workspaceId}`);
  }

  let workspace = preferred;
  if (cwd !== undefined || workspace === undefined) {
    const directory = cwd ?? template?.session.header.cwd;
    if (!directory) {
      throw new Error('无法确定新会话的工作目录，请提供 cwd、workspaceId 或用于继承的 Harness 会话。');
    }
    let match: SessionWorkspace | undefined;
    if (preferred && registry.findByMainDirectory) {
      // Several projects can share a main directory. Keep the requested or inherited owner when possible.
      const matches = await registry.findByMainDirectory(directory);
      match = matches.find(candidate => candidate.id === preferred.id) ?? matches[0];
    } else {
      match = await registry.resolveByPath(directory);
    }
    if (workspaceId !== undefined && preferred && match?.id !== preferred.id) {
      throw new Error(`cwd 与工作区路径不一致：${mainDirectory(registry, preferred)}`);
    }
    workspace = match ?? await registry.create(directory);
  }

  return { workspace, cwd: mainDirectory(registry, workspace) };
}
