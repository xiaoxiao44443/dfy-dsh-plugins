// Integration checks against the shipped DSH runtime. No models, user data,
// sockets, or installed profile are used. All sessions live only in memory.
import assert from 'node:assert/strict';
import { resolve, join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { bridgeToolSchemas, executeBridgeTool } from '../plugins/codex-bridge/lib/tool-execution.js';
import { ToolTurns } from '../plugins/codex-bridge/lib/tool-turns.js';
import { installNativePromptBridge } from '../plugins/media-blocks/lib/native-prompt.js';

const runtime = process.argv[2] && resolve(process.argv[2]);
if (!runtime) throw new Error('Usage: node scripts/test-runtime-compat.mjs <DSH runtime directory>');
const runtimeRequire = createRequire(createRequire(join(runtime, 'package.json')).resolve('@deepseek-ai/dsh/package.json'));
const sdk = (name) => import(pathToFileURL(runtimeRequire.resolve(`@deepseek-ai/${name}`)).href);
const { Context, Service } = await sdk('cordis');
const session = await sdk('dsh-session');
const splitStore = session.SessionStore === undefined;
const { SessionStore, Session } = splitStore ? await sdk('dsh-session-store') : session;
const { AgentRegistry } = await sdk('dsh-agent');
const { SessionProjectionRegistry } = await sdk('dsh-session-projection');
const { AgentLoop } = await sdk('dsh-agent-loop');
const { ApprovalService } = await sdk('dsh-user-approval');
const { ToolRuntime } = await sdk('dsh-tools');

const ctx = new Context();
if (splitStore) await ctx.plugin((await sdk('dsh-session-data-persisted')).default);
await ctx.plugin(SessionStore);
await ctx.plugin(SessionProjectionRegistry);
await ctx.plugin(AgentRegistry);
ctx.provide('llm', { prepareCall() { throw new Error('Integration test must never invoke a model'); } });
await ctx.plugin((await sdk('dsh-system-prompt')).default);
await ctx.plugin(ToolRuntime);
let executor;
const registry = typeof ctx.tools.setRoot === 'function';
const backend = mode => sdk('dsh-tool-' + (registry ? 'registry-' : 'executor-') + mode);
if (registry || typeof ctx.tools.setExecutor === 'function') executor = await ctx.plugin(await backend('native'));
// Service.init now registers the factory asynchronously; await its lifecycle.
await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
await ctx.plugin(ApprovalService, { policy: 'ask' });
const turns = new ToolTurns(ctx);
const handle = await ctx.agents.create({ sessionId: 'session-compat-fixture', agentOptions: { provider: 'fixture', model: 'fixture' } });
const agent = handle.agent;
try {
  let answer = 'allowed-once';
  let decisions = 0;
  ctx.on('approval/request', async () => { decisions++; return answer === 'wait' ? new Promise(() => {}) : answer; });
  let effects = 0;
  const invoke = () => turns.execute(agent, 'fixture', async signal => {
    const outcome = await ctx.approval.request({ agent, toolName: 'fixture', reason: 'fixture approval', signal });
    if (outcome === 'allowed-once') effects++;
    return outcome;
  }, AbortSignal.timeout(5000));
  assert.equal(await invoke(), 'allowed-once');
  answer = 'rejected';
  assert.equal(await invoke(), 'rejected');
  await agent.whenIdle();
  assert.equal(effects, 1);
  assert.equal(decisions, 2);
  const events = agent.session.snapshotEvents();
  let open = false;
  for (const event of events) {
    if (event.type === 'turn/start') { assert.equal(open, false); open = true; }
    if (event.type === 'approval/asked' || event.type === 'approval/decided') assert.equal(open, true);
    if (event.type === 'turn/end') open = false;
  }
  assert.equal(open, false);
  assert.equal(events.filter(e => e.type === 'approval/asked').length, 2);
  assert.equal(events.filter(e => e.type === 'approval/decided').length, 2);
  assert.equal(events.some(e => e.type === 'request/header' || e.type === 'assistant/message'), false);
  console.log('PASS actual AgentLoop + ApprovalService: allowed/rejected, enclosed audit, no model request');

  const order = [];
  await Promise.all([1, 2, 3].map(i => turns.execute(agent, 'queued', async () => { order.push(i); return i; }, AbortSignal.timeout(5000))));
  assert.deepEqual(order, [1, 2, 3]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = turns.execute(agent, 'hold', async () => { entered.resolve(); await release.promise; return 'done'; }, AbortSignal.timeout(5000));
  await entered.promise;
  const cancelQueued = new AbortController();
  const cancelled = turns.execute(agent, 'cancel-queued', async () => { throw new Error('cancelled request must not execute'); }, cancelQueued.signal);
  const rejected = assert.rejects(cancelled);
  cancelQueued.abort(new Error('fixture cancelled'));
  release.resolve();
  await first; await rejected; await agent.whenIdle();
  assert.equal(agent.inbox.nextTurn.length, 0);
  answer = 'wait';
  const cancelApproval = new AbortController();
  const asked = Promise.withResolvers();
  const stopAsked = ctx.on('session/event', (_session, event) => { if (event.type === 'approval/asked') asked.resolve(); });
  const active = turns.execute(agent, 'cancel-approval', signal => ctx.approval.request({ agent, toolName: 'cancel-approval', signal }), cancelApproval.signal);
  const activeRejected = assert.rejects(active);
  await asked.promise; cancelApproval.abort(new Error('withdraw approval')); await activeRejected;
  await agent.whenIdle(); stopAsked();
  const lastDecision = agent.session.snapshotEvents().filter(e => e.type === 'approval/decided').at(-1);
  assert.equal(lastDecision.data.outcome, 'cancelled');
  console.log('PASS actual AgentLoop: concurrent FIFO, queued cancellation, in-flight approval cancellation');
  const replay = splitStore
    ? Session.fromData(await ctx.sessionData.create(agent.session.header, { seed: agent.session.snapshotEvents() }), { mode: 'restore' })
    : Session.create(agent.id, agent.session.snapshotEvents(), agent.session.header);
  assert.deepEqual(replay.snapshotEvents().slice(0, agent.session.seq), agent.session.snapshotEvents());
  console.log('PASS actual Session replay validator: tool and approval turns form a valid durable log');

  let toolBodies = 0;
  ctx.tools.register({ name: 'integration_fixture', description: 'Fixture', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => ++toolBodies,
  });
  ctx.on('tools/pre-execute', async (execution, next) => execution.name === 'integration_fixture' ? { kind: 'ask', reason: 'fixture permission' } : next());
  answer = 'allowed-once';
  const verifyTools = async () => {
    const schemas = await bridgeToolSchemas(ctx, agent, AbortSignal.timeout(5000));
    assert.ok(schemas.some(schema => schema.name === 'integration_fixture'));
    assert.ok(schemas.every(schema => !('execute' in schema) && schema.name !== 'run_code'));
  };
  await verifyTools();
  const toolCall = id => turns.execute(agent, 'integration_fixture', signal => executeBridgeTool(ctx, agent, { callId: id, name: 'integration_fixture', arguments: {}, signal }, new Map()), AbortSignal.timeout(5000));
  assert.equal((await toolCall('fixture-allow')).isError, false);
  answer = 'rejected';
  assert.equal((await toolCall('fixture-deny')).isError, true);
  assert.equal(toolBodies, 1);
  console.log('PASS actual ToolRuntime: original pre-execute policy and approval gate control body execution');

  if (executor) {
    await agent.whenIdle();
    await executor.dispose();
    // Only the program engine is a fixture. The scoped executor, admission,
    // PTC child dispatch, policy/approval and structured results are upstream.
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    let format = 'function-body';
    let failAfterChild = false;
    const runtime = {
      language: 'typescript', retainsState: false,
      get programFormat() { return format; },
      executionInstructions: 'Fixture execution',
      timeout: { defaultMs: 5000, maxMs: 5000 },
      resolve: request => ({ ...request, cwd: process.cwd(), timeoutMs: 5000 }),
      async run(spec) {
        assert.equal(spec.program.startsWith('return '), format === 'function-body');
        try {
          const code = format === 'function-body' ? spec.program : 'return ' + spec.program;
          const value = await new AsyncFunction(...spec.bindings.map(b => b.global), code)(...spec.bindings.map(b => b.functions));
          if (failAfterChild) throw new Error('program failed after child completed');
          return { value, logs: [], output: [] };
        } catch (error) { return { logs: [], output: [], error: { kind: 'exception', message: String(error) } }; }
      },
      async release() {},
    };
    ctx.provide('workingDirectory', { ensure: async () => process.cwd() });
    ctx.provide('ptcRuntime', runtime);
    executor = await ctx.plugin(await backend('ptc'));
    await verifyTools();
    const nested = new Map();
    const stop = ctx.on('tools/result', (execution, result) => {
      const pending = nested.get(String(execution.rootCallId));
      if (pending && execution.callId !== execution.rootCallId && execution.name === pending.name) pending.result = result;
    });
    const call = id => turns.execute(agent, 'integration_fixture', signal => executeBridgeTool(ctx, agent, {
      callId: id, name: 'integration_fixture', arguments: {}, signal,
    }, nested), AbortSignal.timeout(5000));
    answer = 'allowed-once';
    for (format of ['function-body', 'script', 'repl']) {
      const before = toolBodies;
      const result = await call('ptc-' + format);
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(result.value, before + 1);
    }
    failAfterChild = true;
    assert.equal((await call('ptc-late-error')).isError, true);
    failAfterChild = false;
    answer = 'rejected';
    const beforeDenied = toolBodies;
    assert.equal((await call('ptc-denied')).isError, true);
    assert.equal(toolBodies, beforeDenied);
    assert.equal(nested.size, 0);
    stop();
    await agent.whenIdle();
    await executor.dispose();
    executor = await ctx.plugin(await backend('native'));
    console.log('PASS actual PTC executor: selected transport, function/script/REPL syntax, child result and denial');
  }

  // Cordis rebinding creates caller proxies; verify install/cleanup against them.
  const callerContexts = [];
  class Controller extends Service {
    constructor(context) { super(context, 'fixtureController'); }
    async prompt() { callerContexts.push(this.ctx.invocation?.peer?.principal); return { accepted: true }; }
  }
  ctx.accessor('invocation', { get: () => undefined });
  new Controller(ctx);
  const controller = ctx.fixtureController;
  const cleanup1 = installNativePromptBridge(controller, {});
  const cleanup2 = installNativePromptBridge(controller, {});
  cleanup1();
  assert.deepEqual(await controller.prompt({ sessionId: 'test', content: [] }, new AbortController().signal), { accepted: true });
  const caller = { kind: 'connection', id: 'caller-fixture' };
  const called = ctx.extend({ invocation: { peer: { principal: caller } } }).fixtureController;
  await called.prompt({ sessionId: 'test', content: [] }, new AbortController().signal);
  assert.deepEqual(callerContexts, [undefined, caller]);
  cleanup2();
  assert.equal(Object.hasOwn(controller, 'prompt'), false);
  console.log('PASS actual Cordis service proxy: caller context, native prompt install, overlapping reload and cleanup');

  const { SessionCommandController } = await import(pathToFileURL(join(dirname(runtimeRequire.resolve('@deepseek-ai/dsh-api-session-controller/package.json')), 'lib/types/commands.js')).href);
  const inbox = { nextTurn: [], nextStep: [] };
  const uploadEvents = [];
  const receiver = { id: 'session-upload-fixture', inbox, session: { get seq() { return uploadEvents.length; }, inheritedEventCount: 0, snapshotEvents: (offset = 0) => uploadEvents.slice(offset) }, followup: message => { inbox.nextTurn.push(message); uploadEvents.push({ type: 'agent/inbox/spliced', seq: uploadEvents.length, data: { inserted: [message] } }); } };
  const selection = { provider: 'fixture', model: 'text-only' };
  receiver.model = { current: () => selection };
  const agentController = { resolveAgent: async () => ({ agent: receiver }), selectionFor: () => ({ current: selection }), serializeImageAdmission: (_agent, run) => run() };
  const imageRef = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 };
  const fileRef = { attachmentId: 'file-fixture', name: 'notes.txt', bytes: 1 };
  let binds = 0;
  const files = { resolve: (_agent, id) => id === 'own-file' ? fileRef : undefined, bindPrompt: () => ({ commit() { binds++; }, [Symbol.dispose]() {} }) };
  const host = { effect: ctx.effect.bind(ctx), agents: { get: () => receiver }, fileUploads: files,
    llm: { listProviders: () => [{ id: 'fixture' }], resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    attachments: { admitPromptContent: async parts => parts.map(p => p.type === 'image' ? { type: 'image', attachment: imageRef } : p) },
  };
  const commands = new SessionCommandController(host, agentController, '/tmp');
  const { SessionController } = await sdk('dsh-api-session-controller');
  class UploadController extends Service {
    constructor(context) { super(context, 'uploadFixtureController'); this.commands = commands; }
    resolveAgent(id) { return agentController.resolveAgent(id); }
    prompt(request, signal = new AbortController().signal) {
      return SessionController.prototype.prompt.call(this, request, signal);
    }
  }
  new UploadController(ctx);
  const native = ctx.uploadFixtureController;
  const prompt = { sessionId: receiver.id, requestId: 'upload-retry', mode: 'queue', content: [
    { type: 'image', mediaType: 'image/png', data: 'fixture' }, { type: 'file', receiptId: 'own-file' },
  ], clientTimeZone: 'Asia/Shanghai' };
  await assert.rejects(native.prompt(prompt), e => e.details.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');
  const removeNative = installNativePromptBridge(native, { prepare: async () => true, admit: host.attachments.admitPromptContent, isLive: a => a === receiver, files });
  await Promise.all([native.prompt(prompt, new AbortController().signal), native.prompt(prompt, new AbortController().signal)]);
  assert.equal(inbox.nextTurn.length, 1); assert.equal(binds, 1);
  assert.deepEqual(inbox.nextTurn[0].content.map(p => p.type), ['plugin:dfy-media', 'file']);
  await assert.rejects(native.prompt({ ...prompt, requestId: 'bad-timezone', clientTimeZone: 'Not/A_Timezone' }, new AbortController().signal), e => e.code === 'session/invalid-time-zone');
  assert.equal(inbox.nextTurn.length, 1);
  const sources = [{ kind: 'connection', id: 'first-caller' }, { kind: 'connection', id: 'second-caller' }];
  await Promise.all(sources.map((principal, i) => ctx.extend({ invocation: { peer: { principal } } }).uploadFixtureController.prompt(
    { ...prompt, requestId: 'scoped-upload-' + i }, new AbortController().signal)));
  assert.deepEqual(inbox.nextTurn.slice(1).map(message => message.source.principal), sources);
  if (registry || typeof ctx.tools.setExecutor === 'function') {
    files.resolve = (_agent, id) => id === 'own-file' ? {type:'file',attachment:fileRef}
      : id === 'own-image' ? {type:'image',attachment:imageRef} : undefined;
    const staged = {...prompt,requestId:'staged-image',content:[
      {type:'file',receiptId:'own-image'}, {type:'file',receiptId:'own-file'}
    ]};
    await native.prompt(staged, new AbortController().signal);
    const message = inbox.nextTurn.at(-1);
    assert.deepEqual(message.content.map(part=>part.type), ['plugin:dfy-media','file']);
    assert.deepEqual(message.content[1].attachment,fileRef);
    const count = inbox.nextTurn.length;
    await native.prompt(staged, new AbortController().signal);
    assert.equal(inbox.nextTurn.length,count);
    console.log('PASS official SessionController: staged image/file receipts and durable retry deduplication');
  }
  removeNative();
  console.log('PASS official SessionController: image fallback, mixed files, idempotency, timezone and concurrent caller identities');
} finally {
  turns.dispose();
  await handle.dispose();
}
