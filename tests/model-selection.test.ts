import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { createOrResumeAgent, ResumeRejectedError } from '../src/index.js'
import { resolveSelection } from '../src/model-selection.js'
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

function makeActive(overrides: Partial<ExecuteCommand> = {}) {
  return {
    command: { ...baseCommand, ...overrides },
    cancelRequested: false,
  }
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

function installInMemoryPersistence(ctx: Context) {
  const store = new Map<string, { header: SessionHeader; events: SessionEvent[] }>()
  const handleFor = (id: string) => {
    const entry = store.get(id)
    if (entry === undefined) throw new Error(`session ${id} not found`)
    return {
      get id() { return entry.header.id },
      get header() { return entry.header },
      inheritedEventCount: SessionLogOffset(0),
      access: 'write' as const,
      read: async () => ({ events: structuredClone(entry.events), eventState: 'detached' as const }),
      append: async (batch: readonly SessionEvent[]) => { entry.events.push(...structuredClone(batch)) },
      flush: async () => {},
      close: async () => {},
      [Symbol.asyncDispose]: async () => {},
    }
  }
  ctx.provide('sessionPersistence', {
    identity: Symbol('test-persistence'),
    create: async (meta: SessionHeader) => {
      store.set(String(meta.id), { header: meta, events: [] })
      return handleFor(String(meta.id))
    },
    open: async (id: SessionId) => handleFor(String(id)),
  })
  return {
    snapshot(sessionId: string): SessionEvent[] {
      return store.get(sessionId)?.events ?? []
    },
    sync(agent: Agent): void {
      const entry = store.get(String(agent.session.id))
      if (entry !== undefined) {
        entry.events.splice(0, entry.events.length, ...structuredClone(agent.session.snapshotEvents()))
      }
    },
  }
}

describe('createOrResumeAgent model selection', () => {
  it('applies model and reasoning-effort changes on resumed sessions and updates request/header', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      const persistence = installInMemoryPersistence(ctx)
      const adapter = new FakeAdapter()
      ctx.llm.registerAdapter(['gateway', 'other'], adapter)
      await mountAgentLoopTestHarness(ctx)

      // Turn 1: create session with model-A (high effort)
      const modelA: ModelSelection = {
        provider: 'gateway',
        model: 'model-A',
        reasoningEffort: ReasoningEffortId('high'),
      }
      let created = await createOrResumeAgent(ctx, makeActive(), modelA)
      expect(created.resumed).toBe(false)
      const sessionId = String(created.handle.agent.session.id)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)
      await created.handle.dispose()

      expect(requestHeaders(persistence.snapshot(sessionId))).toEqual([['gateway', 'model-A', 'high']])

      // Turn 2: resume same session with model-B and omitted effort (must use model-B + adapter default 'low')
      const modelB: ModelSelection = { provider: 'gateway', model: 'model-B' }
      created = await createOrResumeAgent(ctx, makeActive({ resume_session_id: sessionId }), modelB)
      expect(created.resumed).toBe(true)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)
      await created.handle.dispose()

      expect(requestHeaders(persistence.snapshot(sessionId))).toEqual([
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
      created = await createOrResumeAgent(ctx, makeActive({ resume_session_id: sessionId }), modelBHigh)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)
      await created.handle.dispose()

      expect(modelChangeNotices(adapter.requests[2])).toHaveLength(1)

      // Turn 4: resume with identical selection (no redundant model/selection event, no new notice)
      const selectionEventsBeforeSameResume = persistence.snapshot(sessionId)
        .filter(event => event.type === 'model/selection')
        .length
      created = await createOrResumeAgent(ctx, makeActive({ resume_session_id: sessionId }), modelBHigh)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)
      await created.handle.dispose()

      expect(persistence.snapshot(sessionId).filter(event => event.type === 'model/selection'))
        .toHaveLength(selectionEventsBeforeSameResume)
      expect(modelChangeNotices(adapter.requests[3])).toHaveLength(1)

      // Turn 5: resume across providers (gateway/model-B -> other/model-C)
      const modelC: ModelSelection = {
        provider: 'other',
        model: 'model-C',
        reasoningEffort: ReasoningEffortId('high'),
      }
      created = await createOrResumeAgent(ctx, makeActive({ resume_session_id: sessionId }), modelC)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)

      expect(adapter.requests.map(request => [request.provider, request.model, request.reasoningEffort])).toEqual([
        ['gateway', 'model-A', 'high'],
        ['gateway', 'model-B', 'low'],
        ['gateway', 'model-B', 'high'],
        ['gateway', 'model-B', 'high'],
        ['other', 'model-C', 'high'],
      ])
      expect(requestHeaders(persistence.snapshot(sessionId))).toEqual([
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
      expect(created.handle.agent.model.current()).toEqual(modelC)
      await created.handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects resume for a different working directory before recording a model/selection event', async () => {
    const ctx = new Context()
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-runtime-cwd-'))
    const dirA = join(tempBase, 'a')
    const dirB = join(tempBase, 'b')
    await Promise.all([mkdir(dirA), mkdir(dirB)])
    try {
      await mountAgentLoopTestDependencies(ctx)
      const persistence = installInMemoryPersistence(ctx)
      ctx.llm.registerAdapter(['gateway'], new FakeAdapter())
      await mountAgentLoopTestHarness(ctx)

      const modelA: ModelSelection = { provider: 'gateway', model: 'model-A' }
      const created = await createOrResumeAgent(ctx, makeActive({ cwd: dirA }), modelA)
      const sessionId = String(created.handle.agent.session.id)
      await runTurn(created.handle.agent)
      await ctx.sessions.flush(created.handle.agent.session)
      persistence.sync(created.handle.agent)
      await created.handle.dispose()

      const selectionEventsBefore = persistence.snapshot(sessionId).filter(event => event.type === 'model/selection')
      const modelB: ModelSelection = { provider: 'gateway', model: 'model-B' }

      await expect(createOrResumeAgent(ctx, makeActive({ cwd: dirB, resume_session_id: sessionId }), modelB))
        .rejects.toSatisfy((error: unknown) =>
          error instanceof ResumeRejectedError
          && error.message === 'the resumed DSH session belongs to a different working directory',
        )

      expect(persistence.snapshot(sessionId).filter(event => event.type === 'model/selection'))
        .toEqual(selectionEventsBefore)
    } finally {
      await ctx.fiber.dispose()
      await rm(tempBase, { recursive: true, force: true })
    }
  })

  it('wraps missing-session resume failures in ResumeRejectedError', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      installInMemoryPersistence(ctx)
      ctx.llm.registerAdapter(['gateway'], new FakeAdapter())
      await mountAgentLoopTestHarness(ctx)

      await expect(
        createOrResumeAgent(
          ctx,
          makeActive({ resume_session_id: 'multica-does-not-exist' }),
          { provider: 'gateway', model: 'model-A' },
        ),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof ResumeRejectedError
        && error.message === 'could not resume DSH session multica-does-not-exist',
      )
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
