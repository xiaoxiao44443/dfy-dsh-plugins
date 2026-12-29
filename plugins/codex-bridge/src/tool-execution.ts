import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { codeModeToolArguments, publicToolSchemas } from './logic.js';

interface Schema { name: string; description?: string; parameters?: unknown }
interface ToolSet { dispose(): void }
interface LegacyTools {
  schemas(agent: Agent): Schema[];
  execute(input: { callId: string; name: string; arguments: unknown; agent: Agent; signal: AbortSignal }): Promise<unknown>;
}
interface BatchTools {
  execute(input: { agent: Agent; signal: AbortSignal; toolSet?: ToolSet; calls: {
    type: 'tool-call'; id: string; name: string; arguments: string;
  }[] }): Promise<{ results: { callId: string; result: unknown }[]; additionalContexts: UserMessage[] }>;
}
interface ExecutorTools extends BatchTools {
  setExecutor: unknown;
  resolve(input: { agent: Agent; modelSelection: unknown; signal: AbortSignal }): Promise<ToolSet>;
  schemas(agent: Agent, toolSet?: ToolSet): Schema[];
}
interface ToolRoot {
  get?(name: string, agent: Agent): Schema | undefined;
  bindings?(agent: Agent): readonly Schema[];
}
interface RegistryTools extends BatchTools {
  setRoot: unknown;
  getAll(agent: Agent): readonly (Schema & { origin?: Schema })[];
  selectRoot?(agent: Agent): ToolRoot;
  selectBaseRoot?(agent: Agent): ToolRoot;
}
type ModernAgent = Agent & { model: { current(): unknown }; ctx: { get(name: string): unknown } };
type NestedResults = Map<string, { name: string; result?: unknown }>;

function bridgeResult(root: unknown, nested: unknown): unknown {
  // A program can fail after its child tool succeeded. Keep that failure
  // visible instead of reporting a successful child as the whole operation.
  if (root !== null && typeof root === 'object' && 'isError' in root && root.isError === true) return root;
  return nested ?? root;
}

function executorTools(ctx: Context): ExecutorTools | undefined {
  const tools = ctx.tools as unknown as ExecutorTools;
  return typeof tools.setExecutor === 'function' ? tools : undefined;
}

// DSH 0.3 exposes the selected root's entries. PTC exposes run_code as its
// entry and the scoped child definitions as bindings. Never return handlers.
function registryView(ctx: Context, agent: Agent) {
  const tools = ctx.tools as unknown as RegistryTools;
  if (typeof tools.setRoot !== 'function') return;
  const callable = tools.getAll(agent);
  const program = callable.find(tool => tool.name === 'run_code');
  let bindings = program && tools.selectRoot?.(agent).bindings?.(agent);
  // In 0.4 the execution host can wrap the selected PTC root. Only expose
  // bindings of the actual program entry. Execution still uses ctx.tools.
  if (program && bindings === undefined) {
    const base = tools.selectBaseRoot?.(agent);
    if (base && base.get?.('run_code', agent) === (program.origin ?? program)) {
      bindings = base.bindings?.(agent);
    }
  }
  const schemas = publicToolSchemas([...callable, ...(bindings ?? [])])
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  return { tools, callable, schemas };
}

/** Resolve conditional registrations for the exact agent, including tool-list requests. */
export async function bridgeToolSchemas(ctx: Context, agent: Agent, signal: AbortSignal): Promise<Schema[]> {
  signal.throwIfAborted();
  const registry = registryView(ctx, agent);
  if (registry) return registry.schemas;
  const tools = executorTools(ctx);
  if (!tools) return publicToolSchemas((ctx.tools as unknown as LegacyTools).schemas(agent));
  const toolSet = await tools.resolve({ agent, modelSelection: (agent as ModernAgent).model.current(), signal });
  try { return publicToolSchemas(tools.schemas(agent, toolSet)); }
  finally { toolSet.dispose(); }
}

/** Keep registry selection, admission and approval authoritative across DSH versions. */
export async function executeBridgeTool(ctx: Context, agent: Agent, request: {
  callId: string; name: string; arguments: unknown; signal: AbortSignal;
}, nested: NestedResults): Promise<unknown> {
  const registry = registryView(ctx, agent);
  const tools = executorTools(ctx);
  const modelSelection = tools ? (agent as ModernAgent).model.current() : undefined;
  const toolSet = tools ? await tools.resolve({ agent, modelSelection, signal: request.signal }) : undefined;
  try {
    const legacy = ctx.tools as unknown as LegacyTools;
    const schemas = registry?.schemas ?? (tools ? tools.schemas(agent, toolSet) : legacy.schemas(agent));
    if (request.name === 'run_code' || !schemas.some(schema => schema.name === request.name)) {
      throw new Error(`Harness 工具不存在或当前会话不可用：${request.name}`);
    }
    // In the older executor API only the assembled model surface identifies PTC.
    const callable = tools ? (await ctx.systemPrompt.assemble({
      agent, scope: agent, signal: request.signal, modelSelection, toolSet,
    } as Parameters<typeof ctx.systemPrompt.assemble>[0])).tools : registry?.callable ?? schemas;
    request.signal.throwIfAborted();
    const runCode = registry && callable.some(schema => schema.name === request.name)
      ? undefined : callable.find(schema => schema.name === 'run_code');
    if (!runCode && !callable.some(schema => schema.name === request.name)) {
      throw new Error(`当前执行器未开放工具：${request.name}`);
    }
    const runtime = tools || registry ? (agent as ModernAgent).ctx.get('ptcRuntime') as { programFormat?: string } | undefined : undefined;
    const args = runCode ? codeModeToolArguments(request.name, request.arguments, runCode, runtime?.programFormat) : request.arguments;
    const pending = { name: request.name } as { name: string; result?: unknown };
    if (runCode) nested.set(request.callId, pending);
    try {
      const name = runCode ? 'run_code' : request.name;
      const service = registry?.tools ?? tools;
      if (service) {
        const batch = await ctx.agents.withInitiator(agent, () => service.execute({
          agent, signal: request.signal, ...(toolSet && { toolSet }),
          calls: [{ type: 'tool-call', id: request.callId, name, arguments: JSON.stringify(args) }],
        }));
        const root = batch.results.find(result => String(result.callId) === request.callId);
        if (!root) throw new Error('Harness 执行器没有返回本次工具调用的结果');
        for (const context of batch.additionalContexts) agent.inject(context);
        return bridgeResult(root.result, pending.result);
      }
      const result = await ctx.agents.withInitiator(agent, () => legacy.execute({
        callId: request.callId,
        name, arguments: args, agent, signal: request.signal,
      }));
      return bridgeResult(result, pending.result);
    } finally { nested.delete(request.callId); }
  } finally { toolSet?.dispose(); }
}
