import type { StorageAdapter, Memory, LLMProvider } from '../types.js'

export interface MemoryReviewOptions {
  adapter: StorageAdapter
  provider: LLMProvider
  /** Only review memories older than this many days (default: 7) */
  maxAge?: number
  /** Preserve pinned memories from review (default: true) */
  preservePinned?: boolean
  /** Memory budget for loading (default: 16000 — we load more than prompt budget for review) */
  loadBudget?: number
  /** Explain what these memories are for across future conversations. */
  memoryPurpose?: string
  /** Domain-specific memory categories with descriptions. */
  categoryDescriptions?: Record<string, string>
  /** Memory scope to review: 'user' (default) or 'craft'. Craft memories use a higher bar for removal. */
  scope?: 'user' | 'craft'
}

export interface MemoryReviewResult {
  /** Number of old memories removed */
  removed: number
  /** Number of reviewed memories created */
  created: number
}

export type MemoryReviewPhase = 'config' | 'parse' | 'validate' | 'save' | 'delete'

/**
 * A review that could not complete. Thrown instead of returning zero counts so
 * a failed pass is never mistaken for "nothing to compact".
 *
 * The pass saves the reviewed set before deleting anything, so no failure loses
 * a memory: `remainingCandidateIds` are originals still stored, and `savedIds`
 * are reviewed memories that were written and are still stored (after a delete
 * failure these can duplicate the remaining originals).
 */
export class MemoryReviewError extends Error {
  readonly phase: MemoryReviewPhase
  readonly scope: 'user' | 'craft'
  readonly savedIds: string[]
  readonly remainingCandidateIds: string[]

  constructor(input: {
    phase: MemoryReviewPhase
    scope: 'user' | 'craft'
    message: string
    savedIds?: string[]
    remainingCandidateIds?: string[]
    cause?: unknown
  }) {
    super(`[archetype] Memory review (${input.scope}) failed during ${input.phase}: ${input.message}`, { cause: input.cause })
    this.name = 'MemoryReviewError'
    this.phase = input.phase
    this.scope = input.scope
    this.savedIds = input.savedIds ?? []
    this.remainingCandidateIds = input.remainingCandidateIds ?? []
  }
}

interface ReviewedMemory {
  content: string
  category: string
  source?: 'user' | 'inferred' | 'suggested'
  stability?: Memory['stability']
  contextHint?: string
}

interface ScopedMemoryStore {
  load: (budget: number) => Promise<Memory[]>
  save: (memory: Omit<Memory, 'id'>) => Promise<string>
  delete: (id: string) => Promise<void>
}

function resolveScopedStore(adapter: StorageAdapter, scope: 'user' | 'craft'): ScopedMemoryStore {
  if (scope === 'user') {
    return {
      load: budget => adapter.loadMemories({ budget, pinnedFirst: false }),
      save: memory => adapter.saveMemory(memory),
      delete: id => adapter.deleteMemory(id),
    }
  }
  const missing = (['loadCraftMemories', 'saveCraftMemory', 'deleteCraftMemory'] as const)
    .filter(method => typeof adapter[method] !== 'function')
  if (missing.length > 0) {
    throw new MemoryReviewError({
      phase: 'config',
      scope,
      message: `craft scope requires the storage adapter to implement ${missing.join(', ')}`,
    })
  }
  return {
    load: budget => adapter.loadCraftMemories!({ budget }),
    save: memory => adapter.saveCraftMemory!(memory),
    delete: id => adapter.deleteCraftMemory!(id),
  }
}

