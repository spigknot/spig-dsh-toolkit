/** Connects the real SPIG Ops Fast Mode policy to the Antigravity route, without mounting plugins. */
import { connectFastMode } from '../../components/subscriptions/lib/antigravity-fast-mode.js';
import { fastOffer, fastViews } from '../../src/components/operations/agy-fast.js';

let enabled = false;
export const service = { version: 1, live: true, fastEnabled: () => enabled, fastOffer, fastViews };
connectFastMode(() => service);
/** The switch of SPIG Ops: it changes what the next chain of calls does. */
export function setFastMode(value) { enabled = value; }
