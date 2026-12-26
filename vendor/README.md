# Bundled libraries

Gizmo ships its libraries instead of loading them from a CDN, so it works offline and makes no third-party requests to start up. Licences are in `licenses/`.

| Library | Version | Used for |
| --- | --- | --- |
| marked | 18.4.4 | Markdown |
| DOMPurify | 3.5.2 | HTML sanitising |
| KaTeX | 0.19.2 | Math |
| highlight.js | 11.13.0 | Code highlighting (common languages) |
| pdf.js | 3.11.174 | Reading PDF text (loaded on demand). Last release that works without ES modules, so opening `index.html` directly keeps working. Always call it with `isEvalSupported: false` (CVE-2024-4367). |
| mammoth | 1.13.1 | Reading .docx text (loaded on demand) |

After updating a file here, raise `VERSION` in `sw.js`.
