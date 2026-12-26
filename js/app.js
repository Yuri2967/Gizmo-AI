/* The interface: state, rendering and events. */
document.addEventListener('DOMContentLoaded', async () => {
    'use strict';
    const { core, store, settings, render, files, api } = Gizmo;
    const { el } = render;
    const $ = (id) => document.getElementById(id);
    const body = document.body;

    const input = $('chat-query');
    const chatLog = $('chat-log');
    const chatContainer = $('chat-container');
    const sendBtn = $('send-btn');
    const historyList = $('history-list');
    const searchInput = $('chat-search');

    const icon = (d) => `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
    const ICONS = {
        copy: icon('M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z'),
        listen: icon('M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.81 5 3.54 5 6.71s-2.11 5.9-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z'),
        stop: icon('M8 6h8c1.1 0 2 .9 2 2v8c0 1.1-.9 2-2 2H8c-1.1 0-2-.9-2-2V8c0-1.1.9-2 2-2z'),
        regenerate: icon('M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z'),
        edit: icon('M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'),
        trash: icon('M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z'),
        download: icon('M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z')
    };

    const sessions = new Map();
    let current = null;       // the open chat
    let models = core.FALLBACK_MODELS;
    let modelsAreLive = false;
    let attachments = [];     // waiting to be sent
    let reading = 0;          // files still being read
    let generation = null;    // { session, node, controller, bubble, status } while a reply is coming in
    let editing = false;
    let speaking = null;

    const isMobile = () => window.matchMedia('(max-width: 768px)').matches;
    const hasTouch = window.matchMedia('(hover: none)').matches;
    const apiKey = () => settings.get('userApiKey', '').trim();

    /* ---------- Small helpers ---------- */

    function toast(message) {
        const t = el('div', 'toast', message);
        const box = $('toasts');
        box.append(t);
        // Shown again each time, so it sits above any dialog that was opened since.
        if (box.showPopover) { if (box.matches(':popover-open')) box.hidePopover(); box.showPopover(); }
        setTimeout(() => t.remove(), Math.max(4000, message.length * 70));
    }

    function confirmPopup(title, message, yes, onConfirm, danger = true) {
        $('confirm-title').textContent = title;
        $('confirm-message').textContent = message;
        const btn = $('confirm-yes-btn');
        btn.textContent = yes;
        btn.classList.toggle('danger', danger);
        btn.onclick = () => { $('confirm-popup').close(); onConfirm(); };
        $('confirm-popup').showModal();
    }

    document.querySelectorAll('dialog').forEach((dialog) => {
        dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
        dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) dialog.close(); });
    });

    function download(name, type, text) {
        const a = el('a');
        a.href = URL.createObjectURL(new Blob([text], { type }));
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }

    async function copyText(text, onDone) {
        try { await navigator.clipboard.writeText(text); onDone(); }
        catch (e) { toast('Your browser blocked copying.'); }
    }

    /* ---------- Saving ---------- */

    let saveFailed = false;
    async function save(session) {
        if (!sessions.has(session.id)) return; // deleted in the meantime
        session.title = core.sessionTitle(session);
        try { await store.save(session); saveFailed = false; }
        catch (e) {
            console.error(e);
            if (!saveFailed) toast('This chat could not be saved. Your browser storage may be full or blocked.');
            saveFailed = true;
        }
    }

    const sorted = () => [...sessions.values()].sort((a, b) => b.timestamp - a.timestamp);

    /* ---------- Popovers ---------- */

    function setPopover(button, menu, open) {
        menu.classList.toggle('open', open);
        button.setAttribute('aria-expanded', String(open));
    }
    const popovers = [[$('plus-settings-btn'), $('settings-menu')], [$('model-btn'), $('model-menu')]];
    const closePopovers = () => popovers.forEach(([b, m]) => setPopover(b, m, false));
    popovers.forEach(([button, menu]) => {
        button.addEventListener('click', () => {
            const open = !menu.classList.contains('open');
            closePopovers();
            setPopover(button, menu, open);
            if (open && menu === $('model-menu')) (menu.querySelector('[aria-selected="true"]') || menu.querySelector('button') || button).focus();
        });
        menu.addEventListener('keydown', (e) => {
            if (e.target.tagName === 'SELECT' || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
            e.preventDefault();
            const items = [...menu.querySelectorAll('button')];
            const next = items.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
            items[(next + items.length) % items.length].focus();
        });
    });
    document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.popover-wrapper')) closePopovers(); });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const open = popovers.find(([, m]) => m.classList.contains('open'));
        if (open) { closePopovers(); open[0].focus(); }
        else if (body.classList.contains('sidebar-open')) closeMobileSidebar();
    });

    /* ---------- Models ---------- */

    const modelName = (id) => (models.find((m) => m.id === id) || {}).name || core.prettyName(id);

    function renderModels() {
        const menu = $('model-menu');
        menu.replaceChildren();
        let family = '';
        models.forEach((m) => {
            const f = core.parseModel(m.id).family;
            if (f !== family) { family = f; menu.append(el('div', 'menu-heading', f === 'gemma' ? 'Gemma (open models)' : 'Gemini')); }
            const option = el('button', 'option', m.name);
            option.type = 'button';
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', String(m.id === current.model));
            option.onclick = () => {
                current.model = m.id;
                settings.set('selectedModel', m.id);
                if (!core.isEmptySession(current)) save(current);
                renderModels();
                closePopovers();
                $('model-btn').focus();
            };
            menu.append(option);
        });
        $('model-name').textContent = modelName(current.model);
    }

    // Moves the open chat to a working model if its own has been retired.
    function checkModel() {
        const model = core.resolveModel(current.model, models);
        if (model !== current.model && modelsAreLive) {
            if (!core.isEmptySession(current)) toast(`${core.prettyName(current.model)} is no longer available. This chat now uses ${modelName(model)}.`);
            current.model = model;
        }
        renderModels();
    }

    async function refreshModels() {
        const key = apiKey();
        const list = await api.listModels(key);
        if (key !== apiKey() || !list.length) return;
        models = list;
        modelsAreLive = true;
        settings.set('gizmo_models', JSON.stringify({ time: Date.now(), list }));
        checkModel();
    }

    function loadCachedModels() {
        try {
            const cached = JSON.parse(settings.get('gizmo_models', 'null'));
            if (!cached || !cached.list.length) return true;
            models = cached.list;
            modelsAreLive = true;
            return Date.now() - cached.time > 12 * 3600 * 1000;
        } catch (e) { return true; }
    }

    async function setKey(key) {
        settings.set('userApiKey', key.trim());
        settings.set('gizmo_models', null);
        if (key.trim()) await refreshModels();
    }

    /* ---------- Sidebar ---------- */

    function closeMobileSidebar() { body.classList.remove('sidebar-open'); }
    function toggleSidebar() {
        if (isMobile()) body.classList.toggle('sidebar-open');
        else settings.set('sidebarClosed', body.classList.toggle('sidebar-closed') ? '1' : null);
    }
    $('toggle-sidebar-btn').addEventListener('click', toggleSidebar);
    $('menu-btn').addEventListener('click', toggleSidebar);
    $('sidebar-overlay').addEventListener('click', closeMobileSidebar);

    const resizer = $('sidebar-resizer');
    resizer.addEventListener('pointerdown', (e) => {
        resizer.setPointerCapture(e.pointerId);
        body.classList.add('is-resizing');
        const move = (ev) => document.documentElement.style.setProperty('--sidebar-width', `${Math.min(600, Math.max(200, ev.clientX))}px`);
        resizer.addEventListener('pointermove', move);
        resizer.addEventListener('lostpointercapture', () => {
            resizer.removeEventListener('pointermove', move);
            body.classList.remove('is-resizing');
            settings.set('sidebarWidth', document.documentElement.style.getPropertyValue('--sidebar-width'));
        }, { once: true });
    });

    function iconButton(svg, label, onClick) {
        const b = el('button');
        b.type = 'button';
        b.innerHTML = svg;
        b.title = label;
        b.setAttribute('aria-label', label);
        b.onclick = (e) => { e.stopPropagation(); onClick(b); };
        return b;
    }

    function renameChat(session, item, open) {
        const field = el('input', 'history-item-title-input');
        field.value = session.title;
        field.setAttribute('aria-label', 'Chat name');
        let finished = false;
        const finish = (keep) => {
            if (finished) return;
            finished = true;
            const name = field.value.trim();
            if (keep && name && name !== session.title) { session.manualTitle = name; session.title = name; save(session); }
            renderHistory();
        };
        field.onkeydown = (e) => {
            if (e.key === 'Enter' && !e.isComposing) finish(true);
            if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
        };
        field.onblur = () => finish(true);
        open.replaceWith(field);
        item.classList.add('renaming');
        field.focus();
        field.select();
    }

    function deleteChat(session) {
        confirmPopup('Delete Chat', `Permanently delete "${session.title}"?`, 'Delete', async () => {
            if (generation && generation.session === session) generation.controller.abort();
            sessions.delete(session.id);
            if (current === session) openChat(sorted()[0]);
            else renderHistory();
            try { await store.remove(session.id); }
            catch (e) { console.error(e); toast('The chat could not be deleted from storage.'); }
        });
    }

    function renderHistory() {
        historyList.replaceChildren();
        const list = sorted().filter((s) => core.matchesSearch(s, searchInput.value));
        let group = '';
        list.forEach((session) => {
            const g = core.dateGroup(session.timestamp, Date.now());
            if (g !== group) { group = g; historyList.append(el('div', 'history-group', g)); }
            const item = el('div', 'history-item-container');
            const open = el('button', 'history-item-title', session.title);
            open.type = 'button';
            if (session === current) { item.classList.add('active'); open.setAttribute('aria-current', 'true'); }
            open.onclick = () => openChat(session);
            const actions = el('div', 'history-item-actions');
            actions.append(
                iconButton(ICONS.edit, 'Rename', () => renameChat(session, item, open)),
                iconButton(ICONS.download, 'Export as Markdown', () => {
                    const name = session.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'chat';
                    download(`${name}.md`, 'text/markdown', core.sessionToMarkdown(session, modelName));
                }),
                iconButton(ICONS.trash, 'Delete', () => deleteChat(session))
            );
            item.append(open, actions);
            historyList.append(item);
        });
        if (!list.length) historyList.append(el('div', 'history-empty', searchInput.value.trim() ? 'No chats found.' : 'Your chats will appear here.'));
    }
    searchInput.addEventListener('input', renderHistory);

    /* ---------- Opening chats ---------- */

    function openChat(session) {
        // A new chat is only stored once it has a message.
        current = session || core.createSession(settings.get('selectedModel', core.DEFAULT_MODEL));
        if (session) settings.set('gizmo_current_id', session.id);
        checkModel();
        renderWebToggle();
        renderChat();
        renderHistory();
        chatContainer.scrollTop = chatContainer.scrollHeight;
        closeMobileSidebar();
        if (!hasTouch) input.focus();
    }
    $('new-chat-btn').addEventListener('click', () => openChat(null));

    function renderWebToggle() {
        const on = current.webSearch;
        const btn = $('web-search-toggle');
        btn.setAttribute('aria-pressed', String(on));
        btn.title = on ? 'Web search is on' : 'Web search is off';
    }
    $('web-search-toggle').addEventListener('click', () => {
        current.webSearch = !current.webSearch;
        if (!core.isEmptySession(current)) save(current);
        renderWebToggle();
    });

    /* ---------- Messages ---------- */

    const nearBottom = () => chatContainer.scrollHeight - chatContainer.scrollTop - chatContainer.clientHeight < 80;
    function scrollToBottom(smooth) { chatContainer.scrollTo({ top: chatContainer.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); }
    const updateScrollButton = () => { $('scroll-btn').hidden = nearBottom(); };
    chatContainer.addEventListener('scroll', updateScrollButton, { passive: true });
    $('scroll-btn').addEventListener('click', () => scrollToBottom(true));

    function fillModelBubble(bubble, node) {
        const active = generation && generation.node === node;
        const text = core.nodeText(node);
        bubble.className = 'message-bubble model';
        bubble.replaceChildren();
        if (node.isError) {
            bubble.classList.add('error-bubble');
            bubble.append(el('strong', '', '⚠️ Error'), el('div', 'error-text', text));
            return;
        }
        if (active && !text) {
            bubble.classList.add('loading-bubble');
            const dots = el('div', 'loading-animation');
            dots.append(el('div'), el('div'), el('div'));
            bubble.append(dots);
            if (generation.status) bubble.append(el('div', 'loading-text', generation.status));
            return;
        }
        if (text) {
            const content = el('div', 'message-content');
            content.innerHTML = render.markdown(text, { streaming: active });
            bubble.append(content);
        }
        if (node.notice) bubble.append(el('div', 'message-notice', node.notice));
        const sources = active ? null : render.sources(node, () => {
            node.sourcesExpanded = !node.sourcesExpanded;
            fillModelBubble(bubble, node);
        });
        if (sources) bubble.append(sources);
    }

    function fillUserBubble(bubble, node) {
        const text = core.nodeText(node).trim();
        if (text) bubble.append(el('div', 'user-text', text));
        (node.attachments || []).forEach((a) => {
            if (a.kind === 'image') {
                const button = el('button', 'user-image');
                button.type = 'button';
                button.setAttribute('aria-label', `Enlarge ${a.name}`);
                const img = el('img');
                img.src = `data:${a.mimeType};base64,${a.data}`;
                img.alt = a.name;
                const stick = nearBottom();
                img.onload = () => { if (stick) scrollToBottom(false); };
                button.onclick = () => { $('enlarged-image').src = img.src; $('image-modal').showModal(); };
                button.append(img);
                bubble.append(button);
            } else bubble.append(el('div', 'user-file-tag', `📄 ${a.name}`));
            if (a.excluded) bubble.append(el('div', 'excluded-note', `Google rejected ${a.name}, so it is no longer sent.`));
        });
    }

    function branchNav(node) {
        const siblings = current.nodes[node.parentId].children;
        if (siblings.length < 2) return null;
        const index = siblings.indexOf(node.id);
        const nav = el('div', 'branch-nav');
        const step = (label, symbol, target) => {
            const b = el('button', '', symbol);
            b.type = 'button';
            b.setAttribute('aria-label', label);
            b.disabled = !siblings[target];
            b.onclick = () => {
                current.currentLeafId = core.latestLeaf(current, siblings[target]);
                save(current);
                renderChat();
            };
            return b;
        };
        nav.append(step('Previous version', '❮', index - 1), el('span', '', `${index + 1} / ${siblings.length}`), step('Next version', '❯', index + 1));
        return nav;
    }

    function stopSpeaking() {
        if (speaking) { speaking.innerHTML = ICONS.listen; speaking.title = 'Listen'; }
        speaking = null;
        if ('speechSynthesis' in window) speechSynthesis.cancel();
    }

    function speak(button, text) {
        const same = speaking === button;
        stopSpeaking();
        if (same) return;
        const utterance = new SpeechSynthesisUtterance(render.plainText(text));
        speaking = button;
        button.innerHTML = ICONS.stop;
        button.title = 'Stop';
        utterance.onend = utterance.onerror = () => { if (speaking === button) stopSpeaking(); };
        speechSynthesis.speak(utterance);
    }

    function messageActions(node, wrapper, isLast) {
        const actions = el('div', 'message-actions');
        const text = core.nodeText(node);
        if (node.role === 'user') actions.append(iconButton(ICONS.edit, 'Edit', () => editMessage(node, wrapper)));
        if (text) {
            actions.append(iconButton(ICONS.copy, 'Copy', (b) => {
                copyText(node.role === 'user' ? text : render.plainText(text), () => {
                    b.classList.add('done');
                    b.title = 'Copied!';
                    setTimeout(() => { b.classList.remove('done'); b.title = 'Copy'; }, 1500);
                });
            }));
            if ('speechSynthesis' in window && !node.isError) actions.append(iconButton(ICONS.listen, 'Listen', (b) => speak(b, text)));
        }
        if (isLast) actions.append(iconButton(ICONS.regenerate, node.role === 'model' ? 'Regenerate' : 'Get a reply', () => {
            if (generation) { toast('Wait for the current reply to finish, or stop it first.'); return; }
            startReply(node.role === 'model' ? node.parentId : node.id);
        }));
        return actions;
    }

    function messageElement(node, isLast) {
        const wrapper = el('div', `message-wrapper ${node.role}`);
        const inner = el('div', 'message-inner');
        const bubble = el('div', `message-bubble ${node.role}`);
        if (node.role === 'user') fillUserBubble(bubble, node);
        else fillModelBubble(bubble, node);
        inner.append(bubble);

        const active = generation && generation.node === node;
        if (active) generation.bubble = bubble;
        const meta = el('div', 'message-meta-content');
        const nav = active ? null : branchNav(node);
        if (nav) meta.append(nav);
        if (!active) meta.append(messageActions(node, wrapper, isLast));
        if (node.role === 'model') meta.append(el('span', 'model-badge', modelName(node.model)));
        inner.append(meta);
        wrapper.append(inner);
        return wrapper;
    }

    function renderChat() {
        stopSpeaking();
        editing = false;
        if (generation) generation.bubble = null;
        const path = core.getPath(current).slice(1);
        chatLog.replaceChildren(...path.map((n, i) => messageElement(n, i === path.length - 1)));
        $('welcome-screen').classList.toggle('hidden', path.length > 0);
        $('total-tokens-value').textContent = current.tokens.toLocaleString();
        updateSendButton();
        updateScrollButton();
    }

    function editMessage(node, wrapper) {
        editing = true;
        const box = el('div', 'inline-edit-container');
        const area = el('textarea', 'inline-edit-textarea');
        area.value = core.nodeText(node);
        area.setAttribute('aria-label', 'Edit message');
        const row = el('div', 'inline-edit-actions');
        const button = (label, className, onClick) => { const b = el('button', className, label); b.type = 'button'; b.onclick = onClick; row.append(b); };
        const commit = (send) => {
            const text = area.value.trim();
            if (!text && !node.attachments) return;
            if (send && !readyToSend()) return;
            const extra = node.attachments ? { attachments: node.attachments } : {};
            const copy = core.addChild(current, core.createNode('user', text, node.parentId, extra));
            if (send) startReply(copy.id);
            else { save(current); renderChat(); }
        };
        button('Cancel', 'secondary-btn', renderChat);
        button('Save', 'secondary-btn', () => commit(false));
        button('Save & Send', 'primary-btn', () => commit(true));
        box.append(area, row);
        wrapper.replaceChildren(box);
        const fit = () => { area.style.height = 'auto'; area.style.height = `${Math.min(area.scrollHeight + 2, 300)}px`; };
        area.oninput = fit;
        fit();
        area.focus();
    }

    chatLog.addEventListener('click', (e) => {
        const copy = e.target.closest('.code-copy');
        if (copy) {
            copyText(copy.closest('.code-block').querySelector('pre').textContent, () => {
                copy.textContent = 'Copied!';
                setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
            });
            return;
        }
        const link = e.target.closest('a');
        if (!link) return;
        e.preventDefault();
        if (!/^(https?|mailto):/i.test(link.href)) return;
        confirmPopup('External Link', `You are about to visit an external website:\n\n${link.href}`, 'Proceed',
            () => window.open(link.href, '_blank', 'noopener,noreferrer'), false);
    });

    /* ---------- Sending ---------- */

    function readyToSend() {
        if (generation) { toast('Wait for the current reply to finish, or stop it first.'); return false; }
        if (!apiKey()) { $('welcome-popup').showModal(); return false; }
        return true;
    }

    function updateSendButton() {
        const busy = !!generation;
        sendBtn.classList.toggle('stop', busy);
        sendBtn.setAttribute('aria-label', busy ? 'Stop reply' : 'Send message');
        sendBtn.disabled = !busy && (reading > 0 || (!input.value.trim() && !attachments.length));
    }

    function submit() {
        const text = input.value.trim();
        if ((!text && !attachments.length) || reading || !readyToSend()) return;
        const extra = attachments.length ? { attachments } : {};
        const node = core.addChild(current, core.createNode('user', text, current.currentLeafId, extra));
        input.value = '';
        attachments = [];
        renderAttachments();
        resizeInput();
        startReply(node.id);
        if (hasTouch) input.blur();
    }

    function startReply(parentId) {
        if (!readyToSend()) return;
        const session = current;
        const node = core.addChild(session, core.createNode('model', '', parentId, { model: session.model, sources: [] }));
        session.timestamp = Date.now();
        const isNew = !sessions.has(session.id);
        sessions.set(session.id, session);
        settings.set('gizmo_current_id', session.id);
        if (isNew && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
        generation = { session, node, controller: new AbortController(), bubble: null, status: '' };
        save(session);
        renderChat();
        renderHistory();
        scrollToBottom(true);
        generate(generation);
    }

    let frame = 0;
    function refreshStream(gen) {
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            if (generation !== gen || current !== gen.session || !gen.bubble) return;
            const stick = nearBottom();
            fillModelBubble(gen.bubble, gen.node);
            if (stick) scrollToBottom(false);
            updateScrollButton();
        });
    }

    const FINISH_NOTES = {
        MAX_TOKENS: 'The reply reached the model\'s length limit.',
        SAFETY: 'Google\'s safety filter stopped this reply.',
        RECITATION: 'Google stopped this reply because it was too close to existing text.',
        PROHIBITED_CONTENT: 'Google stopped this reply because of its content policy.'
    };

    async function runAttempt(gen, attempt, path, urls) {
        const { session, node, controller } = gen;
        const question = path[path.length - 1];
        let context = '';
        let webSources = [];
        if (attempt.proxy) {
            gen.status = urls.length ? 'Reading links...' : 'Searching the web...';
            refreshStream(gen);
            ({ context, sources: webSources } = await api.proxyContext(core.nodeText(question), urls, controller.signal));
        }
        gen.status = attempt.tools.length ? 'Searching the web...' : '';
        refreshStream(gen);

        const temperature = settings.get('temperature', null);
        const request = core.buildRequest(path, {
            model: node.model,
            limit: parseInt(settings.get('historyLimit', '10'), 10) || 0,
            context,
            tools: attempt.tools,
            instructions: settings.get('instructions', ''),
            thinking: settings.get('thinking', ''),
            temperature: temperature === null ? null : parseFloat(temperature),
            now: new Date().toLocaleString(),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
        });

        let usage = null, finish = '', lastSave = Date.now();
        const sources = [...webSources];
        try {
            await api.stream(node.model, request, apiKey(), controller.signal, (event) => {
                if (event.error) throw new api.ApiError(500, event.error);
                if (event.text) node.parts[0].text += event.text;
                if (event.usage) usage = event.usage;
                if (event.searchEntry) node.searchEntry = event.searchEntry;
                finish = event.blockReason || event.finishReason || finish;
                event.sources.forEach((s) => { if (!sources.some((x) => x.uri === s.uri)) sources.push(s); });
                if (event.text) refreshStream(gen);
                // So that a crash or reload keeps most of a long reply.
                if (Date.now() - lastSave > 3000) { lastSave = Date.now(); save(session); }
            });
        } finally {
            node.sources = sources;
            if (usage) {
                const total = core.usageTotal(usage);
                session.tokens += total;
                session.weightedTokens += total * core.impactMultiplier(node.model);
            }
        }
        if (finish && finish !== 'STOP') node.notice = FINISH_NOTES[finish] || `Google ended this reply early (${finish}).`;
        if (!core.nodeText(node)) throw new Error(node.notice || 'The model sent an empty reply. Try again.');
    }

    function explain(error, gen, usedTools) {
        if (error.badKey) return 'Google did not accept your API key. Check it in Settings.';
        if (error.status === 404) return `${modelName(gen.node.model)} is not available for your key. Pick another model and regenerate.`;
        if (usedTools && [400, 403, 429].includes(error.status)) {
            return `Google refused this web search. Search may not be included with your key or this model, or you may have reached a limit. Turn off the globe and regenerate, or allow public proxies in Settings.\n\n${error.message}`;
        }
        if (error.status === 429) return `You have reached Google's usage limit for this model. Wait a minute or pick another model.\n\n${error.message}`;
        return error.message || 'Something went wrong.';
    }

    async function generate(gen) {
        const { session, node, controller } = gen;
        const path = core.getPath(session, node.parentId);
        const question = path[path.length - 1];
        const urls = core.extractUrls(core.nodeText(question));
        const attempts = core.webAttempts({ enabled: session.webSearch, model: node.model, urls, proxy: settings.get('webProxy', '') === '1' });
        try {
            for (let i = 0; i < attempts.length; i++) {
                try {
                    await runAttempt(gen, attempts[i], path, urls);
                    if (i > 0 && !attempts[i].proxy) node.notice = [node.notice, 'Google Search was not available, so only the links in your message were read.'].filter(Boolean).join(' ');
                    break;
                } catch (e) {
                    const refused = [400, 403, 429].includes(e.status) && !e.badKey && !core.nodeText(node);
                    if (!refused || i === attempts.length - 1) throw e;
                }
            }
        } catch (e) {
            const hasText = !!core.nodeText(node);
            if (e.name === 'AbortError') {
                node.notice = hasText ? 'You stopped this reply.' : 'You stopped this reply before it started.';
            } else {
                console.error(e);
                const message = explain(e, gen, session.webSearch);
                if (hasText) node.notice = `This reply was cut off. ${message}`;
                else { node.isError = true; node.notice = ''; node.parts[0].text = message; }
                // A file Google cannot read would otherwise make every later message fail too.
                if (e.status === 400 && /mime|image|document|pdf|file/i.test(e.message)) {
                    (question.attachments || []).filter((a) => a.data).forEach((a) => { a.excluded = true; });
                }
                if (e.status === 404) refreshModels().catch(() => {});
            }
        } finally {
            generation = null;
            session.timestamp = Date.now();
            await save(session);
            if (current === session && !editing) {
                const stick = nearBottom();
                renderChat();
                if (stick) scrollToBottom(false);
            }
            updateSendButton();
            renderHistory();
        }
    }

    sendBtn.addEventListener('click', () => { if (generation) generation.controller.abort(); else submit(); });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    });
    function resizeInput() {
        input.style.height = '24px';
        input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
        updateSendButton();
    }
    input.addEventListener('input', resizeInput);
    input.addEventListener('focus', () => body.classList.add('input-focus-mode'));
    input.addEventListener('blur', () => body.classList.remove('input-focus-mode'));

    /* ---------- Attachments ---------- */

    function renderAttachments() {
        $('file-preview-container').replaceChildren(...attachments.map((a) => {
            const item = el('div', 'file-preview-item');
            if (a.kind === 'image') { const img = el('img'); img.src = `data:${a.mimeType};base64,${a.data}`; img.alt = ''; item.append(img); }
            const remove = el('button', '', '×');
            remove.type = 'button';
            remove.setAttribute('aria-label', `Remove ${a.name}`);
            remove.onclick = () => { attachments = attachments.filter((x) => x !== a); renderAttachments(); };
            item.append(el('span', '', a.name), remove);
            return item;
        }));
        if (reading) $('file-preview-container').append(el('div', 'file-preview-item', 'Reading files...'));
        updateSendButton();
    }

    async function addFiles(list) {
        const picked = [...list];
        reading += 1;
        renderAttachments();
        for (const file of picked) {
            try {
                if (file.size > core.MAX_ATTACHMENT_BYTES) throw new Error('it is larger than 14 MB');
                const a = await files.read(file);
                const total = attachments.reduce((sum, x) => sum + files.sizeOf(x), 0) + files.sizeOf(a);
                if (total > core.MAX_ATTACHMENT_BYTES) throw new Error('one message can carry 14 MB of files');
                attachments = [...attachments, a];
            } catch (e) {
                console.error(e);
                toast(`${file.name} was not added: ${e.message}.`);
            }
        }
        reading -= 1;
        renderAttachments();
    }

    $('menu-add-files-btn').addEventListener('click', () => { closePopovers(); $('file-input').click(); });
    $('file-input').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    input.addEventListener('paste', (e) => {
        if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); }
    });
    const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); $('drop-hint').hidden = false; } });
    document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop-hint').hidden = true; });
    document.addEventListener('drop', (e) => {
        $('drop-hint').hidden = true;
        if (hasFiles(e)) { e.preventDefault(); addFiles(e.dataTransfer.files); }
    });

    /* ---------- Menu and settings ---------- */

    function applyTheme(theme) {
        body.classList.toggle('dark-mode', theme === 'dark');
        document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#1A1A1C' : '#F2F2F7';
    }
    $('toggle-theme-button').addEventListener('click', () => {
        const theme = body.classList.contains('dark-mode') ? 'light' : 'dark';
        settings.set('theme', theme);
        applyTheme(theme);
    });

    $('history-limit').value = settings.get('historyLimit', '10');
    $('history-limit').addEventListener('change', (e) => settings.set('historyLimit', e.target.value));

    const keyStatus = (text) => { $('key-status').textContent = text; };
    async function checkKey(value) {
        if (!value.trim()) { await setKey(''); keyStatus('No key saved.'); return false; }
        keyStatus('Checking...');
        try {
            await setKey(value);
            keyStatus(`Key works. ${models.length} chat models available.`);
            return true;
        } catch (e) {
            keyStatus(e.status === 0 ? e.message : `Google did not accept this key: ${e.message}`);
            return false;
        }
    }
    $('set-key').addEventListener('change', (e) => checkKey(e.target.value));
    $('check-key').addEventListener('click', () => checkKey($('set-key').value));

    async function saveWelcomeKey() {
        const key = $('welcome-key').value;
        if (!key.trim()) { $('welcome-key').focus(); return; }
        $('welcome-popup').close();
        if (await checkKey(key)) { toast('Your key works. Happy chatting!'); input.focus(); }
        else openSettings();
    }
    $('welcome-save').addEventListener('click', saveWelcomeKey);
    $('welcome-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveWelcomeKey(); });

    function showTemperature() {
        const value = settings.get('temperature', null);
        $('set-temp-on').checked = value !== null;
        $('temp-row').hidden = value === null;
        $('set-temp').value = value === null ? '1' : value;
        $('temp-value').textContent = Number($('set-temp').value).toLocaleString(undefined, { minimumFractionDigits: 1 });
    }
    function openSettings() {
        closePopovers();
        $('set-key').value = settings.get('userApiKey', '');
        $('set-instructions').value = settings.get('instructions', core.DEFAULT_INSTRUCTIONS);
        $('set-thinking').value = settings.get('thinking', '');
        $('set-proxy').checked = settings.get('webProxy', '') === '1';
        showTemperature();
        $('settings-popup').showModal();
    }
    $('open-settings-btn').addEventListener('click', openSettings);
    $('set-instructions').addEventListener('input', (e) => {
        const text = e.target.value.trim();
        settings.set('instructions', text === core.DEFAULT_INSTRUCTIONS ? null : text);
    });
    $('reset-instructions').addEventListener('click', () => {
        settings.set('instructions', null);
        $('set-instructions').value = core.DEFAULT_INSTRUCTIONS;
    });
    $('set-thinking').addEventListener('change', (e) => settings.set('thinking', e.target.value));
    $('set-temp-on').addEventListener('change', (e) => { settings.set('temperature', e.target.checked ? '1' : null); showTemperature(); });
    $('set-temp').addEventListener('input', (e) => { settings.set('temperature', e.target.value); showTemperature(); });
    $('set-proxy').addEventListener('change', (e) => settings.set('webProxy', e.target.checked ? '1' : null));
    $('version-line').textContent = `Gizmo AI ${core.VERSION}`;

    $('export-all').addEventListener('click', () => {
        if (!sessions.size) { toast('There are no chats to export.'); return; }
        const backup = { app: 'gizmo-ai', version: core.VERSION, exported: new Date().toISOString(), sessions: sorted() };
        download(`gizmo-chats-${new Date().toISOString().slice(0, 10)}.json`, 'application/json', JSON.stringify(backup));
    });
    $('import-btn').addEventListener('click', () => $('import-input').click());
    $('import-input').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
            const found = core.parseBackup(await file.text(), core.impactMultiplier);
            if (!found.length) { toast('That file has no Gizmo chats in it.'); return; }
            // Never overwrite a chat that is as new as the one in the file.
            const fresh = found.filter((s) => !sessions.has(s.id) || sessions.get(s.id).timestamp < s.timestamp)
                .filter((s) => !(generation && generation.session.id === s.id));
            await store.saveMany(fresh);
            fresh.forEach((s) => sessions.set(s.id, s));
            if (sessions.has(current.id)) openChat(sessions.get(current.id)); else renderHistory();
            const skipped = found.length - fresh.length;
            toast(`Imported ${fresh.length} chat${fresh.length === 1 ? '' : 's'}.${skipped ? ` ${skipped} already here.` : ''}`);
        } catch (err) {
            console.error(err);
            toast(err instanceof SyntaxError ? 'That file is not a Gizmo backup.' : 'The chats could not be imported.');
        }
    });
    $('delete-all').addEventListener('click', () => {
        confirmPopup('Delete all chats', 'Every chat in this browser will be permanently deleted. Export them first if you want a copy.', 'Delete all', async () => {
            if (generation) generation.controller.abort();
            sessions.clear();
            openChat(null);
            try { await store.clear(); toast('All chats deleted.'); }
            catch (e) { console.error(e); toast('The chats could not be deleted from storage.'); }
        });
    });

    $('stats-trigger').addEventListener('click', () => {
        const power = current.weightedTokens * 0.001;
        const water = current.weightedTokens * 0.01;
        const charges = power / 15;
        const bottles = water / 500;
        $('popup-power-val').textContent = core.formatUnit(power, 'Wh');
        $('popup-water-val').textContent = core.formatUnit(water, 'ml');
        $('stats-ref-power').textContent = charges < 0.1 ? 'less than 10% of a smartphone charge'
            : charges < 1 ? `~${Math.round(charges * 100)}% of a smartphone charge`
                : `~${Math.round(charges)} smartphone charge${charges >= 1.5 ? 's' : ''}`;
        $('stats-ref-water').textContent = bottles < 0.01 ? 'a few drops of water'
            : bottles < 0.1 ? 'a sip of water'
                : bottles < 1 ? `~${Math.round(bottles * 100)}% of a water bottle (500 ml)`
                    : `~${bottles.toFixed(1).replace('.0', '').replace('.', ',')} bottles of water (500 ml)`;
        $('stats-popup').showModal();
    });

    /* ---------- Start ---------- */

    // Another tab changed a chat: pick up its version.
    async function onExternalChange(message) {
        if (message.type === 'cleared') sessions.clear();
        else if (message.type === 'removed') sessions.delete(message.id);
        else {
            if (generation && generation.session.id === message.id) return;
            const session = await store.get(message.id);
            if (session) sessions.set(session.id, session);
        }
        const replaced = sessions.get(current.id);
        if (replaced && replaced !== current && !editing) {
            const stick = nearBottom();
            current = replaced;
            renderModels();
            renderWebToggle();
            renderChat();
            if (stick) scrollToBottom(false);
        } else if (!replaced && !core.isEmptySession(current)) openChat(null);
        renderHistory();
    }

    applyTheme(settings.get('theme', window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
    const width = settings.get('sidebarWidth', '');
    if (/^\d+(\.\d+)?px$/.test(width)) document.documentElement.style.setProperty('--sidebar-width', width);
    if (settings.get('sidebarClosed', '')) body.classList.add('sidebar-closed');

    try {
        await store.init(onExternalChange);
        (await store.all()).forEach((s) => sessions.set(s.id, s));
    } catch (e) {
        console.error(e);
        toast('Chats cannot be saved in this browser mode. They will be lost when you close this tab.');
    }
    // A reply that was still coming in when the page closed.
    sessions.forEach((s) => Object.values(s.nodes).forEach((n) => {
        if (n.role === 'model' && !core.nodeText(n) && !n.notice) n.notice = 'This reply was interrupted.';
    }));

    const staleModels = loadCachedModels();
    openChat(sessions.get(settings.get('gizmo_current_id', '')));

    // A key can be passed as ?k=... or #k=... The address is cleaned right away.
    const params = new URLSearchParams(location.search);
    const linkKey = (params.get('k') || new URLSearchParams(location.hash.slice(1)).get('k') || '').trim();
    if (linkKey) {
        params.delete('k');
        history.replaceState(null, '', location.pathname + (params.size ? `?${params}` : ''));
    }
    if (linkKey && linkKey !== apiKey()) {
        const use = async () => { if (!(await checkKey(linkKey))) openSettings(); };
        if (apiKey()) confirmPopup('Replace API key?', 'This link contains a different API key. Use it instead of your saved one?', 'Replace key', use, false);
        else use();
    } else if (!apiKey()) $('welcome-popup').showModal();
    else if (staleModels) refreshModels().catch((e) => console.warn('Model list not refreshed', e));

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Offline support unavailable', e));
    }
});
