/**
 * Live repro (public-safe, fictional company) of a Nov 2026 production debrief
 * collapse. A 1:1 settles an open decision; the analyst means to update it to
 * decided with its ruling, and to create a commitment and two observations.
 *
 * Without `propertyOrdering`, Gemini's constrained decoder writes keys
 * alphabetically, so a decision update that starts with "status" can never
 * reach "resolution". The ruling ends up stuffed into "what" ("…? Wait: …"),
 * and gemini-4-hydrogen often closes the actions array after that one card
 * while its brief still points at [ff:_ff1], [observation:_obs1]… Before the
 * provider sent each object's declared order: 4 of 6 runs collapsed, every
 * decided update lacked its ruling. After: 6 of 6 complete.
 *
 * Runs only with GEMINI_API_KEY. Model under test: ARCHETYPE_LIVE_MODEL
 * (default gemini-4-hydrogen).
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Gemini, buildGeminiResponseSchema } from '../src/providers/gemini.js'

const API_KEY = process.env.GEMINI_API_KEY ?? ''
const MODEL = process.env.ARCHETYPE_LIVE_MODEL ?? 'gemini-4-hydrogen'

const entities = {
  decision: {
    label: 'Decision',
    description: 'A call. "what" is the question it settles; "resolution" is the ruling. Every decided call has one.',
    schema: z.object({
      what: z.string(),
      owner: z.string(),
      status: z.string().describe('open | decided | deferred'),
      resolution: z.string().nullable().describe('the ruling; null while open'),
      evidenceQuotes: z.array(z.string()),
    }),
  },
  ff: {
    label: 'Forcing function',
    schema: z.object({ what: z.string(), owner: z.string(), due: z.string(), linkedThreadId: z.string(), evidenceQuotes: z.array(z.string()) }),
  },
  observation: {
    label: 'Observation',
    schema: z.object({ subject: z.string().describe('exec | leader'), execName: z.string().optional(), text: z.string(), evidenceQuotes: z.array(z.string()) }),
  },
}

const SYSTEM = `You are the chief-of-staff analyst for the CEO of Acme Robotics. After each 1:1 you write a short brief (the "message") and propose structured cards (crud actions) the CEO reviews.
Use real ids for updates. Use _prefixed temp ids for creates (_ff1, _obs1) and point at cards in the brief by token, e.g. [ff:_ff1].

THREADS: [thread:thr-platform] "Platform team leadership gap", [thread:thr-budget] "FY27 budget"
OPEN DECISIONS: [decision:dec-lead] "Platform lead: promote Sam internally vs. hire externally" — owner: Dana

TRANSCRIPT (1:1, CEO and Dana, VP Engineering):
Dana: On the Platform lead, I talked to Sam. We're going with Sam. Priya will run the transition, starting in December after Sam is back from leave.
CEO: Good. Make sure Sam gets a mentor outside the team.
Dana: I'll have the final engineering budget to you by December 5, with the hiring freeze impact.
CEO: You look exhausted. You're doing too much again.
Dana: I'm fine. I'll join tomorrow's offsite remotely.
CEO: Also, I asked Lee to sound out Jordan over lunch about the QA role.
Dana: I didn't know that. That's a bit awkward for me.
CEO: Fair. Next time I'll go through you.
Return the JSON object described by the response schema.`

describe.skipIf(!API_KEY)(`declared property order (${MODEL})`, () => {
  it('a decision settled in the meeting carries its ruling, and the draft keeps every card its brief points to', async () => {
    const provider = Gemini({ apiKey: API_KEY, model: MODEL, fallbackModels: [] })
    const responseSchema = buildGeminiResponseSchema(undefined, { entities, promptMode: 'operational' })
    const runs = await Promise.all(Array.from({ length: 4 }, () =>
      provider.chat({ systemPrompt: SYSTEM, message: 'Analyze this 1:1.', history: [], responseSchema })))
    for (const run of runs) {
      const out = JSON.parse(run.text) as { message: string; actions: Array<{ params: { entity: string; id?: string; params?: Record<string, unknown> } }> }
      const ids = new Set(out.actions.map(a => a.params.id))
      const pointedAt = [...out.message.matchAll(/\[[a-zA-Z]+:(_[^\]]+)\]/g)].map(m => m[1])
      expect(pointedAt.filter(t => !ids.has(t)), 'cards the brief points to but the draft lacks').toEqual([])
      const decided = out.actions.filter(a => a.params.entity === 'decision' && a.params.params?.status === 'decided')
      expect(decided.length).toBeGreaterThan(0)
      for (const d of decided) expect(String(d.params.params?.resolution ?? '').trim(), 'ruling').not.toBe('')
    }
  }, 300_000)
})
