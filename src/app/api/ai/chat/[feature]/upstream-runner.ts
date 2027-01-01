import "server-only";

import type { AiChatModelStreamUpdate } from "@/types/schemas/ai-openai-compatible-client";
import type {
  AnalysisFeatureId,
  AnalysisHandleResult,
  ContentOutcomeCtx,
  ContentOutcomeResult,
  ToolContentResolution,
  ToolLoopState,
  UpstreamRunnerConfig,
  UpstreamTurnOutcome,
  UpstreamTurnParams,
} from "@/types/features/ai-chat";
import type { OpenAiCompatibleChatMessage } from "@/types/schemas/ai-openai-compatible";
import {
  extractSearchQueryFromMessage,
  formatBookmarkResultsAsLinks,
  normalizeInternalPath,
  sanitizeBookmarkLinksAgainstAllowlist,
  TOOL_MAX_RESULTS_DEFAULT,
} from "./bookmark-tool";
import { getToolByName } from "./tool-registry";
import { searchToolResultSchema } from "@/types/schemas/ai-chat";
import logger from "@/lib/utils/logger";
import {
  isAnalysisFeature,
  buildAnalysisRepairPrompt,
  validateAnalysisOutput,
} from "./analysis-output-validation";
import { AnalysisOutputValidationError, isModelLoadFailure } from "./upstream-error";
import { executeChatCompletionsTurn, executeResponsesTurn } from "./upstream-turn";

const MAX_TOOL_TURNS = 4;
const MAX_ANALYSIS_VALIDATION_ATTEMPTS = 3;
const TOOL_FALLBACK_SEARCH_ERROR_MESSAGE =
  "Sorry, I encountered an error while searching. Please try a different query.";

function buildTurnParams(args: {
  turn: number;
  activeModel: string;
  analysisValidationAttempts: number;
  onStreamEvent?: ((event: AiChatModelStreamUpdate) => void) | undefined;
  config: UpstreamRunnerConfig;
}): UpstreamTurnParams {
  const { config } = args;
  const stripResponseFormat = args.analysisValidationAttempts > 0;
  const groundedAnalysis =
    config.feature === "book-analysis" || config.feature === "bookmark-analysis";
  const streamEvent = args.onStreamEvent;
  return {
    feature: config.feature,
    turnConfig: {
      model: args.activeModel,
      baseUrl: config.config.baseUrl,
      apiKey: config.config.apiKey,
    },
    signal: config.signal,
    hasToolSupport: config.hasToolSupport,
    forcedToolName: args.turn === 0 ? config.forcedToolName : undefined,
    temperature: config.modelParams.temperature,
    topP: config.modelParams.topP,
    reasoningEffort: config.modelParams.reasoningEffort,
    maxTokens: config.modelParams.maxTokens,
    responseFormat: stripResponseFormat ? undefined : config.parsedBody.response_format,
    onStreamEvent:
      config.forcedToolName || (args.turn > 0 && !isAnalysisFeature(config.feature)) || !streamEvent
        ? undefined
        : groundedAnalysis
          ? (event) => {
              if (event.event === "message_start") streamEvent(event);
            }
          : streamEvent,
  };
}

/** Keeps the model's answer, links or not, unless it is empty or has a link the model was never given. */
function resolveToolContent(
  outcomeText: string | undefined,
  toolObservedResults: Array<{ title: string; url: string }>,
  messages: OpenAiCompatibleChatMessage[],
  preloadedContext?: string,
): ToolContentResolution {
  if (outcomeText) {
    const instructionSources = messages.flatMap((message) =>
      message.role === "system" ? [message.content] : [],
    );
    if (preloadedContext) instructionSources.push(preloadedContext);
    const sanitized = sanitizeBookmarkLinksAgainstAllowlist({
      text: outcomeText,
      observedResults: toolObservedResults,
      instructions: instructionSources.join("\n"),
    });
    if (!sanitized.hadDisallowedLink) {
      return { source: "model", text: sanitized.sanitizedText };
    }
    return {
      source: "deterministic_fallback",
      text: formatBookmarkResultsAsLinks(toolObservedResults),
      reason: "disallowed_links",
    };
  }
  return {
    source: "deterministic_fallback",
    text: formatBookmarkResultsAsLinks(toolObservedResults),
    reason: "no_model_text",
  };
}

