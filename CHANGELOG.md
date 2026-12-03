# Changelog

## 0.3.35

- **The output contract describes the transport the reply actually travels on.** The prompt told every model to hand-write "exactly one raw JSON object", with no code fences and no text around it, even when the provider's API was already enforcing the response schema. The model then started writing the object it had been asked for inside the first field the transport had opened, saw a wrapper around its own answer, and stopped.
  - In a production debrief app on gemini-4-hydrogen, replies came back as valid JSON whose whole `message` was "No — wait. I must output raw JSON only, no wrapper!", with no actions. `parseOk` was true, so nothing flagged it.
  - Replays of the stored failing request: 4 of 30 empty as sent, each one talking about the format instruction; 0 of 30 with the new contract.
  - New `LLMProvider.outputTransport`: `'text'` (default) or `'schema'`. On `'schema'` the contract says the reply is carried as a structured object and keeps only what each field is for, and a prompted turn's message no longer asks for "the raw JSON object". The Gemini provider declares `'schema'`.
  - Text providers are unchanged: nothing else gives their reply a shape. A custom provider that enforces `responseSchema` should declare `outputTransport: 'schema'`.
  - `auditOperationalPromptContract` accepts either contract.

## 0.3.34

- **Gemini response schemas keep their declared field order.** Without `propertyOrdering`, Gemini's constrained decoder writes object keys alphabetically. In an object whose fields are optional (every update variant), once the model writes the key it means to start with, each key that sorts before it can no longer be written.
  - In a production debrief app, every decision update lost its `resolution` on every model, so a decided call could never carry its ruling. gemini-4-hydrogen, unable to write the field it meant, often closed the actions array after that one card, while its brief still pointed at the cards it never wrote.
  - Replays of the two failing production debriefs: 9 of 14 collapsed before the change, 0 of 16 after; every decided update now carries its ruling.
  - The Gemini provider now sends every object with `propertyOrdering` = its declared key order (`withDeclaredPropertyOrder`, exported). An order the caller set is kept, and the caller's schema is not mutated.
  - Public-safe live repro: `tests/property-order-live.test.ts`.

## 0.3.33

- **CRUD `params` are the entity's real object, not a JSON-encoded string.** The response schema typed the inner `params` as STRING, so the model hand-wrote JSON inside a JSON string. A quotation mark in its prose, written one escaping level too shallow, closed the string early: the whole action failed to parse and was dropped. (This happened in a production preflight brief; replayed against gemini-3.8-flash, the object contract returned 6/6 valid objects.)
  - Each entity gets its own `crud` variant whose `params` is the entity's schema. Create keeps the entity's `required` fields (Gemini treats non-required fields as skippable); update/delete is partial and requires `id`.
  - The prompt contract and example item show `params` as an object.
  - Function-calling mode folds the per-entity variants back into one `crud` tool (unique function names), with `params` as an `anyOf` of the entity shapes.
  - `separateCrudActions` and the persona path no longer re-stringify object params.
  - String params still parse: stored history, and entities whose schema is not an object (`z.record`, …), which keep a STRING schema described as JSON-encoded.
- **Memory review can no longer lose memories.** `reviewMemories()` / `compactMemories()` used to delete every candidate *before* saving the compacted set. A save failure partway through permanently lost the user's memories.
  - The reviewed set is now validated, then saved, and only then are the candidates deleted.
  - A failed save rolls back the partial saves and leaves the originals untouched.
  - A failed delete can leave duplicates, but never a loss.
  - Craft scope now requires `loadCraftMemories`, `saveCraftMemory` and `deleteCraftMemory`. Previously, an adapter missing them had its *user* memories loaded, re-saved as craft, and deleted.
- **Breaking: memory review failures throw `MemoryReviewError`.** Previously a parse failure returned `{ removed: 0, created: 0 }`, which was indistinguishable from "nothing to compact".
  - The error carries `phase` (`config | parse | validate | save | delete`), `scope`, `savedIds` and `remainingCandidateIds`, so callers know exactly what is stored.
  - Callers that run review from a cron or route should let it surface or log it.
  - Managed auto-review now retries on the next turn after a failure, instead of marking the review done.
- **Turn traces account for the user's whole wait.** New `trace.timings`:
  - `providerCalls`: one entry per provider call, either `turn` or `repair`, with `durationMs`.
  - In managed mode: `managedStartedAt`, plus `retrospect` / `memoryReview` timings for maintenance awaited before the turn.
  - `summarizeTrace()` adds `totalMs`. The existing `durationMs` starts at the engine call, so it never included the pre-turn retrospective.
  - Gemini `provider.attempts[]` entries now carry `durationMs`.
- Auto retrospective and auto memory review failures are recorded on the turn trace (`trace.errors`, `timings.*.error`), not only in `console.error`. That includes a retrospective whose response could not be parsed.

## 0.3.32

- **Gemini: migrate off deprecated generation parameters.** Google is retiring `thinking_budget` (upcoming models return `400 INVALID_ARGUMENT`) and custom sampling parameters (`temperature`/`top_p`/`top_k` have had no effect since Gemini 3.6 Flash and will be rejected). The provider treats a 400 as non-retryable, so a stale parameter would fail every turn outright rather than fall back.
  - Requests now send `thinkingConfig: { thinkingLevel }` — default `'medium'`, the measured equivalent of the former 8192-token budget, and supported by every Gemini 3 model (unlike `'minimal'`, which 3.7/3.8-flash and 3.1-pro reject).
  - New `GeminiConfig.thinkingLevel` (`'minimal' | 'low' | 'medium' | 'high'`).
  - `GeminiConfig.thinkingBudget` is deprecated and **throws at construction** with a migration hint, rather than being silently remapped.
  - `temperature` is no longer sent to Gemini — from `GeminiConfig`, `LLMProviderRequest.temperature` (still honored by other providers), the eval judge, and the prompt/conversation/brain audits.
  - New request-shape test pins exactly what reaches the wire, including every rung of the fallback ladder.
- Default models moved to the current cost tier: `gemini-3.6-flash`, falling back to `gemini-3.5-flash` → `gemini-3.5-flash-lite` (the previous `gemini-3.1-flash-lite` fallback has a scheduled shutdown). Consumers that pass an explicit model are unaffected.

## 0.3.31

- `createInMemoryAdapter()` — a complete in-memory `StorageAdapter` shipped with the package; the quick start is now fully self-contained.
- Docs: correct package name in every code sample, install instructions, stated reading order, fixed documentation links, provenance note.
- Exports map: `types` condition ordered first; `./package.json` exposed.
- Foundation world types genericized (`NutritionWorld`, `FinanceWorld`, `InboxWorld`, `FitnessWorld`).

## 0.3.30 — initial public release

Extracted from a private foundation that runs five production persona apps. Public history starts here; earlier versions (0.1.x–0.3.29) lived in the private lab. Highlights of the foundation as published: scenario-first prompt assembly, CRUD-native entities and memory with an LLM review lifecycle (fact-fidelity guarded), built-in EQ primitives, turn traces with request fingerprints, offline prompt-surface tests and live persona evals, and prompt audits that detect over-prescription.
