import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import test from 'node:test';
import { localInputDirectory, persistedSessionArtifactDirectory, sessionArtifactDirectory } from '../lib/session-storage.js';

const header = { id: 'session-fixture', cwd: resolve('workspace') };
const directory = resolve('sessions', header.id);
const signal = new AbortController().signal;

test('legacy persisted resources resolve by header after the agent is unloaded', async () => {
  const backend = {
    async list(received) { assert.equal(received, signal); return [header]; },
    locate(received) { assert.equal(received, header); return { path: join(directory, 'session.jsonl.zstd') }; },
  };
  assert.equal(await persistedSessionArtifactDirectory(backend, header.id, signal), directory);
  assert.equal(await persistedSessionArtifactDirectory(backend, 'missing', signal), undefined);
});

test('handle-based persistence resolves snapshots without opening or migrating sessions', async () => {
  const backend = {
    async stat(id, options) { assert.equal(options.signal, signal); return id === header.id ? { header, revision: 'r3' } : undefined; },
    list() { throw new Error('should not enumerate every session'); },
    open() { throw new Error('must not open or migrate a session to serve an artifact'); },
    locate(received) { assert.equal(received, header); return { path: join(directory, 'session.v3.jsonl.zstd') }; },
  };
  assert.equal(await persistedSessionArtifactDirectory(backend, header.id, signal), directory);
  assert.equal(await persistedSessionArtifactDirectory(backend, 'missing', signal), undefined);
  assert.equal(sessionArtifactDirectory(backend, header), directory);
});

test('list snapshots, cancellation and backends without disk locations are handled', async () => {
  const backend = {
    async list() { return [{ header, revision: 'r3' }]; },
    locate() { return { path: join(directory, 'session.v3.jsonl') }; },
  };
  assert.equal(await persistedSessionArtifactDirectory(backend, header.id, signal), directory);
  assert.equal(sessionArtifactDirectory({}, header), undefined);
  assert.equal(sessionArtifactDirectory({ locate: () => ({ path: 'relative.jsonl' }) }, header), undefined);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(persistedSessionArtifactDirectory(backend, header.id, controller.signal), /cancelled/);
});

test('local tool inputs follow the current checkout and preserve access failures', async () => {
  const agent = { session: { header } };
  const exec = { agent, signal };
  const service = { ensure: async (owner, abort) => {
    assert.equal(owner, agent);
    assert.equal(abort, signal);
    return '/current';
  } };
  assert.equal(await localInputDirectory(service, exec), '/current');
  assert.equal(await localInputDirectory(undefined, exec), header.cwd);
  assert.equal(await localInputDirectory(service, { signal }), undefined);
  await assert.rejects(localInputDirectory({ ensure() { throw Error('denied'); } }, exec), /denied/);
  await assert.rejects(localInputDirectory(service, { ...exec, host: { id: 'remote' } }), /远程/);
  await assert.rejects(localInputDirectory({ host: () => ({ id: 'remote' }) }, exec), /远程/);
});

test('0.4 reads the stored artifact location without relying on the private JSONL locator', async () => {
  const backend = { async stat() { return { header, location: { kind: 'jsonl', path: join(directory, 'session.v4.jsonl') } }; } };
  assert.equal(await persistedSessionArtifactDirectory(backend, header.id, signal), directory);
});