function handleAnalysisValidation(params: {
  messageId: string;
  analysisFeature: AnalysisFeatureId;
  outcomeText: string | undefined;
  truncated?: boolean | undefined;
  bookCategory: string | undefined;
  attemptsSoFar: number;
  fallbackModel: string | undefined;
  activeModel: string;
}): AnalysisHandleResult {
  const { analysisFeature, outcomeText, truncated, attemptsSoFar, fallbackModel, activeModel } =
    params;
  const text = typeof outcomeText === "string" ? outcomeText.trim() : "";
  if (text.length === 0) {
    console.warn("[upstream-pipeline] Analysis output missing content; validating empty response", {
      messageId: params.messageId,
      feature: analysisFeature,
      attempt: attemptsSoFar,
      model: activeModel,
    });
  }
  const validation = truncated
    ? {
        ok: false as const,
        reason: "Response was truncated at the output token limit (finish_reason=length).",
      }
    : validateAnalysisOutput(analysisFeature, text, params.bookCategory);
  if (!("reason" in validation)) return { action: "done", text: validation.normalizedText };
  const nextAttempt = attemptsSoFar + 1;
  if (nextAttempt < MAX_ANALYSIS_VALIDATION_ATTEMPTS) {
    console.warn(
      "[upstream-pipeline] Analysis output failed schema validation, retrying with stricter repair prompt",
      {
        messageId: params.messageId,
        feature: analysisFeature,
        attempt: nextAttempt,
        reason: validation.reason,
      },
    );
    const newMessages: OpenAiCompatibleChatMessage[] = [];
    if (text.length > 0) newMessages.push({ role: "assistant", content: text });
    newMessages.push({
      role: "user",
      content: buildAnalysisRepairPrompt(analysisFeature, validation.reason),
    });
    const newModel = fallbackModel && activeModel !== fallbackModel ? fallbackModel : undefined;
    return { action: "retry", newModel, newMessages };
  }
  return {
    action: "error",
    message: `[upstream-pipeline] Analysis response validation failed for ${analysisFeature}: ${validation.reason}`,
  };
}

function resolveExhaustedTurnsMessage(
  args: UpstreamRunnerConfig,
  toolObservedResults: Array<{ title: string; url: string }>,
): string {
  if (toolObservedResults.length > 0 || args.forcedToolName) {
    return formatBookmarkResultsAsLinks(toolObservedResults);
  }
  console.warn("[upstream-pipeline] All turns exhausted without content", {
    feature: args.feature,
    apiMode: args.apiMode,
    turns: MAX_TOOL_TURNS,
  });
  return "I wasn't able to generate a response. Please try rephrasing your question.";
}

export function createUpstreamRunner(args: UpstreamRunnerConfig) {
  return async function runUpstream(
    onStreamEvent?: (event: AiChatModelStreamUpdate) => void,
  ): Promise<string> {
    const loopState: ToolLoopState = {
      requestMessages: [...args.messages],
      toolObservedResults: [],
      activeModel: args.primaryModel,
      analysisValidationAttempts: 0,
    };
    const analysisFeature = isAnalysisFeature(args.feature) ? args.feature : null;
    const done = (msg: string): string => {
      onStreamEvent?.({ event: "message_done", data: { message: msg } });
      return msg;
    };
    let turn = 0;
    while (turn < MAX_TOOL_TURNS) {
      const outcome = await executeTurnWithFallback({
        args,
        requestMessages: loopState.requestMessages,
        turn,
        activeModel: loopState.activeModel,
        analysisValidationAttempts: loopState.analysisValidationAttempts,
        onStreamEvent,
      });
      if (outcome.switchedModel) {
        loopState.activeModel = outcome.switchedModel;
        continue;
      }
      if (!outcome.result || outcome.result.kind === "empty") break;
      const result = outcome.result;
      if (result.kind === "content") {
        const contentResult = await handleContentOutcome({
          args,
          result,
          turn,
          loopState,
          analysisFeature,
          done,
        });
        if (contentResult.done) return contentResult.text;
        if (contentResult.retry) {
          loopState.analysisValidationAttempts = contentResult.newAttempts;
          if (contentResult.switchedModel) loopState.activeModel = contentResult.switchedModel;
          turn += 1;
          continue;
        }
        break;
      }
      loopState.requestMessages.push(...result.newMessages);
      loopState.toolObservedResults.push(...result.observedResults);
      turn += 1;
    }
    return done(resolveExhaustedTurnsMessage(args, loopState.toolObservedResults));
  };
}

async function executeTurnWithFallback(ctx: {
  args: UpstreamRunnerConfig;
  requestMessages: OpenAiCompatibleChatMessage[];
  turn: number;
  activeModel: string;
  analysisValidationAttempts: number;
  onStreamEvent?: ((event: AiChatModelStreamUpdate) => void) | undefined;
}): Promise<{ result?: UpstreamTurnOutcome; switchedModel?: string }> {
  const turnParams = buildTurnParams({
    turn: ctx.turn,
    activeModel: ctx.activeModel,
    analysisValidationAttempts: ctx.analysisValidationAttempts,
    onStreamEvent: ctx.onStreamEvent,
    config: ctx.args,
  });
  try {
    const result =
      ctx.args.apiMode === "chat_completions"
        ? await executeChatCompletionsTurn(ctx.requestMessages, turnParams)
        : await executeResponsesTurn(ctx.requestMessages, turnParams);
    return { result };
  } catch (error) {
    if (
      ctx.turn === 0 &&
      ctx.args.fallbackModel &&
      ctx.activeModel !== ctx.args.fallbackModel &&
      isModelLoadFailure(error)
    ) {
      console.warn("[upstream-pipeline] Primary model unavailable, retrying with fallback", {
        feature: ctx.args.feature,
        failed: ctx.activeModel,
        fallback: ctx.args.fallbackModel,
      });
      return { switchedModel: ctx.args.fallbackModel };
    }
    throw error;
  }
}

