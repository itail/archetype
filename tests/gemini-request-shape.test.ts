/**
 * What the Gemini provider actually puts on the wire.
 *
 * Google deprecated `thinking_budget` (upcoming models return 400
 * INVALID_ARGUMENT) and fixed sampling at model defaults (temperature/top_p/
 * top_k ignored since 3.6 Flash, rejected by upcoming models). The provider
 * treats a 400 as non-retryable — it skips the fallback ladder — so a stale
 * parameter would not degrade a turn, it would fail every turn outright.
 * These tests pin the request shape so that can never drift back unnoticed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const captured: Array<{ model: string; generationConfig?: Record<string, unknown> }> = []

vi.mock('@google/generative-ai', () => {
  class GoogleGenerativeAI {
    getGenerativeModel(init: { model: string; generationConfig?: Record<string, unknown> }) {
      captured.push(init)
      return {
        startChat: () => ({
          sendMessage: async () => ({
            response: {
              text: () => '{"message":"ok","actions":[]}',
              candidates: [{ content: { parts: [{ text: '{"message":"ok","actions":[]}' }] }, finishReason: 'STOP' }],
            },
          }),
        }),
      }
    }
  }
  return { GoogleGenerativeAI, SchemaType: {}, FunctionCallingMode: { ANY: 'ANY', AUTO: 'AUTO' } }
})

const { Gemini } = await import('../src/providers/gemini')

const REQUEST = { systemPrompt: 'sys', message: 'hi', history: [] }
const DEPRECATED_SAMPLING = ['temperature', 'topP', 'topK', 'top_p', 'top_k']

describe('Gemini provider request shape', () => {
  beforeEach(() => { captured.length = 0 })

  it('sends thinkingLevel medium by default and no deprecated parameters', async () => {
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash' }).chat(REQUEST)

    const cfg = captured[0].generationConfig!
    expect(cfg.thinkingConfig).toEqual({ thinkingLevel: 'medium' })
    for (const key of DEPRECATED_SAMPLING) expect(cfg).not.toHaveProperty(key)
    expect(JSON.stringify(cfg)).not.toContain('thinkingBudget')
  })

  it('never forwards a provider-neutral request.temperature to Gemini', async () => {
    // Other providers (Ollama) honor request.temperature; Gemini must drop it.
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash' }).chat({ ...REQUEST, temperature: 0 })
    expect(captured[0].generationConfig).not.toHaveProperty('temperature')
  })

  it('ignores a deprecated config temperature instead of sending it', async () => {
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash', temperature: 0.7 }).chat(REQUEST)
    expect(captured[0].generationConfig).not.toHaveProperty('temperature')
  })

  it('honors an explicit thinkingLevel', async () => {
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash', thinkingLevel: 'high' }).chat(REQUEST)
    expect(captured[0].generationConfig!.thinkingConfig).toEqual({ thinkingLevel: 'high' })
  })

  it('every rung of the fallback ladder gets the same clean shape', async () => {
    let calls = 0
    const provider = Gemini({ apiKey: 'k', model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.7-flash'] })
    // First rung times out (retryable) → second rung is tried.
    const realRace = Promise.race.bind(Promise)
    const raceSpy = vi.spyOn(Promise, 'race').mockImplementation(((values: Iterable<unknown>) => {
      calls++
      if (calls === 1) return Promise.reject(new Error('Request timed out after 1ms'))
      return realRace(values as Iterable<Promise<unknown>>)
    }) as typeof Promise.race)
    try {
      await provider.chat(REQUEST)
    } finally {
      raceSpy.mockRestore()
    }

    expect(captured.map(c => c.model)).toEqual(['gemini-3.8-flash', 'gemini-3.7-flash'])
    for (const c of captured) {
      expect(c.generationConfig!.thinkingConfig).toEqual({ thinkingLevel: 'medium' })
      expect(c.generationConfig).not.toHaveProperty('temperature')
    }
  })

  it('records how long each fallback attempt took', async () => {
    let calls = 0
    const provider = Gemini({ apiKey: 'k', model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.7-flash'] })
    const realRace = Promise.race.bind(Promise)
    const raceSpy = vi.spyOn(Promise, 'race').mockImplementation(((values: Iterable<unknown>) => {
      calls++
      if (calls === 1) return Promise.reject(new Error('Request timed out after 1ms'))
      return realRace(values as Iterable<Promise<unknown>>)
    }) as typeof Promise.race)
    let response
    try {
      response = await provider.chat(REQUEST)
    } finally {
      raceSpy.mockRestore()
    }

    expect(response.attempts).toEqual([
      expect.objectContaining({ model: 'gemini-3.8-flash', status: 'failed', durationMs: expect.any(Number) }),
      expect.objectContaining({ model: 'gemini-3.7-flash', status: 'success', durationMs: expect.any(Number) }),
    ])
  })

  it('a deprecated thinkingBudget fails loudly at construction, never silently remapped', () => {
    expect(() => Gemini({ apiKey: 'k', thinkingBudget: 8192 })).toThrow(/thinkingLevel/)
  })
})

/**
 * Without `propertyOrdering`, Gemini's constrained decoder emits object keys in
 * alphabetical order. An update variant has no required fields, so once the
 * model writes the key it means to start with ("status", "what"), every key
 * that sorts before it ("resolution", "evidenceQuotes") can no longer be
 * written. In a production debrief app (Nov 2026), every decision update on every model lost its
 * ruling, and gemini-4-hydrogen — unable to write the field it meant — closed
 * the actions array after one card (9 of 14 replays of real debriefs; 0 of 16
 * once each object carried its declared order). The order we declare is the
 * order the model reads and writes.
 */
