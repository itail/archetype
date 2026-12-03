/**
 * A provider whose API enforces the response schema already gives the reply its
 * JSON shape. Telling the model, in prose, to hand-write "one raw JSON object"
 * with "no code fences" then describes a job the transport has taken: the model
 * starts writing the object it was asked for inside the first field, sees a
 * wrapper around its own answer, and stops.
 *
 * Seen in a production debrief app on gemini-4-hydrogen: valid replies whose
 * whole `message` was "No — wait. I must output raw JSON only, no wrapper!"
 * with no actions. Replays of the stored request: 4 of 30 as sent.
 */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  auditOperationalPromptContract,
  buildChatLLMRequest,
  buildPromptedTurnLLMRequest,
  Gemini,
  definePersona,
} from '../src/index.js'
import type { LLMProvider, LLMProviderRequest, PromptMode } from '../src/types.js'

const HAND_WRITTEN_JSON = [
  'raw JSON',
  'code fences',
  'before or after the JSON',
  'No markdown',
]

function provider(outputTransport?: LLMProvider['outputTransport']): LLMProvider & { last(): LLMProviderRequest } {
  let last: LLMProviderRequest | null = null
  return {
    name: 'capture',
    ...(outputTransport ? { outputTransport } : {}),
    chat: vi.fn().mockImplementation(async (request: LLMProviderRequest) => {
      last = request
      return { text: JSON.stringify({ message: 'ok', actions: [], outcomeNotes: [] }) }
    }),
    last() {
      if (!last) throw new Error('No request captured')
      return last
    },
  }
}

function persona(p: LLMProvider) {
  return definePersona({
    identity: {
      name: 'Operator',
      expertise: ['operations'],
      relationship: 'operating partner',
      northStar: 'keep the institution moving',
    },
    voice: { tone: 'balanced', style: 'quick', medium: 'desktop-panel' },
    actions: {
      sendMemo: {
        description: 'Send a memo.',
        confidence: 'low',
        schema: z.object({ subject: z.string(), body: z.string() }),
      },
    },
    provider: p,
  })
}

describe('output contract follows the provider\'s output transport', () => {
  it('a schema-enforcing provider is told what each field is for, not to hand-write JSON', async () => {
    const p = provider('schema')
    await persona(p).promptedTurn({ intent: 'Operate from your seat.', turnKind: 'operational' })
    const request = p.last()

    expect(request.systemPrompt).toContain('Output contract:')
    expect(request.systemPrompt).toContain('"message": Your written brief for this operational turn.')
    expect(request.systemPrompt).toContain('"actions": Array of')
    for (const phrase of HAND_WRITTEN_JSON) {
      expect(request.systemPrompt).not.toContain(phrase)
      expect(request.message).not.toContain(phrase)
    }
    expect(request.message).toContain('Use the turn instructions and structured context as the live input.')
  })

  it.each<PromptMode>(['conversation', 'operational', 'focus'])('%s mode carries no hand-written-JSON instruction on a schema transport', (promptMode) => {
    const { request } = buildChatLLMRequest(persona(provider('schema')).config, { message: 'hello', promptMode })
    for (const phrase of HAND_WRITTEN_JSON) expect(request.systemPrompt).not.toContain(phrase)
    expect(request.systemPrompt).toContain('"message"')
    expect(request.systemPrompt).toContain('"actions"')
  })

  it('a text provider keeps the hand-written JSON contract: nothing else gives its reply a shape', async () => {
    const p = provider()
    await persona(p).promptedTurn({ intent: 'Operate from your seat.', turnKind: 'operational' })
    const request = p.last()

    expect(request.systemPrompt).toContain('Return exactly one raw JSON object and nothing else.')
    expect(request.systemPrompt).toContain('Do not wrap the response in markdown code fences.')
    expect(request.message).toContain('Return the raw JSON object described in the system prompt.')
  })

  it('the built request and the sent request agree', async () => {
    const p = provider('schema')
    const built = buildPromptedTurnLLMRequest(persona(p).config, { intent: 'Operate from your seat.', turnKind: 'operational' })
    await persona(p).promptedTurn({ intent: 'Operate from your seat.', turnKind: 'operational' })
    expect(built.request.message).toBe(p.last().message)
  })

  it('the Gemini provider declares a schema transport', () => {
    expect(Gemini({ apiKey: 'test' }).outputTransport).toBe('schema')
  })

  it('the operational contract audit accepts either contract and still fails a prompt with none', () => {
    const p = provider('schema')
    const { request } = buildPromptedTurnLLMRequest(persona(p).config, { intent: 'Operate from your seat.', turnKind: 'operational' })
    const trace = { traceId: 't', startedAt: 0, parseOk: true, actions: [], crudActions: [], executionResults: [], domainActions: [], outcomeNotes: [], errors: [] }
    const audit = auditOperationalPromptContract({ request, trace, expectedMode: 'operational' })
    expect(audit.issues.filter(i => /output contract|code-fences/.test(i.message))).toEqual([])

    const none = auditOperationalPromptContract({
      request: { ...request, systemPrompt: request.systemPrompt.replace(/Output contract:[\s\S]*?(?=\n\n|$)/, '') },
      trace,
      expectedMode: 'operational',
    })
    expect(none.issues.some(i => /output contract/i.test(i.message))).toBe(true)
  })
})
