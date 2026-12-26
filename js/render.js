/* Turns model output into safe HTML. */
(function () {
    'use strict';
    const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function renderMath(tex, displayMode) {
        try { return katex.renderToString(tex, { displayMode, throwOnError: true }); }
        catch (e) { return `<span>${escapeHtml(tex)}</span>`; }
    }

    // Handled inside the Markdown parser so that dollar signs in code are left alone.
    const inlineMath = {
        name: 'inlineMath', level: 'inline',
        start(src) { const i = src.search(/\$|\\\(|\\\[/); return i < 0 ? undefined : i; },
        tokenizer(src) {
            const display = /^\$\$([\s\S]+?)\$\$/.exec(src) || /^\\\[([\s\S]+?)\\\]/.exec(src);
            if (display) return { type: 'inlineMath', raw: display[0], tex: display[1].trim(), display: true };
            const inline = /^\$(?![\s$])((?:\\.|[^$\n\\])+?)(?<!\s)\$(?!\d)/.exec(src) || /^\\\(([\s\S]+?)\\\)/.exec(src);
            if (inline) return { type: 'inlineMath', raw: inline[0], tex: inline[1].trim(), display: false };
        },
        renderer: (t) => renderMath(t.tex, t.display)
    };
    const blockMath = {
        name: 'blockMath', level: 'block',
        start(src) { const i = src.search(/\n {0,3}(?:\$\$|\\\[)/); return i < 0 ? undefined : i + 1; },
        tokenizer(src) {
            const m = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(src);
            if (m) return { type: 'blockMath', raw: m[0], tex: (m[1] || m[2]).trim() };
        },
        renderer: (t) => renderMath(t.tex, true)
    };

    let highlighting = true;

    const parser = new marked.Marked({
        gfm: true,
        extensions: [inlineMath, blockMath],
        renderer: {
            // HTML in a reply is shown as text, never run or styled.
            html: ({ text }) => escapeHtml(text),
            // Loading a remote image could leak chat content through its address, so link to it instead.
            image: ({ href, text }) => `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`,
            code({ text, lang }) {
                const name = (lang || '').trim().split(/\s+/)[0].toLowerCase();
                const known = name && hljs.getLanguage(name);
                const code = known && highlighting ? hljs.highlight(text, { language: name, ignoreIllegals: true }).value : escapeHtml(text);
                return `<div class="code-block"><div class="code-header"><span>${escapeHtml(name || 'text')}</span>` +
                    `<button type="button" class="code-copy">Copy</button></div><pre><code>${code}</code></pre></div>\n`;
            },
            table(token) {
                const cell = (c, tag) => `<${tag}${c.align ? ` align="${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
                const head = token.header.map((c) => cell(c, 'th')).join('');
                const rows = token.rows.map((r) => `<tr>${r.map((c) => cell(c, 'td')).join('')}</tr>`).join('');
                return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
            }
        }
    });

    function markdown(text, { streaming = false } = {}) {
        highlighting = !streaming; // re-highlighting on every chunk is slow in long replies
        const html = parser.parse((text || '').trim().replace(/\r\n?/g, '\n'));
        return DOMPurify.sanitize(html, { ADD_TAGS: ['semantics', 'annotation'], ADD_ATTR: ['encoding'], FORBID_TAGS: ['img', 'form'] });
    }

    function plainText(md) {
        const el = document.createElement('div');
        el.innerHTML = markdown(md);
        el.querySelectorAll('.katex-mathml, .code-header').forEach((n) => n.remove());
        return el.textContent.trim();
    }

    /* ---------- Sources ---------- */

    function host(source) {
        let name = '';
        try { name = new URL(source.uri).hostname.replace(/^www\./, ''); } catch (e) { /* keep empty */ }
        // Google Search results point at a redirect address and carry the real site in the title.
        if (/vertexaisearch|google\.com$/.test(name) && /^[\w-]+(\.[\w-]+)+$/.test(source.title)) return source.title;
        return name || 'Source';
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function favicon(source) {
        const img = el('img');
        img.src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host(source))}&sz=32`;
        img.width = img.height = 16;
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => { img.style.display = 'none'; };
        return img;
    }

    function chip(source, className) {
        const a = el('a', className);
        a.href = source.uri;
        a.title = source.title || source.uri;
        a.append(favicon(source), el('span', 'truncate', source.title || host(source)));
        return a;
    }

    function sources(node, onToggle) {
        const list = node.sources || [];
        const box = el('div', 'source-grounding-container');
        if (list.length) {
            const row = el('div', 'sources-top-row');
            row.append(chip(list[0], 'compact-main-chip'));
            if (list.length > 1) {
                const open = !!node.sourcesExpanded;
                const toggle = el('button', 'sources-toggle-pill');
                toggle.type = 'button';
                toggle.setAttribute('aria-expanded', String(open));
                toggle.setAttribute('aria-label', open ? 'Hide sources' : `Show all ${list.length} sources`);
                if (open) toggle.append(el('span', '', 'Close'));
                else {
                    const stack = el('span', 'source-icon-stack');
                    list.slice(1, 4).forEach((s) => { const i = el('span', 'stacked-icon'); i.append(favicon(s)); stack.append(i); });
                    if (list.length > 4) stack.append(el('span', 'stacked-more', `+${list.length - 4}`));
                    toggle.append(stack);
                }
                toggle.append(el('span', open ? 'expand-chevron open' : 'expand-chevron', '⌄'));
                toggle.onclick = onToggle;
                row.append(toggle);
            }
            box.append(row);
            if (node.sourcesExpanded && list.length > 1) {
                const rest = el('div', 'expanded-list');
                list.slice(1).forEach((s) => rest.append(chip(s, 'expanded-source-chip')));
                box.append(rest);
            }
        }
        if (node.searchEntry) {
            // Google asks apps to show its search suggestions as supplied. The sandbox keeps scripts off.
            const frame = el('iframe', 'search-entry');
            frame.title = 'Google Search suggestions';
            frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
            frame.srcdoc = `<base target="_blank"><style>body{margin:0}</style>${node.searchEntry}`;
            box.append(frame);
        }
        return box.childNodes.length ? box : null;
    }

    Object.assign(Gizmo, { render: { markdown, plainText, sources, el } });
})();
