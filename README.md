# Gizmo AI 💬

**A local, free, and multimodal web client for Google's Gemini models.**

Gizmo AI is a chat interface with a native, Apple-like look. It runs entirely in your browser and connects directly to the Google Gemini API. There is no backend, no account, no tracking and nothing to build.

🔗 **Live Demo:** https://yuri2967.github.io/Gizmo-AI/

---

## What's new in v3.1

A rebuilt interface:

*   Replies use the full reading width, and the input bar never covers the chat.
*   Text you select stays selected while a reply is coming in, and the page stays put when you scroll up.
*   Everything has one clear place: chat options behind **⋯**, all preferences under **Settings**.
*   Light, dark or system theme.
*   On phones: a slide-in chat list, larger buttons, and Enter starts a new line.

## What's new in v3.0

*   **Always current models:** the model menu is loaded from Google with your key. When Google retires a model, your chat moves to one that works.
*   **Private web search:** search and link reading use Google's own tools, and only when Search is on. v2 sent some messages through public proxies automatically. That is now an option in Settings, off by default.
*   **Room for your chats:** chats are stored in IndexedDB instead of the roughly 5 MB of localStorage. Your v2 chats are moved over the first time you open v3.
*   **Search, export and import** your chats.
*   **Code blocks** with syntax highlighting and a copy button.
*   **Settings window** with custom instructions, thinking level and temperature.
*   **Several files per message**, and PDFs that Gemini reads in full, scans and figures included.
*   **Installable app** that opens offline. Chatting still needs a connection.
*   **Stop button**, better keyboard and phone support, and no more lost attachments when a request fails.

---

## Features

### 🖥️ Interface
*   Light and dark themes, and a resizable sidebar with chats grouped by date.
*   Keyboard shortcuts: Ctrl/⌘ + K searches your chats, Ctrl/⌘ + Shift + O starts a new one.
*   Edit messages, regenerate replies, and switch between versions of a conversation.
*   Inputs are marked so that password managers leave them alone.

### 🧠 Conversations
*   Each chat remembers its own model and web search setting.
*   Replies stream in as they are written.
*   Choose how much of the chat is sent along: the last 4, 10 or 20 messages, or everything.

### 🔬 Rendering and tools
*   Markdown, tables, highlighted code and LaTeX math ($CO_2$, $\sqrt{x}$).
*   Copy or listen to any message as plain text.
*   Attach, drop or paste images, PDFs, Word documents, text and code, up to 14 MB per message.

### 🌱 Environmental awareness
*   A rough estimate of the power and water used by each chat, with everyday comparisons. Click the token count at the top of a chat.

---

## Getting Started

1.  Open the [live demo](https://yuri2967.github.io/Gizmo-AI/), or download this repository and open `index.html`.
2.  Get a free or paid API key from **[Google AI Studio](https://aistudio.google.com/app/apikey)**.
3.  Paste it into the welcome window. You can change it later under **Settings**.

To install Gizmo as an app, open the live demo and choose *Install* (Chrome, Edge) or *Add to Home Screen / Dock* (Safari).

**Web search and free keys:** Google decides which keys and models may use Google Search, and newer Gemini models may need a paid key for it. If a search is refused, Gizmo says so.

---

## Privacy & Security

*   **Straight to Google:** your messages and API key go from your browser to Google, with no server in between. The one exception is the *public proxies* setting. If you turn it on, a search that Google refuses is retried through allorigins.win or corsproxy.io, which can then see your search text and the links in your message. They never get your API key.
*   **Stored on your device:** chats, settings and your API key stay in your browser. Exports never contain the key.
*   **No outside requests to start:** all libraries are bundled. Website icons next to search sources come from Google.
*   **Safe rendering:** HTML in replies is shown as text, output is sanitized, and a Content Security Policy limits what the page can load.
*   **Free keys:** if you use a free API key, Google may use your data to train its models. With a paid key it does not.

---

## Development

Plain HTML, CSS and JavaScript, without a build step.

| File | Purpose |
| --- | --- |
| `js/core.js` | Logic without a page: chat tree, v2 migration, requests, response parsing |
| `js/store.js` | Saving chats and settings |
| `js/render.js` | Markdown, math, code and sources |
| `js/files.js` | Reading attachments |
| `js/api.js` | Requests to Google and the optional proxies |
| `js/app.js` | The interface |
| `js/theme.js` | Sets the theme before the page is drawn |
| `sw.js` | Offline support |
| `vendor/` | Bundled libraries (marked, DOMPurify, KaTeX, highlight.js, pdf.js, mammoth) |

Run the tests with Node 20 or newer:

```bash
node --test tests/core.test.js
```

Licensed under the [GNU AGPL v3](LICENSE).
