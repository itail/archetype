# Changelog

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
