/* The interface: state, rendering and events. */
document.addEventListener('DOMContentLoaded', async () => {
    'use strict';
    const { core, store, settings, render, files, api } = Gizmo;
    const { el, icon } = render;
    const $ = (id) => document.getElementById(id);
    const body = document.body;

    const input = $('message');
    const log = $('chat-log');
    const scroller = $('scroller');
    const sendBtn = $('send');
    const chatList = $('chat-list');
    const searchInput = $('chat-search');

    const sessions = new Map();
    let current = null;       // the open chat
    let models = core.FALLBACK_MODELS;
    let modelsAreLive = false;
    let attachments = [];     // waiting to be sent
    let reading = 0;          // batches of files still being read
    let generation = null;    // { session, node, controller, status } while a reply is coming in
    let editingId = null;     // the message being edited
    let renaming = false;
    let speaking = null;

    const narrow = window.matchMedia('(max-width: 768px)');
    const touchOnly = window.matchMedia('(hover: none)').matches;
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

    function button(className, label, onClick) {
        const b = el('button', className, label);
        b.type = 'button';
        b.onclick = onClick;
        return b;
    }

    function iconButton(name, label, onClick) {
        const b = button('icon-btn', undefined, () => onClick(b));
        b.append(icon(name));
        b.title = label;
        b.setAttribute('aria-label', label);
        return b;
    }

    function confirmDialog(title, message, yes, onConfirm, danger = true) {
        $('confirm-title').textContent = title;
        $('confirm-message').textContent = message;
        const b = $('confirm-yes');
        b.textContent = yes;
        b.classList.toggle('danger', danger);
        b.onclick = () => { $('confirm-dialog').close(); onConfirm(); };
        $('confirm-dialog').showModal();
    }

    document.querySelectorAll('dialog').forEach((dialog) => {
        dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
        // A press on the dialog's own padding also targets the dialog, so compare positions.
        dialog.addEventListener('pointerdown', (e) => {
            if (e.target !== dialog) return;
            const r = dialog.getBoundingClientRect();
            const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
            if (!inside || dialog.id === 'image-dialog') dialog.close();
        });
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

    /* ---------- Menus ---------- */

    let menu = null; // { element, anchor, onClose }

    function closeMenu(refocus) {
        if (!menu) return;
        const { element, anchor, onClose } = menu;
        menu = null;
        element.remove();
        anchor.setAttribute('aria-expanded', 'false');
        if (onClose) onClose();
        if (refocus) anchor.focus();
    }

    // Items: { heading }, { node } or { label, icon, checked, danger, run }. A `label` makes it a panel instead of a menu.
    function openMenu(anchor, items, onClose, label, toggles) {
        const same = menu && menu.anchor === anchor;
        closeMenu(false);
        if (same) return;
        const element = el('div', 'menu');
        element.setAttribute('role', label ? 'dialog' : 'menu');
        if (label) element.setAttribute('aria-label', label);
        items.forEach((item) => {
            if (item.heading) { element.append(el('div', 'menu-heading', item.heading)); return; }
            if (item.node) { element.append(item.node); return; }
            const b = button(item.danger ? 'danger' : '', undefined, () => { closeMenu(true); item.run(); });
            if (item.icon) b.append(icon(item.icon));
            b.append(el('span', '', item.label));
            const choice = item.checked !== undefined;
            if (!label) b.setAttribute('role', choice ? (toggles ? 'menuitemcheckbox' : 'menuitemradio') : 'menuitem');
            if (choice) b.setAttribute(label ? 'aria-pressed' : 'aria-checked', String(item.checked));
            if (item.checked) { const tick = icon('check'); tick.classList.add('tick'); b.append(tick); }
            element.append(b);
        });
        body.append(element);
        menu = { element, anchor, onClose };
        anchor.setAttribute('aria-expanded', 'true');

        // Open towards the side with the most room, and stay inside the window.
        const a = anchor.getBoundingClientRect();
        const below = innerHeight - a.bottom - 14;
        const above = a.top - 14;
        const down = below >= element.offsetHeight || below >= above;
        element.style.maxHeight = `${Math.min(420, down ? below : above)}px`;
        element.style[down ? 'top' : 'bottom'] = `${down ? a.bottom + 6 : innerHeight - a.top + 6}px`;
        element.style.left = `${Math.max(8, Math.min(a.right - element.offsetWidth, innerWidth - element.offsetWidth - 8))}px`;
        (element.querySelector('[aria-checked="true"], [aria-pressed="true"]') || element.querySelector('button')).focus();
    }

    document.addEventListener('pointerdown', (e) => {
        if (menu && !menu.element.contains(e.target) && !menu.anchor.contains(e.target)) closeMenu(false);
    });
    window.addEventListener('resize', () => closeMenu(false));
    document.addEventListener('keydown', (e) => {
        if (menu) {
            const items = [...menu.element.querySelectorAll('button, input')].filter((n) => !n.hidden);
            const at = items.indexOf(document.activeElement);
            const target = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
            if (target !== undefined) { e.preventDefault(); items[(target + items.length) % items.length].focus(); }
            else if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); }
            else if (e.key === 'Tab') closeMenu(true);
            return;
        }
        if (document.querySelector('dialog[open]')) return;
        const command = e.ctrlKey || e.metaKey;
        if (command && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); showSidebar(); searchInput.focus(); }
        else if (command && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') { e.preventDefault(); openChat(null); }
        else if (e.key === 'Escape' && body.classList.contains('drawer-open')) closeDrawer();
    });

    /* ---------- Models ---------- */

    const modelName = (id) => (models.find((m) => m.id === id) || {}).name || core.prettyName(id);
    const showModel = () => {
        const name = modelName(current.model);
        // Phones have no room for the word Gemini.
        const [, brand, rest] = /^(Gemini )?(.*)$/.exec(name);
        $('model-name').replaceChildren(el('span', 'brand', brand || ''), rest);
        $('model').setAttribute('aria-label', `Model: ${name}`);
        showBar();
    };

    $('model').addEventListener('click', () => {
        const items = [];
        let family = '';
        models.forEach((m) => {
            const f = core.parseModel(m.id).family;
            if (f !== family) { family = f; items.push({ heading: f === 'gemma' ? 'Gemma (open models)' : 'Gemini' }); }
            items.push({
                label: m.name,
                checked: m.id === current.model,
                run() {
                    current.model = m.id;
                    settings.set('selectedModel', m.id);
                    if (!core.isEmptySession(current)) save(current);
                    showModel();
                }
            });
        });
        openMenu($('model'), items);
    });

    // Moves the open chat to a working model if its own has been retired.
    function checkModel() {
        const model = core.resolveModel(current.model, models);
        if (model !== current.model && modelsAreLive) {
            if (!core.isEmptySession(current)) toast(`${core.prettyName(current.model)} is no longer available. This chat now uses ${modelName(model)}.`);
            current.model = model;
        }
        showModel();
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

    // Returns whether the list should be fetched again.
    function loadCachedModels() {
        try {
            const cached = JSON.parse(settings.get('gizmo_models', 'null'));
            if (!cached || !cached.list.length) return true;
            models = cached.list;
            modelsAreLive = true;
            return Date.now() - cached.time > 12 * 3600 * 1000;
        } catch (e) { return true; }
    }

    /* ---------- Sidebar ---------- */

    function syncSidebar() {
        // Off-screen controls must not be reachable by keyboard.
        $('sidebar').inert = narrow.matches ? !body.classList.contains('drawer-open') : body.classList.contains('sidebar-closed');
    }
    function closeDrawer() {
        const wasOpen = body.classList.contains('drawer-open');
        body.classList.remove('drawer-open');
        syncSidebar();
        if (wasOpen) $('show-sidebar').focus();
    }
    function showSidebar() {
        if (narrow.matches) body.classList.add('drawer-open');
        else { body.classList.remove('sidebar-closed'); settings.set('sidebarClosed', null); }
        syncSidebar();
    }
    $('show-sidebar').addEventListener('click', () => { showSidebar(); $('hide-sidebar').focus(); });
    $('hide-sidebar').addEventListener('click', () => {
        if (narrow.matches) { closeDrawer(); return; }
        body.classList.add('sidebar-closed');
        settings.set('sidebarClosed', '1');
        syncSidebar();
        $('show-sidebar').focus();
    });
    $('scrim').addEventListener('click', closeDrawer);
    narrow.addEventListener('change', () => { body.classList.remove('drawer-open'); syncSidebar(); });

    const resizer = $('sidebar-resizer');
    resizer.addEventListener('pointerdown', (e) => {
        resizer.setPointerCapture(e.pointerId);
        body.classList.add('resizing');
        const move = (ev) => document.documentElement.style.setProperty('--sidebar-width', `${Math.min(480, Math.max(220, ev.clientX))}px`);
        resizer.addEventListener('pointermove', move);
        resizer.addEventListener('lostpointercapture', () => {
            resizer.removeEventListener('pointermove', move);
            body.classList.remove('resizing');
            settings.set('sidebarWidth', document.documentElement.style.getPropertyValue('--sidebar-width'));
        }, { once: true });
    });

    function renameChat(session, item) {
        const field = el('input', 'chat-rename');
        field.value = session.title;
        field.setAttribute('aria-label', 'Chat name');
        renaming = true;
        const finish = (keep) => {
            if (!renaming) return;
            renaming = false;
            const name = field.value.trim();
            if (keep && name && name !== session.title) { session.manualTitle = name; session.title = name; save(session); }
            renderChatList();
            showTitle();
        };
        field.onkeydown = (e) => {
            if (e.key === 'Enter' && !e.isComposing) finish(true);
            if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
        };
        field.onblur = () => finish(true);
        item.replaceChildren(field);
        field.focus();
        field.select();
    }

    function exportChat(session) {
        const name = session.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'chat';
        download(`${name}.md`, 'text/markdown', core.sessionToMarkdown(session, modelName));
    }

    function deleteChat(session) {
        confirmDialog('Delete chat?', `"${session.title}" will be permanently deleted.`, 'Delete', async () => {
            if (generation && generation.session === session) generation.controller.abort();
            sessions.delete(session.id);
            if (current === session) openChat(null);
            else renderChatList();
            try { await store.remove(session.id); }
            catch (e) { console.error(e); toast('The chat could not be deleted from storage.'); }
        });
    }

    function renderChatList() {
        if (renaming) return; // redrawn when the rename is done
        if (menu && chatList.contains(menu.anchor)) closeMenu(false);
        const list = sorted().filter((s) => core.matchesSearch(s, searchInput.value));
        const rows = [];
        let group = '';
        list.forEach((session) => {
            const g = core.dateGroup(session.timestamp, Date.now());
            if (g !== group) { group = g; rows.push(el('h2', '', g)); }
            const item = el('div', 'chat-item');
            const open = button('chat-open', session.title, () => openChat(session));
            open.title = session.title;
            if (session === current) { item.classList.add('current'); open.setAttribute('aria-current', 'true'); }
            const more = iconButton('more', `Options for ${session.title}`, () => {
                item.classList.add('menu-open');
                openMenu(more, [
                    { label: 'Rename', icon: 'edit', run: () => renameChat(session, item) },
                    { label: 'Export as Markdown', icon: 'download', run: () => exportChat(session) },
                    { label: 'Delete', icon: 'trash', danger: true, run: () => deleteChat(session) }
                ], () => item.classList.remove('menu-open'));
            });
            more.classList.add('chat-more');
            more.title = 'Options';
            more.setAttribute('aria-haspopup', 'menu');
            item.append(open, more);
            rows.push(item);
        });
        if (!rows.length) rows.push(el('p', 'list-empty', searchInput.value.trim() ? 'No chats found.' : 'Your chats will appear here.'));
        chatList.replaceChildren(...rows);
    }
    searchInput.addEventListener('input', renderChatList);
    chatList.addEventListener('scroll', () => closeMenu(false), { passive: true });

    /* ---------- Opening chats ---------- */

    function showTitle() {
        const empty = core.isEmptySession(current);
        $('chat-title').textContent = empty ? '' : current.title;
        document.title = empty ? 'Gizmo' : `${current.title} - Gizmo`;
        $('open-impact').hidden = !current.tokens;
        // Same number style as the impact estimate: a comma for decimals.
        $('token-count').textContent = current.tokens.toLocaleString('nl-NL');
    }

    /* ---------- Tools and reply options in the prompt bar ---------- */

    const TOOLS = [
        { key: 'webSearch', icon: 'globe', label: 'Search', title: 'Search the web and read links' },
        { key: 'googleMaps', icon: 'pin', label: 'Maps', title: 'Look up places in Google Maps (usually needs a paid key)' },
        { key: 'runCode', icon: 'code', label: 'Code', title: 'Run code for calculations and charts' }
    ];
    const toolsForModel = () => TOOLS.filter((t) => core.toolSupport(current.model)[t.key]);

    function toggleTool(tool) {
        current[tool.key] = !current[tool.key];
        if (!core.isEmptySession(current)) save(current);
        showBar();
    }

    const toolButtons = TOOLS.map((tool) => {
        const b = button('bar-btn', undefined, () => toggleTool(tool));
        b.append(icon(tool.icon), el('span', '', tool.label));
        b.title = tool.title;
        b.setAttribute('aria-label', tool.title);
        $('tool-row').append(b);
        return b;
    });
    // Narrow windows have one button for all tools.
    $('tools').addEventListener('click', () => {
        openMenu($('tools'), toolsForModel().map((t) => ({ label: t.title.replace(/ \(.*/, ''), icon: t.icon, checked: current[t.key], run: () => toggleTool(t) })), undefined, undefined, true);
    });

    const storedTemperature = () => { const t = settings.get('temperature', null); return t === null ? null : parseFloat(t); };
    const formatTemperature = (t) => t.toLocaleString('nl-NL', { minimumFractionDigits: 1 });

    function showBar() {
        const usable = toolsForModel();
        TOOLS.forEach((tool, i) => {
            const on = !!current[tool.key];
            toolButtons[i].hidden = !usable.includes(tool);
            toolButtons[i].classList.toggle('on', on);
            toolButtons[i].setAttribute('aria-pressed', String(on));
        });
        const active = usable.filter((t) => current[t.key]).map((t) => t.label);
        $('tools').classList.toggle('on', active.length > 0);
        $('tools').title = active.length ? `Tools: ${active.join(', ')}` : 'Tools';
        $('tools').setAttribute('aria-label', $('tools').title);

        const hasLevels = core.thinkingLevels(current.model).length > 0;
        const level = core.thinkingFor(current.model, settings.get('thinking', ''));
        const temperature = core.hasTemperature(current.model) ? storedTemperature() : null;
        const shown = [];
        if (hasLevels) shown.push(level ? level.label : 'Auto');
        if (temperature !== null) shown.push(formatTemperature(temperature));
        const b = $('reply-options');
        b.replaceChildren(icon(hasLevels ? 'thinking' : 'settings'), el('span', '', shown.join(' · ') || 'Auto'));
        b.classList.toggle('auto', !level && temperature === null);
        b.title = [hasLevels && `Thinking: ${level ? level.label : 'Auto'}`, temperature !== null && `Temperature: ${formatTemperature(temperature)}`].filter(Boolean).join(', ') || 'Reply options';
        b.setAttribute('aria-label', b.title);
    }

    function temperatureControl() {
        const box = el('div', 'menu-setting');
        const row = el('div', 'inline');
        const label = el('label', '', 'Temperature');
        const value = el('output');
        const slider = el('input');
        Object.assign(slider, { type: 'range', min: '0', max: '2', step: '0.1', id: 'temperature' });
        label.htmlFor = value.htmlFor = slider.id;
        const show = () => {
            const t = storedTemperature();
            slider.value = t === null ? '1' : String(t);
            value.textContent = t === null ? 'Auto' : formatTemperature(t);
            reset.hidden = t === null;
            showBar();
        };
        const reset = button('', 'Reset', () => { settings.set('temperature', null); show(); slider.focus(); });
        reset.setAttribute('aria-label', 'Reset temperature');
        slider.oninput = () => { settings.set('temperature', slider.value); show(); };
        row.append(label, value, reset);
        box.append(row, slider);
        show();
        return box;
    }

    $('reply-options').addEventListener('click', () => {
        const items = [];
        const levels = core.thinkingLevels(current.model);
        if (levels.length) {
            const chosen = core.thinkingFor(current.model, settings.get('thinking', ''));
            items.push({ heading: 'Thinking' });
            [{ value: '', label: 'Auto' }, ...levels].forEach((level) => items.push({
                label: level.label,
                checked: level.value === (chosen ? chosen.value : ''),
                run() { settings.set('thinking', level.value); showBar(); }
            }));
        }
        items.push({ node: core.hasTemperature(current.model) ? temperatureControl() : el('p', 'menu-note', 'Google sets the temperature for this model.') });
        openMenu($('reply-options'), items, undefined, 'Reply options');
    });

    function openChat(session) {
        editingId = null;
        // A new chat is only stored once it has a message.
        current = session || core.createSession(settings.get('selectedModel', core.DEFAULT_MODEL));
        settings.set('gizmo_current_id', session ? session.id : null);
        checkModel();
        renderChat(true);
        renderChatList();
        scrollToBottom(false);
        if (body.classList.contains('drawer-open')) closeDrawer();
        if (!touchOnly) input.focus();
    }
    $('new-chat').addEventListener('click', () => openChat(null));
    $('new-chat-top').addEventListener('click', () => openChat(null));

    /* ---------- Scrolling ---------- */

    // While the reader is at the end, stay there as content or the input box grows. Once they scroll up, leave them be.
    let following = true;
    let lastTop = 0;
    let lastSize = '';
    const size = () => `${scroller.scrollHeight},${scroller.clientHeight}`;
    const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    const showJump = () => { $('to-bottom').hidden = following || atEnd(); };
    function scrollToBottom(smooth) {
        following = true;
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
        showJump();
    }
    scroller.addEventListener('scroll', () => {
        if (atEnd()) following = true;
        else if (scroller.scrollTop < lastTop - 1 && size() === lastSize) following = false; // not just a layout shift
        lastTop = scroller.scrollTop;
        showJump();
    }, { passive: true });
    const sizes = new ResizeObserver(() => {
        if (following) scroller.scrollTop = scroller.scrollHeight;
        lastSize = size();
        showJump();
    });
    sizes.observe(scroller);
    sizes.observe(log);
    $('to-bottom').addEventListener('click', () => scrollToBottom(true));

    // Browsers that lay the keyboard over the page (iOS) need the app to shrink to what is still visible.
    if (window.visualViewport) {
        const fit = () => {
            const keyboard = visualViewport.scale < 1.05 && innerHeight - visualViewport.height > 100;
            document.documentElement.style.setProperty('--app-height', keyboard ? `${visualViewport.height}px` : '100dvh');
            if (keyboard) window.scrollTo(0, 0);
        };
        visualViewport.addEventListener('resize', fit);
    }

    /* ---------- Messages ---------- */

    // Replaces only what changed, so text selections and earlier blocks survive while a reply streams in.
    function updateHtml(target, html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const next = [...template.content.childNodes];
        const old = [...target.childNodes];
        let same = 0;
        while (same < next.length && same < old.length && old[same].isEqualNode(next[same])) same += 1;
        old.slice(same).forEach((n) => n.remove());
        target.append(...next.slice(same));
    }

    function fillReply(box, node) {
        const active = !!generation && generation.node === node;
        const text = core.nodeText(node);
        if (node.isError) {
            const error = el('div', 'error');
            error.setAttribute('role', 'alert');
            const actions = el('div', 'error-actions');
            actions.append(button('btn', 'Try again', () => startReply(node.parentId)));
            if (/Settings/.test(text)) actions.append(button('btn', 'Open settings', openSettings));
            error.append(el('p', '', text), actions);
            box.replaceChildren(error);
            return;
        }
        if (active && !text) {
            // Thought summaries come in sections. The latest heading says what the model is doing.
            const step = [...(node.thoughts || '').matchAll(/^\*\*(.+?)\*\*\s*$/gm)].pop();
            box.replaceChildren(el('div', 'waiting', (step && step[1]) || generation.status || 'Thinking'));
            return;
        }
        let prose = box.querySelector(':scope > .prose');
        if (!prose) { prose = el('div', 'prose'); box.replaceChildren(prose); }
        while (prose.nextSibling) prose.nextSibling.remove();
        if (text) updateHtml(prose, render.markdown(text));
        else prose.remove();
        fillThoughts(box, node);
        if (active) return;
        if (node.attachments) box.append(messageFiles(node));
        if (node.notice) box.append(el('p', 'notice', node.notice));
        box.append(render.sources(node));
    }

    function fillThoughts(box, node) {
        if (!node.thoughts) return;
        let details = box.querySelector(':scope > .thoughts');
        if (!details) {
            details = el('details', 'thoughts');
            const summary = el('summary', '', 'Thoughts');
            summary.append(icon('down'));
            details.append(summary, el('div', 'prose'));
            box.prepend(details);
        }
        if (Number(details.dataset.length) === node.thoughts.length) return;
        details.dataset.length = node.thoughts.length;
        updateHtml(details.lastChild, render.markdown(node.thoughts));
    }

    function fileCard(name) {
        const card = el('div', 'file-card');
        card.title = name;
        card.append(icon('file'), el('span', '', name));
        return card;
    }

    function messageFiles(node) {
        const row = el('div', 'message-files');
        const isImage = (a) => a.kind === 'image';
        [...node.attachments.filter(isImage), ...node.attachments.filter((a) => !isImage(a))].forEach((a) => {
            if (isImage(a)) {
                const b = button('image-btn', undefined, () => { $('large-image').src = img.src; $('large-image').alt = a.name; $('image-dialog').showModal(); });
                b.setAttribute('aria-label', `Enlarge ${a.name}`);
                const img = el('img');
                img.src = `data:${a.mimeType};base64,${a.data}`;
                img.alt = '';
                b.append(img);
                row.append(b);
            } else row.append(fileCard(a.name));
        });
        node.attachments.filter((a) => a.excluded).forEach((a) => row.append(el('p', 'file-note', `Google rejected ${a.name}, so it is no longer sent.`)));
        return row;
    }

    function versionButtons(node, siblings) {
        const index = siblings.indexOf(node.id);
        const nav = el('div', 'versions');
        const step = (name, label, target) => {
            const b = iconButton(name, label, () => {
                current.currentLeafId = core.latestLeaf(current, siblings[target]);
                editingId = null;
                save(current);
                renderChat();
            });
            b.disabled = !siblings[target];
            return b;
        };
        nav.append(step('left', 'Previous version', index - 1), el('span', '', `${index + 1}/${siblings.length}`), step('right', 'Next version', index + 1));
        return nav;
    }

    function setSpeakButton(b, on) {
        b.replaceChildren(icon(on ? 'stop' : 'listen'));
        b.title = on ? 'Stop listening' : 'Listen';
        b.setAttribute('aria-label', b.title);
    }
    function stopSpeaking() {
        if (!speaking) return;
        setSpeakButton(speaking, false);
        speaking = null;
        speechSynthesis.cancel();
    }
    function speak(b, text) {
        const same = speaking === b;
        stopSpeaking();
        if (same) return;
        const utterance = new SpeechSynthesisUtterance(render.plainText(text));
        speaking = b;
        setSpeakButton(b, true);
        utterance.onend = utterance.onerror = () => { if (speaking === b) stopSpeaking(); };
        speechSynthesis.speak(utterance);
    }

    function messageBar(node, siblings, isLast) {
        const bar = el('div', 'message-bar');
        const text = core.nodeText(node);
        if (siblings.length > 1) bar.append(versionButtons(node, siblings));
        if (text && !node.isError) {
            bar.append(iconButton('copy', 'Copy', (b) => {
                copyText(node.role === 'user' ? text : render.plainText(text), () => {
                    b.replaceChildren(icon('check'));
                    setTimeout(() => b.replaceChildren(icon('copy')), 1500);
                });
            }));
            if ('speechSynthesis' in window) bar.append(iconButton('listen', 'Listen', (b) => speak(b, text)));
        }
        if (node.role === 'user') bar.append(iconButton('edit', 'Edit', () => { editingId = node.id; renderChat(); }));
        if (isLast && !node.isError) {
            bar.append(iconButton('retry', node.role === 'model' ? 'Regenerate' : 'Get a reply', () => startReply(node.role === 'model' ? node.parentId : node.id)));
        }
        if (node.role === 'model') bar.append(el('span', 'used-model', modelName(node.model)));
        return bar;
    }

    function editor(node) {
        const box = el('div', 'edit-box');
        const area = el('textarea');
        area.value = core.nodeText(node);
        area.setAttribute('aria-label', 'Edit message');
        const close = () => { editingId = null; renderChat(); };
        const commit = (send) => {
            const text = area.value.trim();
            if (!text && !node.attachments) { area.focus(); return; }
            if (send && !readyToSend()) return;
            const extra = node.attachments ? { attachments: node.attachments } : {};
            const copy = core.addChild(current, core.createNode('user', text, node.parentId, extra));
            editingId = null;
            if (send) startReply(copy.id);
            else { save(current); renderChat(); renderChatList(); }
        };
        const actions = el('div', 'edit-actions');
        actions.append(button('btn', 'Cancel', close), button('btn', 'Save', () => commit(false)), button('btn primary', 'Save and send', () => commit(true)));
        area.onkeydown = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); close(); }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) commit(true);
        };
        const fit = () => { area.style.height = '0'; area.style.height = `${Math.min(area.scrollHeight, 320)}px`; };
        area.oninput = fit;
        box.append(area, actions);
        requestAnimationFrame(() => { fit(); area.focus(); });
        return box;
    }

    function messageElement(node, siblings, isLast) {
        const message = el('article', `message ${node.role}`);
        message.setAttribute('aria-label', node.role === 'user' ? 'You' : 'Gizmo');
        if (node.attachments && node.role === 'user') message.append(messageFiles(node));
        if (node.id === editingId) { message.append(editor(node)); return message; }
        if (node.role === 'user') {
            const text = core.nodeText(node).trim();
            if (text) message.append(el('div', 'bubble', text));
        } else {
            const box = el('div', 'reply');
            fillReply(box, node);
            message.append(box);
        }
        if (!generation || generation.node !== node) message.append(messageBar(node, siblings, isLast));
        return message;
    }

    let drawn = new Map(); // message id -> { key, element }

    /* Draws the open chat. Messages that look the same keep their element, unless `fresh` is set. */
    function renderChat(fresh) {
        if (fresh) { stopSpeaking(); drawn = new Map(); }
        const path = core.getPath(current).slice(1);
        const next = new Map();
        const elements = path.map((node, i) => {
            const siblings = current.nodes[node.parentId].children;
            const isLast = i === path.length - 1;
            const active = !!generation && generation.node === node;
            const excluded = (node.attachments || []).filter((a) => a.excluded).length;
            const key = [siblings.length, isLast, node.id === editingId, excluded].join();
            const before = drawn.get(node.id);
            const reuse = before && before.key === key;
            const element = reuse ? before.element : messageElement(node, siblings, isLast);
            if (reuse && before.active && !active) { // the reply just finished
                fillReply(element.querySelector('.reply'), node);
                element.append(messageBar(node, siblings, isLast));
            }
            next.set(node.id, { key, element, active });
            return element;
        });
        drawn = next;
        // Moving an element drops its focus and scroll position, so only touch what is out of place.
        elements.forEach((e, i) => { if (log.children[i] !== e) log.insertBefore(e, log.children[i] || null); });
        while (log.children.length > elements.length) log.lastElementChild.remove();
        if (speaking && !speaking.isConnected) stopSpeaking();
        $('main').classList.toggle('empty', !path.length);
        showTitle();
        showSend();
    }

    log.addEventListener('click', (e) => {
        const copy = e.target.closest('.code-copy');
        if (copy) {
            copyText(copy.closest('.code-block').querySelector('pre').textContent, () => {
                copy.textContent = 'Copied';
                setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
            });
            return;
        }
        const link = e.target.closest('a');
        if (!link) return;
        e.preventDefault();
        if (!/^(https?|mailto):/i.test(link.href)) return;
        confirmDialog('Open external link?', link.href, 'Open', () => window.open(link.href, '_blank', 'noopener,noreferrer'), false);
    });

    /* ---------- Sending ---------- */

    function readyToSend() {
        if (generation) { toast('Wait for the current reply to finish, or stop it first.'); return false; }
        if (!apiKey()) { $('welcome-dialog').showModal(); return false; }
        return true;
    }

    function showSend() {
        const busy = !!generation;
        const label = busy ? 'Stop reply' : 'Send message';
        if (sendBtn.getAttribute('aria-label') !== label) {
            sendBtn.setAttribute('aria-label', label);
            sendBtn.replaceChildren(icon(busy ? 'stop' : 'arrow-up'));
        }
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
        fitInput();
        startReply(node.id);
        if (touchOnly) input.blur();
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
        generation = { session, node, controller: new AbortController(), status: '' };
        editingId = null;
        save(session); // also sets the title
        renderChat();
        renderChatList();
        scrollToBottom(false);
        generate(generation);
    }

    let frame = 0;
    function updateReply(gen) {
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            if (generation !== gen || current !== gen.session) return;
            const shown = drawn.get(gen.node.id);
            if (shown) fillReply(shown.element.querySelector('.reply'), gen.node);
        });
    }

    const FINISH_NOTES = {
        MAX_TOKENS: 'The reply reached the model\'s length limit.',
        SAFETY: 'Google\'s safety filter stopped this reply.',
        RECITATION: 'Google stopped this reply because it was too close to existing text.',
        PROHIBITED_CONTENT: 'Google stopped this reply because of its content policy.'
    };

    // Google's answers decide these, so they are only remembered until the page is closed or the key changes.
    const refusesSearch = new Set();     // models that cannot search with this key
    const thinkingLimits = new Map();    // model -> 1: no thought summaries, 2: no thinking options at all

    function countTokens(session, model, usage) {
        if (!usage) return;
        session.tokens += core.usageTotal(usage);
        session.energy += core.usageEnergy(model, usage);
    }

    function addSources(list, more) {
        more.forEach((s) => { if (!list.some((x) => x.uri === s.uri)) list.push(s); });
    }

    class SearchError extends Error {}

    // Has another Google model do the searching, for models that may not.
    async function searchWithHelper(gen, helper, path) {
        const found = { text: '', sources: [], searchEntry: '' };
        const request = core.buildRequest(path, { model: helper, limit: 4, tools: ['google_search', 'url_context'], instructions: core.SEARCH_INSTRUCTIONS, thinking: 'fastest', local: localDetails() });
        let usage = null;
        try {
            await api.stream(helper, request, apiKey(), gen.controller.signal, (event) => {
                if (event.error) throw new Error(event.error);
                found.text += event.text;
                if (event.usage) usage = event.usage;
                if (event.searchEntry) found.searchEntry = event.searchEntry;
                addSources(found.sources, event.sources);
            });
        } finally { countTokens(gen.session, helper, usage); }
        if (!found.text.trim()) throw new Error('The search returned nothing.');
        return found;
    }

    async function runAttempt(gen, attempt, path, urls) {
        const { session, node, controller } = gen;
        gen.status = attempt.search || attempt.helper || attempt.outside ? 'Searching the web'
            : attempt.linksOnly ? 'Reading links' : attempt.tools.includes('google_maps') ? 'Checking Google Maps' : '';
        updateReply(gen);
        let found = null;
        if (attempt.helper || attempt.outside) {
            try {
                found = attempt.helper ? await searchWithHelper(gen, attempt.helper, path)
                    : await api.searchOutside(core.nodeText(path[path.length - 1]), urls, settings.get('tavilyKey', ''), controller.signal);
            } catch (e) {
                if (controller.signal.aborted) throw e;
                console.warn('Search fallback failed', e);
                throw new SearchError(e.message);
            }
            gen.status = '';
            updateReply(gen);
        }

        const limit = thinkingLimits.get(node.model) || 0;
        const request = core.buildRequest(path, {
            model: node.model,
            limit: parseInt(settings.get('historyLimit', '10'), 10) || 0,
            context: found ? core.webContext(found.text) : '',
            tools: attempt.tools,
            instructions: settings.get('instructions', ''),
            thinking: limit > 1 ? '' : settings.get('thinking', ''),
            thoughts: !limit,
            temperature: storedTemperature(),
            local: localDetails(),
            location: place
        });

        let usage = null, finish = '', lastSave = Date.now();
        const sources = found ? [...found.sources] : [];
        if (found && found.searchEntry) node.searchEntry = found.searchEntry;
        try {
            await api.stream(node.model, request, apiKey(), controller.signal, (event) => {
                if (event.error) throw new api.ApiError(500, event.error);
                node.parts[0].text += event.text;
                if (event.thoughts) node.thoughts = (node.thoughts || '') + event.thoughts;
                if (event.images.length) node.attachments = [...(node.attachments || []), ...event.images];
                if (event.usage) usage = event.usage;
                if (event.searchEntry) node.searchEntry = event.searchEntry;
                finish = event.blockReason || event.finishReason || finish;
                addSources(sources, event.sources);
                if (event.text || event.thoughts) updateReply(gen);
                // So that a crash or reload keeps most of a long reply.
                if (Date.now() - lastSave > 3000) { lastSave = Date.now(); save(session); }
            });
        } finally {
            node.sources = sources;
            countTokens(session, node.model, usage);
        }
        if (finish && finish !== 'STOP') node.notice = FINISH_NOTES[finish] || `Google ended this reply early (${finish}).`;
        if (!core.nodeText(node) && !node.attachments) throw new Error(node.notice || 'The model sent an empty reply. Try again.');
    }

    const searchAdvice = () => `Google limits web search on free keys. ${settings.get('webProxy', '') === '1'
        ? 'The search outside Google did not work either.'
        : 'Turn off Search and try again, or allow searching outside Google in Settings.'}`;

    function explain(error, gen, tools) {
        if (error instanceof SearchError) return `${searchAdvice()}\n\n${error.message}`;
        if (error.badKey) return 'Google did not accept your API key. Check it in Settings.';
        if (error.status === 404) return `${modelName(gen.node.model)} is not available for your key. Pick another model and regenerate.`;
        if (tools.length && [400, 403, 429].includes(error.status)) {
            const advice = [];
            if (tools.includes('google_maps')) advice.push('Google Maps usually needs a paid key, so turn off Maps and try again.');
            else if (tools.includes('google_search')) advice.push(searchAdvice());
            else advice.push('You may have reached a limit. Turn off the tool or pick another model.');
            return `Google refused this message with its tools on. ${advice.join(' ')}\n\n${error.message}`;
        }
        if (error.status === 429) return `You have reached Google's usage limit for this model. Wait a minute or pick another model.\n\n${error.message}`;
        return error.message || 'Something went wrong.';
    }

    async function generate(gen) {
        const { session, node, controller } = gen;
        const path = core.getPath(session, node.parentId);
        const question = path[path.length - 1];
        const urls = core.extractUrls(core.nodeText(question));
        let attempts = core.toolAttempts({ chat: session, model: node.model, urls, helpers: core.searchHelpers(models), outside: settings.get('webProxy', '') === '1' });
        const { tools } = attempts[0];
        const mapsDropped = tools.includes('google_maps');
        // Skip a search that is known to be refused, unless there is nothing else to try.
        if (attempts.length > 1 && refusesSearch.has(node.model)) attempts = attempts.slice(1);
        let refusal = null;
        try {
            for (let i = 0; i < attempts.length; i++) {
                const attempt = attempts[i];
                try {
                    await runAttempt(gen, attempt, path, urls);
                    if (session.webSearch && !attempt.search) {
                        if (refusal && refusal.search) refusesSearch.add(node.model);
                        const notes = [node.notice];
                        if (attempt.helper) notes.push(`${modelName(attempt.helper)} did the web search for this reply.`);
                        if (attempt.outside) notes.push(`Google refused this search, so ${urls.length ? 'tavily.com read your links' : 'it went through tavily.com'}.`);
                        if (attempt.linksOnly) notes.push('Google Search was not available, so only the links in your message were read.');
                        if (mapsDropped) notes.push('Google Maps was not used.');
                        node.notice = notes.filter(Boolean).join(' ');
                    }
                    break;
                } catch (e) {
                    const untouched = !core.nodeText(node) && !controller.signal.aborted;
                    const step = thinkingLimits.get(node.model) || 0;
                    if (untouched && e.status === 400 && /think|thought/i.test(e.message) && step < 2) {
                        thinkingLimits.set(node.model, step + 1);
                        i -= 1; // the same attempt again, without the option Google objects to
                        continue;
                    }
                    const refused = untouched && !e.badKey && (e instanceof SearchError || [400, 403, 429].includes(e.status));
                    // The first refusal explains the most, unless a search outside Google failed too.
                    if (refused && !(e instanceof SearchError)) refusal = refusal || { error: e, search: attempt.search };
                    if (!refused || i === attempts.length - 1) throw (refused && refusal && !(e instanceof SearchError) ? refusal.error : e);
                }
            }
        } catch (e) {
            const hasText = !!core.nodeText(node);
            if (e.name === 'AbortError') {
                node.notice = hasText ? 'You stopped this reply.' : 'You stopped this reply before it started.';
            } else {
                console.error(e);
                const message = explain(e, gen, tools);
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
            if (current === session) renderChat();
            showSend();
            renderChatList();
            updateLocation();
        }
    }

    /* ---------- Details about this device ---------- */

    function localDetails() {
        const share = settings.get('shareDevice', '1') === '1';
        return core.localContext({
            date: new Date(),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            device: share && core.deviceName(navigator.userAgent, navigator.maxTouchPoints),
            language: share && navigator.language,
            location: place
        });
    }

    // Refreshed in the background, so a message never has to wait for it.
    let place = null;
    function updateLocation(onFail) {
        if (settings.get('shareLocation', '') !== '1') { place = null; return; }
        if (!navigator.geolocation) { if (onFail) onFail(); return; }
        const round = (n) => Math.round(n * 1000) / 1000;
        navigator.geolocation.getCurrentPosition(({ coords }) => {
            if (settings.get('shareLocation', '') === '1') place = { latitude: round(coords.latitude), longitude: round(coords.longitude) };
        }, (e) => {
            console.warn('Location not available', e.message);
            place = null;
            if (onFail) onFail();
        }, { maximumAge: 300000, timeout: 15000 });
    }

    sendBtn.addEventListener('click', () => { if (generation) generation.controller.abort(); else submit(); });
    input.addEventListener('keydown', (e) => {
        // On a touch keyboard Enter makes a new line, because Shift+Enter is hard to type there.
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchOnly) { e.preventDefault(); submit(); }
    });
    function fitInput() {
        input.style.height = '0';
        input.style.height = `${Math.max(24, Math.min(input.scrollHeight, 220))}px`;
        showSend();
    }
    input.addEventListener('input', fitInput);
    window.addEventListener('resize', fitInput);
    $('composer').addEventListener('click', (e) => { if (!e.target.closest('button, textarea')) input.focus(); });

    /* ---------- Attachments ---------- */

    function renderAttachments() {
        const items = attachments.map((a) => {
            const item = el('div', 'attachment');
            if (a.kind === 'image') {
                const img = el('img', 'thumb');
                img.src = `data:${a.mimeType};base64,${a.data}`;
                img.alt = a.name;
                img.title = a.name;
                item.append(img);
            } else item.append(fileCard(a.name));
            const remove = button('', undefined, () => { attachments = attachments.filter((x) => x !== a); renderAttachments(); input.focus(); });
            remove.setAttribute('aria-label', `Remove ${a.name}`);
            remove.append(icon('close'));
            item.append(remove);
            return item;
        });
        if (reading) { const wait = el('div', 'attachment'); wait.append(fileCard('Reading files')); items.push(wait); }
        $('attachments').replaceChildren(...items);
        $('attachments').hidden = !items.length;
        showSend();
    }

    async function addFiles(list) {
        const picked = [...list];
        if (!picked.length) return;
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

    $('add-files').addEventListener('click', () => $('file-input').click());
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

    /* ---------- Settings ---------- */

    const keyStatus = (text) => { $('key-status').textContent = text; };
    let keyCheck = 0;
    async function checkKey(value) {
        const check = ++keyCheck; // only the latest check may report
        const key = value.trim();
        settings.set('userApiKey', key);
        settings.set('gizmo_models', null);
        refusesSearch.clear();
        if (!key) { keyStatus('No key saved.'); return false; }
        keyStatus('Checking...');
        try {
            await refreshModels();
            if (check === keyCheck) keyStatus(`This key works. ${models.length} chat models available.`);
            return true;
        } catch (e) {
            if (check === keyCheck) keyStatus(e.status === 0 ? e.message : `Google did not accept this key: ${e.message}`);
            return false;
        }
    }
    $('set-key').addEventListener('input', (e) => { keyCheck += 1; settings.set('userApiKey', e.target.value.trim()); keyStatus(''); });
    $('set-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') checkKey(e.target.value); });
    $('set-key').addEventListener('change', (e) => checkKey(e.target.value));
    $('check-key').addEventListener('click', () => checkKey($('set-key').value));

    async function saveWelcomeKey() {
        const key = $('welcome-key').value;
        if (!key.trim()) { $('welcome-key').focus(); return; }
        $('welcome-dialog').close();
        if (await checkKey(key)) { toast('Your key works.'); if (!touchOnly) input.focus(); }
        else openSettings(true);
    }
    $('welcome-save').addEventListener('click', saveWelcomeKey);
    $('welcome-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveWelcomeKey(); });

    function openSettings(keepStatus) {
        if (body.classList.contains('drawer-open')) closeDrawer();
        $('set-key').value = apiKey();
        if (keepStatus !== true) keyStatus('Stored in this browser and only sent to Google.');
        const theme = settings.get('theme', '');
        document.querySelectorAll('input[name="theme"]').forEach((r) => { r.checked = r.value === theme; });
        $('set-memory').value = settings.get('historyLimit', '10');
        $('set-instructions').value = settings.get('instructions', core.DEFAULT_INSTRUCTIONS);
        $('set-device').checked = settings.get('shareDevice', '1') === '1';
        $('set-location').checked = settings.get('shareLocation', '') === '1';
        $('set-proxy').checked = settings.get('webProxy', '') === '1';
        $('set-tavily').value = settings.get('tavilyKey', '');
        $('tavily-row').hidden = !$('set-proxy').checked;
        $('settings-dialog').showModal();
        $('settings-dialog').querySelector('.dialog-body').scrollTop = 0;
    }
    $('open-settings').addEventListener('click', openSettings);
    document.querySelectorAll('input[name="theme"]').forEach((r) => r.addEventListener('change', () => { settings.set('theme', r.value); Gizmo.applyTheme(); }));
    $('set-memory').addEventListener('change', (e) => settings.set('historyLimit', e.target.value));
    $('set-instructions').addEventListener('input', (e) => {
        const text = e.target.value.trim();
        settings.set('instructions', text === core.DEFAULT_INSTRUCTIONS ? null : text);
    });
    $('reset-instructions').addEventListener('click', () => {
        settings.set('instructions', null);
        $('set-instructions').value = core.DEFAULT_INSTRUCTIONS;
    });
    $('set-device').addEventListener('change', (e) => settings.set('shareDevice', e.target.checked ? null : '0'));
    $('set-location').addEventListener('change', (e) => {
        settings.set('shareLocation', e.target.checked ? '1' : null);
        updateLocation(() => {
            settings.set('shareLocation', null);
            $('set-location').checked = false;
            toast('Your location is not available. Check whether your browser allows it for this page.');
        });
    });
    $('set-proxy').addEventListener('change', (e) => { settings.set('webProxy', e.target.checked ? '1' : null); $('tavily-row').hidden = !e.target.checked; });
    $('set-tavily').addEventListener('input', (e) => settings.set('tavilyKey', e.target.value.trim()));
    $('version').textContent = `Gizmo ${core.VERSION}`;

    $('export-all').addEventListener('click', () => {
        if (!sessions.size) { toast('There are no chats to export.'); return; }
        const backup = { app: 'gizmo-ai', version: core.VERSION, exported: new Date().toISOString(), sessions: sorted() };
        download(`gizmo-chats-${new Date().toISOString().slice(0, 10)}.json`, 'application/json', JSON.stringify(backup));
    });
    $('import-chats').addEventListener('click', () => $('import-input').click());
    $('import-input').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
            const found = core.parseBackup(await file.text());
            if (!found.length) { toast('That file has no Gizmo chats in it.'); return; }
            // Never overwrite a chat that is as new as the one in the file.
            const fresh = found.filter((s) => !sessions.has(s.id) || sessions.get(s.id).timestamp < s.timestamp)
                .filter((s) => !(generation && generation.session.id === s.id));
            await store.saveMany(fresh);
            fresh.forEach((s) => sessions.set(s.id, s));
            if (sessions.has(current.id)) openChat(sessions.get(current.id)); else renderChatList();
            const skipped = found.length - fresh.length;
            toast(`Imported ${fresh.length} chat${fresh.length === 1 ? '' : 's'}.${skipped ? ` ${skipped} already here.` : ''}`);
        } catch (err) {
            console.error(err);
            toast(err instanceof SyntaxError ? 'That file is not a Gizmo backup.' : 'The chats could not be imported.');
        }
    });
    $('delete-all').addEventListener('click', () => {
        confirmDialog('Delete all chats?', 'Every chat in this browser will be permanently deleted. Export them first if you want a copy.', 'Delete all', async () => {
            if (generation) generation.controller.abort();
            sessions.clear();
            openChat(null);
            try { await store.clear(); toast('All chats deleted.'); }
            catch (e) { console.error(e); toast('The chats could not be deleted from storage.'); }
        });
    });

    $('open-impact').addEventListener('click', () => {
        const power = current.energy;
        const water = power * core.ML_PER_WH;
        const charges = power / 15;
        const bottles = water / 500;
        $('power-value').textContent = core.formatUnit(power, 'Wh');
        $('water-value').textContent = core.formatUnit(water, 'ml');
        $('power-ref').textContent = charges < 0.1 ? 'less than 10% of a phone charge'
            : charges < 1 ? `about ${Math.round(charges * 100)}% of a phone charge`
                : `about ${Math.round(charges)} phone charge${charges >= 1.5 ? 's' : ''}`;
        $('water-ref').textContent = bottles < 0.01 ? 'a few drops'
            : bottles < 0.1 ? 'a sip'
                : bottles < 1 ? `about ${Math.round(bottles * 100)}% of a 500 ml bottle`
                    : `about ${bottles.toFixed(1).replace('.0', '').replace('.', ',')} bottles of 500 ml`;
        $('impact-dialog').showModal();
    });

    /* ---------- Start ---------- */

    // Another tab changed a chat: pick up its version.
    async function onExternalChange(message) {
        if (message.type === 'cleared') sessions.clear();
        else if (message.type === 'removed') sessions.delete(message.id);
        else {
            if (generation && generation.session.id === message.id) return;
            const session = await store.get(message.id);
            if (session && !Number.isFinite(session.energy)) session.energy = core.estimateEnergy(session); // a tab with an older version
            if (session) sessions.set(session.id, session);
        }
        const replaced = sessions.get(current.id);
        if (replaced && replaced !== current && !editingId) {
            const top = scroller.scrollTop;
            const follow = following;
            current = replaced;
            showModel();
            renderChat(true);
            if (follow) scrollToBottom(false); else scroller.scrollTop = top;
        } else if (!replaced && !core.isEmptySession(current)) openChat(null);
        renderChatList();
    }

    const width = settings.get('sidebarWidth', '');
    if (/^\d+(\.\d+)?px$/.test(width)) document.documentElement.style.setProperty('--sidebar-width', `${Math.min(480, Math.max(220, parseFloat(width)))}px`);
    if (settings.get('sidebarClosed', '')) body.classList.add('sidebar-closed');
    syncSidebar();

    try {
        await store.init(onExternalChange);
        (await store.all()).forEach((s) => {
            if (!Number.isFinite(s.energy)) s.energy = core.estimateEnergy(s);
            sessions.set(s.id, s);
        });
    } catch (e) {
        console.error(e);
        toast('Chats cannot be saved in this browser mode. They will be lost when you close this tab.');
    }
    sessions.forEach((s) => { s.title = core.sessionTitle(s); });
    // A reply that was still coming in when the page closed.
    sessions.forEach((s) => Object.values(s.nodes).forEach((n) => {
        if (n.role === 'model' && !core.nodeText(n) && !n.notice) n.notice = 'This reply was interrupted.';
    }));

    updateLocation();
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
        const use = async () => { if (!(await checkKey(linkKey))) openSettings(true); };
        if (apiKey()) confirmDialog('Replace API key?', 'This link contains a different API key. Use it instead of your saved one?', 'Replace key', use, false);
        else use();
    } else if (!apiKey()) $('welcome-dialog').showModal();
    else if (staleModels) refreshModels().catch((e) => console.warn('Model list not refreshed', e));

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Offline support unavailable', e));
    }
});
