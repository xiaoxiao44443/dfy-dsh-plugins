import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionLocation, sessionSkills } from '../lib/session-context.js';
import { bridgeToolSchemas, executeBridgeTool } from '../lib/tool-execution.js';

const invocation = { modelInvocable: true };
const agent = { session: { header: { cwd: '/original' } }, ctx: { get() {} } };

function host(workingDirectory, skills, presetSkills) {
  return {
    get: key => key === 'workingDirectory' ? workingDirectory : undefined,
    agentPresets: {
      serviceFor(scope, name) {
        assert.equal(scope, agent);
        assert.equal(name, 'skills');
        return presetSkills;
      },
    },
    skills,
  };
}

test('session listings follow worktree moves while skill reads validate the live cwd and use the preset', async () => {
  const skill = { name: 'fixture', invocation };
  const hidden = { name: 'manual', invocation: { modelInvocable: false } };
  const directory = {
    get: session => { assert.equal(session, agent.session); return '/worktree'; },
    ensure: async (owner, signal) => {
      assert.equal(owner, agent);
      assert.ok(signal instanceof AbortSignal);
      return '/recovered';
    },
  };
  const ctx = host(directory, undefined, {
    snapshot(options) {
      assert.equal(options.cwd, '/recovered');
      assert.equal(options.scope, agent);
      return { skills: [skill, hidden], complete: false };
    },
    get(name, options) {
      assert.equal(name, skill.name);
      assert.equal(options.cwd, '/recovered');
      return skill;
    },
  });
  assert.deepEqual(sessionLocation(ctx, agent), { cwd: '/worktree' });
  assert.deepEqual(await sessionSkills(ctx, agent), { skills: [skill], complete: false });
  assert.equal(await sessionSkills(ctx, agent, skill.name), skill);
  await assert.rejects(sessionSkills(ctx, agent, hidden.name), /Skill 不存在/);
  directory.ensure = async () => { throw new Error('directory denied'); };
  await assert.rejects(sessionSkills(ctx, agent), /directory denied/);
});

test('hosts without workingDirectory retain the original cwd and global skill registry', async () => {
  const ctx = host(undefined, {
    snapshot: () => ({ skills: [{ name: 'fixture', invocation }], complete: true }),
    get: (_name, options) => ({ cwd: options.cwd, invocation }),
  });
  assert.deepEqual(sessionLocation(ctx, agent), { cwd: '/original' });
  assert.equal((await sessionSkills(ctx, agent, 'fixture')).cwd, '/original');
});

test('a remote-only session never resolves a remote cwd locally or loads local skill files', async () => {
  const local = { name: 'local', invocation, resourceBase: { kind: 'directory', path: '/local' } };
  const remote = { name: 'remote', invocation, resourceBase: { kind: 'directory', host: 'server', path: '/remote' } };
  const skills = [local, remote];
  const ctx = host({ host: () => ({ id: 'server', cwd: '/checkout' }) }, {
    snapshot(options) {
      assert.equal(options.host, 'server');
      assert.equal(options.cwd, '/checkout');
      assert.equal(options.scope, agent);
      assert.equal(options.hostIsOnlyMachine, true);
      return { skills, complete: true };
    },
    get(name, options) {
      assert.equal(name, 'remote');
      assert.equal(options.host, 'server');
      assert.equal(options.hostIsOnlyMachine, true);
      return remote;
    },
  });
  const directory = ctx.get('workingDirectory');
  ctx.get = key => key === 'workingDirectory' ? directory : { canSwitchHosts: () => false };
  assert.deepEqual(sessionLocation(ctx, agent), { host: 'server', cwd: '/checkout' });
  assert.deepEqual(await sessionSkills(ctx, agent), { skills: [remote], complete: true });
  assert.equal(await sessionSkills(ctx, agent, 'remote'), remote);
  await assert.rejects(sessionSkills(ctx, agent, 'local'), /Skill 不存在/);
});

test('host-wrapped PTC exposes only its own bindings and still enforces root approval', async () => {
  const program = { name: 'run_code' };
  const signal = AbortSignal.timeout(5_000);
  const root = { get: () => program, bindings: () => [{ name: 'read_file', execute() {} }] };
  const denied = { isError: true, error: { message: 'approval denied' } };
  const ctx = {
    agents: { withInitiator: (owner, run) => { assert.equal(owner, agent); return run(); } },
    tools: {
      setRoot() {},
      getAll: () => [{ name: 'run_code', origin: program }],
      selectRoot: () => ({}),
      selectBaseRoot: () => root,
      execute({ calls }) {
        assert.equal(calls[0].name, 'run_code');
        return { results: [{ callId: calls[0].id, result: denied }], additionalContexts: [] };
      },
    },
  };
  const [schema] = await bridgeToolSchemas(ctx, agent, signal);
  assert.equal(schema.name, 'read_file');
  assert.equal(schema.execute, undefined);
  const request = { callId: 'call', name: schema.name, arguments: {}, signal };
  assert.equal(await executeBridgeTool(ctx, agent, request, new Map()), denied);
  root.get = () => ({ name: 'run_code' });
  assert.deepEqual(await bridgeToolSchemas(ctx, agent, signal), []);
  await assert.rejects(executeBridgeTool(ctx, agent, request, new Map()), /不可用/);
});
