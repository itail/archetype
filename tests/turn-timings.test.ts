import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { definePersona, withStorage, summarizeTrace } from '../src/index.js'
import type { LLMProvider, LLMProviderRequest, Memory, StorageAdapter } from '../src/types.js'

// A turn's trace must account for where the user's wait went — including the
// pre-turn maintenance (retrospective, memory review) that managed mode awaits
// before the engine call starts its own clock.

const chatResponse = JSON.stringify({ message: 'Hello!', actions: [] })
const yesterday = new Date(Date.now() - 36 * 3600_000).toISOString()
const oldDate = '2020-01-01T00:00:00.000Z'

type Step = string | Error | { text: string; delayMs: number }

function scriptedProvider(steps: Step[]): { provider: LLMProvider; requests: LLMProviderRequest[] } {
  const queue = [...steps]
  const requests: LLMProviderRequest[] = []
  return {
    requests,
    provider: {
      name: 'scripted',
      chat: vi.fn().mockImplementation(async (req: LLMProviderRequest) => {
        requests.push(req)
        const next = queue.shift()
        if (next === undefined) throw new Error('No scripted response left')
        if (next instanceof Error) throw next
        if (typeof next === 'string') return { text: next }
        await new Promise(resolve => setTimeout(resolve, next.delayMs))
        return { text: next.text }
      }),
    },
  }
}

function adapterWithPriorDayHistory(memories: Memory[] = []): StorageAdapter {
  const messages: Array<{ role: string; content: string; createdAt?: string; isNote?: boolean }> = [
    { role: 'user', content: 'We talked yesterday', createdAt: yesterday, isNote: false },
    { role: 'assistant', content: 'We did', createdAt: yesterday, isNote: false },
  ]
  const store = [...memories]
  return {
    getActiveConversation: vi.fn().mockResolvedValue(null),
    createConversation: vi.fn().mockResolvedValue('conv-1'),
    endConversation: vi.fn(),
    getMessages: vi.fn().mockImplementation(async () => [...messages]),
    saveMessage: vi.fn().mockImplementation(async (_id: string, msg: { role: string; content: string; isNote?: boolean }) => {
      messages.push({ ...msg, createdAt: new Date().toISOString() })
    }),
    loadMemories: vi.fn().mockImplementation(async () => [...store]),
    saveMemory: vi.fn().mockImplementation(async (mem: Omit<Memory, 'id'>) => {
      const id = `mem-${store.length}`
      store.push({ ...mem, id })
      return id
    }),
    updateMemory: vi.fn(),
    deleteMemory: vi.fn().mockImplementation(async (id: string) => {
      const idx = store.findIndex(m => m.id === id)
      if (idx >= 0) store.splice(idx, 1)
    }),
  } as unknown as StorageAdapter
}

function persona(provider: LLMProvider) {
  return definePersona({
    identity: { name: 'Coach', expertise: ['coaching'], relationship: 'partner', northStar: 'growth' },
    voice: { tone: 'balanced', style: 'educator' },
    memory: { enabled: true },
    actions: {
      notifyOwner: {
        description: 'Nudge the owner.',
        schema: z.object({ threadId: z.string(), note: z.string() }),
        confidence: 'low',
      },
    },
    provider,
  })
}

describe('turn timings', () => {
  it('times each provider call of a stateless turn', async () => {
    const { provider } = scriptedProvider([chatResponse])

    const result = await persona(provider).chat({ message: 'Hi' })

    expect(result.trace.timings?.providerCalls).toEqual([{ purpose: 'turn', durationMs: expect.any(Number) }])
    expect(result.trace.timings?.managedStartedAt).toBeUndefined()
  })

  it('times the repair call separately from the turn call', async () => {
    const invalid = JSON.stringify({ message: 'Done', actions: [{ name: 'notifyOwner', params: { threadId: 't1' } }] })
    const repaired = JSON.stringify({ message: 'Done', actions: [{ name: 'notifyOwner', params: { threadId: 't1', note: 'ping' } }] })
    const { provider } = scriptedProvider([invalid, repaired])

    const result = await persona(provider).chat({ message: 'Nudge the owner' })

    expect(result.trace.timings?.providerCalls.map(call => call.purpose)).toEqual(['turn', 'repair'])
  })

  it('accounts for an awaited auto retrospective in the managed turn', async () => {
    const { provider } = scriptedProvider([{ text: JSON.stringify({ actions: [] }), delayMs: 40 }, chatResponse])
    const managed = withStorage(persona(provider), { adapter: adapterWithPriorDayHistory(), retrospect: { auto: true } })

    const result = await managed.chat({ message: 'Morning' })
    const timings = result.trace.timings!

    expect(timings.retrospect?.durationMs).toBeGreaterThanOrEqual(35)
    expect(timings.retrospect?.error).toBeUndefined()
    expect(timings.managedStartedAt).toBeLessThanOrEqual(result.trace.startedAt)

    const summary = summarizeTrace(result.trace)
    expect(summary.totalMs).toBeGreaterThanOrEqual(timings.retrospect!.durationMs)
    expect(summary.totalMs).toBeGreaterThanOrEqual(summary.durationMs ?? 0)
    expect(summary.timings).toEqual(timings)
  })

  it('records a failed auto retrospective on the turn trace, not only the console', async () => {
    const { provider } = scriptedProvider([new Error('provider unavailable'), chatResponse])
    const managed = withStorage(persona(provider), { adapter: adapterWithPriorDayHistory(), retrospect: { auto: true } })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await managed.chat({ message: 'Morning' })
    consoleSpy.mockRestore()

    expect(result.message).toBe('Hello!')
    expect(result.trace.timings?.retrospect?.error).toContain('provider unavailable')
    expect(result.trace.errors.some(e => e.includes('Auto retrospective failed') && e.includes('provider unavailable'))).toBe(true)
  })

  it('records an auto retrospective whose response could not be parsed', async () => {
    const { provider } = scriptedProvider(['not json', chatResponse])
    const managed = withStorage(persona(provider), { adapter: adapterWithPriorDayHistory(), retrospect: { auto: true } })

    const result = await managed.chat({ message: 'Morning' })

    expect(result.trace.timings?.retrospect?.error).toContain('Failed to parse retrospect response')
    expect(result.trace.errors.some(e => e.includes('Auto retrospective'))).toBe(true)
  })

  it('records a failed auto memory review and retries it on the next turn', async () => {
    const oldMemory: Memory = { id: 'm0', content: 'Old', category: 'general', pinned: false, createdAt: oldDate }
    const goodReview = JSON.stringify({ compacted: [{ content: 'Sharper', category: 'general' }] })
    const { provider, requests } = scriptedProvider(['not json', chatResponse, goodReview, chatResponse])
    const managed = withStorage(persona(provider), {
      adapter: adapterWithPriorDayHistory([oldMemory]),
      memoryReview: { auto: true },
    })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const first = await managed.chat({ message: 'One' })
    const second = await managed.chat({ message: 'Two' })
    consoleSpy.mockRestore()

    expect(first.trace.timings?.memoryReview?.error).toContain('parse')
    expect(first.trace.errors.some(e => e.includes('Auto memory review failed'))).toBe(true)
    expect(requests.filter(r => r.systemPrompt.includes('memory cleanup pass'))).toHaveLength(2)
    expect(second.trace.timings?.memoryReview?.error).toBeUndefined()
  })
})
