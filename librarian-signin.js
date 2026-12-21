/* Librarian sign-in with the school PIN, then Supabase Auth email + password on that school's project,
   the same as Ledger and LevelUp staff. It sits next to "Sign in with Google" (Firebase), which is unchanged.
   Who may enter: an active app_access row for this school with app "library" and role librarian/admin/super_admin,
   or a Ledger admin/super_admin. After sign-in, library-cloud.js uses this same client for the library_* tables
   (backend migration 013). Needs school-connection.js and supabase-js. PINs and passwords are never stored. */
(function () {
    'use strict';
    const AUTH_STORAGE_KEY = 'libraryTracker.librarianAuth';
    const LIBRARY_ROLES = ['librarian', 'admin', 'super_admin'];
    const LEDGER_ADMIN_ROLES = ['admin', 'super_admin'];
    let client = null, connection = null, active = false, busy = false;
    const $ = id => document.getElementById(id);

    function setError(text) { $('librarianError').textContent = text || ''; }
    function setBusy(button, on, label) { busy = on; button.disabled = on; if (label) button.textContent = label; }

    function showStep(step) {
        $('librarianPinStep').hidden = step !== 'pin';
        $('librarianEmailStep').hidden = step !== 'email';
        if (step === 'email') $('librarianSchoolName').textContent = connection ? connection.schoolName : '';
    }

    function makeClient(conn) {
        return window.supabase.createClient(conn.url, conn.anonKey, {
            auth: { storageKey: AUTH_STORAGE_KEY, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
        });
    }

    function openPanel() {
        setError('');
        $('librarianSignin').hidden = false;
        $('librarianPinBtn').hidden = true;
        connection = window.SchoolConnection.restore();
        if (connection) { client = client || makeClient(connection); showStep('email'); $('librarianEmail').focus(); }
        else { showStep('pin'); $('librarianPin').focus(); }
    }

    function closePanel() {
        $('librarianSignin').hidden = true;
        $('librarianPinBtn').hidden = false;
        $('librarianPin').value = ''; $('librarianPassword').value = '';
        setError('');
    }

    async function connectPin(event) {
        event.preventDefault();
        if (busy) return;
        const pin = $('librarianPin').value.trim();
        if (!pin) { setError('Enter your school PIN.'); return; }
        const button = $('librarianPinSubmit');
        setBusy(button, true, 'Connecting…'); setError('');
        try {
            connection = await window.SchoolConnection.retrieve(pin);
            window.SchoolConnection.save(connection);
            client = makeClient(connection);
            showStep('email');
            $('librarianEmail').focus();
        } catch (e) {
            setError(e.message || 'Unable to retrieve a valid connection. Check your PIN and network, then try again.');
        } finally {
            $('librarianPin').value = '';
            setBusy(button, false, 'Connect');
        }
    }

    // Reads the signed-in user's own app_access rows (RLS lets a user read only their own).
    async function hasLibraryAccess(user) {
        const { data, error } = await client.from('app_access').select('app_name,app_role,is_active,school_id')
            .eq('user_id', user.id).eq('is_active', true);
        if (error) return { ok: false, reason: 'setup' };
        let school = null;
        try { const r = await client.rpc('ledger_school_id'); if (!r.error && r.data) school = r.data; } catch (_) { /* single-school project */ }
        const ok = (data || []).some(row => (!school || row.school_id === school) && (
            (row.app_name === 'library' && LIBRARY_ROLES.includes(row.app_role)) ||
            (row.app_name === 'ledger' && LEDGER_ADMIN_ROLES.includes(row.app_role))));
        return { ok, reason: ok ? '' : 'role' };
    }

    async function enterIfAllowed(user) {
        const access = await hasLibraryAccess(user);
        if (!access.ok) {
            await client.auth.signOut().catch(() => {});
            active = false;
            throw new Error(access.reason === 'setup'
                ? 'This school is not set up for librarian sign-in yet. Ask the school admin.'
                : 'This account is not a librarian for this school. Ask the school admin to give you Library access.');
        }
        active = true;
        closePanel(); // before opening the app, so an error while drawing the app cannot leave the form open
        const meta = user.user_metadata || {};
        window.enterApp({
            provider: 'supabase', uid: user.id, email: user.email,
            displayName: meta.full_name || meta.name || user.email,
            schoolName: connection ? connection.schoolName : ''
        });
    }

    async function signIn(event) {
        event.preventDefault();
        if (busy) return;
        const email = $('librarianEmail').value.trim(), password = $('librarianPassword').value;
        if (!email || !password) { setError('Enter your email and password.'); return; }
        if (!client) { showStep('pin'); setError('Connect to your school first.'); return; }
        const button = $('librarianSubmit');
        setBusy(button, true, 'Signing in…'); setError('');
        try {
            const { data, error } = await client.auth.signInWithPassword({ email, password });
            if (error) throw new Error(/invalid/i.test(error.message) ? 'Wrong email or password.' : error.message);
            await enterIfAllowed(data.user);
        } catch (e) {
            setError(e.message || 'Sign-in failed. Try again.');
        } finally {
            $('librarianPassword').value = '';
            setBusy(button, false, 'Sign in');
        }
    }

    function changeSchool() {
        if (client) client.auth.signOut().catch(() => {});
        window.SchoolConnection.clear();
        client = null; connection = null;
        setError('');
        showStep('pin');
        $('librarianPin').focus();
    }

    async function signOut() {
        active = false;
        if (client) await client.auth.signOut().catch(() => {});
    }

    // After a reload: a saved school and a live Supabase session go straight in, if still allowed.
    async function restore() {
        connection = window.SchoolConnection.restore();
        if (!connection || !window.supabase) return;
        client = makeClient(connection);
        try {
            const { data } = await client.auth.getSession();
            const user = data && data.session && data.session.user;
            // `state` is the main page script's global (a top-level let, so not on window).
            if (!user || (typeof state !== 'undefined' && state.currentUser)) return;
            await enterIfAllowed(user);
        } catch (e) { console.warn('Librarian session not restored:', e.message); }
    }

    function init() {
        $('librarianPinBtn').onclick = openPanel;
        $('librarianCancel').onclick = closePanel;
        $('librarianPinForm').onsubmit = connectPin;
        $('librarianEmailForm').onsubmit = signIn;
        $('librarianChangeSchool').onclick = changeSchool;
        $('librarianPinToggle').onclick = () => {
            const show = $('librarianPin').type === 'password';
            $('librarianPin').type = show ? 'text' : 'password';
            $('librarianPinToggle').textContent = show ? 'Hide' : 'Show';
        };
        restore();
    }

    window.LibrarianSignin = { signOut, isActive: () => active, getClient: () => (active ? client : null), getSchoolName: () => (connection ? connection.schoolName : '') };
    init();
})();
