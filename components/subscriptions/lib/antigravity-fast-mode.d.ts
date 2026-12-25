export declare const BATCH_LIMIT = 6;
export interface FastCapabilities {
    batch_search?: string[];
    quick_outline?: true;
    read_slices?: true;
    search_context?: true;
}
export declare function fastCapabilities(tools: readonly { name: string; parameters?: unknown; inputSchema?: unknown; input_schema?: unknown }[], names: readonly string[]): FastCapabilities;
export declare function fastInstructions(fast: FastCapabilities): string[];
export declare function expandFastCall(name: string, args: unknown, fast: FastCapabilities, allowed: ReadonlySet<string>, remaining?: number): { name: 'grep' | 'read'; arguments: string; prefix?: string }[] | undefined;
type ReadReceipt = { digest: string; id: string };
export declare function projectFastAcpDelta<T>(messages: readonly T[], bridge: { names: readonly string[]; fast?: FastCapabilities } | undefined, from: number, previous?: ReadReceipt): { messages: readonly T[]; fastSavedBytes?: number; optimizations?: number; rereads?: number; receipt?: ReadReceipt };
export declare function projectFastResults<T>(messages: readonly T[], bridge: { names: readonly string[]; fast?: FastCapabilities } | undefined, from?: number): { messages: readonly T[]; fastSavedBytes?: number };