describe('Gemini response schema keeps the declared field order', () => {
  beforeEach(() => { captured.length = 0 })

  const schema = {
    type: 'object',
    properties: {
      message: { type: 'string' },
      actions: {
        type: 'array',
        items: {
          anyOf: [{
            type: 'object',
            properties: {
              name: { type: 'string', enum: ['crud'] },
              params: {
                type: 'object',
                properties: {
                  operation: { type: 'string' }, entity: { type: 'string' }, id: { type: 'string' },
                  params: { type: 'object', properties: { what: { type: 'string' }, status: { type: 'string' }, resolution: { type: 'string', nullable: true } } },
                },
                required: ['operation', 'entity', 'id'],
              },
            },
            required: ['name', 'params'],
          }],
        },
      },
    },
    required: ['message', 'actions'],
  }

  it('gives every object its declared order, nested ones included', async () => {
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash' }).chat({ ...REQUEST, responseSchema: schema })
    const sent = captured[0].generationConfig!.responseSchema as any
    expect(sent.propertyOrdering).toEqual(['message', 'actions'])
    const crud = sent.properties.actions.items.anyOf[0]
    expect(crud.propertyOrdering).toEqual(['name', 'params'])
    expect(crud.properties.params.propertyOrdering).toEqual(['operation', 'entity', 'id', 'params'])
    expect(crud.properties.params.properties.params.propertyOrdering).toEqual(['what', 'status', 'resolution'])
  })

  it("keeps an order the caller set, and leaves the caller's schema untouched", async () => {
    const own = { type: 'object', properties: { b: { type: 'string' }, a: { type: 'string' } }, propertyOrdering: ['a', 'b'] }
    await Gemini({ apiKey: 'k', model: 'gemini-3.8-flash' }).chat({ ...REQUEST, responseSchema: { ...schema, properties: { ...schema.properties, own } } })
    expect((captured[0].generationConfig!.responseSchema as any).properties.own.propertyOrdering).toEqual(['a', 'b'])
    expect(schema).not.toHaveProperty('propertyOrdering')
  })
})

describe('withDeclaredPropertyOrder', async () => {
  const { withDeclaredPropertyOrder } = await import('../src/providers/gemini')
  it('treats a field named "properties" as a field, not as a schema', () => {
    const out = withDeclaredPropertyOrder({ type: 'object', properties: { properties: { type: 'string' }, name: { type: 'string' } } }) as any
    expect(out.propertyOrdering).toEqual(['properties', 'name'])
    expect(out.properties).not.toHaveProperty('propertyOrdering')
  })
})
