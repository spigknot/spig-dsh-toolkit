// Canonical neutral home of the switch-summary wire identity (A7/A9 T6).
// subscriptions/lib/compaction-switch-wire.js re-exports this module, so the
// WeakSet below is the single identity shared by compaction routing,
// general-configs and the Antigravity adapter.
/** Per-call identity: runtime file projection can replace the array but keeps its
 * final, text-only instruction. Never mark an original (possibly shared) message. */
const switchInstructions = new WeakSet();

export function switchSummaryHint(maxTokens) {
	const target = Math.max(1, Math.floor(maxTokens * 0.8));
	return `\nKeep the checkpoint under ${target} output tokens; prioritize the facts needed to resume and finish within that budget.`;
}

export function markSwitchSummaryMessages(messages) {
	const marked = [...messages];
	const instruction = { ...marked.at(-1) };
	marked[marked.length - 1] = instruction;
	switchInstructions.add(instruction);
	return marked;
}

export function isSwitchSummaryMessages(messages) {
	return Array.isArray(messages) && switchInstructions.has(messages.at(-1));
}
