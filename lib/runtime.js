import { RuntimeClient, RuntimeError } from '../vendor/respire-runtime-client.mjs';
import { record, RECORD_ID } from './memory.js';
export const OPERATIONS = ['status', 'recall', 'show', 'remember', 'update', 'retitle',
    'prompt', 'agent-config', 'taxonomy', 'tree', 'candidates', 'receipt'];
export const WRITE_OPERATIONS = new Set(['remember', 'update', 'retitle']);
export class MemoryRuntime {
    client;
    constructor(options) {
        this.client = new RuntimeClient(options);
    }
    async call(operation, payload, signal) {
        signal.throwIfAborted();
        const args = record(payload);
        if (!args || !OPERATIONS.includes(operation)) {
            throw new RuntimeError('invalid_arguments', 'Use a supported operation and a JSON object payload');
        }
        // Snapshot before any await so parent checks and submission use the same input.
        const { id, ...body } = JSON.parse(JSON.stringify(args));
        const identifier = () => {
            if (typeof id !== 'string' || !/^[\da-f-]{8,64}$/i.test(id)) {
                throw new RuntimeError('invalid_id', 'Supply a literal memory ID');
            }
            return id;
        };
        const show = async (prefix) => {
            signal.throwIfAborted();
            const resolved = RECORD_ID.test(prefix) ? prefix : record(await this.client.resolve(prefix))?.id;
            if (typeof resolved !== 'string' || !RECORD_ID.test(resolved)) {
                throw new RuntimeError('invalid_response', 'Runtime did not resolve a memory ID');
            }
            const entry = record(await this.client.request('GET', `/v1/memories/${encodeURIComponent(resolved)}`));
            signal.throwIfAborted();
            if (entry?.id !== resolved || typeof entry.content !== 'string') {
                throw new RuntimeError('invalid_response', 'Runtime returned an invalid memory');
            }
            return entry;
        };
        let result;
        if (operation === 'show') {
            result = await show(identifier());
        }
        else if (WRITE_OPERATIONS.has(operation)) {
            let target;
            if (operation !== 'remember')
                target = await show(identifier());
            const parent = 'parent_id' in body ? body.parent_id : target?.parent_id;
            if (body.parent_id !== undefined || body.importance === 'important' || target?.importance === 'important') {
                if (typeof parent !== 'string' || !RECORD_ID.test(parent) || parent === target?.id) {
                    throw new RuntimeError('parent_required', 'Read and choose a real parent before writing an important record or changing placement');
                }
                await show(parent);
            }
            signal.throwIfAborted();
            result = operation === 'remember' ? await this.client.write(body)
                : await this.client.request(operation === 'retitle' ? 'POST' : 'PATCH', `/v1/memories/${encodeURIComponent(target.id)}${operation === 'retitle' ? '/retitle' : ''}`, body);
        }
        else if (operation === 'recall') {
            result = await this.client.recall(body);
        }
        else if (operation === 'candidates') {
            result = await this.client.candidates(body);
        }
        else if (operation === 'receipt') {
            if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || /[/\\\u0000-\u001f\u007f-\u009f]/.test(id)) {
                throw new RuntimeError('invalid_id', 'Supply a nonempty operation ID without path separators or control characters');
            }
            result = await this.client.receipt(id);
        }
        else {
            const path = operation === 'status' ? '/v1/status/light' : `/v1/${operation}`;
            result = await this.client.request('GET', path);
        }
        // The vendored client has request deadlines but no caller-signal API. Drain an
        // in-flight request before surfacing cancellation; never replay a cancelled write.
        signal.throwIfAborted();
        return result;
    }
}
