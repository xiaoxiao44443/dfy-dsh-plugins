import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSessionWorkspace } from '../lib/session-workspace.js';

const template = { id: 'original', session: { header: { cwd: '/old' } } };
const project = { id: 'project', defaultEnvironmentId: 'env', title: 'Project' };
const environments = {
  mainDirectory(id) {
    assert.equal(id, project.defaultEnvironmentId);
    return '/main';
  },
};

test('0.4 resolves a workspace id without a template or a Workspace.path', async () => {
  const registry = { environments, get: id => id === project.id ? project : undefined };
  const result = await resolveSessionWorkspace(registry, { workspaceId: project.id });
  assert.deepEqual(result, { workspace: project, cwd: '/main' });
  await assert.rejects(resolveSessionWorkspace(registry, { workspaceId: 'missing', template }), /工作区不存在/);
});

test('a template follows its owning workspace even after its main directory changes', async () => {
  const registry = { environments, resolveBySession: id => id === template.id ? project : undefined };
  assert.deepEqual(await resolveSessionWorkspace(registry, { template }), { workspace: project, cwd: '/main' });
});

test('an explicit directory overrides a template and uses the newly registered physical path', async () => {
  const registry = {
    environments,
    resolveBySession: () => ({ id: 'other', defaultEnvironmentId: 'other-env' }),
    findByMainDirectory: async () => [],
    create: async path => { assert.equal(path, '/alias'); return project; },
  };
  assert.deepEqual(await resolveSessionWorkspace(registry, { template, cwd: '/alias' }), { workspace: project, cwd: '/main' });
});

test('shared main directories preserve the selected workspace and reject conflicting cwd', async () => {
  const registry = {
    environments,
    get: () => project,
    resolveBySession: () => project,
    findByMainDirectory: async path => path === '/main' ? [{ id: 'first' }, project] : [{ id: 'different' }],
  };
  for (const selection of [{ workspaceId: project.id }, { template }]) {
    const result = await resolveSessionWorkspace(registry, { ...selection, cwd: '/main' });
    assert.equal(result.workspace, project);
  }
  await assert.rejects(resolveSessionWorkspace(registry, { workspaceId: project.id, cwd: '/other' }), /路径不一致.*\/main/);
});

test('a missing environment directory cannot silently create a session with an undefined cwd', async () => {
  const registry = { get: () => project, environments: { mainDirectory: () => undefined } };
  await assert.rejects(resolveSessionWorkspace(registry, { workspaceId: project.id, template }), /主目录/);
});

test('ungrouped templates and legacy workspaces retain directory lookup and mismatch checks', async () => {
  const legacy = { id: 'legacy', path: '/canonical' };
  const registry = {
    get: () => legacy,
    resolveByPath: async path => path === '/old' ? legacy : undefined,
  };
  for (const request of [{ template }, { workspaceId: legacy.id }, { cwd: '/old' }]) {
    assert.deepEqual(await resolveSessionWorkspace(registry, request), { workspace: legacy, cwd: '/canonical' });
  }
  await assert.rejects(resolveSessionWorkspace(registry, { workspaceId: legacy.id, cwd: '/wrong' }), /路径不一致/);
  await assert.rejects(resolveSessionWorkspace(registry, {}), /无法确定新会话的工作目录/);
});
