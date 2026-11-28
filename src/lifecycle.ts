import type { Agent } from '@deepseek-ai/dsh-agent'

/**
 * The slice of DSH's optional `subagents` service this bridge drives.
 *
 * DSH renamed `waitForChildren` to `waitForTreeWork` in 0.2.2. Both names carry
 * the same contract, so the bridge accepts either at runtime and stays installable
 * against 0.2.1 as well as 0.2.3+.
 */
export interface SubagentLifecycle {
  /**
   * Joins progressing subagent tree work for its root, leaving idle parked
   * inboxes resident. Resolves true when work was joined and the host must
   * recheck root completion.
   */
  waitForTreeWork?: (root: Agent) => Promise<boolean>
  /** Pre-0.2.2 name for {@link waitForTreeWork}; absent on 0.2.2 and later. */
  waitForChildren?: (parent: Agent) => Promise<boolean>
  /** Interrupt and settle every managed descendant of the given roots. */
  drainDescendants(parents: readonly Agent[]): Promise<void>
}

/** The agent surface the quiescence loop reads. */
export type QuiescentAgent = Pick<Agent, 'whenIdle' | 'status'> & { readonly session: Pick<Agent['session'], 'seq'> }

/** The agent surface the cancel path drives. */
export type CancellableAgent = QuiescentAgent & Pick<Agent, 'cancel'>

/**
 * Join the agent's subagent tree work under whichever name the mounted DSH
 * exposes, without letting a non-root kill the task.
 *
 * The method rejects with `SubagentError: UNAUTHORIZED` when the agent is not a
 * live subagent tree root (an ordinary agent, or an activation already torn
 * down). For this loop that is equivalent to "no child work joined" — the caller
 * then decides completion from the agent's own idle/seq state.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @returns whether the host must recheck root completion.
 */
async function joinTreeWork(
  subagents: SubagentLifecycle | undefined,
  agent: Agent,
): Promise<boolean> {
  if (!subagents) return false
  const join = subagents.waitForTreeWork ?? subagents.waitForChildren
  if (!join) return false
  try {
    return await join.call(subagents, agent)
  } catch (error: unknown) {
    if (error instanceof Error && /UNAUTHORIZED|not a .*tree root|rootOf/i.test(error.message)) return false
    throw error
  }
}

/**
 * Wait until the root agent and its subagents are quiescent.
 *
 * DSH 0.2 uses an activation model: a finished child notifies the parent,
 * which then runs another round. A single `whenIdle()` would emit the result
 * before those rounds, so loop like DSH's own headless runner and SDK server
 * until the root stays idle across a child check with no new session events.
 *
 * Cancellation returns immediately without waiting on the agent again: a
 * child settling right after the cancel can wake the parent for a fresh round
 * that `whenIdle()` would follow. The caller must then run
 * {@link settleCancelled}, which stops descendants before converging the root.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @param signal - aborted when Multica cancels the task.
 * @returns `'cancelled'` when the signal aborted, `'settled'` otherwise.
 */
export async function waitForQuiescence(
  subagents: SubagentLifecycle | undefined,
  agent: QuiescentAgent,
  signal: AbortSignal,
): Promise<'settled' | 'cancelled'> {
  const aborted = new Promise<'aborted'>((resolveAborted) => {
    if (signal.aborted) resolveAborted('aborted')
    else signal.addEventListener('abort', () => resolveAborted('aborted'), { once: true })
  })
  while (true) {
    if (await Promise.race([agent.whenIdle(), aborted]) === 'aborted') return 'cancelled'
    const idleSeq = agent.session.seq
    // Child settlement can wake the parent before the child wait observes it.
    const children = await Promise.race([joinTreeWork(subagents, agent as Agent), aborted])
    if (children === 'aborted') return 'cancelled'
    if (!children && agent.status === 'idle' && agent.session.seq === idleSeq) return 'settled'
  }
}

/**
 * Converge a cancelled root agent without joining child-woken rounds.
 *
 * Descendants are drained first so no child can deliver another wake-up;
 * then the root is cancelled until it is idle. `cancel()` clears queued work
 * and aborts the active activity, so input a child delivered before the drain
 * is discarded instead of starting a new model round.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @param onDrainError - reports a drain failure; convergence continues regardless.
 */
export async function settleCancelled(
  subagents: SubagentLifecycle | undefined,
  agent: CancellableAgent,
  onDrainError: (error: unknown) => void,
): Promise<void> {
  agent.cancel({ kind: 'user' })
  try {
    await subagents?.drainDescendants([agent as Agent])
  } catch (error: unknown) {
    onDrainError(error)
  }
  do {
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  } while (agent.status !== 'idle')
}
