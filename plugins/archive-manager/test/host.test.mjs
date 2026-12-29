import assert from 'node:assert/strict';
import test from 'node:test';
import { listArchives, removeArchives } from '../lib/host.js';
import { apply } from '../lib/index.js';

const first = 'session-11111111-2222-3333-4444-555555555555';
const second = 'session-22222222-2222-3333-4444-555555555555';

function fixture() {
  const session = { id: first };
  const workspaceRegistry = {
    archivedSessionIds: [first, second],
    environments: { mainDirectory(env) { assert.ok(env.startsWith('env-')); return '/current/project'; } },
    resolveBySession(id) { return { id: 'ws-' + id, title: id === first ? '自定义' : '', defaultEnvironmentId: 'env-' + id }; },
  };
  return {
    workspaceRegistry,
    sessions: { get: id => id === first ? session : undefined },
    sessionQuery: {
      async filterSessions(filters) {
        assert.deepEqual(filters, [{ kind: 'id', values: [first, second] }]);
        return [first, second].map(id => ({ header: { id, createdAt: 10, cwd: '/original' } }));
      },
      async readSession() { throw Error('unexpected log read'); },
    },
    sessionProjections: {
      getProjections(live) {
        assert.equal(live, session);
        return { values: { title: '活动', sessionListMetadata: { lastPromptAt: 20 } } };
      },
      getProjectionsFromCache(header) {
        assert.equal(header.id, second);
        return { values: { title: '缓存', sessionListMetadata: { lastPromptAt: 30 } } };
      },
    },
  };
}

test('0.4 archive summaries follow workspace environments, preserving separate owners for one directory', async () => {
  const rows = await listArchives(fixture());
  assert.deepEqual(rows.map(row => [row.title, row.projectTitle, row.projectPath, row.updatedAt]), [
    ['缓存', 'project', '/current/project', 30], ['活动', '自定义', '/current/project', 20],
  ]);
  assert.notEqual(rows[0].projectId, rows[1].projectId);
});

test('unowned sessions use the original directory and an unavailable projection falls back to log events', async () => {
  const host = fixture();
  host.workspaceRegistry.resolveBySession = () => undefined;
  host.sessionProjections.getProjectionsFromCache = () => undefined;
  host.sessionQuery.readSession = async id => {
    assert.equal(id, second);
    return { events: [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '首条消息' }] } }] };
  };
  const rows = await listArchives(host);
  assert.equal(rows[1].title, '首条消息');
  assert.equal(rows[1].projectPath, '/original');
  assert.equal(rows[1].updatedAt, 10);
});

test('0.4 deletes only archived roots, rechecking after each native cascade and propagating lock failures', async () => {
  const registry = fixture().workspaceRegistry;
  await assert.rejects(removeArchives(registry), /不支持/);
  registry.deleteSession = async () => { throw Error('locked'); };
  await assert.rejects(removeArchives(registry, first), /locked/);
  await assert.rejects(removeArchives(registry, '../file'), /invalid session id/);
  assert.equal(await removeArchives(registry, first.replace('1111', 'aaaa')), 0);
  registry.deleteSession = async id => {
    assert.equal(id, first);
    registry.archivedSessionIds = [];
    return [first, second];
  };
  assert.equal(await removeArchives(registry), 2);
});

test('archive routes reject a scoped guest before touching global sessions', async () => {
  const routes = [];
  apply({ effect: fn => fn(), webServer: { register: route => routes.push(route) } });
  assert.equal(routes.length, 4);
  for (const route of routes) {
    let status;
    await route.handler({}, { writeHead(code) { status = code; }, end() {} }, { principal: { kind: 'connection' } });
    assert.equal(status, 403);
  }
});

test('old deletion markers are skipped and a live writer cannot trigger a disk fallback', async () => {
  const registry = fixture().workspaceRegistry;
  registry.deleteSession = async id => {
    if (id === first) throw Object.assign(new Error('missing'), { name: 'WorkspaceUnknownSessionError' });
    return [id];
  };
  assert.equal(await removeArchives(registry), 1);
  registry.deleteSession = async () => { throw Object.assign(Error('busy'), { name: 'SessionAlreadyOwnedError' }); };
  await assert.rejects(removeArchives(registry, second), /会话仍被占用/);
});
