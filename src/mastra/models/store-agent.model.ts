import { ModelWithRetries } from "@mastra/core/agent";

export const storedAgentModels: ModelWithRetries[] = [
  {
    model: "openrouter/openrouter/free",
    maxRetries: 3,
    modelSettings: {
      reasoning: "low",
    },
  },

  {
    model: "google/gemini-2.5-flash",
    maxRetries: 2,
  }, // {
  //   model: "ollama-cloud/gpt-oss:120b",
  //   maxRetries: 3,
  // },
  // {
  //   model: "nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  //   maxRetries: 2,
  // },  // {
  //   model: "groq/openai/gpt-oss-120b",
  //   maxRetries: 2,
  //   modelSettings: {
  //     timeout: {
  //       totalMs: 30000, // fail the run if it takes longer than 30s
  //       stepMs: 10000, // fail an individual model call after 10s
  //       firstChunkMs: 3000, // fail if no content chunk within 3s
  //     },
  //   },
  // },
];
