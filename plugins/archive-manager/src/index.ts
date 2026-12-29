/**
 * dsh-archive-manager Host 半区：通过 webServer 提供四个 HTTP 接口，
 * 供浏览器端设置页（./client）同源调用。
 *
 * GET  /api/dsh-archive-manager/list   -> { sessions: [{ id, title, projectTitle, projectPath, updatedAt }] }
 * POST /api/dsh-archive-manager/unarchive -> { ok }（body: { id }）
 * POST /api/dsh-archive-manager/delete -> { ok, deleted }（body: { id }）
 * POST /api/dsh-archive-manager/delete-all -> { ok, deleted }
 */
import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver';
import { isValidSessionId } from './logic.js';
import { listArchives, removeArchives, type ArchiveHost } from './host.js';

export const name = 'archive-manager';

/** 硬依赖：HTTP 服务和工作区注册表均就绪后插件才激活。 */
export const inject = ['webServer', 'workspaceRegistry'];

/** Use the public registry operation so persistence and live lists update together. */
async function unarchiveSession(registry: ArchiveHost['workspaceRegistry'], id: string): Promise<boolean> {
  if (!isValidSessionId(id)) throw new Error(`invalid session id: ${JSON.stringify(id)}`);
  if (!registry.archivedSessionIds.includes(id)) return false;
  await registry.unarchiveSession(id);
  return true;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
      if (data.length > 1_000_000) {
        reject(new Error('payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data.length === 0 ? {} : JSON.parse(data));
      } catch (error) {
        reject(error instanceof Error ? error : new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function apply(ctx: Context): void {
  const registry = (ctx as unknown as ArchiveHost).workspaceRegistry;
  const host: ArchiveHost = {
    workspaceRegistry: registry,
    get sessions() { return ctx.get('sessions') as ArchiveHost['sessions']; },
    get sessionQuery() { return ctx.get('sessionQuery') as ArchiveHost['sessionQuery']; },
    get sessionProjections() { return ctx.get('sessionProjections') as ArchiveHost['sessionProjections']; },
  };
  const listRoute: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-archive-manager/list',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      try {
        sendJson(res, 200, { sessions: await listArchives(host), deletesRelated: !!registry.deleteSession });
      } catch (error) {
        sendJson(res, 500, { error: String(error) });
      }
    },
  };

  const deleteRoute: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-archive-manager/delete',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      try {
        const body = (await readJsonBody(req)) as { id?: unknown };
        const id = typeof body?.id === 'string' ? body.id : '';
        const deleted = await removeArchives(registry, id);
        if (deleted === 0) {
          sendJson(res, 404, { ok: false, error: '会话不存在或未归档' });
          return;
        }
        sendJson(res, 200, { ok: true, deleted });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error) });
      }
    },
  };

  const unarchiveRoute: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-archive-manager/unarchive',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      try {
        const body = (await readJsonBody(req)) as { id?: unknown };
        const id = typeof body?.id === 'string' ? body.id : '';
        const restored = await unarchiveSession(registry, id);
        if (!restored) {
          sendJson(res, 404, { ok: false, error: '会话不存在或未归档' });
          return;
        }
        sendJson(res, 200, { ok: true });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error) });
      }
    },
  };

  const deleteAllRoute: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-archive-manager/delete-all',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      try {
        const deleted = await removeArchives(registry);
        sendJson(res, 200, { ok: true, deleted });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error) });
      }
    },
  };

  for (const route of [listRoute, unarchiveRoute, deleteRoute, deleteAllRoute]) {
    ctx.effect(() => ctx.webServer.register({
      ...route,
      handler(req, res, peer?: { principal: { kind: string } }) {
        // Older web servers do not pass a peer. A scoped guest cannot manage global archives.
        if (peer && peer.principal.kind !== 'owner') return sendJson(res, 403, { error: '仅所有者可以管理归档对话' });
        return route.handler(req, res);
      },
    }), 'archive-manager: ' + route.path);
  }
}
