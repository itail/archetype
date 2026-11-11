/**
 * CRUD params are the entity's real fields as an object — never a JSON string.
 *
 * Nov 11 2026, Northstar preflight: `params` was typed STRING, so the model
 * wrote the whole brief as JSON inside a JSON string. A quotation mark in its
 * prose ("…shut down the competitive bet." any generic status updates) sits
 * two escaping levels deep there; written one level deep, it closed the
 * string and the whole brief was lost. Replayed against gemini-3.8-flash, the
 * object contract returned 6/6 valid objects. These tests pin that contract:
 * schema, prompt text, and the function-calling fold.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { z } from 'zod'

const captured: Array<Record<string, unknown>> = []

vi.mock('@google/generative-ai', async () => {
  const actual = await vi.importActual<typeof import('@google/generative-ai')>('@google/generative-ai')
  class GoogleGenerativeAI {
    getGenerativeModel(init: Record<string, unknown>) {
      captured.push(init)
      return {
        startChat: () => ({
          sendMessage: async () => ({
            response: {
              text: () => '{"message":"ok","actions":[]}',
              candidates: [{ content: { parts: [{ text: '{"message":"ok","actions":[]}' }] }, finishReason: 'STOP' }],
              functionCalls: () => [],
            },
          }),
        }),
      }
    }
  }
  return { ...actual, GoogleGenerativeAI }
})

const { buildGeminiResponseSchema, Gemini } = await import('../src/providers/gemini')
const { buildEntitiesBlock } = await import('../src/core/crud-prompt')
const { validateCrudActions, separateCrudActions } = await import('../src/engine/crud')

const ENTITIES = {
  brief: {
    schema: z.object({
      questions: z.array(z.string()).describe('What to ask'),
      outcome: z.string(),
      note: z.string().optional(),
    }),
    label: 'Brief',
    description: 'Pre-meeting prep',
    createOnly: true,
  },
  task: {
    schema: z.object({ title: z.string(), due: z.string().optional() }),
    label: 'Task',
  },
}

type Variant = { description?: string; properties: { name: { enum: string[] }; params: { required?: string[]; properties: Record<string, any> } } }
function crudVariants(entities: Record<string, any>): Variant[] {
  const schema = buildGeminiResponseSchema({}, { entities }) as any
  const items = schema.properties.actions.items
  return (items.anyOf ?? [items]).filter((v: Variant) => v.properties.name.enum[0] === 'crud')
}

describe('CRUD params contract', () => {
  beforeEach(() => { captured.length = 0 })

  it('types params as the entity object, one variant per entity and operation group', () => {
    const variants = crudVariants(ENTITIES)
    const shapes = variants.map(v => `${v.properties.params.properties.entity.enum[0]}:${v.properties.params.properties.operation.enum.join('|')}`)
    expect(shapes).toEqual(['brief:create', 'task:create', 'task:update|delete'])
    for (const v of variants) {
      const params = v.properties.params.properties.params
      expect(params.type).toBe('object')
      expect(Object.keys(params.properties).length).toBeGreaterThan(0)
    }
  })

  it('create keeps the entity\'s required fields; update carries only what changes and needs an id', () => {
    const [briefCreate, taskCreate, taskUpdate] = crudVariants(ENTITIES)
    expect(briefCreate.properties.params.properties.params.required).toEqual(['questions', 'outcome'])
    expect(briefCreate.properties.params.required).toEqual(['operation', 'entity', 'params'])
    expect(taskCreate.properties.params.properties.params.required).toEqual(['title'])
    expect(taskUpdate.properties.params.properties.params.required).toBeUndefined()
    expect(taskUpdate.properties.params.required).toEqual(['operation', 'entity', 'id'])
  })

  it('a single-entity persona gets one crud shape, not an anyOf', () => {
    const schema = buildGeminiResponseSchema({}, { entities: { brief: ENTITIES.brief } }) as any
    expect(schema.properties.actions.items.anyOf).toBeUndefined()
    expect(schema.properties.actions.items.properties.params.properties.params.type).toBe('object')
  })

  it('an entity with no object fields says it is JSON-encoded instead of offering an empty object', () => {
    const [variant] = crudVariants({ blob: { schema: z.record(z.string(), z.string()), createOnly: true } })
    const params = variant.properties.params.properties.params
    expect(params.type).toBe('string')
    expect(params.description).toMatch(/JSON-encoded/)
  })

  it('the prompt contract and example show params as an object', () => {
    const prompt = buildEntitiesBlock(ENTITIES as any)
    expect(prompt).not.toContain('"params": "{')
    const example = prompt.split('\n').find(l => l.startsWith('example response item:'))!
    const item = JSON.parse(example.slice('example response item: '.length))
    expect(typeof item.params.params).toBe('object')
    expect(item.params.params).toHaveProperty('questions')
  })

  it('object params validate as-is; a stored string still parses', () => {
    const asObject = validateCrudActions([{ operation: 'create', entity: 'brief', id: '_b1', params: { questions: ['Why "now"?'], outcome: 'x' } }], ENTITIES as any)
    expect(asObject.invalid).toEqual([])
    const asString = validateCrudActions([{ operation: 'create', entity: 'brief', id: '_b1', params: JSON.stringify({ questions: ['q'], outcome: 'x' }) as any }], ENTITIES as any)
    expect(asString.invalid).toEqual([])
  })

  it('object params from the model reach validation as objects, not re-stringified', () => {
    const params = { questions: ['Why "now"?'], outcome: 'x' }
    const { crudActions } = separateCrudActions([{ name: 'crud', params: { operation: 'create', entity: 'brief', id: '_b1', params } }])
    expect(crudActions[0].params).toBe(params)
  })

  it('function-calling mode folds the per-entity variants into one crud tool', async () => {
    const provider = Gemini({ apiKey: 'k', useFunctionCalling: true, fallbackModels: [] })
    await provider.chat({
      systemPrompt: 'sys',
      message: 'hi',
      history: [],
      responseSchema: buildGeminiResponseSchema({ ping: { schema: z.object({ at: z.string() }), description: 'Ping' } } as any, { entities: ENTITIES }) as any,
    })
    const tools = (captured[0].tools as Array<{ functionDeclarations: Array<{ name: string; parameters: any }> }>)[0].functionDeclarations
    expect(tools.map(t => t.name).sort()).toEqual(['crud', 'ping'])
    const crud = tools.find(t => t.name === 'crud')!
    expect(crud.parameters.properties.entity.enum).toEqual(['brief', 'task'])
    expect(crud.parameters.properties.operation.enum).toEqual(['create', 'update', 'delete'])
    expect(crud.parameters.properties.params.anyOf).toHaveLength(3)
  })
})
