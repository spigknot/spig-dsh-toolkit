// Canonical implementation lives in neutral core (A7/A9 T6) so compaction
// routing and general-configs share this exact WeakSet identity without
// importing the subscriptions subtree. Re-exported here for existing imports.
export * from '../../../src/core/compaction-switch-wire.js';
