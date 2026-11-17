import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { codeModeToolArguments, publicToolSchemas } from './logic.js';

interface Schema { name: string; description?: string; parameters?: unknown }
interface ToolSet { dispose(): void }
interface BatchTools {
  setExecutor: unknown;
  resolve(input: { agent: Agent; modelSelection: unknown; signal: AbortSignal }): Promise<ToolSet>;
  schemas(agent: Agent, toolSet?: ToolSet): Schema[];
  execute(input: { agent: Agent; signal: AbortSignal; toolSet: ToolSet; calls: {
    type: 'tool-call'; id: string; name: string; arguments: string;
  }[] }): Promise<{ results: { callId: string; result: unknown }[]; additionalContexts: UserMessage[] }>;
}
type ModernAgent = Agent & { model: { current(): unknown }; ctx: { get(name: string): unknown } };
type NestedResults = Map<string, { name: string; result?: unknown }>;

function bridgeResult(root: unknown, nested: unknown): unknown {
  // A program can fail after its child tool succeeded. Keep that failure
  // visible instead of reporting a successful child as the whole operation.
  if (root !== null && typeof root === 'object' && 'isError' in root && root.isError === true) return root;
  return nested ?? root;
}

function batchTools(ctx: Context): BatchTools | undefined {
  const tools = ctx.tools as unknown as BatchTools;
  return typeof tools.setExecutor === 'function' ? tools : undefined;
}

/** Resolve conditional registrations for the exact agent, including tool-list requests. */
export async function bridgeToolSchemas(ctx: Context, agent: Agent, signal: AbortSignal): Promise<Schema[]> {
  const tools = batchTools(ctx);
  if (!tools) return publicToolSchemas(ctx.tools.schemas(agent));
  const toolSet = await tools.resolve({ agent, modelSelection: (agent as ModernAgent).model.current(), signal });
  try { return publicToolSchemas(tools.schemas(agent, toolSet)); }
  finally { toolSet.dispose(); }
}

/** Keep executor selection, admission and approval authoritative across both DSH contracts. */
export async function executeBridgeTool(ctx: Context, agent: Agent, request: {
  callId: string; name: string; arguments: unknown; signal: AbortSignal;
}, nested: NestedResults): Promise<unknown> {
  const tools = batchTools(ctx);
  const modelSelection = tools ? (agent as ModernAgent).model.current() : undefined;
  const toolSet = tools ? await tools.resolve({ agent, modelSelection, signal: request.signal }) : undefined;
  try {
    const schemas = tools ? tools.schemas(agent, toolSet) : ctx.tools.schemas(agent);
    if (request.name === 'run_code' || !schemas.some(schema => schema.name === request.name)) {
      throw new Error(`Harness 工具不存在或当前会话不可用：${request.name}`);
    }
    // New schemas() describes capabilities; the selected executor's model
    // surface is supplied by systemPrompt, and may expose only run_code.
    const callable = tools ? (await ctx.systemPrompt.assemble({
      agent, scope: agent, signal: request.signal, modelSelection, toolSet,
    } as Parameters<typeof ctx.systemPrompt.assemble>[0])).tools : schemas;
    request.signal.throwIfAborted();
    const runCode = callable.find(schema => schema.name === 'run_code');
    if (!runCode && !callable.some(schema => schema.name === request.name)) {
      throw new Error(`当前执行器未开放工具：${request.name}`);
    }
    const runtime = tools ? (agent as ModernAgent).ctx.get('ptcRuntime') as { programFormat?: string } | undefined : undefined;
    const args = runCode ? codeModeToolArguments(request.name, request.arguments, runCode, runtime?.programFormat) : request.arguments;
    const pending = { name: request.name } as { name: string; result?: unknown };
    if (runCode) nested.set(request.callId, pending);
    try {
      const name = runCode ? 'run_code' : request.name;
      if (tools && toolSet) {
        const batch = await ctx.agents.withInitiator(agent, () => tools.execute({
          agent, signal: request.signal, toolSet,
          calls: [{ type: 'tool-call', id: request.callId, name, arguments: JSON.stringify(args) }],
        }));
        const root = batch.results.find(result => String(result.callId) === request.callId);
        if (!root) throw new Error('Harness 执行器没有返回本次工具调用的结果');
        for (const context of batch.additionalContexts) agent.inject(context);
        return bridgeResult(root.result, pending.result);
      }
      const result = await ctx.agents.withInitiator(agent, () => ctx.tools.execute({
        callId: request.callId as Parameters<typeof ctx.tools.execute>[0]['callId'],
        name, arguments: args, agent, signal: request.signal,
      }));
      return bridgeResult(result, pending.result);
    } finally { nested.delete(request.callId); }
  } finally { toolSet?.dispose(); }
}
