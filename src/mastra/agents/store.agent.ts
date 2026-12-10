import { Agent } from "@mastra/core/agent";
import { storeMemory } from "../memory/store.memory";
import { storeInstructions } from "../instructions/store.instruction";
import { storeAppTools } from "../mcp/store-app.tools";
import { storedAgentInputProcessors } from "../processors/store-agent-input.processor";
import {
  storedAgentErrorProcessors,
  storedAgentOutProcessors,
} from "../processors/store-agent-output.processor";
import { MAX_STEPS } from "../utils/constant.utils";
import { storedAgentModels } from "../models/store-agent.model";
import { storeKnowledge } from "../Knowledge/store.knowledge";
import { timeSignal } from "../signals/time.signal";

export const storeAgent = new Agent({
  id: "store-agent",
  name: "Store Agent",
  memory: storeMemory,
  signals: [timeSignal],
  instructions: [
    {
      role: "system",
      content: storeInstructions,
    },
  ],
  knowledge: storeKnowledge,
  model: storedAgentModels,
  tools: storeAppTools,
  inputProcessors: storedAgentInputProcessors,
  outputProcessors: storedAgentOutProcessors,
  errorProcessors: storedAgentErrorProcessors,
  errorProcessorDefaults: false,
  maxProcessorRetries: 5,
  defaultOptions: {
    maxSteps: MAX_STEPS,
    autoResumeSuspendedTools: true,
  },
});
