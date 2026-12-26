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

    // While a reply streams in, finished code blocks are parsed again and again. Colour each one once.
    const highlighted = new Map();
    function highlight(code, language) {
        if (!language || !hljs.getLanguage(language) || code.length > 30000) return escapeHtml(code);
        const key = `${language}\n${code}`;
        if (!highlighted.has(key)) {
            if (highlighted.size > 200) highlighted.clear();
            highlighted.set(key, hljs.highlight(code, { language, ignoreIllegals: true }).value);
        }
        return highlighted.get(key);
    }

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
                return `<div class="code-block"><div class="code-head"><span>${escapeHtml(name || 'text')}</span>` +
                    `<button type="button" class="code-copy">Copy</button></div><pre tabindex="0"><code>${highlight(text, name)}</code></pre></div>\n`;
            },
            table(token) {
                const cell = (c, tag) => `<${tag}${c.align ? ` align="${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
                const head = token.header.map((c) => cell(c, 'th')).join('');
                const rows = token.rows.map((r) => `<tr>${r.map((c) => cell(c, 'td')).join('')}</tr>`).join('');
                return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
            }
        }
    });

    function markdown(text) {
        const html = parser.parse((text || '').trim().replace(/\r\n?/g, '\n'));
        return DOMPurify.sanitize(html, { ADD_TAGS: ['semantics', 'annotation'], ADD_ATTR: ['encoding'], FORBID_TAGS: ['img', 'form'] });
    }

    function plainText(md) {
        const el = document.createElement('div');
        el.innerHTML = markdown(md);
        el.querySelectorAll('.katex-mathml, .code-head').forEach((n) => n.remove());
        return el.textContent.trim();
    }

    /* ---------- Sources ---------- */

    const isPlace = (source) => /^https?:\/\/(maps\.google\.|www\.google\.[a-z.]+\/maps)/.test(source.uri);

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

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#i-${name}`);
        svg.append(use);
        return svg;
    }

    // The site's first letter stands in until its icon has loaded, or when it has none.
    function favicon(source) {
        const box = el('span', 'favicon', host(source).charAt(0).toUpperCase());
        box.setAttribute('aria-hidden', 'true');
        const img = el('img');
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.onload = () => box.replaceChildren(img);
        img.src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host(source))}&sz=32`;
        return box;
    }

    function sources(node) {
        const list = node.sources || [];
        const out = document.createDocumentFragment();
        if (list.length) {
            const details = el('details', 'sources');
            details.open = !!node.sourcesExpanded;
            details.ontoggle = () => { node.sourcesExpanded = details.open; };
            const summary = el('summary');
            const stack = el('span', 'favicons');
            stack.append(...list.slice(0, 3).map(favicon));
            summary.append(stack, `${list.length} source${list.length === 1 ? '' : 's'}`, icon('down'));
            const items = el('ul');
            list.forEach((s) => {
                const a = el('a');
                a.href = s.uri;
                const name = host(s);
                a.append(favicon(s), el('span', 'source-title', s.title || name));
                if (s.title && s.title !== name) a.append(el('span', 'source-host', isPlace(s) ? 'Google Maps' : name));
                const li = el('li');
                li.append(a);
                items.append(li);
            });
            details.append(summary, items);
            out.append(details);
        }
        if (node.searchEntry) {
            // Google asks apps to show its search suggestions as supplied. The sandbox keeps scripts off.
            const frame = el('iframe', 'search-entry');
            frame.title = 'Google Search suggestions';
            frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
            frame.srcdoc = `<base target="_blank"><style>body{margin:0}</style>${node.searchEntry}`;
            out.append(frame);
        }
        return out;
    }

    Object.assign(Gizmo, { render: { markdown, plainText, sources, el, icon } });
})();
