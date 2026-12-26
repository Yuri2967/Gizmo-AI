/* Chats live in IndexedDB (v2 used localStorage, which is full after about 5 MB). Settings stay in localStorage. */
(function () {
    'use strict';
    const core = Gizmo.core;
    const LEGACY_KEY = 'gizmo_sessions';
    const MIGRATED_KEY = 'gizmo_v3_migrated';

    let db = null;
    let channel = null;

    const done = (request) => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });

    function open() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('gizmo', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('sessions', { keyPath: 'id' });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    // Resolves once the write is committed, not just accepted.
    function write(action) {
        if (!db) return Promise.reject(new Error('Chat storage is unavailable.'));
        return new Promise((resolve, reject) => {
            const tx = db.transaction('sessions', 'readwrite');
            tx.oncomplete = () => resolve();
            tx.onerror = tx.onabort = () => reject(tx.error || new Error('Saving failed.'));
            action(tx.objectStore('sessions'));
        });
    }

    const announce = (message) => { if (channel) channel.postMessage(message); };

    function readLegacy() {
        try { return JSON.parse(localStorage.getItem(LEGACY_KEY)) || {}; } catch (e) { return {}; }
    }

    /* The v2 copy is left in place so going back to v2 is possible, but a chat deleted here must be gone there too. */
    function forgetLegacy(id) {
        if (localStorage.getItem(LEGACY_KEY) === null) return;
        if (id === undefined) { localStorage.removeItem(LEGACY_KEY); return; }
        const legacy = readLegacy();
        delete legacy[id];
        localStorage.setItem(LEGACY_KEY, JSON.stringify(legacy));
    }

    const store = {
        async init(onExternalChange) {
            db = await open();
            if ('BroadcastChannel' in window) {
                channel = new BroadcastChannel('gizmo');
                channel.onmessage = (e) => onExternalChange(e.data);
            }
            if (!localStorage.getItem(MIGRATED_KEY)) {
                const chats = Object.values(readLegacy()).map((s) => core.normalizeSession(s, core.impactMultiplier)).filter(Boolean);
                if (chats.length) await write((os) => chats.forEach((s) => os.put(s)));
                localStorage.setItem(MIGRATED_KEY, '1');
            }
        },
        async all() { return db ? done(db.transaction('sessions').objectStore('sessions').getAll()) : []; },
        async get(id) { return db ? done(db.transaction('sessions').objectStore('sessions').get(id)) : undefined; },
        async save(session) {
            await write((os) => os.put(session));
            announce({ type: 'saved', id: session.id });
        },
        async saveMany(sessions) {
            await write((os) => sessions.forEach((s) => os.put(s)));
            sessions.forEach((s) => announce({ type: 'saved', id: s.id }));
        },
        async remove(id) {
            forgetLegacy(id);
            await write((os) => os.delete(id));
            announce({ type: 'removed', id });
        },
        async clear() {
            forgetLegacy();
            await write((os) => os.clear());
            announce({ type: 'cleared' });
        }
    };

    const settings = {
        get(key, fallback) { const v = localStorage.getItem(key); return v === null ? fallback : v; },
        set(key, value) {
            if (value === null || value === undefined || value === '') localStorage.removeItem(key);
            else localStorage.setItem(key, String(value));
        }
    };

    Object.assign(Gizmo, { store, settings });
})();
