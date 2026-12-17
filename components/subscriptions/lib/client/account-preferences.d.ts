import type { AccountPreferences, ProviderPreferences } from '../provider-settings.js';
export interface AccountCatalogRow {
    key: string;
    label: string;
    models: {
        id: string;
        name: string;
    }[];
    unavailable?: boolean;
}
/** Missing allowlist follows discovery; explicit [] must remain empty. */
export declare function accountPoolSelection(account: AccountPreferences, models: readonly {
    id: string;
}[]): Set<string>;
/** Retain unavailable saved IDs so a temporary catalog failure cannot erase them. */
export declare function accountModelRows(account: AccountCatalogRow, preferences: AccountPreferences): {
    unavailable: boolean;
    id: string;
    name: string;
}[];
/** Keep the pending order stable across refreshes, adding new accounts at the end. */
export declare function reconcileAccountOrder(order: readonly string[] | undefined, keys: readonly string[]): string[];
/** Move one account a bounded keyboard step, returning the same array on no-op. */
export declare function moveAccountKey(order: readonly string[], key: string, delta: number): readonly string[];
/** Move one account onto a drag target's position, returning the same array on no-op. */
export declare function moveAccountKeyTo(order: readonly string[], fromKey: string, toKey: string): readonly string[];
/** Whole percentages only; each field owns its lower bound (1 or 0), both end at 100. */
export declare function parseRotationPercent(value: string | number, min: number): number | undefined;
/** The rotation preference request payload for one provider. */
export interface RotationPreferencesPayload {
    provider: string;
    accountOrder: string[];
    rotationAtPercent?: number;
    rotationNextMaxPercent?: number;
}
/** Save the order; percentages belong to the same request only while rotation is on. */
export declare function rotationPreferencesPayload(provider: string, accountOrder: readonly string[], rotationAllowed: boolean, rotationAtPercent: number, rotationNextMaxPercent: number): RotationPreferencesPayload;
/** The model editor owns everything except the separately managed accounts. */
export declare function mergeLatestAccounts(draft: ProviderPreferences, latest: ProviderPreferences): ProviderPreferences;
/** Only touched accounts replace their latest preferences; other settings survive. */
export declare function mergeAccountChanges(latest: ProviderPreferences, changes: Record<string, AccountPreferences>): ProviderPreferences;
