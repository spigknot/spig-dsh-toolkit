// Canonical implementation moved to neutral core (A7/A9 T6): the
// subscriptions lifecycle journal sanitizes compaction-outcome events
// without importing this component subtree. Shim kept for existing imports.
export * from '../../core/compaction-outcome-event.js';
