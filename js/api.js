/* Everything that talks to the network. */
(function () {
    'use strict';
    const core = Gizmo.core;
    const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

    class ApiError extends Error {
        constructor(status, message) { super(message); this.status = status; }
        get badKey() { return this.status === 401 || /api key/i.test(this.message); }
    }

    async function request(url, key, options = {}) {
        let res;
        try {
            // The key goes in a header, so it stays out of URLs and logs.
            res = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key } });
        } catch (e) {
            if (e.name === 'AbortError') throw e;
            throw new ApiError(0, 'Could not reach Google. Check your internet connection.');
        }
        if (res.ok) return res;
        let message = `Google returned an error (${res.status}).`;
        try {
            const body = await res.json();
            const error = (Array.isArray(body) ? body[0] : body).error;
            if (error && error.message) message = error.message;
        } catch (e) { /* no JSON body */ }
        throw new ApiError(res.status, message);
    }

    async function listModels(key) {
        const all = [];
        let token = '';
        do {
            const res = await request(`${BASE}?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, key);
            const page = await res.json();
            all.push(...(page.models || []));
            token = page.nextPageToken || '';
        } while (token);
        return core.chatModels(all);
    }

    async function stream(model, body, key, signal, onEvent) {
        const res = await request(`${BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, key,
            { method: 'POST', body: JSON.stringify(body), signal });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parse = core.createSseParser();
        for (;;) {
            const { done, value } = await reader.read();
            parse(done ? null : decoder.decode(value, { stream: true })).forEach((e) => onEvent(core.readEvent(e)));
            if (done) return;
        }
    }

    /* ---------- Optional search outside Google, off unless the user turns it on in Settings ---------- */

    // Works without a key, but then only for a few searches in a row.
    async function tavily(path, body, key, signal) {
        const timeout = AbortSignal.timeout(15000);
        const either = new AbortController();
        const stop = () => either.abort();
        [signal, timeout].forEach((s) => s.addEventListener('abort', stop));
        try {
            const res = await fetch(`https://api.tavily.com/${path}`, {
                method: 'POST', body: JSON.stringify(body), signal: either.signal, referrerPolicy: 'no-referrer',
                headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : { 'X-Tavily-Access-Mode': 'keyless' }) }
            }).catch((e) => {
                if (signal.aborted) throw e;
                // Browsers hide Tavily's own message about its limit, so this cannot be more certain.
                throw new Error(key ? 'tavily.com could not be reached.' : 'tavily.com could not be reached, or its limit for use without a key was reached. A free Tavily key in Settings raises that limit.');
            });
            if (res.status === 401) throw new Error('tavily.com did not accept your Tavily key.');
            if (!res.ok) throw new Error(`tavily.com returned an error (${res.status}).`);
            return (await res.json()).results || [];
        } finally { signal.removeEventListener('abort', stop); }
    }

    // Finds pages for a message, or reads the links in it.
    async function searchOutside(text, urls, key, signal) {
        const results = urls.length
            ? (await tavily('extract', { urls: urls.slice(0, 3) }, key, signal)).map((r) => ({ url: r.url, title: r.title || '', content: String(r.raw_content || '').slice(0, 15000) }))
            : await tavily('search', { query: text.slice(0, 380), max_results: 6 }, key, signal);
        const found = results.filter((r) => /^https?:\/\//.test(r.url) && r.content);
        if (!found.length) throw new Error('The search returned nothing.');
        return {
            text: found.map((r) => `--- ${r.title || 'Page'} (${r.url}) ---\n${r.content}`).join('\n\n'),
            sources: found.map((r) => ({ uri: r.url, title: r.title || '' }))
        };
    }

    Object.assign(Gizmo, { api: { listModels, stream, searchOutside, ApiError } });
})();
