import { SchemaType } from '@google/generative-ai'
import type { EntityConfig } from '../types.js'
import { zodToGeminiSchema } from '../providers/zod-to-gemini.js'
import { allowedOperations } from './entity-helpers.js'

/**
 * The params shape a CRUD item carries for one entity.
 *
 * Params are the entity's real fields as an object, never a JSON-encoded
 * string. A string transport made the model write the whole entity as JSON
 * inside a JSON string, where a quotation mark in prose sits two escaping
 * levels deep; one quote written a level too shallow closed the string and
 * the whole action was lost (Northstar preflight, Nov 2026). The model writes
 * JSON objects natively; give it one.
 *
 * `partial` drops the top-level required list for update, which carries only
 * the fields that change. Create keeps it: Gemini treats a non-required field
 * as skippable (measured: a create schema without `required` dropped five of
 * eight fields), and a create must carry every required field. Per-entity Zod
 * validation still runs after the response either way.
 *
 * An entity whose schema is not an object with fields cannot be a Gemini
 * OBJECT (empty-properties objects are rejected), so it falls back to a
 * JSON-encoded string and says so on the field.
 */
function entityParamsSchema(config: EntityConfig, partial: boolean): Record<string, unknown> {
  const converted = zodToGeminiSchema(config.schema)
  const properties = converted.properties as Record<string, unknown> | undefined
  if (converted.type !== SchemaType.OBJECT || !properties || Object.keys(properties).length === 0) {
    return {
      type: SchemaType.STRING,
      description: 'This entity\'s fields, JSON-encoded as a string.',
    }
  }
  if (!partial) return converted
  const { required: _required, ...rest } = converted
  return rest
}

export interface CrudParamsVariant {
  entity: string
  description?: string
  params: Record<string, unknown>
}

/**
 * CRUD item shapes, one per entity and operation group: create (full entity
 * schema) and update/delete (partial schema, id required). Each pins `entity`
 * to a single name, so the model sees exactly the fields of the entity it is
 * writing. At most two per entity, and only for operations the app implements.
 */
export function buildCrudParamsVariants(entities: Record<string, EntityConfig>): CrudParamsVariant[] {
  const variants: CrudParamsVariant[] = []
  for (const [entity, config] of Object.entries(entities)) {
    const ops = allowedOperations(config)
    const description = config.description
      ? `${config.label ?? entity}: ${config.description}`
      : config.label
    if (ops.includes('create')) {
      variants.push({
        entity,
        description,
        params: {
          type: SchemaType.OBJECT,
          properties: {
            operation: { type: SchemaType.STRING, enum: ['create'] },
            entity: { type: SchemaType.STRING, enum: [entity] },
            id: { type: SchemaType.STRING },
            params: entityParamsSchema(config, false),
          },
          required: ['operation', 'entity', 'params'],
        },
      })
    }
    const mutations = ops.filter(op => op !== 'create')
    if (mutations.length > 0) {
      variants.push({
        entity,
        description,
        params: {
          type: SchemaType.OBJECT,
          properties: {
            operation: { type: SchemaType.STRING, enum: [...mutations] },
            entity: { type: SchemaType.STRING, enum: [entity] },
            id: { type: SchemaType.STRING },
            params: entityParamsSchema(config, true),
          },
          required: ['operation', 'entity', 'id'],
        },
      })
    }
  }
  return variants
}

/**
 * Build a standalone crudActions array schema. Archetype's own response
 * schema carries CRUD inside `actions` (buildGeminiResponseSchema); both use
 * the same per-entity variants. Per-entity Zod validation runs after parsing
 * in crud.ts.
 */
export function buildCrudActionsSchema(
  entities: Record<string, EntityConfig>,
): Record<string, unknown> {
  const items = buildCrudParamsVariants(entities).map(v => v.params)
  return {
    type: SchemaType.ARRAY,
    description: 'Entity CRUD mutations. Use this array for create/update/delete on declared entities.',
    items: items.length === 1 ? items[0] : { anyOf: items },
  }
}
