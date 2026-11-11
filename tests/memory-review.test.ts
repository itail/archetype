import { describe, it, expect, vi } from 'vitest'
import { reviewMemories, compactMemories, MemoryReviewError } from '../src/managed/memory-review.js'
import type { StorageAdapter, Memory, LLMProvider } from '../src/types.js'

function makeMockAdapter(memories: Memory[]): StorageAdapter {
  const store = [...memories]
  return {
    loadMemories: vi.fn().mockResolvedValue(store),
    deleteMemory: vi.fn().mockImplementation(async (id: string) => {
      const idx = store.findIndex(m => m.id === id)
      if (idx >= 0) store.splice(idx, 1)
    }),
    saveMemory: vi.fn().mockImplementation(async (mem: Omit<Memory, 'id'>) => {
      const id = `reviewed-${store.length}`
      store.push({ ...mem, id })
      return id
    }),
    // Stubs for unused methods
    getActiveConversation: vi.fn(),
    createConversation: vi.fn(),
    endConversation: vi.fn(),
    getMessages: vi.fn(),
    saveMessage: vi.fn(),
    updateMemory: vi.fn(),
  } as unknown as StorageAdapter
}

function makeMockProvider(compactedResult: Array<{ content: string; category: string }>): LLMProvider {
  return {
    name: 'mock',
    chat: vi.fn().mockResolvedValue({
      text: JSON.stringify({ compacted: compactedResult }),
    }),
  }
}

