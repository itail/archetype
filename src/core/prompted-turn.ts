import type { ChatInput, OutputTransport, PromptedTurnInput } from '../types.js'
import { resolvePromptedTurnMode } from './prompt-mode.js'

export function buildPromptedTurnFrame(input: Pick<PromptedTurnInput, 'intent' | 'label'>): string {
  return [
    input.label ? `${input.label.toUpperCase()}:` : null,
    input.intent ? `Intent: ${input.intent}` : null,
  ].filter(Boolean).join('\n')
}

/**
 * The message slot of an app-initiated turn. On a text transport it also asks
 * for the JSON object, since nothing else shapes the reply; on a schema
 * transport the provider's API already does.
 */
export function buildPromptedTurnTransportMessage(outputTransport: OutputTransport = 'text'): string {
  const liveInput = 'Use the turn instructions and structured context as the live input.'
  return outputTransport === 'schema'
    ? liveInput
    : `${liveInput} Return the raw JSON object described in the system prompt.`
}

export function buildPromptedTurnTailSections(
  input: Pick<PromptedTurnInput, 'intent' | 'label' | 'guidelines' | 'extraSystemSections' | 'tailSystemSections'>,
): string[] {
  return [
    buildPromptedTurnFrame(input) || null,
    ...(input.guidelines ? [input.guidelines] : []),
    ...(input.extraSystemSections ?? []),
    ...(input.tailSystemSections ?? []),
  ].filter((value): value is string => Boolean(value))
}

export function toPromptedTurnChatInput(input: PromptedTurnInput, outputTransport: OutputTransport = 'text'): ChatInput {
  const promptNow = input.promptNow
    ? input.promptNow instanceof Date
      ? input.promptNow
      : new Date(input.promptNow)
    : new Date()

  return {
    message: buildPromptedTurnTransportMessage(outputTransport),
    promptMode: resolvePromptedTurnMode(input.promptMode, input.turnKind),
    history: input.history,
    memories: input.memories,
    knowledgeDocuments: input.knowledgeDocuments,
    craftMemories: input.craftMemories,
    context: input.context,
    timezone: input.timezone,
    promptNow,
    userIdentity: input.userIdentity,
    locale: input.locale,
    directives: input.directives,
    promptOrigin: 'app',
    promptScaffold: input.promptScaffold,
    contractStyle: input.contractStyle,
    extraSystemSections: undefined,
    tailSystemSections: buildPromptedTurnTailSections(input),
    workingSet: input.workingSet,
    lastMessageAt: promptNow,
  }
}
