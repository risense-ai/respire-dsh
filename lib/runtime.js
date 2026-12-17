import { RuntimeClient, RuntimeError } from '../vendor/respire-runtime-client.mjs';
import { record, RECORD_ID } from './memory.js';
export const OPERATIONS = ['status', 'recall', 'show', 'remember', 'update', 'retitle', 'merge', 'chain',
    'diary', 'diary-search', 'diary-fragment', 'query-log-mark',
    'prompt', 'agent-config', 'taxonomy', 'tree', 'candidates', 'receipt'];
export const WRITE_OPERATIONS = new Set(['remember', 'update', 'retitle', 'merge']);
export function isWriteOperation(operation, payload) {
    if (typeof operation !== 'string')
        return false;
    if (WRITE_OPERATIONS.has(operation))
        return true;
    const args = record(payload);
    return operation === 'diary' && Boolean(args && 'content' in args);
}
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
        const queryString = (entries) => {
            const params = new URLSearchParams();
            for (const [key, value] of entries) {
                if (value !== undefined && value !== null && value !== '')
                    params.set(key, String(value));
            }
            const qs = params.toString();
            return qs ? `?${qs}` : '';
        };
        let result;
        if (operation === 'show') {
            result = await show(identifier());
        }
        else if (operation === 'chain') {
            const prefix = identifier();
            const resolved = RECORD_ID.test(prefix) ? prefix : record(await this.client.resolve(prefix))?.id;
            if (typeof resolved !== 'string' || !RECORD_ID.test(resolved)) {
                throw new RuntimeError('invalid_response', 'Runtime did not resolve a memory ID');
            }
            const qs = queryString([['depth', body.depth], ['space_id', body.space_id]]);
            result = await this.client.request('GET', `/v1/memories/${encodeURIComponent(resolved)}/chain${qs}`);
        }
        else if (operation === 'diary') {
            if ('content' in body) {
                result = await this.client.request('POST', '/v1/diary', body);
            }
            else {
                const qs = queryString([['date', body.date], ['space_id', body.space_id]]);
                result = await this.client.request('GET', `/v1/diary${qs}`);
            }
        }
        else if (operation === 'diary-search') {
            if (typeof body.query !== 'string' || !body.query.trim()) {
                throw new RuntimeError('invalid_arguments', 'Supply a non-empty query for diary-search');
            }
            const qs = queryString([['query', body.query], ['limit', body.limit], ['max_chars', body.max_chars], ['mode', body.mode], ['space_id', body.space_id]]);
            result = await this.client.request('GET', `/v1/diary/search${qs}`);
        }
        else if (operation === 'diary-fragment') {
            if (typeof body.source_id !== 'string' || !body.source_id.trim() || typeof body.fragment_id !== 'string' || !body.fragment_id.trim()) {
                throw new RuntimeError('invalid_arguments', 'Supply source_id and fragment_id for diary-fragment');
            }
            const qs = queryString([['source_id', body.source_id], ['fragment_id', body.fragment_id], ['neighbors', body.neighbors], ['max_chars', body.max_chars], ['space_id', body.space_id]]);
            result = await this.client.request('GET', `/v1/diary/fragment${qs}`);
        }
        else if (operation === 'query-log-mark') {
            if (typeof body.request_id !== 'string' || !RECORD_ID.test(body.request_id)) {
                throw new RuntimeError('invalid_arguments', 'Supply a valid UUID request_id for query-log-mark');
            }
            if (!Array.isArray(body.ids) || body.ids.length === 0 || !body.ids.every(entry => typeof entry === 'string' && RECORD_ID.test(entry))) {
                throw new RuntimeError('invalid_id', 'Supply full memory UUIDs in ids for query-log-mark');
            }
            if (typeof body.good !== 'boolean') {
                throw new RuntimeError('invalid_arguments', 'Supply a boolean good flag for query-log-mark');
            }
            const source = body.source === undefined ? 'model' : body.source;
            if (typeof source !== 'string' || !['human', 'model', 'task_outcome'].includes(source)) {
                throw new RuntimeError('invalid_arguments', 'Supply source as human, model, or task_outcome');
            }
            result = await this.client.request('POST', '/v1/query-log/mark', { ...body, source });
        }
        else if (operation === 'merge') {
            if (!Array.isArray(body.ids) || body.ids.length < 2 || !body.ids.every(entry => typeof entry === 'string' && RECORD_ID.test(entry))) {
                throw new RuntimeError('invalid_id', 'Supply at least two full memory IDs for merge');
            }
            if (typeof body.content !== 'string' || !body.content.trim()) {
                throw new RuntimeError('invalid_arguments', 'Supply merged content for merge');
            }
            if (body.parent_id !== undefined || body.importance === 'important') {
                if (typeof body.parent_id !== 'string' || !RECORD_ID.test(body.parent_id) || body.ids.includes(body.parent_id)) {
                    throw new RuntimeError('parent_required', 'Read and choose a real parent before writing an important record or changing placement');
                }
                await show(body.parent_id);
            }
            signal.throwIfAborted();
            result = await this.client.request('POST', '/v1/memories/merge', body);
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
