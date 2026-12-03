// No chat body is stored in browser storage. Only blocked requests are held in RAM.
const ROUTE = /^\/api\/chats\/(group\/)?(get|save)$/;

export function routeOf(request) {
    const match = new URL(request.url).pathname.match(ROUTE);
    return request.method === 'POST' && match ? { group: !!match[1], action: match[2] } : null;
}

export function identity(route, data) {
    if (!data || typeof data !== 'object') return null;
    if (route.group) {
        return typeof data.id === 'string' && data.id.length
            ? { key: JSON.stringify(['group', data.id]), label: data.id, body: { id: data.id }, group: true }
            : null;
    }
    if (typeof data.avatar_url !== 'string' || !data.avatar_url || typeof data.file_name !== 'string' || !data.file_name) return null;
    return {
        key: JSON.stringify(['character', data.avatar_url, data.file_name.replace(/\.jsonl$/i, '')]),
        label: data.file_name,
        body: { avatar_url: data.avatar_url, file_name: data.file_name, ch_name: data.ch_name },
        group: false,
    };
}

export function messageCount(data) {
    if (!Array.isArray(data)) throw new Error('채팅 응답이 배열이 아닙니다.');
    // Headerless legacy group files are supported. A message must have a mes field.
    return data.filter(row => row && typeof row === 'object' && Object.hasOwn(row, 'mes')).length;
}

export function dangerReason(before, after, largeDrop = true) {
    if (before >= 2 && after <= 1) return 'empty';
    if (largeDrop && before >= 6 && after < before && after <= Math.floor(before / 2)) return 'drop';
    return null;
}

export async function readBody(request) {
    const copy = request.clone();
    const encoding = (copy.headers.get('Content-Encoding') || '').toLowerCase().trim();
    if (!encoding || encoding === 'identity') return JSON.parse(await copy.text());
    if (encoding !== 'gzip' || typeof DecompressionStream === 'undefined') throw new Error('압축된 저장 요청을 검사할 수 없습니다.');
    return JSON.parse(await new Response(copy.body.pipeThrough(new DecompressionStream('gzip'))).text());
}

// String snapshots also work on ordinary HTTP LAN/Tailscale connections.
function snapshot(value) { return JSON.stringify(value); }

function denied(message) {
    // Deliberately not error:'integrity': that triggers the host's force-overwrite flow.
    return new Response(JSON.stringify({ error: 'st_chat_guard', message }), {
        status: 409, statusText: 'Chat Guard blocked unsafe save', headers: { 'Content-Type': 'application/json' },
    });
}

export class SaveGuard {
    constructor({ fetch, settings, onBlock = () => {}, onActivity = () => {}, onSaved = () => {} }) {
        this.fetchOriginal = fetch;
        this.settings = settings;
        this.onBlock = onBlock;
        this.onActivity = onActivity;
        this.onSaved = onSaved;
        this.baselines = new Map();
        this.failedLoads = new Set();
        this.blocked = new Map();
        this.queues = new Map();
    }

    remember(key, count, exact = false) {
        const old = this.baselines.get(key) || 0;
        this.baselines.delete(key);
        this.baselines.set(key, exact ? count : Math.max(old, count));
        if (this.baselines.size > 1000) this.baselines.delete(this.baselines.keys().next().value);
    }

    async intercept(request) {
        const route = routeOf(request);
        if (!route || !this.settings().enabled) return this.fetchOriginal(request);
        if (route.action === 'save' && !this.settings().saveProtection) return this.fetchOriginal(request);
        let data;
        try { data = await readBody(request); }
        catch (error) {
            if (route.action === 'get') return this.fetchOriginal(request);
            this.onBlock({ key: 'unreadable', label: '검사할 수 없는 저장 요청', reason: 'parse', message: error.message });
            return denied(error.message);
        }
        const id = identity(route, data);
        if (!id) {
            if (route.action === 'get') return this.fetchOriginal(request);
            this.onBlock({ key: 'unreadable', label: '대상을 확인할 수 없는 채팅', reason: 'parse', message: '저장할 채팅 파일을 식별하지 못했습니다.' });
            return denied('채팅 파일을 식별하지 못했습니다.');
        }
        if (route.action === 'get') return this.read(request, id);
        const previous = this.queues.get(id.key) || Promise.resolve();
        const task = previous.catch(() => {}).then(() => this.save(request, id, data));
        this.queues.set(id.key, task);
        try { return await task; }
        finally { if (this.queues.get(id.key) === task) this.queues.delete(id.key); }
    }