describe('reviewMemories', () => {
  const oldDate = '2020-01-01T00:00:00.000Z' // very old

  it('reviews old non-pinned memories', async () => {
    const memories: Memory[] = Array.from({ length: 8 }, (_, i) => ({
      id: `m${i}`,
      content: `Memory ${i}`,
      category: 'general',
      pinned: false,
      createdAt: oldDate,
    }))

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([
      { content: 'Reviewed insight A', category: 'general' },
      { content: 'Reviewed insight B', category: 'strategic_context' },
    ])

    const result = await reviewMemories({
      adapter,
      provider,
      memoryPurpose: 'Keep the sharpest durable context for future conversations.',
      categoryDescriptions: {
        general: 'General long-term context',
        strategic_context: 'High-level context that should shape future reasoning',
      },
    })

    expect(result.removed).toBe(8)
    expect(result.created).toBe(2)
    expect(adapter.deleteMemory).toHaveBeenCalledTimes(8)
    expect(adapter.saveMemory).toHaveBeenCalledTimes(2)
    const systemPrompt = (provider.chat as ReturnType<typeof vi.fn>).mock.calls[0][0].systemPrompt
    expect(systemPrompt).toContain('MEMORY PURPOSE:')
    expect(systemPrompt).toContain('future conversations')
    expect(systemPrompt).toContain('MEMORY CATEGORIES:')
  })

  it('preserves pinned memories', async () => {
    const memories: Memory[] = [
      { id: 'p1', content: 'Pinned', category: 'values', pinned: true, createdAt: oldDate },
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `m${i}`,
        content: `Memory ${i}`,
        category: 'general',
        pinned: false,
        createdAt: oldDate,
      })),
    ]

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([
      { content: 'Reviewed', category: 'general' },
    ])

    const result = await reviewMemories({ adapter, provider })

    // Only the 6 non-pinned should be candidates
    expect(result.removed).toBe(6)
    // Pinned memory should not be deleted
    const deleteIds = (adapter.deleteMemory as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0])
    expect(deleteIds).not.toContain('p1')
  })

  it('reviews even a single old memory (no minimum)', async () => {
    const memories: Memory[] = [
      { id: 'm1', content: 'Always add tomato', category: 'preference', pinned: false, createdAt: oldDate },
    ]

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([
      { content: 'Enjoys tomatoes as a regular addition to meals', category: 'preference' },
    ])

    const result = await reviewMemories({ adapter, provider })

    expect(result.removed).toBe(1)
    expect(result.created).toBe(1)
    expect(provider.chat).toHaveBeenCalledTimes(1)
  })

  it('skips when no candidates (all recent)', async () => {
    const recentDate = new Date().toISOString()
    const memories: Memory[] = [
      { id: 'm1', content: 'Mem 1', category: 'general', pinned: false, createdAt: recentDate },
      { id: 'm2', content: 'Mem 2', category: 'general', pinned: false, createdAt: recentDate },
    ]

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([])

    const result = await reviewMemories({ adapter, provider })

    expect(result.removed).toBe(0)
    expect(result.created).toBe(0)
    expect(provider.chat).not.toHaveBeenCalled()
  })

  it('surfaces an LLM parse failure instead of reporting "nothing to compact"', async () => {
    const memories: Memory[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`,
      content: `Memory ${i}`,
      category: 'general',
      pinned: false,
      createdAt: oldDate,
    }))

    const adapter = makeMockAdapter(memories)
    const provider: LLMProvider = {
      name: 'mock',
      chat: vi.fn().mockResolvedValue({ text: 'not valid json' }),
    }

    const error = await reviewMemories({ adapter, provider }).catch(err => err)

    expect(error).toBeInstanceOf(MemoryReviewError)
    expect(error.phase).toBe('parse')
    expect(error.remainingCandidateIds).toHaveLength(6)
    expect(adapter.saveMemory).not.toHaveBeenCalled()
    expect(adapter.deleteMemory).not.toHaveBeenCalled()
  })

  it('respects maxAge parameter', async () => {
    const recentDate = new Date().toISOString() // today
    const memories: Memory[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `old${i}`,
        content: `Old memory ${i}`,
        category: 'general',
        pinned: false,
        createdAt: oldDate,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `new${i}`,
        content: `Recent memory ${i}`,
        category: 'general',
        pinned: false,
        createdAt: recentDate,
      })),
    ]

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([
      { content: 'Reviewed old', category: 'general' },
    ])

    const result = await reviewMemories({ adapter, provider, maxAge: 1 })

    // Only the 5 old memories should be reviewed
    expect(result.removed).toBe(5)
    const deleteIds = (adapter.deleteMemory as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0])
    for (const id of deleteIds) {
      expect(id).toMatch(/^old/)
    }
  })

  it('includes anti-boxing framing in review prompt', async () => {
    const memories: Memory[] = Array.from({ length: 3 }, (_, i) => ({
      id: `m${i}`,
      content: `Memory ${i}`,
      category: 'general',
      pinned: false,
      createdAt: oldDate,
    }))

    const adapter = makeMockAdapter(memories)
    const provider = makeMockProvider([
      { content: 'Reviewed', category: 'general' },
    ])

    await reviewMemories({ adapter, provider })

    const systemPrompt = (provider.chat as ReturnType<typeof vi.fn>).mock.calls[0][0].systemPrompt
    // Anti-boxing now distinguishes behavioral rules (soften) from stated user
    // facts (never invert) — the fix for the memory-inversion failure.
    expect(systemPrompt).toContain('Soften only genuine BEHAVIORAL boxing')
    expect(systemPrompt).toContain('NEVER be negated, inverted')
  })

  it('deprecated compactMemories alias works', () => {
    expect(compactMemories).toBe(reviewMemories)
  })
})

// Memory review replaces stored memories with an LLM-compacted set. Every
// failure path must leave the user's memories intact — losing them silently
// is the one outcome this pass can never produce.
describe('reviewMemories durability', () => {
  const oldDate = '2020-01-01T00:00:00.000Z'

  function oldMemories(count: number, prefix = 'm'): Memory[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `${prefix}${i}`,
      content: `Memory ${i}`,
      category: 'general',
      pinned: false,
      createdAt: oldDate,
    }))
  }

  function makeStoreAdapter(memories: Memory[], options: { failSaveAt?: number; failDeleteOf?: string; failRollback?: boolean } = {}) {
    const store = [...memories]
    const calls: string[] = []
    let saveCount = 0
    let nextId = 0
    const adapter = {
      loadMemories: vi.fn().mockImplementation(async () => [...store]),
      saveMemory: vi.fn().mockImplementation(async (mem: Omit<Memory, 'id'>) => {
        saveCount++
        calls.push('save')
        if (saveCount === options.failSaveAt) throw new Error('db write failed')
        const id = `new-${nextId++}`
        store.push({ ...mem, id })
        return id
      }),
      deleteMemory: vi.fn().mockImplementation(async (id: string) => {
        calls.push(`delete:${id}`)
        if (id === options.failDeleteOf) throw new Error('db delete failed')
        if (options.failRollback && id.startsWith('new-')) throw new Error('rollback failed')
        const idx = store.findIndex(m => m.id === id)
        if (idx >= 0) store.splice(idx, 1)
      }),
      getActiveConversation: vi.fn(),
      createConversation: vi.fn(),
      endConversation: vi.fn(),
      getMessages: vi.fn(),
      saveMessage: vi.fn(),
      updateMemory: vi.fn(),
    } as unknown as StorageAdapter
    return { adapter, store, calls }
  }

  const compacted = [
    { content: 'Merged A', category: 'general' },
    { content: 'Merged B', category: 'general' },
    { content: 'Merged C', category: 'general' },
  ]

  it('saves the reviewed set before deleting any candidate', async () => {
    const { adapter, store, calls } = makeStoreAdapter(oldMemories(4))

    const result = await reviewMemories({ adapter, provider: makeMockProvider(compacted) })

    expect(result).toEqual({ removed: 4, created: 3 })
    const firstDelete = calls.findIndex(c => c.startsWith('delete:'))
    expect(calls.slice(0, firstDelete)).toEqual(['save', 'save', 'save'])
    expect(store.map(m => m.content)).toEqual(['Merged A', 'Merged B', 'Merged C'])
  })

  it('keeps every original memory when a save fails, and rolls back partial saves', async () => {
    const originals = oldMemories(4)
    const { adapter, store } = makeStoreAdapter(originals, { failSaveAt: 2 })

    const error = await reviewMemories({ adapter, provider: makeMockProvider(compacted) }).catch(err => err)

    expect(error).toBeInstanceOf(MemoryReviewError)
    expect(error.phase).toBe('save')
    expect(error.savedIds).toEqual([])
    expect(error.remainingCandidateIds).toEqual(originals.map(m => m.id))
    expect(error.cause).toBeInstanceOf(Error)
    expect(store).toEqual(originals)
  })

  it('reports reviewed memories it could not roll back after a save failure', async () => {
    const originals = oldMemories(2)
    const { adapter, store } = makeStoreAdapter(originals, { failSaveAt: 2, failRollback: true })

    const error = await reviewMemories({ adapter, provider: makeMockProvider(compacted) }).catch(err => err)

    expect(error.phase).toBe('save')
    expect(error.savedIds).toEqual(['new-0'])
    expect(store.filter(m => m.id.startsWith('m'))).toEqual(originals)
  })

  it('never loses memories when a delete fails — remaining candidates are reported', async () => {
    const originals = oldMemories(4)
    const { adapter, store } = makeStoreAdapter(originals, { failDeleteOf: 'm2' })

    const error = await reviewMemories({ adapter, provider: makeMockProvider(compacted) }).catch(err => err)

    expect(error).toBeInstanceOf(MemoryReviewError)
    expect(error.phase).toBe('delete')
    expect(error.savedIds).toEqual(['new-0', 'new-1', 'new-2'])
    expect(error.remainingCandidateIds).toEqual(['m2', 'm3'])
    expect(store.map(m => m.id).sort()).toEqual(['m2', 'm3', 'new-0', 'new-1', 'new-2'])
  })

  it('rejects a malformed reviewed set before writing anything', async () => {
    const { adapter, store } = makeStoreAdapter(oldMemories(3))
    const provider = makeMockProvider([
      { content: 'Merged A', category: 'general' },
      { content: '   ', category: 'general' },
    ])

    const error = await reviewMemories({ adapter, provider }).catch(err => err)

    expect(error.phase).toBe('validate')
    expect(adapter.saveMemory).not.toHaveBeenCalled()
    expect(adapter.deleteMemory).not.toHaveBeenCalled()
    expect(store).toHaveLength(3)
  })

  it('refuses craft scope unless the adapter implements every craft method', async () => {
    // Without this guard, craft scope fell back to the user-memory methods:
    // it loaded user memories, re-saved them as craft, and deleted the originals.
    const { adapter, store } = makeStoreAdapter(oldMemories(3))
    ;(adapter as StorageAdapter).loadCraftMemories = vi.fn().mockResolvedValue([])

    const error = await reviewMemories({ adapter, provider: makeMockProvider(compacted), scope: 'craft' }).catch(err => err)

    expect(error).toBeInstanceOf(MemoryReviewError)
    expect(error.phase).toBe('config')
    expect(error.message).toContain('saveCraftMemory')
    expect(adapter.loadMemories).not.toHaveBeenCalled()
    expect(store).toHaveLength(3)
  })
})
