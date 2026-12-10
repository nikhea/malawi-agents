import { TimeSignalProvider } from "@mastra/core/signals";

/**
 * Clock context for every agent, without a tool call.
 *
 * Africa/Lagos (WAT) leads and UTC follows for anything reasoned about in
 * server time. The provider reads the clock on each model step: one
 * `<current-time>` snapshot, then a short `<current-time-update>` delta each
 * quarter hour a run takes a step in.
 *
 * No timers run and idle threads cost nothing, but every snapshot and delta is
 * a persisted message until memory trims it, so keep the interval coarse.
 * Agents must run on a memory-backed thread (resourceId + threadId); runs
 * without one simply skip the signal.
 *
 * One instance serves every agent and every thread.
 */
export const timeSignal = new TimeSignalProvider({
  timeZones: ["Africa/Lagos", "UTC"],
  interval: 15 * 60 * 1000,
});