function parseReviewedMemories(text: string, scope: 'user' | 'craft', candidateIds: string[]): ReviewedMemory[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new MemoryReviewError({
      phase: 'parse',
      scope,
      message: `response was not valid JSON: ${text.slice(0, 200)}`,
      remainingCandidateIds: candidateIds,
      cause: err,
    })
  }

  const compacted = (parsed as { compacted?: unknown } | null)?.compacted ?? []
  if (!Array.isArray(compacted)) {
    throw new MemoryReviewError({
      phase: 'validate',
      scope,
      message: '"compacted" must be an array',
      remainingCandidateIds: candidateIds,
    })
  }

  const malformed = compacted.findIndex(item =>
    typeof item?.content !== 'string' || !item.content.trim()
    || typeof item?.category !== 'string' || !item.category.trim(),
  )
  if (malformed >= 0) {
    throw new MemoryReviewError({
      phase: 'validate',
      scope,
      message: `compacted[${malformed}] needs a non-empty content and category`,
      remainingCandidateIds: candidateIds,
    })
  }

  return compacted as ReviewedMemory[]
}

function buildReviewPrompt(options: Pick<MemoryReviewOptions, 'memoryPurpose' | 'categoryDescriptions' | 'scope'>): string {
  const isCraft = options.scope === 'craft'
  const sections: string[] = isCraft
    ? [
        'You are doing a quiet cleanup pass on an AI assistant\'s craft memories — professional growth observations about its own practice.',
        'These memories are transferable across users. The bar for removal is higher than user memories: only remove genuine duplicates or observations that turned out to be situational noise, not real patterns.',
      ]
    : [
        'You are doing a quiet memory cleanup pass for an AI assistant.',
        'Your job is to turn a noisy list of extracted memories into the smaller, sharper set the assistant would actually want to carry forward into future conversations.',
      ]

  if (options.memoryPurpose?.trim()) {
    sections.push(`MEMORY PURPOSE:\n${options.memoryPurpose.trim()}`)
  }

  if (options.categoryDescriptions && Object.keys(options.categoryDescriptions).length > 0) {
    const categoryGuide = Object.entries(options.categoryDescriptions)
      .map(([name, description]) => `- ${name}: ${description}`)
      .join('\n')
    sections.push(`MEMORY CATEGORIES:\n${categoryGuide}`)
  }

  sections.push(`CLEANUP GUIDANCE:
- Merge only genuine duplicates and near-duplicates — two memories that say the same thing become the single strongest version. Two memories that say different things both stay.
- Drop only memories that are pure transcript, changelog, or a one-off situational note with no lasting signal.
- Everything else that would still help a future conversation stays. There is no target count and shrinking the list is not the goal — keep the set as large as the real, distinct, useful facts require. Sharpen, don't shrink.
- A stated user fact is ground truth. A preference, routine, recipe (with its amounts), or aversion the user told you — especially source=user, stability=durable — may be tightened in wording but must NEVER be negated, inverted, weakened into something vaguer, merged into a different fact, or dropped. When unsure whether something is a firm preference or a rigid rule, treat it as a fact and keep it exactly.
- Soften only genuine BEHAVIORAL boxing: a memory that hard-codes how the assistant must act in a situation regardless of context ("always suggest X when Y"). Rewrite those toward the underlying preference. Never confuse "the user always eats X" (a fact — keep it verbatim in meaning) with "always do X" (a rule — soften it). Getting this wrong inverts the person's real preferences, which is the worst thing this pass can do.
- Respect memory metadata when present:
  - source=user carries more authority than source=suggested
  - stability=temporary should rarely survive unless the situation is still active
  - contextHint should stay compact — keep only what is needed for future interpretation
- Preserve the best-fit category, and preserve or improve source/stability/contextHint when useful.
- Return valid JSON: { "compacted": [{ "content": "...", "category": "...", "source": "user|inferred|suggested", "stability": "durable|tentative|temporary", "contextHint": "..." }] }`)

  return sections.join('\n\n')
}

/**
 * Review old, non-pinned memories by sending them to the LLM for dedup/consolidation
 * and anti-boxing cleanup.
 *
 * The app decides when to call this (manual trigger, schedule, etc.).
 * Archetype provides the logic but not the scheduling.
 *
 * Flow:
 * 1. Load all memories from adapter
 * 2. Filter to old, non-pinned memories (candidates for review)
 * 3. If no candidates, skip
 * 4. Send to LLM for consolidation
 * 5. Save reviewed results, then delete old candidates
 *
 * Throws MemoryReviewError when the pass cannot complete; see its docs for
 * what is still stored.
 */
