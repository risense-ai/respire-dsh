import { RuntimeClient } from '../vendor/respire-runtime-client.mjs';
import type { Json, Options } from '../vendor/respire-runtime-client.mjs';
export declare const OPERATIONS: readonly ["status", "recall", "show", "remember", "update", "retitle", "merge", "chain", "diary", "diary-search", "diary-fragment", "query-log-mark", "prompt", "agent-config", "taxonomy", "tree", "candidates", "receipt"];
export declare const WRITE_OPERATIONS: Set<string>;
export declare function isWriteOperation(operation: unknown, payload: unknown): boolean;
export declare class MemoryRuntime {
    readonly client: RuntimeClient;
    constructor(options: Options);
    call(operation: string, payload: Json, signal: AbortSignal): Promise<Json>;
}
