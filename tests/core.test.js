// Run with: node --test tests/core.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../js/core.js');

const impact = core.impactMultiplier;
const opts = (extra) => ({ model: 'gemini-3.5-flash-lite', limit: 0, now: 'now', timeZone: 'UTC', tools: [], ...extra });

function chat(...turns) {
    const s = core.createSession(core.DEFAULT_MODEL);
    turns.forEach(([role, text, extra]) => core.addChild(s, core.createNode(role, text, s.currentLeafId, extra)));
    return s;
}

const v2Chat = () => ({
    id: '1770000000000', title: 'Hi', manualTitle: null, model: 'gemma-3-27b-it', tokens: 100, webSearch: false, timestamp: 1770000000000,
    currentLeafId: 'msg_4',
    nodes: {
        msg_1: { id: 'msg_1', role: 'user', parts: [{ text: 'You are Gizmo...' }], parentId: null, children: ['msg_2'] },
        msg_2: { id: 'msg_2', role: 'user', parts: [{ text: 'Hi' }, { text: '\n\n--- Document Content: a.pdf ---\nline\n---' }], fileName: 'a.pdf', parentId: 'msg_1', children: ['msg_3', 'msg_4'] },
        msg_3: { id: 'msg_3', role: 'model', parts: [{ text: 'One' }], parentId: 'msg_2', children: [], model: 'gemma-3-27b-it' },
        msg_4: { id: 'msg_4', role: 'model', parts: [{ text: 'Two' }], parentId: 'msg_2', children: [], sources: [{ uri: 'javascript:alert(1)', title: 'x' }, { uri: 'https://a.nl', title: 'A' }] }
    }
});

test('v2 chats keep their messages, versions, documents and estimate', () => {
    const s = core.normalizeSession(v2Chat(), impact);
    assert.equal(s.id, '1770000000000');
    const path = core.getPath(s).slice(1);
    assert.deepEqual(path.map(core.nodeText), ['Hi', 'Two']);
    assert.deepEqual(path[0].children, ['msg_3', 'msg_4']);
    assert.deepEqual(path[0].attachments, [{ name: 'a.pdf', mimeType: 'text/plain', kind: 'text', text: 'line' }]);
    assert.deepEqual(path[1].sources, [{ uri: 'https://a.nl', title: 'A' }]);
    assert.equal(s.weightedTokens, 100 * impact('gemma-3-27b-it'));
});

test('v1 flat history is converted', () => {
    const s = core.normalizeSession({ id: 'x', history: [
        { role: 'user', parts: [{ text: 'system' }] }, { role: 'user', parts: [{ text: 'q' }] }, { role: 'model', parts: [{ text: 'a' }] }] }, impact);
    assert.deepEqual(core.getPath(s).slice(1).map(core.nodeText), ['q', 'a']);
});

test('normalizing twice changes nothing', () => {
    const once = core.normalizeSession(v2Chat(), impact);
    const twice = core.normalizeSession(JSON.parse(JSON.stringify(once)), impact);
    assert.deepEqual(core.getPath(twice).slice(1).map(({ parentId, ...n }) => n), core.getPath(once).slice(1).map(({ parentId, ...n }) => n));
    assert.equal(twice.weightedTokens, once.weightedTokens);
});

test('damaged chats do not hang or crash', () => {
    assert.equal(core.normalizeSession(null, impact), null);
    assert.equal(core.normalizeSession({ nodes: 'x' }, impact), null);
    const loop = { id: 'l', currentLeafId: 'a', nodes: { a: { role: 'user', parts: [{ text: 'a' }], parentId: 'b', children: ['b'] }, b: { role: 'model', parts: [{ text: 'b' }], parentId: 'a', children: ['a'] } } };
    assert.equal(core.normalizeSession(loop, impact), null);
});

test('backups round-trip, and raw v2 storage is accepted', () => {
    const s = chat(['user', 'q'], ['model', 'a', { model: 'm' }]);
    assert.equal(core.parseBackup(JSON.stringify({ app: 'gizmo-ai', sessions: [s] }), impact)[0].id, s.id);
    assert.equal(core.parseBackup(JSON.stringify({ 1: v2Chat() }), impact).length, 1);
    assert.throws(() => core.parseBackup('nope', impact), SyntaxError);
});

test('requests start with the user, skip errors and merge neighbours', () => {
    const s = chat(['user', '1'], ['model', '2'], ['user', '3'], ['model', 'boom', { isError: true }], ['user', '4']);
    const body = core.buildRequest(core.getPath(s), opts());
    assert.deepEqual(body.contents, [
        { role: 'user', parts: [{ text: '1' }] }, { role: 'model', parts: [{ text: '2' }] }, { role: 'user', parts: [{ text: '3' }, { text: '4' }] }]);
    const limited = core.buildRequest(core.getPath(s), opts({ limit: 3 }));
    assert.deepEqual(limited.contents, [{ role: 'user', parts: [{ text: '3' }, { text: '4' }] }]);
});

test('PDFs go to Gemini as files and to Gemma as text', () => {
    const s = chat(['user', 'read', { attachments: [{ kind: 'pdf', name: 'a.pdf', mimeType: 'application/pdf', data: 'QUJD', text: 'words' }] }]);
    assert.equal(core.buildRequest(core.getPath(s), opts()).contents[0].parts[0].inlineData.data, 'QUJD');
    assert.match(core.buildRequest(core.getPath(s), opts({ model: 'gemma-4-31b-it' })).contents[0].parts[0].text, /words/);
});