    async read(request, id) {
        this.onActivity(1);
        try {
            const response = await this.fetchOriginal(request);
            if (!response.ok) throw new Error(`채팅 읽기 실패 (${response.status})`);
            const data = await response.clone().json();
            const count = messageCount(data);
            this.remember(id.key, count);
            this.failedLoads.delete(id.key);
            // Only a successful full read clears a blocked UI; a collapsed file does not.
            const block = this.blocked.get(id.key);
            if (block && count >= (block.before || 0)) {
                this.blocked.delete(id.key);
                this.onSaved(id.key);
            }
            return response;
        } catch (error) {
            this.failedLoads.add(id.key);
            throw error;
        } finally { this.onActivity(-1); }
    }

    async readServer(request, id) {
        const headers = new Headers(request.headers);
        headers.delete('Content-Encoding');
        headers.delete('Content-Length');
        headers.set('Content-Type', 'application/json');
        const url = new URL(id.group ? '/api/chats/group/get' : '/api/chats/get', request.url);
        const response = await this.fetchOriginal(new Request(url, {
            method: 'POST', headers, body: JSON.stringify(id.body), credentials: request.credentials,
            cache: 'no-store', signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
        }));
        if (!response.ok) throw new Error(`원본을 확인하지 못했습니다 (${response.status}).`);
        const rows = await response.json();
        return { rows, count: messageCount(rows) };
    }

    async block(request, id, data, before, after, reason, server, message = '') {
        const entry = {
            ...id, before, after, reason, message,
            request: request.clone(), data,
            serverHash: server ? snapshot(server.rows) : null,
        };
        this.blocked.set(id.key, entry);
        this.onBlock(entry);
        return denied('채팅 보호가 저장을 차단했습니다. 확장 설정에서 확인해 주세요.');
    }

    async save(request, id, data, approval = null) {
        if (!this.settings().enabled || !this.settings().saveProtection) return this.fetchOriginal(request);
        let after;
        try { after = messageCount(data.chat); }
        catch (error) { return this.block(request, id, data, 0, 0, 'parse', null, error.message); }
        let server;
        try { server = await this.readServer(request, id); }
        catch (error) { return this.block(request, id, data, this.baselines.get(id.key) || 0, after, 'network', null, error.message); }
        const before = Math.max(server.count, this.baselines.get(id.key) || 0);
        const approved = approval && approval === this.blocked.get(id.key)
            && approval.serverHash && approval.serverHash === snapshot(server.rows)
            && snapshot(data) === snapshot(approval.data);
        if (approval && !approved) return this.block(request, id, data, before, after, 'changed', server, '확인하는 동안 서버 원본이 바뀌었습니다. 다시 검토해 주세요.');
        // A failed chat load may cause the host to create a greeting and immediately save it.
        if (!approved && this.failedLoads.has(id.key)) return this.block(request, id, data, before, after, 'load', server);
        const reason = dangerReason(before, after, this.settings().largeDrop);
        if (!approved && reason) return this.block(request, id, data, before, after, reason, server);
        const response = await this.fetchOriginal(request);
        if (response.ok) {
            this.remember(id.key, after, true);
            this.failedLoads.delete(id.key);
            this.blocked.delete(id.key);
            this.onSaved(id.key);
        }
        return response;
    }

    async approve(entry) {
        if (this.blocked.get(entry.key) !== entry || !entry.request || !entry.serverHash) return false;
        const previous = this.queues.get(entry.key) || Promise.resolve();
        const task = previous.catch(() => {}).then(() => this.save(entry.request.clone(), entry, entry.data, entry));
        this.queues.set(entry.key, task);
        try { return (await task).ok; }
        finally { if (this.queues.get(entry.key) === task) this.queues.delete(entry.key); }
    }
}