/**
 * Runs the expected search directly when the model gave no usable answer. The search is offered,
 * not forced, because some gateway models reject a forced `tool_choice`.
 */
async function resolveForcedToolFallback(
  ctx: ContentOutcomeCtx,
): Promise<ContentOutcomeResult | null> {
  if (
    !ctx.args.forcedToolName ||
    ctx.loopState.toolObservedResults.length > 0 ||
    !ctx.args.latestUserMessage
  ) {
    return null;
  }
  const registration = getToolByName(ctx.args.forcedToolName);
  if (!registration) {
    logger.error("[upstream-pipeline] Forced tool missing from registry", {
      tool: ctx.args.forcedToolName,
    });
    return null;
  }
  logger.warn("[upstream-pipeline] No observed tool results; using deterministic fallback", {
    feature: ctx.args.feature,
    tool: ctx.args.forcedToolName,
    turn: ctx.turn,
  });
  const searchQuery = extractSearchQueryFromMessage(ctx.args.latestUserMessage);
  let rawResults: Awaited<ReturnType<typeof registration.searcher>>;
  try {
    rawResults = await registration.searcher(searchQuery);
  } catch (error) {
    logger.error("[upstream-pipeline] Deterministic fallback: tool searcher failed", {
      feature: ctx.args.feature,
      tool: ctx.args.forcedToolName,
      error: error instanceof Error ? error.message : String(error),
    });
    return { done: true, text: ctx.done(TOOL_FALLBACK_SEARCH_ERROR_MESSAGE) };
  }
  const limitedResults = rawResults
    .flatMap((r) => {
      const normalized = normalizeInternalPath(r.url);
      return normalized ? [{ title: r.title, url: normalized }] : [];
    })
    .slice(0, TOOL_MAX_RESULTS_DEFAULT);
  const validated = searchToolResultSchema.safeParse({
    query: searchQuery,
    results: limitedResults,
    totalResults: rawResults.length,
  });
  if (!validated.success) {
    logger.error("[upstream-pipeline] Deterministic fallback: result failed schema validation", {
      feature: ctx.args.feature,
      tool: ctx.args.forcedToolName,
      error: validated.error.message,
    });
    return { done: true, text: ctx.done(TOOL_FALLBACK_SEARCH_ERROR_MESSAGE) };
  }
  return { done: true, text: ctx.done(formatBookmarkResultsAsLinks(validated.data.results)) };
}

async function handleContentOutcome(ctx: ContentOutcomeCtx): Promise<ContentOutcomeResult> {
  // A search ran, or was expected: the answer was not streamed, so its links can still be checked.
  if (!ctx.analysisFeature && (ctx.turn > 0 || ctx.args.forcedToolName)) {
    const resolution = resolveToolContent(
      ctx.result.text,
      ctx.loopState.toolObservedResults,
      ctx.args.messages,
      ctx.args.preloadedContext,
    );
    if (resolution.source === "deterministic_fallback") {
      const forcedFallback = await resolveForcedToolFallback(ctx);
      if (forcedFallback) return forcedFallback;
      logger.warn("[upstream-pipeline] Tool content degraded to deterministic fallback", {
        feature: ctx.args.feature,
        reason: resolution.reason,
        observedResults: ctx.loopState.toolObservedResults.length,
      });
    }
    return { done: true, text: ctx.done(resolution.text) };
  }
  if (ctx.analysisFeature) {
    const result = handleAnalysisValidation({
      messageId: ctx.args.messageId,
      analysisFeature: ctx.analysisFeature,
      outcomeText: ctx.result.text,
      truncated: ctx.result.truncated,
      bookCategory: ctx.args.bookCategory,
      attemptsSoFar: ctx.loopState.analysisValidationAttempts,
      fallbackModel: ctx.args.fallbackModel,
      activeModel: ctx.loopState.activeModel,
    });
    if (result.action === "done") return { done: true, text: ctx.done(result.text) };
    if (result.action === "retry") {
      ctx.loopState.requestMessages.push(...result.newMessages);
      return {
        done: false,
        retry: true,
        newAttempts: ctx.loopState.analysisValidationAttempts + 1,
        switchedModel: result.newModel,
      };
    }
    throw new AnalysisOutputValidationError(result.message);
  }
  if (ctx.result.text) return { done: true, text: ctx.done(ctx.result.text) };
  if (ctx.result.truncated) {
    throw Object.assign(
      new Error(
        `[upstream-pipeline] Upstream chat response was truncated at the token limit before producing text (${ctx.args.feature}).`,
      ),
      { status: 502 },
    );
  }
  return { done: false, retry: false };
}
