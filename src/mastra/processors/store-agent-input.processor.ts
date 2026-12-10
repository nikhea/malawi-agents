import {
  ModerationProcessor,
  PromptInjectionDetector,
  TokenCostControl,
  TokenLimiter,
  UnicodeNormalizer,
} from "@mastra/core/processors";
import { MAX_STEPS } from "../utils/constant.utils";
import { EnsureFinalResponseProcessor } from "./ensure-final-response";
import {
  instantCostGuardMaxCost,
  llmGuardrailModel,
} from "../lib/malawi-config";
import { inputClassifierGuardrail } from "../classifier/store-validate.classifier";
import { SQLRegexFiliter } from "./sql-prompt-injection.processor";
import { instantCostGuard } from "./instant-cost-guard.instance";

// Observability-based second opinion. The instant cost guard is authoritative
// and blocks before the provider call; this one only warns so the two budgets
// cannot conflict.
const tokenCostControl = new TokenCostControl({
  maxCost: instantCostGuardMaxCost(),
  scope: "resource",
  window: "1h",
  strategy: "warn",
  includeBreakdown: true,
  warnAtPercent: 80,
  message: "Token cost limit exceeded. Please try again later.",
});

const LLM_GUARDRAIL_MODEL = llmGuardrailModel();

const promptInjectionGuardrail = new PromptInjectionDetector({
  model: LLM_GUARDRAIL_MODEL,
  threshold: 0.8,
  strategy: "block",
  errorStrategy: "strict",
  detectionTypes: ["injection", "jailbreak", "system-override"],
});

const inputModerationGuardrail = new ModerationProcessor({
  model: LLM_GUARDRAIL_MODEL,
  threshold: 0.8,
  strategy: "block",
  errorStrategy: "strict",
  categories: ["hate", "harassment", "violence"],
});

tokenCostControl.onViolation = ({ detail }: any) => {
  console.log({ detail });
  console.log(
    `Cost ${detail.threshold} threshold for ${detail.scopeKey}: $${detail.usage}/$${detail.limit}`,
  );
  for (const entry of detail.breakdown ?? []) {
    console.log(`  ${entry.provider}/${entry.model}: $${entry.estimatedCost}`);
  }
};

export const storedAgentInputProcessors = [
  new UnicodeNormalizer({
    stripControlChars: true,
    collapseWhitespace: true,
  }),
  new TokenLimiter({
    limit: 127000,
    strategy: "truncate",
  }),
  // SQLRegexFiliter,
  // inputClassifierGuardrail,
  // promptInjectionGuardrail,
  // inputModerationGuardrail,
  tokenCostControl,
  new EnsureFinalResponseProcessor(MAX_STEPS),
  // Last so it reserves after every other prompt processor has run and no
  // later input processor can abort after the reservation is made.
  // instantCostGuard,
  // new DateInjectorProcessor(),
];
