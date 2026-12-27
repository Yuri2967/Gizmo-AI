// Run with: node --test tests/core.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../js/core.js');

const opts = (extra) => ({ model: 'gemini-3.5-flash-lite', limit: 0, local: 'Date: today', tools: [], ...extra });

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
    const s = core.normalizeSession(v2Chat());
    assert.equal(s.id, '1770000000000');
    const path = core.getPath(s).slice(1);
    assert.deepEqual(path.map(core.nodeText), ['Hi', 'Two']);
    assert.deepEqual(path[0].children, ['msg_3', 'msg_4']);
    assert.deepEqual(path[0].attachments, [{ name: 'a.pdf', mimeType: 'text/plain', kind: 'text', text: 'line' }]);
    assert.deepEqual(path[1].sources, [{ uri: 'https://a.nl', title: 'A' }]);
    assert.ok(s.energy > 0);
});

test('v1 flat history is converted', () => {
    const s = core.normalizeSession({ id: 'x', history: [
        { role: 'user', parts: [{ text: 'system' }] }, { role: 'user', parts: [{ text: 'q' }] }, { role: 'model', parts: [{ text: 'a' }] }] });
    assert.deepEqual(core.getPath(s).slice(1).map(core.nodeText), ['q', 'a']);
});

test('normalizing twice changes nothing', () => {
    const once = core.normalizeSession(v2Chat());
    const twice = core.normalizeSession(JSON.parse(JSON.stringify(once)));
    assert.deepEqual(core.getPath(twice).slice(1).map(({ parentId, ...n }) => n), core.getPath(once).slice(1).map(({ parentId, ...n }) => n));
    assert.equal(twice.energy, once.energy);
});

test('damaged chats do not hang or crash', () => {
    assert.equal(core.normalizeSession(null), null);
    assert.equal(core.normalizeSession({ nodes: 'x' }), null);
    const loop = { id: 'l', currentLeafId: 'a', nodes: { a: { role: 'user', parts: [{ text: 'a' }], parentId: 'b', children: ['b'] }, b: { role: 'model', parts: [{ text: 'b' }], parentId: 'a', children: ['a'] } } };
    assert.equal(core.normalizeSession(loop), null);
});