export async function reviewMemories(
  options: MemoryReviewOptions,
): Promise<MemoryReviewResult> {
  const {
    adapter,
    provider,
    maxAge = 7,
    preservePinned = true,
    loadBudget = 16000,
    memoryPurpose,
    categoryDescriptions,
    scope = 'user',
  } = options

  // 1. Load all memories (scoped)
  const store = resolveScopedStore(adapter, scope)
  const allMemories = await store.load(loadBudget)

  // 2. Filter candidates: old + non-pinned
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - maxAge)
  const cutoffStr = cutoff.toISOString()

  const candidates = allMemories.filter(m => {
    if (preservePinned && m.pinned) return false
    if (!m.createdAt) return true // no timestamp = old enough
    return m.createdAt < cutoffStr
  })

  if (candidates.length === 0) {
    return { removed: 0, created: 0 }
  }

  // 3. Build prompt with candidates
  const memoryList = candidates
    .map(m => {
      const meta: string[] = []
      if (m.source) meta.push(`source:${m.source}`)
      if (m.stability) meta.push(`stability:${m.stability}`)
      const metaText = meta.length > 0 ? ` | ${meta.join(' | ')}` : ''
      const contextText = m.contextHint?.trim() ? ` (context: ${m.contextHint.trim()})` : ''
      return `[${m.category}${metaText}] ${m.content}${contextText}`
    })
    .join('\n')

  const label = scope === 'craft' ? 'craft memories' : 'memories'
  const message = `Here are ${candidates.length} ${label} to compact:\n\n${memoryList}`

  // 4. Call LLM
  const response = await provider.chat({
    systemPrompt: buildReviewPrompt({ memoryPurpose, categoryDescriptions, scope }),
    history: [],
    message,
  })

  // 5. Parse and validate the whole reviewed set before any write
  const candidateIds = candidates.map(m => m.id)
  const compacted = parseReviewedMemories(response.text, scope, candidateIds)

  if (compacted.length === 0) {
    return { removed: 0, created: 0 }
  }

  // 6. Save reviewed memories first — a failure here rolls back and leaves the
  //    originals untouched.
  const savedIds: string[] = []
  for (const m of compacted) {
    try {
      savedIds.push(await store.save({
        content: m.content,
        category: m.category,
        scope,
        source: m.source,
        stability: m.stability,
        contextHint: m.contextHint,
        pinned: false,
        createdAt: new Date().toISOString(),
      }))
    } catch (err) {
      const unrolled: string[] = []
      for (const id of savedIds) {
        try {
          await store.delete(id)
        } catch {
          unrolled.push(id)
        }
      }
      throw new MemoryReviewError({
        phase: 'save',
        scope,
        message: `saving reviewed memory ${savedIds.length + 1}/${compacted.length} failed`
          + (unrolled.length > 0 ? `; could not roll back ${unrolled.length} saved memories` : ''),
        savedIds: unrolled,
        remainingCandidateIds: candidateIds,
        cause: err,
      })
    }
  }

  // 7. Delete old candidates — a failure here can leave duplicates, never a loss.
  for (let i = 0; i < candidates.length; i++) {
    try {
      await store.delete(candidates[i].id)
    } catch (err) {
      throw new MemoryReviewError({
        phase: 'delete',
        scope,
        message: `deleting reviewed candidate ${candidates[i].id} failed after ${i}/${candidates.length} deletes`,
        savedIds,
        remainingCandidateIds: candidateIds.slice(i),
        cause: err,
      })
    }
  }

  return { removed: candidates.length, created: compacted.length }
}

/** @deprecated Use reviewMemories instead */
export const compactMemories = reviewMemories
/** @deprecated Use MemoryReviewOptions instead */
export type CompactMemoriesOptions = MemoryReviewOptions
/** @deprecated Use MemoryReviewResult instead */
export type CompactMemoriesResult = MemoryReviewResult
