/* School connection by PIN, copied from Ledger's school-connection.js (same PIN service,
   same checks) with a Library Tracker cache key. PINs are never cached or logged. */
(function (root) {
    'use strict';
    const endpoint = 'https://expressjs-api-intranet-nameserver.onrender.com/api/config/get';
    const cacheKey = 'libraryTracker.connection.v2';
    function normalize(config, name) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid connection configuration.');
        const first = fields => fields.map(field => config[field]).find(value => typeof value === 'string' && value.trim());
        const rawUrl = first(['url', 'projectUrl', 'supabaseUrl', 'project_url']);
        const rawKey = first(['anonKey', 'apiKey', 'supabaseAnonKey', 'anon_key']);
        if (!rawUrl || !rawKey) throw new Error('Missing project URL or public browser key.');
        const url = rawUrl.trim().replace(/\/+$/, '').replace(/\/(rest|auth)\/v1$/, '').replace(/\/+$/, '');
        let parsed;
        try { parsed = new URL(url); } catch (_) { throw new Error('Invalid project URL.'); }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || url.includes('?') || url.includes('#') || parsed.pathname !== '/') {
            throw new Error('Project URL must be an HTTPS origin without credentials, query, fragment, or path.');
        }
        const anonKey = rawKey.trim();
        if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(anonKey)) {
            let payload;
            try {
                const parts = anonKey.split('.');
                if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
                const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
                payload = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')));
            } catch (_) { throw new Error('A public browser key is required.'); }
            if (payload.role !== 'anon') throw new Error('A public browser key is required.');
        }
        return { url: parsed.origin, anonKey, schoolName: typeof name === 'string' && name.trim() ? name.trim() : 'School Connection', version: 2 };
    }
    async function retrieve(pin) {
        if (typeof pin !== 'string' || !pin.trim()) throw new Error('Enter your school connection PIN.');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch(endpoint, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uuid: '', pin: pin.trim() }), signal: controller.signal,
                credentials: 'omit', referrerPolicy: 'no-referrer'
            });
            if (!response.ok) throw new Error();
            const body = await response.json();
            if (!body || body.success !== true) throw new Error();
            return normalize(body.config, body.name);
        } catch (_) {
            // Never surface service bodies/errors that might echo a PIN.
            throw new Error(controller.signal.aborted ? 'Connection request timed out. Please try again.' : 'Unable to retrieve a valid connection. Check your PIN and network, then try again.');
        } finally { clearTimeout(timer); }
    }
    function restore() {
        try {
            const cached = JSON.parse(localStorage.getItem(cacheKey));
            if (!cached || cached.version !== 2) return null;
            return normalize(cached, cached.schoolName);
        } catch (_) { return null; }
    }
    function save(connection) {
        try { localStorage.setItem(cacheKey, JSON.stringify(normalize(connection, connection.schoolName))); return true; }
        catch (_) { return false; }
    }
    function clear() { try { localStorage.removeItem(cacheKey); } catch (_) {} }
    root.SchoolConnection = { normalize, retrieve, restore, save, clear };
})(window);
