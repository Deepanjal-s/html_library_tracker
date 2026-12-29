/* Librarian screens on the school's own Supabase (backend migration 013: library_books, library_copies,
   library_loans, library_reservations). Used only when the librarian signed in with the school PIN + email
   (librarian-signin.js), which gives the Supabase client of the school found from the PIN. Row-level security
   decides what this account may read and change. Google (Firebase) sign-in keeps the older screens unchanged.
   This file keeps its own data and never writes this browser's lib_* data: the old saveData() would copy
   whatever is in state.books into localStorage, so school data is never put there.
   Students come from the school Ledger through three functions from backend migration 014: library_find_students
   (search as the librarian types), library_get_students (names for the student ids on loans and reservations) and
   library_count_students (one number for the dashboard count and "Total Students").
   They work for library-only librarians too, return only id / admission no. / name / class / section / roll no.,
   and nothing reads the students table directly.
   Needs library-import.js, library-csv.js, library-catalog-import.js, and the page's own state, toast(),
   setupAutocomplete(), downloadCSV() and Chart. */
(function () {
    'use strict';
    const L = window.LibraryImport, B = window.LibraryCatalogImport;
    const esc = L.escapeHtml;
    const $ = id => document.getElementById(id);
    const LOAN_COLS = 'id,copy_id,student_id,issued_at,due_at,returned_at,issued_by';
    const STATUS_LABEL = { available: 'available', borrowed: 'on loan', overdue: 'overdue', archived: 'archived', none: 'Out of stock' };
    const BADGE = { available: 'badge-available', borrowed: 'badge-borrowed', overdue: 'badge-archived', archived: 'badge-archived', none: 'badge-out' };

    let active = false, pendingImport = null, loadSeq = 0;
    const data = blank();
    function blank() {
        return { schoolId: null, userId: null, books: [], copies: [], openLoans: [], pastLoans: [], reservations: [], studentTotal: null, loaded: false };
    }

    const client = () => (window.LibrarianSignin && window.LibrarianSignin.getClient()) || null;
    async function q(request) {
        const { data: rows, error } = await request;
        if (error) throw error;
        return rows;
    }
    // Supabase gives at most 1,000 rows per request, so a long list is read page by page. A missing page of copies
    // would make their books look out of stock. The order must be the same every time: end it with a unique column.
    const PAGE_ROWS = 1000;
    async function qAll(build) {
        const all = [];
        for (;;) {
            const page = (await q(build().range(all.length, all.length + PAGE_ROWS - 1))) || [];
            all.push(...page);
            if (page.length < PAGE_ROWS) return all;
        }
    }
    function friendly(error) {
        const code = error && error.code, msg = String((error && error.message) || '');
        if (code === '23505') {
            if (/isbn/i.test(msg)) return 'A book with this ISBN already exists. Add a copy to that book instead.';
            if (/accession/i.test(msg)) return 'That accession number is already used.';
            if (/reservation/i.test(msg)) return 'This student already has an open reservation for this book.';
            if (/loan/i.test(msg)) return 'This copy is already on loan.';
            return 'This already exists.';
        }
        if (code === '42501' || /row-level security|permission denied|Library access required/i.test(msg)) return 'Your account does not have Library access for this school.';
        if (code === '23503') return 'This is still used by a loan or reservation.';
        if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'No connection to the school database. Check the internet and try again.';
        return msg || 'Something went wrong. Try again.';
    }
    function fail(error) { console.warn('Library cloud:', error && error.message); toast(friendly(error), 'error'); }

    // ---------- Loading ----------
    async function load() {
        const sb = client();
        if (!sb) throw new Error('Your librarian sign-in has ended. Sign in again.');
        const seq = ++loadSeq;
        if (!data.schoolId) data.schoolId = await q(sb.rpc('ledger_school_id'));
        if (!data.userId) { const { data: u } = await sb.auth.getUser(); data.userId = u && u.user ? u.user.id : null; }
        const [books, copies, openLoans, pastLoans, reservations, studentTotal] = await Promise.all([
            qAll(() => sb.from('library_books').select('id,title,author,isbn,tags,created_at').order('title').order('id')),
            qAll(() => sb.from('library_copies').select('id,book_id,accession_no,status,created_at').order('accession_no').order('id')),
            qAll(() => sb.from('library_loans').select(LOAN_COLS).is('returned_at', null).order('due_at').order('id')),
            q(sb.from('library_loans').select(LOAN_COLS).not('returned_at', 'is', null).order('returned_at', { ascending: false }).limit(300)),
            q(sb.from('library_reservations').select('id,book_id,student_id,status,loan_id,created_at,updated_at').order('created_at', { ascending: false }).limit(500)),
            countStudents(sb),
        ]);
        if (seq !== loadSeq) return;
        // Names for the students on these loans and reservations (library_get_students, 50 ids per call).
        await fillLabels([...(openLoans || []), ...(pastLoans || []), ...(reservations || [])].map(x => x.student_id));
        if (seq !== loadSeq) return;
        Object.assign(data, { books: books || [], copies: copies || [], openLoans: openLoans || [], pastLoans: pastLoans || [], reservations: reservations || [], studentTotal, loaded: true });
    }
    // Active students of this school (library_count_students, 014). Only a number; null when it cannot be counted
    // (no Library access 42501, function missing, or any other error), and then the page shows "—" as before.
    async function countStudents(sb) {
        try {
            const n = Number(await q(sb.rpc('library_count_students')));
            return Number.isFinite(n) && n >= 0 ? n : null;
        } catch (e) { console.warn('Library cloud: student count:', e && (e.code || e.message)); return null; }
    }

    // ---------- Students (backend migration 014) ----------
    const MIN_CHARS = 2, DEBOUNCE_MS = 250, ID_CHUNK = 50;
    const studentCache = new Map(); // id -> student, for this sign-in only (memory, never localStorage)
    const askedIds = new Set();     // ids already sent to library_get_students, so a missing one is not asked again
    let session = 0, studentProblem = null, listAllDenied = false;
    const PROBLEM_TEXT = {
        denied: 'This account does not have Library access for this school, so students cannot be looked up.',
        missing: 'Student search is not set up on the school database yet. Ask the admin to run migration 014.',
    };
    function lookupProblem(error) {
        const code = error && error.code, msg = String((error && error.message) || '');
        if (code === 'PGRST202' || code === '42883' || /could not find the function|function .* does not exist/i.test(msg)) return 'missing';
        if (code === '42501' || /Library access required|permission denied/i.test(msg)) return 'denied';
        return null;
    }
    function lookupError(error) {
        const problem = lookupProblem(error);
        if (problem) studentProblem = problem;
        console.warn('Library cloud: student lookup:', error && error.message);
        return problem ? PROBLEM_TEXT[problem] : friendly(error);
    }
    function remember(rows, sid) {
        return (rows || []).map(r => {
            const s = { id: r.id, admission: r.admission_number || '', name: r.name || '', class: [r.class, r.section].filter(Boolean).join(' ') };
            if (sid === session) studentCache.set(s.id, s);
            return s;
        });
    }
    async function findStudents(query, limit) {
        const sid = session;
        const rows = await q(client().rpc('library_find_students', { p_query: query, p_limit: limit || 20 }));
        if (sid === session) studentProblem = null;
        return remember(rows, sid);
    }
    async function fillLabels(ids) {
        const want = [...new Set(ids.filter(id => id && !studentCache.has(id) && !askedIds.has(id)))];
        const sb = client(), sid = session;
        if (!sb || !want.length) return;
        const chunks = [];
        for (let i = 0; i < want.length; i += ID_CHUNK) chunks.push(want.slice(i, i + ID_CHUNK));
        await Promise.all(chunks.map(async chunk => {
            chunk.forEach(id => askedIds.add(id));
            try { remember(await q(sb.rpc('library_get_students', { p_ids: chunk })), sid); }
            catch (e) { if (sid !== session) return; if (!lookupProblem(e)) chunk.forEach(id => askedIds.delete(id)); lookupError(e); }
        }));
    }
    // One search box: only the newest query's answer is shown, and nothing is sent below 2 characters.
    // allowEmpty: an empty box asks for the first 50 students, which only Library/Ledger admins may do.
    function makeSearch(render, allowEmpty) { return { render, allowEmpty, query: null, seq: 0, timer: null, status: 'idle', results: [], error: '' }; }
    function search(s, text) {
        const query = String(text || '').trim();
        if (query === s.query) return;
        s.query = query; clearTimeout(s.timer);
        const seq = ++s.seq, sid = session, listAll = query === '' && s.allowEmpty && !listAllDenied;
        s.results = [];
        if (query.length < MIN_CHARS && !listAll) { s.status = 'short'; return; }
        s.status = 'loading';
        s.timer = setTimeout(async () => {
            const current = () => seq === s.seq && sid === session;
            try {
                const rows = await findStudents(query, listAll ? 50 : 20);
                if (!current()) return; // a newer query (or a sign-out) came first
                s.results = rows; s.status = rows.length ? 'done' : 'none';
            } catch (e) {
                if (!current()) return;
                if (listAll && e && e.code === '22023') { listAllDenied = true; s.status = 'short'; }
                else { s.status = 'error'; s.error = lookupError(e); }
            }
            s.render();
        }, listAll ? 0 : DEBOUNCE_MS);
    }
    function searchNote(s) {
        if (s.status === 'loading') return 'Searching…';
        if (s.status === 'none') return 'No students found.';
        if (s.status === 'error') return s.error;
        return studentProblem ? PROBLEM_TEXT[studentProblem] : 'Type at least 2 letters of a name or admission number.';
    }
    const quickSearch = makeSearch(() => renderStudentsQuick(), true);
    const pageSearch = makeSearch(() => renderStudentsPage(), true);
    const pickSearch = makeSearch(() => renderPicker(), false);
    function resetStudents() {
        session++;
        studentCache.clear(); askedIds.clear(); studentProblem = null; listAllDenied = false;
        for (const s of [quickSearch, pageSearch, pickSearch]) { clearTimeout(s.timer); Object.assign(s, { query: null, seq: s.seq + 1, status: 'idle', results: [], error: '' }); }
    }

    // ---------- Derived views ----------
    const bookOf = id => data.books.find(b => b.id === id) || null;
    const copyOf = id => data.copies.find(c => c.id === id) || null;
    const openLoanOf = copyId => data.openLoans.find(l => l.copy_id === copyId) || null;
    function studentLabel(id) {
        const s = studentCache.get(id);
        return s ? `${s.name} (@${s.admission})` : `Student #${String(id || '').slice(0, 6)}`;
    }
    function loanState(loan) { return L.dueStatus(loan.due_at, loan.returned_at); }
    function copyStatus(copy) {
        if (copy.status === 'archived') return 'archived';
        const loan = openLoanOf(copy.id);
        if (!loan) return 'available';
        return loanState(loan) === 'overdue' ? 'overdue' : 'borrowed';
    }
    function freeCopies(bookId) { return data.copies.filter(c => c.book_id === bookId && c.status !== 'archived' && !openLoanOf(c.id)); }
    // Books with no active copy: none at all, or only archived ones. A copy on loan still counts as stock.
    function outOfStockIds() {
        const stocked = new Set(data.copies.filter(c => c.status !== 'archived').map(c => c.book_id));
        return new Set(data.books.filter(b => !stocked.has(b.id)).map(b => b.id));
    }
    // One row per physical copy (like one local book record), plus books that have no copy yet.
    function rows() {
        const withCopy = new Set(data.copies.map(c => c.book_id));
        const out = data.copies.map(c => {
            const book = bookOf(c.book_id) || { title: '(unknown book)', tags: [] };
            const loan = openLoanOf(c.id);
            return { copyId: c.id, bookId: c.book_id, accession: c.accession_no, title: book.title, author: book.author || '', isbn: book.isbn || '',
                tags: book.tags || [], status: copyStatus(c), loan, createdAt: c.created_at };
        });
        for (const b of data.books) if (!withCopy.has(b.id)) {
            out.push({ copyId: null, bookId: b.id, accession: '', title: b.title, author: b.author || '', isbn: b.isbn || '', tags: b.tags || [], status: 'none', loan: null, createdAt: b.created_at });
        }
        return out;
    }
    function badge(status, text) { return `<span class="badge ${BADGE[status] || 'badge-archived'}">${esc(text || STATUS_LABEL[status] || status)}</span>`; }
    function loanBadge(loan) {
        const s = loanState(loan);
        if (s === 'returned') return badge('available', `returned ${L.formatDate(loan.returned_at)}`);
        if (s === 'overdue') return badge('overdue', `overdue · due ${L.formatDate(loan.due_at)}`);
        return badge('borrowed', `${s === 'due-soon' ? 'due soon' : 'on loan'} · due ${L.formatDate(loan.due_at)}`);
    }
    const btn = (action, id, label, cls = 'btn-outline', title = '') => `<button type="button" class="btn btn-sm ${cls}" data-cloud-action="${action}" data-id="${esc(id)}"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
    function copyTitle(copyId) {
        const c = copyOf(copyId), b = c && bookOf(c.book_id);
        return b ? `${b.title}${c.accession_no ? ` (#${c.accession_no})` : ''}` : 'Unknown book';
    }

    // ---------- Dashboard ----------
    function renderDashboard() {
        const all = rows().filter(r => r.copyId && r.status !== 'archived');
        const onLoan = all.filter(r => r.status === 'borrowed' || r.status === 'overdue').length;
        $('statBooks').textContent = all.length;
        $('statBorrowed').textContent = onLoan;
        $('statAvailable').textContent = all.filter(r => r.status === 'available').length;
        const out = outOfStockIds().size;
        $('outOfStockNote').hidden = !out;
        $('outOfStockNote').textContent = out ? `${out} book title${out === 1 ? ' is' : 's are'} out of stock` : '';
        $('studentCount').textContent = data.studentTotal == null ? '' : `(${data.studentTotal})`;
        const overdue = data.openLoans.filter(l => loanState(l) === 'overdue').length;
        const events = [];
        for (const l of [...data.openLoans, ...data.pastLoans]) {
            events.push({ at: l.issued_at, icon: '📤', type: 'borrow', loan: l });
            if (l.returned_at) events.push({ at: l.returned_at, icon: '📥', type: 'return', loan: l });
        }
        events.sort((a, b) => new Date(b.at) - new Date(a.at));
        const box = $('recentActivity');
        const head = overdue ? `<div class="cloud-overdue-note" data-overdue-count="${overdue}">⚠️ ${overdue} overdue loan${overdue === 1 ? '' : 's'}</div>` : '';
        box.innerHTML = head + (events.length ? events.slice(0, 8).map(e => `<div style="padding:6px 0;border-bottom:1px solid var(--gray-100);font-size:13px;">
                ${e.icon} <strong>${esc(copyTitle(e.loan.copy_id))}</strong> → ${esc(studentLabel(e.loan.student_id))}
                <span class="text-muted text-sm">(${e.type})</span>
                <span class="text-muted text-sm" style="float:right;">${esc(new Date(e.at).toLocaleString())}</span></div>`).join('')
            : '<div class="empty-state"><div class="icon">📭</div>No recent activity</div>');
        renderStudentsQuick();
        refreshImportVisibility();
    }

    function renderStudentsQuick() {
        const box = $('studentQuickList');
        search(quickSearch, $('studentQuickSearch').value);
        if (quickSearch.status !== 'done') { box.innerHTML = `<div class="empty-state text-sm" data-student-note>${esc(searchNote(quickSearch))}</div>`; return; }
        box.innerHTML = quickSearch.results.map(s => `<div style="padding:4px 0;border-bottom:1px solid var(--gray-100);font-size:13px;display:flex;justify-content:space-between;">
                <span><span class="tag tag-@">@${esc(s.admission)}</span> ${esc(s.name)}</span><span class="text-muted text-sm">${esc(s.class)}</span></div>`).join('');
    }

    // ---------- Catalog ----------
    function renderCatalog() {
        const search = $('catalogSearch').value.toLowerCase(), filter = $('catalogFilter').value, sort = $('catalogSort').value;
        const out = outOfStockIds();
        let list = rows().filter(r => {
            const status = out.has(r.bookId) && filter === 'none' ? 'none' : r.status === 'overdue' ? 'borrowed' : r.status;
            if (filter !== 'all' && status !== filter) return false;
            if (!search) return true;
            const who = r.loan ? studentLabel(r.loan.student_id) : '';
            return [r.title, r.author, r.isbn, r.accession, who, ...r.tags].some(v => String(v || '').toLowerCase().includes(search));
        });
        const key = r => sort === 'createdAt' ? new Date(r.createdAt || 0).getTime() : String(r[sort] || '').toLowerCase();
        list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : String(a.accession).localeCompare(String(b.accession), undefined, { numeric: true })));
        // A book with only archived copies keeps one row per copy. The first row shown says "Out of stock" for the
        // whole book, and the "Out of stock" filter shows only that row, so each title is there once.
        const lead = new Map();
        for (const r of list) if (out.has(r.bookId) && !lead.has(r.bookId)) lead.set(r.bookId, r);
        const isLead = r => lead.get(r.bookId) === r;
        if (filter === 'none') list = list.filter(isLead);
        const body = $('catalogBody');
        if (!data.loaded) { body.innerHTML = '<tr><td colspan="6" class="text-center text-muted">Loading the school library…</td></tr>'; return; }
        if (!list.length) { body.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No books found.</td></tr>'; return; }
        body.innerHTML = list.map(r => {
            const tags = r.tags.map(t => `<span class="tag tag-#">#${esc(t)}</span>`).join(' ');
            const who = r.loan ? `${esc(studentLabel(r.loan.student_id))}<br><span class="text-muted text-sm">due ${esc(L.formatDate(r.loan.due_at))}</span>` : '—';
            const edit = btn('edit-book', r.bookId, '✏️', 'btn-outline', 'Edit book');
            const actions = isLead(r) ? [btn('add-copy', r.bookId, '+ Add copy', 'btn-primary'), edit] : [edit, btn('add-copy', r.bookId, '➕', 'btn-outline', 'Add a copy')];
            let status = badge(r.status);
            if (isLead(r) && r.copyId) {
                const n = data.copies.filter(c => c.book_id === r.bookId).length;
                status = `${badge('none')} ${status}${n > 1 ? `<br><span class="text-muted text-sm">All ${n} copies are archived</span>` : ''}`;
            }
            const blank = empty => empty ? ' class="cloud-blank"' : ''; // left out on phones
            if (r.status === 'available') actions.push(btn('issue', r.copyId, '📤', 'btn-primary', 'Issue'), btn('archive-copy', r.copyId, '📦', 'btn-danger', 'Archive copy'));
            if (r.status === 'borrowed' || r.status === 'overdue') actions.push(btn('return', r.loan.id, '📥', 'btn-warning', 'Return'));
            if (r.status === 'archived') actions.push(btn('restore-copy', r.copyId, '♻️', 'btn-outline', 'Restore copy'));
            return `<tr data-copy="${esc(r.copyId || '')}">
                <td><strong>${esc(r.title)}</strong>${r.accession ? `<br><span class="text-muted text-sm">Copy #${esc(r.accession)}</span>` : ''}${r.isbn ? `<br><span class="text-muted text-sm">ISBN: ${esc(r.isbn)}</span>` : ''}</td>
                <td${blank(!r.author)}>${esc(r.author || '—')}</td>
                <td>${status}</td>
                <td${blank(!tags)}>${tags || '—'}</td>
                <td${blank(!r.loan)}>${who}</td>
                <td class="cloud-actions">${actions.join(' ')}</td></tr>`;
        }).join('');
    }

    // The "Out of stock" filter is only there in the school-database mode.
    function setCatalogOptions(cloud) {
        const select = $('catalogFilter'), option = select.querySelector('option[value="none"]');
        if (cloud && !option) select.add(new Option(STATUS_LABEL.none, 'none'));
        else if (!cloud && option) option.remove(); // if it was chosen, the browser goes back to "All"
    }

    // ---------- Loans (Transactions page) ----------
    function renderTransactions() {
        const search = $('txSearch').value.toLowerCase(), filter = $('txFilter').value;
        const body = $('txBody');
        if (!data.loaded) { body.innerHTML = '<tr><td colspan="7" class="text-center text-muted">Loading loans…</td></tr>'; return; }
        const list = [...data.openLoans, ...data.pastLoans].filter(l => {
            const s = loanState(l);
            if (filter === 'open' && s === 'returned') return false;
            if (filter === 'overdue' && s !== 'overdue') return false;
            if (filter === 'returned' && s !== 'returned') return false;
            return !search || `${copyTitle(l.copy_id)} ${studentLabel(l.student_id)}`.toLowerCase().includes(search);
        }).sort((a, b) => new Date(b.issued_at) - new Date(a.issued_at));
        if (!list.length) { body.innerHTML = '<tr><td colspan="7" class="text-center text-muted">No loans.</td></tr>'; return; }
        body.innerHTML = list.map(l => `<tr>
            <td>${esc(copyTitle(l.copy_id))}</td>
            <td>${esc(studentLabel(l.student_id))}</td>
            <td>📤 loan</td>
            <td>${esc(new Date(l.issued_at).toLocaleString())}</td>
            <td>${esc(l.issued_by ? (l.issued_by === data.userId ? 'You' : 'Librarian') : 'Imported')}</td>
            <td>${loanBadge(l)}</td>
            <td>${l.returned_at ? '' : btn('return', l.id, '📥 Return', 'btn-warning')}</td></tr>`).join('');
    }
    const TX_OPTIONS = '<option value="all">All loans</option><option value="open">On loan</option><option value="overdue">Overdue</option><option value="returned">Returned</option>';
    let localTxOptions = null;
    function setTxOptions(cloud) {
        const select = $('txFilter');
        if (cloud) { if (localTxOptions == null) localTxOptions = select.innerHTML; select.innerHTML = TX_OPTIONS; }
        else if (localTxOptions != null) { select.innerHTML = localTxOptions; localTxOptions = null; }
    }

    // ---------- Reservations page ----------
    function renderReservations() {
        const box = $('adminReservations');
        if (!data.loaded) { box.textContent = 'Loading reservations…'; return; }
        const open = data.reservations.filter(r => r.status === 'pending' || r.status === 'approved');
        const closed = data.reservations.filter(r => !(r.status === 'pending' || r.status === 'approved')).slice(0, 30);
        if (!open.length && !closed.length) { box.textContent = 'No reservations yet.'; return; }
        const item = r => {
            const book = bookOf(r.book_id), free = freeCopies(r.book_id).length;
            const actions = [];
            if (r.status === 'pending') actions.push(btn('approve', r.id, 'Approve', 'btn-primary'));
            if (r.status === 'pending' || r.status === 'approved') {
                actions.push(btn('issue-res', r.id, 'Issue Book', 'btn-success'), btn('cancel-res', r.id, 'Cancel', 'btn-outline'));
            }
            return `<div class="cloud-res" data-res="${esc(r.id)}" style="padding:12px;border-bottom:1px solid #ddd;">
                <strong>${esc(book ? book.title : 'Book not found')}</strong>
                <p>Student: ${esc(studentLabel(r.student_id))}</p>
                <p>Status: ${badge(r.status === 'cancelled' ? 'archived' : r.status === 'issued' ? 'available' : 'borrowed', r.status)}
                   <span class="text-muted text-sm">· reserved ${esc(L.formatDate(r.created_at))}${r.status === 'pending' || r.status === 'approved' ? ` · free copies: ${free}` : ''}</span></p>
                ${actions.join(' ')}</div>`;
        };
        box.innerHTML = (open.length ? open.map(item).join('') : '<p class="text-muted">No open reservations.</p>')
            + (closed.length ? `<details style="margin-top:10px;"><summary class="text-muted text-sm">Closed reservations (${closed.length})</summary>${closed.map(item).join('')}</details>` : '');
    }

    function renderBorrowed() {
        const box = $('activeBorrowedBooks');
        if (!data.loaded) { box.textContent = 'Loading borrowed books…'; return; }
        if (!data.openLoans.length) { box.textContent = 'No active borrowed books.'; return; }
        const list = [...data.openLoans].sort((a, b) => new Date(a.due_at) - new Date(b.due_at));
        box.innerHTML = list.map(l => {
            const overdue = loanState(l) === 'overdue';
            return `<div style="padding:12px;border-bottom:1px solid #ddd;${overdue ? 'background:#fee2e2;' : ''}" data-loan="${esc(l.id)}">
                <strong>${esc(copyTitle(l.copy_id))}</strong>
                <p>Student: ${esc(studentLabel(l.student_id))}</p>
                <p>Due Date: ${esc(L.formatDate(l.due_at))} ${loanBadge(l)}</p>
                ${btn('return', l.id, 'Return Book', 'btn-warning')}</div>`;
        }).join('');
    }

    // ---------- Students page ----------
    function renderStudentsPage() {
        const box = $('studentsPageList');
        $('totalStudents').textContent = data.studentTotal == null ? '—' : String(data.studentTotal);
        search(pageSearch, $('studentSearch').value);
        if (pageSearch.status !== 'done') { box.innerHTML = `<p class="text-muted" data-student-note>${esc(searchNote(pageSearch))}</p>`; return; }
        const list = pageSearch.results;
        const onLoan = id => data.openLoans.filter(l => l.student_id === id).length;
        box.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Admission Number</th><th>Student Name</th><th>Class</th><th>On loan</th></tr></thead><tbody>
            ${list.map(s => `<tr><td>${esc(s.admission)}</td><td>${esc(s.name)}</td><td>${esc(s.class || '-')}</td><td>${onLoan(s.id)}</td></tr>`).join('')}
            </tbody></table></div><p class="text-muted text-sm" style="margin-top:8px;">Students are managed in the school Ledger.</p>`;
    }

    // ---------- Reports ----------
    function reportSource() {
        const books = rows().filter(r => r.copyId).map(r => ({ title: r.title, author: r.author, tags: r.tags,
            status: r.status === 'overdue' ? 'borrowed' : r.status, borrower: r.loan ? studentLabel(r.loan.student_id) : '' }));
        const transactions = [];
        for (const l of [...data.openLoans, ...data.pastLoans]) {
            transactions.push({ createdAt: l.issued_at });
            if (l.returned_at) transactions.push({ createdAt: l.returned_at });
        }
        return { books, transactions };
    }

    // ---------- Books and copies ----------
    function suggestAccession() {
        const nums = data.copies.map(c => c.accession_no).filter(a => /^\d+$/.test(a)).map(Number);
        let next = nums.length ? Math.max(...nums) + 1 : data.copies.length + 1;
        while (data.copies.some(c => c.accession_no === String(next))) next++;
        return String(next);
    }
    function openBookModal(book) {
        $('editBookId').value = book ? book.id : '';
        $('bookModalTitle').textContent = book ? '✏️ Edit Book' : '📖 Add Book';
        $('bookTitle').value = book ? book.title : '';
        $('bookAuthor').value = book ? book.author || '' : '';
        $('bookIsbn').value = book ? book.isbn || '' : '';
        $('bookTags').value = book ? (book.tags || []).map(t => '#' + t).join(' ') : '';
        $('bookAccessionGroup').hidden = Boolean(book);
        $('bookAccession').value = book ? '' : suggestAccession();
        $('bookModal').classList.add('open');
    }
    function openAddBook() { openBookModal(null); }
    function editBook(id) { const b = bookOf(id); if (!b) { toast('Book not found.', 'error'); return; } openBookModal(b); }
    async function saveBook() {
        const sb = client();
        const id = $('editBookId').value, title = $('bookTitle').value.trim();
        if (!title) { toast('Title is required.', 'error'); return; }
        const fields = {
            title, author: $('bookAuthor').value.trim() || null, isbn: $('bookIsbn').value.trim() || null,
            tags: $('bookTags').value.trim().split(/\s+/).filter(t => t.startsWith('#') && t.length > 1).map(t => t.slice(1)),
        };
        try {
            if (id) {
                await q(sb.from('library_books').update(fields).eq('id', id).select('id').single());
                toast('Book updated.', 'success');
            } else {
                const accession = $('bookAccession').value.trim();
                if (!accession) { toast('Accession number is required for the first copy.', 'error'); return; }
                if (data.copies.some(c => c.accession_no === accession)) { toast('That accession number is already used.', 'error'); return; }
                const book = await q(sb.from('library_books').insert({ school_id: data.schoolId, ...fields }).select('id').single());
                try {
                    await q(sb.from('library_copies').insert({ school_id: data.schoolId, book_id: book.id, accession_no: accession }).select('id').single());
                } catch (e) {
                    await sb.from('library_books').delete().eq('id', book.id); // no copy was made: undo the new title
                    throw e;
                }
                toast(`Book saved with copy #${accession}.`, 'success');
            }
            $('bookModal').classList.remove('open');
            await refresh();
        } catch (e) { fail(e); }
    }
    async function addCopy(bookId) {
        const book = bookOf(bookId);
        if (!book) return;
        const accession = (prompt(`Accession number for the new copy of "${book.title}":`, suggestAccession()) || '').trim();
        if (!accession) return;
        try {
            await q(client().from('library_copies').insert({ school_id: data.schoolId, book_id: bookId, accession_no: accession }).select('id').single());
            toast(`Copy #${accession} added.`, 'success');
            await refresh();
        } catch (e) { fail(e); }
    }
    async function setCopyStatus(copyId, status) {
        const c = copyOf(copyId);
        if (!c) return;
        if (status === 'archived' && !confirm(`Archive copy #${c.accession_no}? It can no longer be issued (you can restore it later).`)) return;
        try {
            await q(client().from('library_copies').update({ status }).eq('id', copyId).select('id').single());
            toast(status === 'archived' ? 'Copy archived.' : 'Copy restored.', 'info');
            await refresh();
        } catch (e) { fail(e); }
    }

    // ---------- Loans ----------
    let bookItems = [];
    function openBorrow(copyId, studentId) {
        $('borrowModal').classList.add('open');
        $('borrowType').value = 'borrow';
        state.borrowBookId = copyId || null;
        state.borrowStudentId = studentId && studentCache.has(studentId) ? studentId : null;
        bookItems = data.copies.filter(c => c.status !== 'archived').map(c => ({ label: copyTitle(c.id), value: c.id, type: 'book' }));
        $('borrowBook').value = copyId ? copyTitle(copyId) : '';
        bindPicker().value = state.borrowStudentId ? studentLabel(studentId) : '';
        Object.assign(pickSearch, { query: null, seq: pickSearch.seq + 1, status: 'idle', results: [] });
        $('studentAutocomplete').classList.remove('open');
        $('cloudBorrowHint').textContent = 'Issue: type 2 or more letters of the student\'s name or admission number and pick from the list. '
            + 'The due date is 14 days from today (school default). Return: choose the book; the student is optional.'
            + (studentProblem ? ' ' + PROBLEM_TEXT[studentProblem] : '');
        setupAutocomplete('borrowBook', 'bookAutocomplete', bookItems);
    }
    // The student box searches the school database as the librarian types. The input is swapped for a fresh copy
    // so listeners left by earlier setupAutocomplete() calls (which filter a fixed list) cannot fire on it.
    function bindPicker() {
        const old = $('borrowStudent'), input = old.cloneNode(true);
        old.replaceWith(input);
        input.addEventListener('input', () => { state.borrowStudentId = null; search(pickSearch, input.value); renderPicker(); });
        input.addEventListener('focus', () => { if (input.value.trim()) renderPicker(); });
        input.addEventListener('blur', () => setTimeout(() => $('studentAutocomplete').classList.remove('open'), 200));
        $('studentAutocomplete').onclick = event => {
            const item = event.target.closest('.item[data-value]');
            if (!item || !studentCache.has(item.dataset.value)) return;
            state.borrowStudentId = item.dataset.value;
            $('borrowStudent').value = studentLabel(item.dataset.value);
            $('studentAutocomplete').classList.remove('open');
        };
        return input;
    }
    function renderPicker() {
        const input = $('borrowStudent'), list = $('studentAutocomplete');
        if (!input.value.trim() || document.activeElement !== input) { list.classList.remove('open'); return; }
        list.innerHTML = pickSearch.status === 'done'
            ? pickSearch.results.map(s => `<div class="item" data-value="${esc(s.id)}" data-type="student">${esc(studentLabel(s.id))}${s.class ? ` <span class="text-muted text-sm">${esc(s.class)}</span>` : ''}</div>`).join('')
            : `<div class="text-muted text-sm" data-student-note style="padding:8px 12px;">${esc(searchNote(pickSearch))}</div>`;
        list.classList.add('open');
    }
    function resolveCopy(text) {
        if (!text) return null;
        const item = bookItems.find(i => i.label === text);
        if (item) return copyOf(item.value);
        const acc = (text.match(/#([^()#]+)\)?\s*$/) || [])[1];
        const byAcc = data.copies.find(c => c.accession_no === (acc || text).trim());
        if (byAcc) return byAcc;
        const byTitle = data.copies.filter(c => c.status !== 'archived' && (bookOf(c.book_id) || {}).title && bookOf(c.book_id).title.toLowerCase() === text.toLowerCase());
        const free = byTitle.filter(c => !openLoanOf(c.id));
        return free.length === 1 ? free[0] : byTitle.length === 1 ? byTitle[0] : null;
    }
    // The student picked from the list, or else one active student whose admission number (or full name) is the
    // typed text, found with library_find_students. Throws on a lookup error.
    async function resolveStudent(text, loose) {
        if (!text) return null;
        const picked = state.borrowStudentId && studentCache.get(state.borrowStudentId);
        if (picked && studentLabel(picked.id) === text) return picked;
        const adm = ((text.match(/@([^()@]+)\)?\s*$/) || [])[1] || text).trim();
        const query = adm.length >= MIN_CHARS ? adm : text.trim();
        if (query.length < MIN_CHARS) return null;
        const found = await findStudents(query, 20);
        const exact = found.find(s => s.admission.toLowerCase() === adm.toLowerCase());
        if (exact) return exact;
        const byName = found.filter(s => s.name.toLowerCase() === text.toLowerCase() || studentLabel(s.id) === text);
        if (byName.length === 1) return byName[0];
        return loose && found.length === 1 ? found[0] : null;
    }
    async function submitBorrow() {
        const type = $('borrowType').value;
        const copy = resolveCopy($('borrowBook').value.trim());
        if (!copy) { toast('Book not found. Please select a copy from the list.', 'error'); return; }
        const title = copyTitle(copy.id);
        try {
            if (type === 'borrow') {
                if (copy.status === 'archived') { toast('This copy is archived.', 'error'); return; }
                if (openLoanOf(copy.id)) { toast('This copy is already on loan.', 'error'); return; }
                let student;
                try { student = await resolveStudent($('borrowStudent').value.trim()); }
                catch (e) { toast(lookupError(e), 'error'); return; }
                if (!student) { toast('Student not found. Type 2 or more letters and select from the list.', 'error'); return; }
                // due_at is left out on purpose: the database sets issued_at + 14 days.
                const loan = await q(client().from('library_loans').insert({ school_id: data.schoolId, copy_id: copy.id, student_id: student.id }).select(LOAN_COLS).single());
                toast(`✅ Issued "${title}" to ${student.name}. Due ${L.formatDate(loan.due_at)}.`, 'success');
            } else {
                const loan = openLoanOf(copy.id);
                if (!loan) { toast('This copy is not on loan.', 'error'); return; }
                const typed = $('borrowStudent').value.trim();
                let student = null;
                if (typed) { try { student = await resolveStudent(typed); } catch (e) { student = null; } } // the student is optional on a return
                if (typed && student && student.id !== loan.student_id) { toast('This book was borrowed by a different student.', 'error'); return; }
                await returnLoan(loan.id, true);
                toast(`✅ Returned "${title}".`, 'success');
            }
            $('borrowModal').classList.remove('open');
            await refresh();
        } catch (e) { fail(e); }
    }
    async function returnLoan(loanId, quiet) {
        const loan = data.openLoans.find(l => l.id === loanId);
        if (!loan) return;
        if (!quiet && !confirm(`Return "${copyTitle(loan.copy_id)}" from ${studentLabel(loan.student_id)}?`)) return;
        try {
            await q(client().from('library_loans').update({ returned_at: new Date().toISOString() }).eq('id', loanId).is('returned_at', null).select('id').single());
            if (!quiet) { toast('Book returned.', 'success'); await refresh(); }
        } catch (e) { if (quiet) throw e; fail(e); }
    }

    // ---------- Reservations ----------
    async function setReservation(id, status) {
        const r = data.reservations.find(x => x.id === id);
        if (!r) return;
        if (status === 'cancelled' && !confirm('Cancel this reservation?')) return;
        try {
            await q(client().from('library_reservations').update({ status, decided_by: data.userId }).eq('id', id).in('status', ['pending', 'approved']).select('id').single());
            toast(status === 'approved' ? 'Reservation approved.' : 'Reservation cancelled.', 'info');
            await refresh();
        } catch (e) { fail(e); }
    }
    async function issueReservation(id) {
        const r = data.reservations.find(x => x.id === id);
        if (!r) return;
        const copy = freeCopies(r.book_id)[0];
        if (!copy) { toast('No free copy of this book right now. Return or add a copy first.', 'warning'); return; }
        try {
            const loan = await q(client().rpc('library_issue_reservation', { p_reservation: id, p_copy: copy.id }));
            toast(`✅ Issued copy #${copy.accession_no}. Due ${L.formatDate(loan && loan.due_at)}.`, 'success');
            await refresh();
        } catch (e) { fail(e); }
    }

    // ---------- Scanner and CSV ----------
    async function scan(mode, input) {
        const text = input.trim().toLowerCase();
        if (mode === 'book') {
            const copy = data.copies.find(c => c.accession_no.toLowerCase() === text)
                || (() => { const m = data.copies.filter(c => { const b = bookOf(c.book_id) || {}; return c.status !== 'archived' && ((b.isbn || '').toLowerCase() === text || (b.title || '').toLowerCase().includes(text)); });
                    const free = m.filter(c => !openLoanOf(c.id)); return free.length === 1 ? free[0] : m.length === 1 ? m[0] : null; })();
            if (!copy) { toast('No single copy matches. Try the accession number.', 'warning'); return; }
            closeScanner(); openBorrow(copy.id, null);
        } else {
            let student;
            try { student = await resolveStudent(input.trim(), true); }
            catch (e) { toast(lookupError(e), 'warning'); return; }
            if (!student) { toast(text.length < MIN_CHARS ? 'Type at least 2 letters of a name or admission number.' : 'Student not found.', 'warning'); return; }
            closeScanner(); openBorrow(null, student.id);
        }
    }
    function exportCsv() {
        const head = ['accession_no', 'title', 'author', 'isbn', 'status', 'tags', 'borrowed_by_admission', 'due_at'];
        const out = rows().filter(r => r.copyId).map(r => {
            const s = r.loan && studentCache.get(r.loan.student_id);
            return [r.accession, r.title, r.author, r.isbn, r.status, r.tags.join(';'), s ? s.admission : '', r.loan ? r.loan.due_at : ''];
        });
        downloadCSV([head, ...out], 'library_catalog.csv'); // quoting and formula safety: library-csv.js
        toast('📤 Catalog exported.', 'success');
    }

    // ---------- Import from this browser ----------
    function refreshImportVisibility() {
        const show = active && L.hasLocalData(localStorage);
        $('importLocalBox').hidden = !show;
        $('importBanner').hidden = !show;
    }
    async function previewImport() {
        const box = $('importPreview');
        const local = L.readLocal(localStorage);
        const built = L.buildPayload(local);
        $('importLocalBtn').disabled = true;
        box.innerHTML = '<p class="text-muted">Checking what would be imported…</p>';
        try {
            const result = await q(client().rpc('library_import_local', { payload: built.payload, dry_run: true }));
            pendingImport = { payload: built.payload, local, notes: built.notes };
            const nothing = L.allDuplicates(result) || !['books_new', 'copies_new', 'loans_new', 'reservations_new'].some(k => Number(result[k]) > 0);
            box.innerHTML = L.renderResult(result, local, built.notes) + `<div class="import-actions">
                ${nothing ? '' : '<button type="button" class="btn btn-success" id="importConfirmBtn">✅ Import now</button>'}
                <button type="button" class="btn btn-outline" id="importCancelBtn">${nothing ? 'Close' : 'Cancel'}</button></div>`;
            if (!nothing) $('importConfirmBtn').onclick = confirmImport;
            $('importCancelBtn').onclick = closeImport;
        } catch (e) { box.innerHTML = `<p class="signin-error">${esc(friendly(e))}</p>`; }
        finally { $('importLocalBtn').disabled = false; }
    }
    async function confirmImport() {
        if (!pendingImport) return;
        const box = $('importPreview'), { payload, local, notes } = pendingImport;
        $('importConfirmBtn').disabled = true;
        try {
            const result = await q(client().rpc('library_import_local', { payload, dry_run: false }));
            pendingImport = null;
            box.innerHTML = L.renderResult(result, local, notes) + '<div class="import-actions"><button type="button" class="btn btn-outline" id="importCancelBtn">Close</button></div>';
            $('importCancelBtn').onclick = closeImport;
            await refresh();
        } catch (e) { $('importConfirmBtn').disabled = false; toast(friendly(e), 'error'); }
    }
    function closeImport() { pendingImport = null; $('importPreview').innerHTML = ''; }

    // ---------- Bulk import of books, kits and materials (admins, backend migration 016) ----------
    // library-catalog-import.js reads the file; library_import_catalog finds the duplicates and saves. bulk is the
    // file that was checked: {built, problems, sent}. bulkSeq changes when it is forgotten, so a late answer is ignored.
    let bulk = null, bulkSeq = 0;
    async function askBulkAdmin() {
        const sid = session;
        let admin = false;
        try { admin = (await q(client().rpc('library_is_admin'))) === true; }
        catch (e) { console.warn('Library cloud: admin check:', e && (e.code || e.message)); }
        if (active && sid === session) showBulk(admin);
    }
    function showBulk(on) { $('bulkImport').hidden = !on; $('bulkOpenBtn').hidden = !on; }
    function resetBulk(status = '') {
        bulk = null; bulkSeq++;
        $('bulkPreview').innerHTML = '';
        $('bulkActions').hidden = true;
        setBulkBusy(false);
        $('bulkStatus').textContent = status;
    }
    function setBulkBusy(on) { for (const id of ['bulkConfirmBtn', 'bulkCancelBtn', 'bulkChooseBtn']) $(id).disabled = on; }
    function bulkError(error) {
        if (error && error.code === 'PGRST202') return 'Bulk import is not set up on the school database yet. Ask the admin to run migration 016.';
        if (error && error.code === '42501') return 'Only an admin of the school library can import.';
        if (error && error.code === '57014') return 'The school database took too long, so nothing was saved. Split the file into smaller ones.';
        return friendly(error);
    }
    const runBulk = (rows, dryRun) => q(client().rpc('library_import_catalog', { payload: { rows }, dry_run: dryRun }));

    async function previewBulk() {
        const file = $('bulkFile').files[0];
        if (!file) return;
        resetBulk('Checking the file…');
        const seq = bulkSeq;
        try {
            const text = await file.text();
            $('bulkFile').value = ''; // so the same file can be chosen again after it was corrected
            const built = B.buildPayload(window.LibraryCsv.parse(text));
            if (built.error) { if (seq === bulkSeq) resetBulk(built.error); return; }
            const result = built.rows.length ? await runBulk(built.rows, true) : {};
            if (seq !== bulkSeq) return;
            bulk = { built, problems: B.allProblems(built, result), sent: false };
            renderBulk(result, false);
        } catch (e) { if (seq === bulkSeq) resetBulk(e && e.name === 'NotReadableError' ? 'This file cannot be read. Choose it again.' : bulkError(e)); }
    }
    async function confirmBulk() {
        if (!bulk || bulk.sent) return;
        const seq = bulkSeq;
        bulk.sent = true;
        setBulkBusy(true);
        $('bulkStatus').textContent = 'Importing…';
        try {
            const result = await runBulk(bulk.built.rows, false);
            if (seq !== bulkSeq) return;
            bulk.problems = B.allProblems(bulk.built, result);
            setBulkBusy(false);
            renderBulk(result, true);
            $('bulkCancelBtn').focus();
            await refresh();
        } catch (e) {
            if (seq !== bulkSeq) return;
            bulk.sent = false;
            setBulkBusy(false);
            // Without an error code the answer was lost, and the rows may be saved. Sending them again is safe: they are then duplicates.
            $('bulkStatus').textContent = `The import did not finish. ${bulkError(e)}${e && e.code ? '' : ' Then press "Import now" again: nothing is added twice.'}`;
            $('bulkConfirmBtn').focus();
        }
    }
    function renderBulk(result, done) {
        const n = key => Number(result[key]) || 0;
        const kinds = [['books', 'Books'], ['kits', 'Kits'], ['materials', 'Materials']];
        const fresh = kinds.reduce((sum, [k]) => sum + n(k + '_new'), 0), known = kinds.reduce((sum, [k]) => sum + n(k + '_existing'), 0);
        const { list, total } = bulk.problems, duplicates = result.duplicates || [];
        const counts = `${fresh} new, ${known} already there, ${total} problem row${total === 1 ? '' : 's'}.`;
        $('bulkStatus').textContent = done ? `Import finished: ${counts}${fresh ? ' Everything new is out of stock until a librarian adds the stock.' : ''}`
            : fresh ? `Preview: nothing has been saved yet. ${counts}` : `Nothing new to import: ${counts}`;
        const more = (shown, all) => all > shown ? `<li class="text-muted">and ${all - shown} more</li>` : '';
        const section = (id, title, items, all) => all ? `<h3 class="import-subhead" id="${id}Title">${title} (${all})</h3>
            <ul class="bulk-list" id="${id}" tabindex="0" aria-labelledby="${id}Title">${items.join('')}${more(items.length, all)}</ul>` : '';
        const { unused } = bulk.built;
        $('bulkPreview').innerHTML = `<table class="import-table"><thead><tr><th scope="col">What</th><th scope="col">${done ? 'Added' : 'New'}</th><th scope="col">Already there</th></tr></thead><tbody>
            ${kinds.map(([k, label]) => `<tr><td>${label}</td><td data-count="new">${n(k + '_new')}</td><td data-count="existing">${n(k + '_existing')}</td></tr>`).join('')}</tbody></table>
            ${unused.length ? `<p class="text-muted text-sm" id="bulkUnused">Columns that are not used: ${esc(unused.join(', '))}.</p>` : ''}
            ${section('bulkDuplicates', 'Already there, not added again', duplicates.map(d => `<li><strong>line ${esc(d.row)}</strong>: ${d.where === 'file' ? `same as line ${esc(d.same_as_row)}` : 'already in the library'} <span class="text-muted">(${esc(d.type)}: ${esc(d.name)})</span></li>`), known)}
            ${section('bulkProblems', 'Problem rows, not imported', list.map(p => `<li><strong>line ${esc(p.line)}</strong>: ${esc(p.message)}</li>`), total)}`;
        $('bulkConfirmBtn').hidden = done || !fresh;
        $('bulkProblemsBtn').hidden = !list.length;
        $('bulkCancelBtn').textContent = done || !fresh ? 'Close' : 'Cancel';
        $('bulkActions').hidden = false;
    }

    // ---------- Mode ----------
    function renderAllCloud() {
        renderDashboard(); renderCatalog(); renderTransactions(); renderReservations(); renderBorrowed(); renderStudentsPage();
        if (document.getElementById('page-reports').classList.contains('active') && typeof renderReports === 'function') renderReports();
        updateStatusBadge();
    }
    async function refresh() {
        if (!active) return;
        try { await load(); state.supabaseConnected = true; }
        catch (e) { state.supabaseConnected = false; fail(e); }
        if (active) renderAllCloud();
    }
    function enter() {
        active = true;
        Object.assign(data, blank());
        resetStudents();
        document.body.classList.add('cloud-mode');
        setTxOptions(true);
        setCatalogOptions(true);
        $('cloudSchoolName').textContent = window.LibrarianSignin.getSchoolName() || 'your school';
        closeImport();
        refreshImportVisibility();
        showBulk(false);
        resetBulk();
        askBulkAdmin();
        return refresh();
    }
    function leave() {
        active = false;
        loadSeq++;
        Object.assign(data, blank());
        resetStudents();
        pendingImport = null;
        showBulk(false);
        resetBulk();
        document.body.classList.remove('cloud-mode');
        setTxOptions(false);
        setCatalogOptions(false);
        state.supabaseConnected = false;
    }

    document.addEventListener('click', event => {
        const el = event.target.closest('[data-cloud-action]');
        if (!el || !active) return;
        const id = el.dataset.id;
        const actions = {
            'edit-book': () => editBook(id), 'add-copy': () => addCopy(id), 'issue': () => openBorrow(id, null),
            'return': () => returnLoan(id), 'archive-copy': () => setCopyStatus(id, 'archived'), 'restore-copy': () => setCopyStatus(id, 'available'),
            'approve': () => setReservation(id, 'approved'), 'cancel-res': () => setReservation(id, 'cancelled'), 'issue-res': () => issueReservation(id),
        };
        if (actions[el.dataset.cloudAction]) actions[el.dataset.cloudAction]();
    });
    $('importLocalBtn').onclick = previewImport;
    $('importBannerBtn').onclick = () => { document.querySelector('#mainNav button[data-page="settings"]').click(); previewImport(); };
    $('bulkOpenBtn').onclick = () => {
        document.querySelector('#mainNav button[data-page="settings"]').click();
        $('bulkImport').scrollIntoView();
        $('bulkChooseBtn').focus({ preventScroll: true });
    };
    $('bulkTemplateBtn').onclick = () => downloadCSV(B.templateRows(), 'library_import_template.csv');
    $('bulkChooseBtn').onclick = () => $('bulkFile').click();
    $('bulkFile').onchange = previewBulk;
    $('bulkConfirmBtn').onclick = confirmBulk;
    $('bulkProblemsBtn').onclick = () => downloadCSV(B.problemRows(bulk.built, bulk.problems.list), 'library_import_problems.csv');
    $('bulkCancelBtn').onclick = () => { resetBulk(); $('bulkChooseBtn').focus(); };
    $('cloudRefreshBtn').onclick = () => refresh().then(() => toast('Refreshed.', 'info'));

    window.LibraryCloud = {
        isActive: () => active, enter, leave, refresh, renderDashboard, renderCatalog, renderTransactions, renderReservations, renderBorrowed,
        renderStudentsPage, renderStudentsQuick, reportSource, openAddBook, editBook, saveBook, openBorrow, submitBorrow, exportCsv, scan,
    };
})();
