export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Scope {
  account_id: string;
  instance_id: string;
  generation: number;
  space_id?: string;
  data_dir?: string;
}
export interface Timeouts { health: number; recall: number; write: number }
export interface Health {
  status: 'ready' | 'starting' | 'degraded';
  instance_id: string;
  capabilities: string[];
  account_id?: string;
  generation?: number;
  [key: string]: Json | undefined;
}
export interface Options {
  url?: string;
  port?: number | string;
  mainDataDir?: string;
  token?: string;
  remote?: boolean;
  expectedScope?: Scope;
  env?: Record<string, string | undefined>;
  /** Milliseconds in both clients. Defaults: 3000 / 18000 / 60000. */
  timeouts?: Partial<Timeouts>;
}
export interface OwnerLease {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scopes: ['query-log:read'];
}
export const TIMEOUTS: Readonly<Timeouts>;
export function containsSecret(value: unknown): boolean;
export class RuntimeError extends Error {
  constructor(code: string, message: string, status?: number | null);
  code: string;
  status: number | null;
}
export class RuntimeClient {
  constructor(options?: Options);
  readonly url: string | null;
  readonly healthInfo: Health | null;
  readonly mainDataDir: string;
  readonly remote: boolean;
  connect(): Promise<this>;
  health(): Promise<Health>;
  request(method: string, path: string, body?: Json): Promise<Json>;
  ownerHandshake(): Promise<OwnerLease>;
  recall(payload: Json): Promise<Json>;
  candidates(payload: Json): Promise<Json>;
  write(payload: Json): Promise<Json>;
  resolve(prefix: string): Promise<Json>;
  receipt(operationId: string): Promise<Json>;
  queryLog(): Promise<Json>;
}
