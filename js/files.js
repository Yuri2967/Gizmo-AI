/* Reads picked, pasted and dropped files into attachments. */
(function () {
    'use strict';
    const TEXT_FILE = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|svg|html?|css|scss|js|mjs|jsx|ts|tsx|py|rb|php|c|h|cc|cpp|hpp|cs|java|kt|swift|go|rs|sh|sql|r|lua|log|tex)$/i;
    const API_IMAGES = ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'];

    const loading = {};
    function loadScript(src) {
        loading[src] = loading[src] || new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.onload = resolve;
            s.onerror = () => { delete loading[src]; s.remove(); reject(new Error('A required component could not be loaded.')); };
            document.head.append(s);
        });
        return loading[src];
    }

    const toBase64 = (blob) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1] || '');
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });

    async function toPng(file) {
        const bitmap = await createImageBitmap(file);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Image could not be converted.'))), 'image/png'));
    }

    async function pdfText(file) {
        await loadScript('vendor/pdf.min.js');
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
        const task = pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false });
        try {
            const pdf = await task.promise;
            const pages = [];
            for (let i = 1; i <= pdf.numPages; i++) {
                const content = await (await pdf.getPage(i)).getTextContent();
                pages.push(content.items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('').trim());
            }
            return pages.join('\n\n').trim();
        } finally { task.destroy(); }
    }

    async function read(file) {
        const name = file.name || 'pasted file';
        if (/\.docx$/i.test(name)) {
            await loadScript('vendor/mammoth.min.js');
            const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
            return { kind: 'text', name, mimeType: 'text/plain', text: result.value };
        }
        if (file.type === 'application/pdf' || /\.pdf$/i.test(name)) {
            // Gemini reads the PDF itself, scans and figures included. The text is for models that cannot.
            let text = '';
            try { text = await pdfText(file); } catch (e) {
                if (e && e.name === 'PasswordException') throw new Error('it is password protected');
                console.warn('PDF text extraction failed', e);
            }
            return { kind: 'pdf', name, mimeType: 'application/pdf', data: await toBase64(file), text };
        }
        // Before images: an SVG is an image to the browser, but the API only takes it as text.
        if (TEXT_FILE.test(name) || file.type.startsWith('text/') || file.type === 'application/json') {
            return { kind: 'text', name, mimeType: 'text/plain', text: await file.text() };
        }
        if (file.type.startsWith('image/')) {
            const blob = API_IMAGES.includes(file.type) ? file : await toPng(file);
            return { kind: 'image', name, mimeType: blob.type, data: await toBase64(blob) };
        }
        throw new Error('this file type is not supported');
    }

    const sizeOf = (a) => (a.data ? a.data.length * 0.75 : a.text.length);

    Object.assign(Gizmo, { files: { read, sizeOf } });
})();
