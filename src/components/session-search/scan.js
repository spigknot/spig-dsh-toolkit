// Canonical implementation moved to core (A7/A9 T6): archive-manager and
// session-search share the scanner without a sibling import. This shim keeps
// the historical path working for existing imports/tests.
export * from '../../core/session-scan.js';