test('backups round-trip, and raw v2 storage is accepted', () => {
    const s = chat(['user', 'q'], ['model', 'a', { model: 'm' }]);
    assert.equal(core.parseBackup(JSON.stringify({ app: 'gizmo-ai', sessions: [s] }))[0].id, s.id);
    assert.equal(core.parseBackup(JSON.stringify({ 1: v2Chat() })).length, 1);
    assert.throws(() => core.parseBackup('nope'), SyntaxError);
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
    assert.deepEqual(cfg('gemini-3.8-flash').generationConfig, { thinkingConfig: { thinkingLevel: 'low' } });
    assert.equal(cfg('gemini-2.5-flash').generationConfig.temperature, 0);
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

test('each model only offers thinking levels it accepts', () => {
    const labels = (model) => core.thinkingLevels(model).map((l) => l.label);
    assert.deepEqual(labels('gemini-3.8-flash'), ['Low', 'Medium', 'High']);
    assert.deepEqual(labels('gemini-3.5-flash-lite'), ['Minimal', 'Low', 'Medium', 'High']);
    assert.deepEqual(labels('gemini-helium'), ['Minimal', 'Low', 'Medium', 'High', 'Extra high']);
    assert.deepEqual(labels('gemini-2.5-flash'), ['None', 'Low', 'Medium', 'High']);
    assert.deepEqual(labels('gemma-4-31b-it'), ['None', 'On']);
    assert.deepEqual(labels('gemma-3-27b-it'), []);
    assert.equal(core.thinkingFor('gemini-3.8-flash', 'xhigh').value, 'high');
    assert.equal(core.thinkingFor('gemini-3.8-flash', ''), null);
});

test('thought summaries are asked for only where they exist', () => {
    const path = core.getPath(chat(['user', 'q']));
    const config = (model, thinking) => (core.buildRequest(path, opts({ model, thinking, thoughts: true })).generationConfig || {}).thinkingConfig;
    assert.deepEqual(config('gemini-3.8-flash', ''), { includeThoughts: true });
    assert.deepEqual(config('gemini-2.5-flash', 'fastest'), { thinkingBudget: 0 });
    assert.equal(config('gemma-4-31b-it', ''), undefined);
});

test('tools follow the chat and the model, with search fallbacks in order', () => {
    const plan = (chatTools, o) => core.toolAttempts({ chat: chatTools, model: 'gemini-3.8-flash', urls: [], helpers: [], outside: true, ...o });
    assert.deepEqual(plan({}), [{ tools: [] }]);
    assert.deepEqual(plan({ googleMaps: true, runCode: true }), [{ tools: ['google_maps', 'code_execution'] }]);
    assert.deepEqual(plan({ googleMaps: true, runCode: true }, { model: 'gemma-4-31b-it' }), [{ tools: [] }]);
    assert.ok(!plan({ webSearch: true }, { outside: false, urls: ['https://a.nl'] }).some((a) => a.outside));
    const all = plan({ webSearch: true, runCode: true }, { helpers: ['gemini-2.5-flash'], urls: ['https://a.nl'] });
    assert.deepEqual(all, [
        { search: true, tools: ['google_search', 'url_context', 'code_execution'] }, { helper: 'gemini-2.5-flash', tools: ['code_execution'] },
        { outside: true, tools: ['code_execution'] }, { linksOnly: true, tools: ['url_context', 'code_execution'] }]);
    assert.equal(plan({ webSearch: true }, { model: 'gemini-2.5-flash', helpers: ['gemini-2.5-flash'], outside: false }).length, 1);
});

test('a location is only sent to Google Maps', () => {
    const path = core.getPath(chat(['user', 'q']));
    const location = { latitude: 52.09, longitude: 5.12 };
    assert.deepEqual(core.buildRequest(path, opts({ tools: ['google_maps'], location })).toolConfig, { retrievalConfig: { latLng: location } });
    assert.equal(core.buildRequest(path, opts({ tools: ['google_search'], location })).toolConfig, undefined);
});

test('device details', () => {
    const date = new Date(2026, 11, 26, 9, 5);
    const text = core.localContext({ date, timeZone: 'Europe/Amsterdam', device: { system: 'Windows', browser: 'Edge' }, language: 'nl-NL' });
    assert.match(text, /^Date: Saturday,? 26 December 2026 \(week 52\)\nTime: 09:05\nTime zone: Europe\/Amsterdam \(UTC[+-]\d\d:\d\d\)\nOperating system: Windows\nBrowser: Edge\nLanguage and region: nl-NL$/);
    assert.match(core.localContext({ date: new Date(2027, 0, 1), timeZone: 'UTC' }), /week 53/);
    assert.deepEqual(core.deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0', 0), { system: 'Windows', browser: 'Edge' });
    assert.deepEqual(core.deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 5), { system: 'iPadOS', browser: 'Safari' });
});

test('code runs, charts and places are read, and survive saving', () => {
    const e = core.readEvent({ candidates: [{ content: { parts: [{ text: 'plan', thought: true }, { text: 'Sum:' }, { executableCode: { code: 'print("```")\n' } }, { codeExecutionResult: { output: '```\n' } },
        { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] }, groundingMetadata: { groundingChunks: [{ maps: { uri: 'https://maps.google.com/?cid=1', title: 'Cafe' } }] } }] });
    assert.equal(e.thoughts, 'plan');
    assert.equal(e.text, 'Sum:\n\n````python\nprint("```")\n````\n\n\n\n````output\n```\n````\n\n');
    assert.equal(e.sources[0].title, 'Cafe');
    const s = chat(['user', 'q'], ['model', e.text, { thoughts: e.thoughts, attachments: e.images, sources: [] }], ['user', 'next']);
    s.runCode = true;
    const kept = core.normalizeSession(JSON.parse(JSON.stringify(s)));
    assert.equal(kept.runCode, true);
    assert.equal(core.getPath(kept)[2].thoughts, 'plan');
    assert.equal(core.getPath(kept)[2].attachments[0].data, 'QUJD');
    assert.ok(!JSON.stringify(core.buildRequest(core.getPath(kept), opts()).contents).includes('QUJD'));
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

test('energy estimate follows model size and direction of tokens', () => {
    const order = ['gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-helium', 'gemini-3.1-pro-preview', 'gemini-4-neon', 'gemini-4-carbon'].map(core.modelSize);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.equal(new Set(order).size, order.length);
    assert.equal(core.modelSize('gemma-3-27b-it'), 0.27);
    const typical = core.usageEnergy('gemini-3.8-flash', { promptTokenCount: 400, candidatesTokenCount: 300, thoughtsTokenCount: 140, totalTokenCount: 840 });
    assert.ok(Math.abs(typical - 0.24) < 0.001); // Google's median prompt
    assert.ok(core.usageEnergy('gemini-3.8-flash', { totalTokenCount: 1000 }) > 0);
    const old = chat(['user', 'q'], ['model', 'a'.repeat(4000), { model: 'gemini-3.8-flash' }]);
    Object.assign(old, { model: 'gemini-3.8-flash', tokens: 3000 });
    assert.ok(Math.abs(core.estimateEnergy(old) - 0.6) < 1e-9);
});
