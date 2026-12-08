import { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { resolveSelection, selectRunModel } from '../src/model-selection.js'
import type { ExecuteCommand } from '../src/protocol.js'

class FakeAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []

  override async resolveModel(provider: string, model: string) {
    return {
      id: model,
      name: model,
      provider,
      reasoning: {
        efforts: ['low', 'high'].map(id => ({ id: ReasoningEffortId(id), name: id })),
        defaultEffort: ReasoningEffortId('low'),
      },
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const baseCommand: ExecuteCommand = {
  v: 1,
  type: 'execute',
  request_id: 'req-1',
  cwd: process.cwd(),
  prompt: 'hello',
  mcp_servers: [],
}

async function runTurn(agent: Agent): Promise<void> {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const turnEnd = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  expect(turnEnd?.data.reason.kind).toBe('completed')
}

function modelChangeNotices(request: GenerateOptions): string[] {
  return request.messages
    .flatMap(message => message.content)
    .flatMap(block => block.type === 'text' && block.text.startsWith('[model changed:') ? [block.text] : [])
}

function requestHeaders(events: readonly SessionEvent[]): Array<[string, string, string | undefined]> {
  return events
    .filter(event => event.type === 'request/header')
    .map(event => [
      event.data.header.config.provider,
      event.data.header.config.model,
      event.data.header.config.reasoningEffort,
    ])
}

describe('selectRunModel', () => {
  it('applies model and reasoning-effort changes on resumed sessions and updates request/header', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      const persisted: SessionEvent[] = []
      let header!: SessionHeader
      const storageHandle = () => ({
        get id() { return header.id },
        get header() { return header },
        inheritedEventCount: SessionLogOffset(0),
        access: 'write' as const,
        read: async () => ({ events: structuredClone(persisted), eventState: 'detached' as const }),
        append: async (batch: readonly SessionEvent[]) => { persisted.push(...structuredClone(batch)) },
        flush: async () => {},
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      })
      ctx.provide('sessionPersistence', {
        identity: Symbol('test-persistence'),
        create: async (meta: SessionHeader) => { header = meta; return storageHandle() },
        open: async () => storageHandle(),
      })

      const adapter = new FakeAdapter()
      ctx.llm.registerAdapter(['gateway', 'other'], adapter)
      await mountAgentLoopTestHarness(ctx)

      const sessionId = SessionId('multica-resume-model-test')
      const setup = (selection: ModelSelection) => (agentCtx: Context, agent: Agent) => {
        selectRunModel(agentCtx, agent, selection)
      }

      // Turn 1: create session with model-A (high effort)
      const modelA: ModelSelection = {
        provider: 'gateway',
        model: 'model-A',
        reasoningEffort: ReasoningEffortId('high'),
      }
      let handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: process.cwd() },
        agentOptions: modelA,
        setup: setup(modelA),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))
      await handle.dispose()

      expect(requestHeaders(persisted)).toEqual([['gateway', 'model-A', 'high']])

      // Turn 2: resume same session with model-B and omitted effort (must use model-B + adapter default 'low')
      const modelB: ModelSelection = { provider: 'gateway', model: 'model-B' }
      handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: modelB,
        setup: setup(modelB),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))
      await handle.dispose()

      expect(requestHeaders(persisted)).toEqual([
        ['gateway', 'model-A', 'high'],
        ['gateway', 'model-B', 'low'],
      ])
      expect(modelChangeNotices(adapter.requests[0])).toHaveLength(0)
      expect(modelChangeNotices(adapter.requests[1])).toEqual([
        '[model changed: assistant turns above this point were generated by model-A; the session continues with model-B]',
      ])

      // Turn 3: resume with same route, explicit effort 'high' (no new model-switch notice)
      const modelBHigh: ModelSelection = {
        provider: 'gateway',
        model: 'model-B',
        reasoningEffort: ReasoningEffortId('high'),
      }
      handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: modelBHigh,
        setup: setup(modelBHigh),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))
      await handle.dispose()

      expect(modelChangeNotices(adapter.requests[2])).toHaveLength(1)

      // Turn 4: resume with identical selection (no redundant model/selection event, no new notice)
      const selectionEventsBeforeSameResume = persisted.filter(event => event.type === 'model/selection').length
      handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: modelBHigh,
        setup: setup(modelBHigh),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))
      await handle.dispose()

      expect(persisted.filter(event => event.type === 'model/selection')).toHaveLength(selectionEventsBeforeSameResume)
      expect(modelChangeNotices(adapter.requests[3])).toHaveLength(1)

      // Turn 5: resume across providers (gateway/model-B -> other/model-C)
      const modelC: ModelSelection = {
        provider: 'other',
        model: 'model-C',
        reasoningEffort: ReasoningEffortId('high'),
      }
      handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: modelC,
        setup: setup(modelC),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))

      expect(adapter.requests.map(request => [request.provider, request.model, request.reasoningEffort])).toEqual([
        ['gateway', 'model-A', 'high'],
        ['gateway', 'model-B', 'low'],
        ['gateway', 'model-B', 'high'],
        ['gateway', 'model-B', 'high'],
        ['other', 'model-C', 'high'],
      ])
      expect(requestHeaders(persisted)).toEqual([
        ['gateway', 'model-A', 'high'],
        ['gateway', 'model-B', 'low'],
        ['gateway', 'model-B', 'high'],
        ['gateway', 'model-B', 'high'],
        ['other', 'model-C', 'high'],
      ])
      expect(modelChangeNotices(adapter.requests[4])).toEqual([
        '[model changed: assistant turns above this point were generated by model-A; the session continues with model-B]',
        '[model changed: assistant turns above this point were generated by gateway/model-B; the session continues with other/model-C]',
      ])
      expect(handle.agent.model.current()).toEqual(modelC)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not record a model/selection event when resume setup rejects before selecting', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      const persisted: SessionEvent[] = []
      let header!: SessionHeader
      const storageHandle = () => ({
        get id() { return header.id },
        get header() { return header },
        inheritedEventCount: SessionLogOffset(0),
        access: 'write' as const,
        read: async () => ({ events: structuredClone(persisted), eventState: 'detached' as const }),
        append: async (batch: readonly SessionEvent[]) => { persisted.push(...structuredClone(batch)) },
        flush: async () => {},
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      })
      ctx.provide('sessionPersistence', {
        identity: Symbol('test-persistence'),
        create: async (meta: SessionHeader) => { header = meta; return storageHandle() },
        open: async () => storageHandle(),
      })

      ctx.llm.registerAdapter(['gateway'], new FakeAdapter())
      await mountAgentLoopTestHarness(ctx)

      const sessionId = SessionId('multica-resume-reject-test')
      const modelA: ModelSelection = { provider: 'gateway', model: 'model-A' }
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: '/expected/cwd' },
        agentOptions: modelA,
        setup: (agentCtx, agent) => selectRunModel(agentCtx, agent, modelA),
      })
      await runTurn(handle.agent)
      await ctx.sessions.flush(handle.agent.session)
      persisted.splice(0, persisted.length, ...structuredClone(handle.agent.session.snapshotEvents()))
      await handle.dispose()

      const countBefore = persisted.filter(event => event.type === 'model/selection').length
      const modelB: ModelSelection = { provider: 'gateway', model: 'model-B' }
      await expect(ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: modelB,
        setup: (agentCtx, agent) => {
          if (agent.session.header.cwd !== '/different/cwd') {
            throw new Error('different working directory')
          }
          selectRunModel(agentCtx, agent, modelB)
        },
      })).rejects.toThrow('different working directory')

      expect(persisted.filter(event => event.type === 'model/selection')).toHaveLength(countBefore)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('resolveSelection', () => {
  it('honors profile default effort, explicit overrides, adapter defaults, and rejects unsupported effort', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      ctx.llm.registerAdapter(['gateway'], new FakeAdapter())
      ctx.provide('agentDefaultModel', {
        currentSelection: () => ({
          provider: 'gateway',
          model: 'model-A',
          reasoningEffort: ReasoningEffortId('high'),
        }),
      } as Context['agentDefaultModel'])

      expect(await resolveSelection(ctx, baseCommand)).toEqual({
        provider: 'gateway',
        model: 'model-A',
        reasoningEffort: 'high',
      })
      expect(await resolveSelection(ctx, { ...baseCommand, reasoning_effort: 'low' })).toEqual({
        provider: 'gateway',
        model: 'model-A',
        reasoningEffort: 'low',
      })
      const modelB = { provider: 'gateway', id: 'model-B' }
      expect(await resolveSelection(ctx, { ...baseCommand, model: modelB })).toEqual({
        provider: 'gateway',
        model: 'model-B',
      })
      expect(await resolveSelection(ctx, {
        ...baseCommand,
        model: { ...modelB, reasoning_effort: 'low' },
      })).toEqual({
        provider: 'gateway',
        model: 'model-B',
        reasoningEffort: 'low',
      })
      expect(await resolveSelection(ctx, {
        ...baseCommand,
        model: { ...modelB, reasoning_effort: 'low' },
        reasoning_effort: 'high',
      })).toEqual({
        provider: 'gateway',
        model: 'model-B',
        reasoningEffort: 'high',
      })
      await expect(resolveSelection(ctx, { ...baseCommand, reasoning_effort: 'invalid' }))
        .rejects.toThrow('not supported')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