test('oldest attachments are dropped first when a request is too big', () => {
    const big = { kind: 'image', name: 'i.png', mimeType: 'image/png', data: 'A'.repeat(core.MAX_ATTACHMENT_BYTES) };
    const s = chat(['user', 'a', { attachments: [big] }], ['model', 'b'], ['user', 'c', { attachments: [big] }]);
    const { contents } = core.buildRequest(core.getPath(s), opts());
    assert.match(contents[0].parts[0].text, /left out/);
    assert.ok(contents[2].parts[0].inlineData);
});

test('settings map to what each model family accepts', () => {
    const path = core.getPath(chat(['user', 'q']));
    const cfg = (model) => core.buildRequest(path, opts({ model, thinking: 'low', temperature: 0 }));
    assert.deepEqual(cfg('gemini-3.8-flash').generationConfig, { temperature: 0, thinkingConfig: { thinkingLevel: 'low' } });
    assert.deepEqual(cfg('gemini-2.5-flash').generationConfig.thinkingConfig, { thinkingBudget: 1024 });
    const thinking = (model, level) => (core.buildRequest(path, opts({ model, thinking: level })).generationConfig || {}).thinkingConfig;
    assert.deepEqual(thinking('gemini-3.5-flash-lite', 'fastest'), { thinkingLevel: 'minimal' });
    assert.deepEqual(thinking('gemini-helium', 'fastest'), { thinkingLevel: 'minimal' });
    assert.deepEqual(thinking('gemini-3.8-flash', 'fastest'), { thinkingLevel: 'low' });
    assert.deepEqual(thinking('gemini-4-neon', 'fastest'), { thinkingLevel: 'low' });
    assert.deepEqual(thinking('gemini-2.5-flash', 'fastest'), { thinkingBudget: 0 });
    assert.deepEqual(thinking('gemini-2.5-pro', 'fastest'), { thinkingBudget: 128 });
    assert.deepEqual(thinking('gemma-4-31b-it', 'fastest'), { thinkingLevel: 'minimal' });
    assert.deepEqual(thinking('gemma-4-31b-it', 'low'), { thinkingLevel: 'minimal' });
    assert.deepEqual(thinking('gemma-4-31b-it', 'medium'), { thinkingLevel: 'high' });
    assert.equal(thinking('gemma-3-27b-it', 'high'), undefined);
    assert.equal(thinking('gemini-3.8-flash', ''), undefined);
    assert.deepEqual(cfg('gemma-4-31b-it').generationConfig, { temperature: 0, thinkingConfig: { thinkingLevel: 'minimal' } });
    assert.equal(cfg('gemma-3-27b-it').systemInstruction, undefined);
    assert.equal(core.buildRequest(path, opts()).generationConfig, undefined);
});

test('proxies are only used when search is on and they are allowed', () => {
    const plan = (o) => core.webAttempts({ model: 'gemini-3.8-flash', urls: [], ...o });
    assert.deepEqual(plan({ enabled: false, proxy: true }), [{ tools: [] }]);
    assert.ok(!plan({ enabled: true, proxy: false, urls: ['https://a.nl'] }).some((a) => a.proxy));
    assert.ok(plan({ enabled: true, proxy: true }).at(-1).proxy);
});

test('model list keeps chat models and replaces retired ones', () => {
    const m = (name, methods = ['generateContent']) => ({ name: `models/${name}`, displayName: '', supportedGenerationMethods: methods });
    const list = core.chatModels([m('gemma-4-31b-it'), m('gemini-2.5-flash'), m('gemini-3.8-flash'), m('gemini-3.8-flash-001'), m('gemini-flash-latest'),
        m('gemini-3.1-flash-image'), m('gemini-2.5-flash-preview-tts'), m('gemini-embedding-001', ['embedContent'])]);
    assert.deepEqual(list.map((x) => x.id), ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemma-4-31b-it']);
    assert.equal(core.resolveModel('gemini-3.1-flash-lite-preview', list), 'gemini-3.8-flash');
    assert.equal(core.resolveModel('gemma-4-31b-it', list), 'gemma-4-31b-it');
});

test('stream parser handles split chunks, CRLF and a missing final newline', () => {
    const parse = core.createSseParser();
    const got = [...parse('data: {"a"'), ...parse(':1}\r\n\r\ndata: {"a":2}'), ...parse(null)];
    assert.deepEqual(got, [{ a: 1 }, { a: 2 }]);
});

test('replies join all parts and leave out thoughts', () => {
    const e = core.readEvent({ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: 'a' }, { text: 'b' }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: 'https://x.nl', title: 'x.nl' } }] } }] });
    assert.equal(e.text, 'ab');
    assert.equal(e.sources.length, 1);
});

test('links, units and search', () => {
    assert.deepEqual(core.extractUrls('See https://a.nl/x). and www.b.nl, node.js'), ['https://a.nl/x', 'https://www.b.nl']);
    assert.deepEqual([0, 0.05, 12.4, 1500].map((v) => core.formatUnit(v, 'Wh')), ['0 Wh', '0,05 Wh', '12 Wh', '1,5 kWh']);
    const s = chat(['user', 'About Tulips']);
    assert.ok(core.matchesSearch(s, 'tulip'));
    assert.ok(!core.matchesSearch(s, 'rose'));
});
