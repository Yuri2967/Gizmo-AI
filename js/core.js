/* Pure logic with no DOM access. Runs in the browser and in Node (see tests/). */
(function (root) {
    'use strict';

    const VERSION = '3.1.1';
    const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

    // Only used until the live list has been fetched with the user's key.
    const FALLBACK_MODELS = [
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite' },
        { id: 'gemma-4-31b-it', name: 'Gemma 4 31B' },
        { id: 'gemma-4-26b-a4b-it', name: 'Gemma 4 26B A4B' }
    ];

    const DEFAULT_INSTRUCTIONS = 'You are Gizmo, a helpful, intelligent, and versatile AI assistant. You respond in Markdown format. Adapt your response length to the context. Use a comma as the decimal separator and use metric units. Always use standard LaTeX for math and chemical formulas (e.g., $H_2O$, $CO_2$, $$\\sqrt{x}$$). Do not output raw URLs or Markdown links unless the user asks for them: the app shows your sources separately. When you use web search, linked pages or documents, synthesize them into a comprehensive, up-to-date answer.';

    // Attachments are sent inline with every request, so the whole request has to stay under the API's limit.
    const MAX_ATTACHMENT_BYTES = 14 * 1024 * 1024;
    const MAX_INLINE_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 1024;

    const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    const str = (v) => (typeof v === 'string' ? v : '');

    let counter = 0;
    function newId(prefix) {
        counter += 1;
        return `${prefix}_${Date.now()}_${counter}${Math.random().toString(36).slice(2, 9)}`;
    }

    /* ---------- Conversation tree ---------- */

    function createNode(role, text, parentId, extra) {
        return { id: newId('msg'), role, parts: [{ text }], parentId, children: [], timestamp: new Date().toISOString(), ...extra };
    }

    function createSession(model) {
        const rootNode = createNode('root', '', null);
        return {
            id: newId('chat'), nodes: { [rootNode.id]: rootNode }, currentLeafId: rootNode.id,
            title: 'New Chat', manualTitle: null, model, webSearch: false,
            tokens: 0, weightedTokens: 0, timestamp: Date.now()
        };
    }

    function addChild(session, node) {
        session.nodes[node.id] = node;
        const parent = session.nodes[node.parentId];
        if (parent) parent.children.push(node.id);
        session.currentLeafId = node.id;
        return node;
    }

    // Root first. The root itself is never shown or sent.
    function getPath(session, leafId) {
        const path = [];
        const seen = new Set();
        let id = leafId === undefined ? session.currentLeafId : leafId;
        while (id && session.nodes[id] && !seen.has(id)) {
            seen.add(id);
            path.unshift(session.nodes[id]);
            id = session.nodes[id].parentId;
        }
        return path;
    }

    function latestLeaf(session, id) {
        const seen = new Set();
        while (!seen.has(id)) {
            seen.add(id);
            const kids = session.nodes[id].children.filter((c) => session.nodes[c]);
            if (!kids.length) break;
            id = kids[kids.length - 1];
        }
        return id;
    }

    const nodeText = (node) => str(node.parts[0] && node.parts[0].text);

    function sessionTitle(session) {
        if (session.manualTitle) return session.manualTitle;
        const first = getPath(session).slice(1).find((n) => n.role === 'user');
        if (!first) return 'New Chat';
        const text = nodeText(first).replace(/\s+/g, ' ').trim();
        if (text) return text.length > 80 ? text.slice(0, 80).trimEnd() + '…' : text;
        return (first.attachments && first.attachments[0] && first.attachments[0].name) || 'New Chat';
    }

    const isEmptySession = (session) => Object.keys(session.nodes).length <= 1;

    /* ---------- Loading v2 chats and imported files ---------- */

    function decodeBase64Text(data) {
        try {
            return new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
        } catch (e) { return ''; }
    }

    // v2 kept attachments as extra message parts.
    function attachmentsFromParts(parts, fileName) {
        const out = [];
        parts.slice(1).forEach((part) => {
            if (!isObject(part)) return;
            if (isObject(part.inlineData)) {
                const mimeType = str(part.inlineData.mimeType);
                const data = str(part.inlineData.data);
                const name = str(fileName) || 'file';
                if (mimeType.startsWith('image/')) out.push({ kind: 'image', name, mimeType, data });
                else if (mimeType === 'application/pdf') out.push({ kind: 'pdf', name, mimeType, data, text: '' });
                else out.push({ kind: 'text', name, mimeType: 'text/plain', text: decodeBase64Text(data) });
                return;
            }
            const doc = /^\s*--- Document Content: (.*?) ---\n([\s\S]*?)\n?---\s*$/.exec(str(part.text));
            if (doc) out.push({ kind: 'text', name: doc[1], mimeType: 'text/plain', text: doc[2] });
        });
        return out;
    }

    function cleanAttachment(a) {
        if (!isObject(a)) return null;
        const base = { name: str(a.name) || 'file', mimeType: str(a.mimeType) };
        if (a.excluded === true) base.excluded = true;
        const validData = /^[A-Za-z0-9+/]+={0,2}$/.test(str(a.data));
        if (a.kind === 'image' && validData && /^image\/[\w.+-]+$/.test(base.mimeType)) return { ...base, kind: 'image', data: a.data };
        if (a.kind === 'pdf' && validData) return { ...base, kind: 'pdf', mimeType: 'application/pdf', data: a.data, text: str(a.text) };
        if (a.kind === 'text') return { ...base, kind: 'text', text: str(a.text) };
        return null;
    }

    function cleanSources(sources) {
        if (!Array.isArray(sources)) return [];
        return sources
            .filter((s) => isObject(s) && /^https?:\/\//i.test(str(s.uri)))
            .map((s) => ({ uri: s.uri, title: str(s.title) }));
    }

    /* Rebuilds a stored chat from scratch, so damaged, v1, v2 and hand-edited data all end up valid.
       Returns null when nothing usable is left. */
    function normalizeSession(raw, impactOf) {
        if (!isObject(raw)) return null;
        const model = str(raw.model) || DEFAULT_MODEL;
        const session = createSession(model);
        const rootId = session.currentLeafId;
        if (/^[\w-]+$/.test(str(raw.id))) session.id = raw.id;
        session.manualTitle = str(raw.manualTitle) || null;
        session.webSearch = raw.webSearch === true;
        session.tokens = Number.isFinite(raw.tokens) ? raw.tokens : 0;
        session.weightedTokens = Number.isFinite(raw.weightedTokens) ? raw.weightedTokens : session.tokens * impactOf(model);
        if (Number.isFinite(raw.timestamp)) session.timestamp = raw.timestamp;

        let rawNodes = isObject(raw.nodes) ? raw.nodes : {};
        let leaf = str(raw.currentLeafId);
        if (Array.isArray(raw.history)) { // v1: a flat list
            rawNodes = {};
            let previous = null;
            raw.history.forEach((m, i) => {
                const id = `h${i}`;
                rawNodes[id] = { ...m, id, parentId: previous };
                previous = id;
            });
            leaf = previous;
        }

        const ids = Object.keys(rawNodes).filter((id) => /^[\w-]+$/.test(id) && id !== '__proto__' && isObject(rawNodes[id]));
        const known = new Set(ids);
        const isRoot = (id) => !known.has(rawNodes[id].parentId);
        const idMap = new Map();
        ids.forEach((id) => {
            const n = rawNodes[id];
            if (isRoot(id)) { idMap.set(id, rootId); return; }
            const role = n.role === 'model' ? 'model' : 'user';
            const parts = Array.isArray(n.parts) ? n.parts : [];
            let text = str(isObject(parts[0]) && parts[0].text);
            const node = createNode(role, text, null);
            node.id = id;
            if (n.timestamp) node.timestamp = str(n.timestamp) || node.timestamp;
            if (role === 'user') {
                const list = Array.isArray(n.attachments)
                    ? n.attachments
                    : attachmentsFromParts(parts, n.fileName);
                const attachments = list.map(cleanAttachment).filter(Boolean);
                if (attachments.length) node.attachments = attachments;
            } else {
                node.model = str(n.model) || model;
                node.sources = cleanSources(n.sources);
                if (n.isError === true) node.isError = true;
                if (str(n.notice)) node.notice = n.notice;
                if (str(n.searchEntry)) node.searchEntry = n.searchEntry;
            }
            session.nodes[id] = node;
            idMap.set(id, id);
        });
        ids.forEach((id) => {
            if (isRoot(id)) return;
            const parentId = idMap.get(rawNodes[id].parentId);
            session.nodes[id].parentId = parentId;
        });
        // Keep the original sibling order, then attach anything the children lists missed.
        const attach = (parentId, childId) => {
            const child = session.nodes[childId];
            const siblings = session.nodes[parentId].children;
            if (child && childId !== rootId && child.parentId === parentId && !siblings.includes(childId)) siblings.push(childId);
        };
        ids.forEach((id) => {
            const kids = Array.isArray(rawNodes[id].children) ? rawNodes[id].children : [];
            kids.forEach((kid) => { if (known.has(kid)) attach(idMap.get(id), kid); });
        });
        ids.forEach((id) => { if (!isRoot(id)) attach(session.nodes[id].parentId, id); });

        // Drop nodes that cannot be reached from the root (parent loops in damaged files).
        const reachable = new Set();
        const queue = [rootId];
        while (queue.length) {
            const id = queue.pop();
            if (reachable.has(id)) continue;
            reachable.add(id);
            queue.push(...session.nodes[id].children);
        }
        Object.keys(session.nodes).forEach((id) => { if (!reachable.has(id)) delete session.nodes[id]; });

        const mappedLeaf = idMap.get(leaf);
        session.currentLeafId = mappedLeaf && session.nodes[mappedLeaf] ? mappedLeaf : latestLeaf(session, rootId);
        session.title = sessionTitle(session);
        return isEmptySession(session) ? null : session;
    }

    // Accepts a v3 backup or the raw `gizmo_sessions` object from v2.
    function parseBackup(text, impactOf) {
        const data = JSON.parse(text);
        if (!isObject(data)) return [];
        const list = Array.isArray(data.sessions) ? data.sessions : Object.values(data);
        return list
            .filter((s) => isObject(s) && (isObject(s.nodes) || Array.isArray(s.history)))
            .map((s) => normalizeSession(s, impactOf)).filter(Boolean);
    }

    /* ---------- Models ---------- */

    function parseModel(id) {
        const gemini = /^gemini-(\d+(?:\.\d+)?)/.exec(id);
        const gemma = /^gemma-(\d+)/.exec(id);
        return {
            family: id.startsWith('gemma') ? 'gemma' : 'gemini',
            // Gemini names without a number, such as gemini-helium, are newer than the numbered ones.
            version: gemini ? parseFloat(gemini[1]) : gemma ? parseInt(gemma[1], 10) : id.startsWith('gemini') ? Infinity : 0,
            preview: /preview|exp/.test(id)
        };
    }

    function prettyName(id) {
        const known = FALLBACK_MODELS.find((m) => m.id === id);
        if (known) return known.name;
        return id.replace(/-it$/, '').split('-')
            .map((w) => (/^\d+b$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
    }

    const NOT_CHAT = /image|tts|audio|live|embedding|robotics|computer-use|veo|imagen|lyria|aqa|banana|deep-research|transcribe|translate|customtools|omni/i;

    // Turns the models.list response into the entries worth showing in a chat menu.
    function chatModels(apiModels) {
        const all = apiModels
            .filter((m) => isObject(m) && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
            .map((m) => ({ id: str(m.name).replace(/^models\//, ''), name: str(m.displayName) }))
            .filter((m) => /^(gemini|gemma)-/.test(m.id) && !NOT_CHAT.test(m.id));
        const ids = new Set(all.map((m) => m.id));
        return all
            .filter((m) => !/-latest$/.test(m.id) && !(/-\d{3}$/.test(m.id) && ids.has(m.id.replace(/-\d{3}$/, ''))))
            .map((m) => ({ id: m.id, name: m.name || prettyName(m.id) }))
            .sort((a, b) => {
                const x = parseModel(a.id), y = parseModel(b.id);
                if (x.family !== y.family) return x.family === 'gemini' ? -1 : 1;
                return y.version - x.version || a.name.localeCompare(b.name);
            });
    }

    // The model to use when the wanted one is no longer offered.
    function resolveModel(wanted, models) {
        if (models.some((m) => m.id === wanted)) return wanted;
        if (models.some((m) => m.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
        const stable = models.filter((m) => !parseModel(m.id).preview);
        const pick = stable.find((m) => /flash-lite/.test(m.id)) || stable.find((m) => /flash/.test(m.id)) || models[0];
        return pick ? pick.id : DEFAULT_MODEL;
    }

    // Rough size factor for the energy estimate. Google does not publish per-model figures for most models.
    function impactMultiplier(id) {
        const gemma = /^gemma-.*?(\d+)b/.exec(id);
        if (gemma) return Math.max(0.08, parseInt(gemma[1], 10) * 0.08);
        if (/flash-lite/.test(id)) return 0.5;
        if (/flash/.test(id)) return 1;
        return 3;
    }

    /* ---------- Requests ---------- */

    function textFromAttachment(a) {
        return `--- Document: ${a.name} ---\n${a.text}\n--- End of document ---`;
    }

    // `path` is root to last user message. `limit` 0 means everything.
    function buildContents(path, { limit, model, context }) {
        let msgs = path.slice(1).filter((n) => !n.isError && (nodeText(n).trim() || (n.attachments && n.attachments.length)));
        if (limit > 0) msgs = msgs.slice(-limit);
        while (msgs.length && msgs[0].role !== 'user') msgs.shift();

        const readsPdf = parseModel(model).family === 'gemini';
        let budget = MAX_INLINE_CHARS;
        const contents = [];
        // Newest first, so older files are the ones dropped when the request would get too big.
        for (let i = msgs.length - 1; i >= 0; i--) {
            const n = msgs[i];
            const parts = [];
            (n.attachments || []).forEach((a) => {
                const inline = a.kind === 'image' || (a.kind === 'pdf' && (readsPdf || !a.text));
                const size = inline ? a.data.length : a.text.length;
                if (a.excluded || size > budget) {
                    parts.push({ text: `[The file "${a.name}" was left out of this request.]` });
                    return;
                }
                budget -= size;
                parts.push(inline ? { inlineData: { mimeType: a.mimeType, data: a.data } } : { text: textFromAttachment(a) });
            });
            const text = nodeText(n);
            if (text.trim()) parts.push({ text });
            if (i === msgs.length - 1 && context) parts.push({ text: context });
            if (contents.length && contents[0].role === n.role) contents[0].parts.unshift(...parts);
            else contents.unshift({ role: n.role, parts });
        }
        return contents;
    }

    const THINKING_BUDGETS = { fastest: 0, low: 1024, medium: 8192, high: 24576 };
    const HAS_MINIMAL = /^gemini-(helium|3-flash|3\.5-flash|3\.6-flash|3\.1-flash-lite)/;

    // Each generation takes the thinking setting in its own way. Null leaves it to the model.
    function thinkingConfig(model, thinking) {
        if (!Object.hasOwn(THINKING_BUDGETS, thinking)) return null;
        const { family, version } = parseModel(model);
        const fastest = thinking === 'fastest';
        if (family === 'gemma') { // Gemma 4 can only turn thinking on or off
            if (version < 4) return null;
            return { thinkingLevel: fastest || thinking === 'low' ? 'minimal' : 'high' };
        }
        if (version >= 3) return { thinkingLevel: !fastest ? thinking : HAS_MINIMAL.test(model) ? 'minimal' : 'low' };
        if (version < 2.5) return null;
        // 2.5 Pro cannot turn thinking off; 128 is its minimum.
        return { thinkingBudget: fastest && /pro/.test(model) ? 128 : THINKING_BUDGETS[thinking] };
    }

    function buildRequest(path, opts) {
        const { family, version } = parseModel(opts.model);
        const contents = buildContents(path, opts);
        const system = `${opts.instructions || DEFAULT_INSTRUCTIONS}\n\n[System context: the current date and time is ${opts.now}. The user's timezone is ${opts.timeZone}.]`;
        const body = { contents };
        // Gemma 3 and older reject system instructions.
        if (family === 'gemma' && version < 4) {
            if (contents[0]) contents[0].parts.unshift({ text: system });
        } else {
            body.systemInstruction = { parts: [{ text: system }] };
        }
        const config = {};
        if (typeof opts.temperature === 'number') config.temperature = opts.temperature;
        const thinking = thinkingConfig(opts.model, opts.thinking);
        if (thinking) config.thinkingConfig = thinking;
        if (Object.keys(config).length) body.generationConfig = config;
        if (opts.tools && opts.tools.length) body.tools = opts.tools.map((t) => ({ [t]: {} }));
        return body;
    }

    function extractUrls(text) {
        const found = text.match(/(?:https?:\/\/|www\.)[^\s<>"']+/gi) || [];
        const clean = found.map((u) => {
            const trimmed = u.replace(/[.,;:!?)\]}*]+$/, '');
            return /^https?:/i.test(trimmed) ? trimmed : 'https://' + trimmed;
        });
        return [...new Set(clean)];
    }

    /* Ways to answer a message with web access, best first. Later ones are only tried
       when Google refuses the tools, for example because the key has no search quota. */
    function webAttempts({ enabled, model, urls, proxy }) {
        if (!enabled) return [{ tools: [] }];
        const attempts = [];
        if (parseModel(model).family === 'gemini') {
            attempts.push({ tools: ['google_search', 'url_context'] });
            if (urls.length && !proxy) attempts.push({ tools: ['url_context'] });
        } else {
            attempts.push({ tools: ['google_search'] });
        }
        if (proxy) attempts.push({ tools: [], proxy: true });
        return attempts;
    }

    /* ---------- Responses ---------- */

    // Feed it text as it arrives, get back the complete JSON events. Call with null at the end.
    function createSseParser() {
        let buffer = '';
        return (chunk) => {
            buffer += chunk === null ? '\n' : chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop();
            const events = [];
            lines.forEach((line) => {
                if (!line.startsWith('data:')) return;
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') return;
                try { events.push(JSON.parse(data)); } catch (e) { /* not a JSON event */ }
            });
            return events;
        };
    }

    function readEvent(event) {
        const candidate = (event.candidates && event.candidates[0]) || {};
        const parts = (candidate.content && candidate.content.parts) || [];
        const grounding = candidate.groundingMetadata || {};
        const urlMeta = (candidate.urlContextMetadata && candidate.urlContextMetadata.urlMetadata) || [];
        const sources = [
            ...(grounding.groundingChunks || []).map((c) => c.web).filter(Boolean),
            ...urlMeta.filter((u) => /SUCCESS/.test(str(u.urlRetrievalStatus))).map((u) => ({ uri: u.retrievedUrl, title: '' }))
        ];
        return {
            text: parts.filter((p) => !p.thought).map((p) => str(p.text)).join(''),
            finishReason: candidate.finishReason || '',
            blockReason: (event.promptFeedback && event.promptFeedback.blockReason) || '',
            sources: cleanSources(sources),
            searchEntry: str(grounding.searchEntryPoint && grounding.searchEntryPoint.renderedContent),
            usage: event.usageMetadata || null,
            error: event.error ? str(event.error.message) || 'The API reported an error.' : ''
        };
    }

    const usageTotal = (u) => u.totalTokenCount || (u.promptTokenCount || 0) + (u.candidatesTokenCount || 0);

    /* ---------- Export and formatting ---------- */

    function sessionToMarkdown(session, modelName) {
        const out = [`# ${session.title}`];
        getPath(session).slice(1).forEach((n) => {
            out.push(`## ${n.role === 'user' ? 'You' : modelName(n.model)}`);
            (n.attachments || []).forEach((a) => out.push(`*Attachment: ${a.name}*`));
            const text = nodeText(n);
            if (text) out.push(n.isError ? `> Error: ${text}` : text);
            if (n.sources && n.sources.length) {
                out.push('**Sources**\n\n' + n.sources.map((s) => `- [${(s.title || s.uri).replace(/[[\]]/g, '')}](<${s.uri}>)`).join('\n'));
            }
        });
        return out.join('\n\n') + '\n';
    }

    function matchesSearch(session, query) {
        const q = query.trim().toLowerCase();
        if (!q) return true;
        if (session.title.toLowerCase().includes(q)) return true;
        return Object.values(session.nodes).some((n) => n.role !== 'root' && nodeText(n).toLowerCase().includes(q));
    }

    function dateGroup(timestamp, now) {
        const startOfDay = (t) => new Date(t).setHours(0, 0, 0, 0);
        const days = Math.round((startOfDay(now) - startOfDay(timestamp)) / 86400000);
        if (days <= 0) return 'Today';
        if (days === 1) return 'Yesterday';
        if (days <= 7) return 'Previous 7 days';
        if (days <= 30) return 'Previous 30 days';
        return 'Older';
    }

    function formatUnit(value, unit) {
        const comma = (s) => s.replace('.', ',');
        if (value >= 1000) return `${comma((value / 1000).toFixed(1)).replace(/,0$/, '')} ${unit === 'ml' ? 'L' : 'kWh'}`;
        if (value === 0) return `0 ${unit}`;
        if (value >= 1) return `${Math.round(value)} ${unit}`;
        return `${comma(value.toFixed(Math.max(1, Math.ceil(-Math.log10(value)))))} ${unit}`;
    }

    const api = {
        VERSION, DEFAULT_MODEL, FALLBACK_MODELS, DEFAULT_INSTRUCTIONS, MAX_ATTACHMENT_BYTES,
        createNode, createSession, addChild, getPath, latestLeaf, nodeText, sessionTitle, isEmptySession,
        normalizeSession, parseBackup, parseModel, prettyName, chatModels, resolveModel, impactMultiplier,
        buildContents, buildRequest, extractUrls, webAttempts, createSseParser, readEvent, usageTotal,
        sessionToMarkdown, matchesSearch, dateGroup, formatUnit
    };
    root.Gizmo = Object.assign(root.Gizmo || {}, { core: api });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
