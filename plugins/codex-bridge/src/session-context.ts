import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SkillSummary } from '@deepseek-ai/dsh-skill';

interface WorkingDirectory {
  get(session: Agent['session']): string;
  ensure(agent: Agent, signal: AbortSignal): Promise<string>;
  host?(session: Agent['session']): { id: string; cwd: string } | undefined;
}

/** Session headers keep the original checkout even after a worktree or host switch. */
export function sessionLocation(ctx: Context, agent: Agent) {
  const directory = ctx.get('workingDirectory') as WorkingDirectory | undefined;
  const remote = directory?.host?.(agent.session);
  if (remote) return { cwd: remote.cwd, host: remote.id };
  return { cwd: directory?.get(agent.session) ?? agent.session.header.cwd };
}

/** Match DSH's scoped skill lookup without treating a remote path as a local checkout. */
export async function sessionSkills(ctx: Context, agent: Agent, name?: string) {
  const signal = AbortSignal.timeout(30_000);
  const directory = ctx.get('workingDirectory') as WorkingDirectory | undefined;
  const remote = directory?.host?.(agent.session);
  const remoteOnly = remote !== undefined && ctx.get('execHostPolicy')?.canSwitchHosts(agent.session) === false;
  const options = {
    scope: agent, signal,
    ...(remote
      ? { cwd: remote.cwd, host: remote.id, hostIsOnlyMachine: remoteOnly }
      : { cwd: directory ? await directory.ensure(agent, signal) : agent.session.header.cwd }),
  };
  const registry = ctx.agentPresets.serviceFor(agent, 'skills') ?? ctx.skills;
  const usable = (skill: SkillSummary) => {
    if (!skill.invocation.modelInvocable) return false;
    const base = skill.resourceBase;
    return !remoteOnly || !base || base.kind === 'url'
      || (base.kind === 'directory' && 'host' in base && base.host === remote?.id);
  };
  const { skills, complete } = await registry.snapshot(options);
  if (name === undefined) return { skills: skills.filter(usable), complete };
  // Check the summary before asking a provider to load the body from disk.
  if (skills.some(skill => skill.name === name && usable(skill))) {
    const skill = await registry.get(name, options);
    if (skill && usable(skill)) return skill;
  }
  throw new Error(`Harness Skill 不存在：${name}`);
}
