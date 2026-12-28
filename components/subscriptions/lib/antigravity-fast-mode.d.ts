export interface FastCapabilities {
    batch_search?: string[];
    quick_outline?: true;
    read_slices?: true;
    search_context?: true;
}
export interface FastOffer { capabilities: FastCapabilities; instructions: string[] }
type Bridge = { names: readonly string[]; fast?: FastCapabilities };
type ReadReceiptEntry = { digest: string; id: string; at?: number };
type ReadReceipt = { turn: number; files: Record<string, ReadReceiptEntry>; fresh?: Record<string, ReadReceiptEntry> };
type Projection<T> = { messages: readonly T[]; fastSavedBytes?: number; newSavedBytes?: number; optimizations?: number };
/** `find` returns the optional SPIG Ops service, or undefined. */
export declare function connectFastMode(find: () => unknown): () => void;
export declare function fastModeAvailable(): boolean;
export declare function fastModeEnabled(): boolean;
export declare function offerFastMode(request: { sessionId?: unknown; tools: readonly { name: string }[]; catalog: { text: string; names: readonly string[] }; delegated: boolean }): FastOffer | undefined;
export declare function expandFastCall(name: string, args: unknown, fast: FastCapabilities, allowed: ReadonlySet<string>, remaining?: number): { name: 'grep' | 'read'; arguments: string; prefix?: string }[] | undefined;
export declare function projectFastResults<T>(messages: readonly T[], bridge: Bridge | undefined, from?: number, repeated?: string | ReadonlyMap<string, string>): Projection<T>;
export declare function projectFastAcpDelta<T>(messages: readonly T[], bridge: Bridge | undefined, from: number, previous?: ReadReceipt): Projection<T> & { rereads?: number; receipt?: ReadReceipt };
export declare function receiptDelivered(prompt: string, receipt: ReadReceipt, messages: readonly unknown[]): boolean;
