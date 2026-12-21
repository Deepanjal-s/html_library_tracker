/* Library Tracker helpers with no page or network access, so Node tests can load them too:
   - the "Import from this browser" payload for public.library_import_local(payload, dry_run) (backend migration 013),
     built from this browser's lib_books / lib_students / lib_transactions / lib_reservations. Nothing is written back.
   - the preview / result text for that import, and
   - the due-date status of a loan (overdue, due soon, on time, returned). No fines.
   Browser: window.LibraryImport. Node: require('./library-import.js'). */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.LibraryImport = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';
    const LOCAL_KEYS = { books: 'lib_books', students: 'lib_students', transactions: 'lib_transactions', reservations: 'lib_reservations' };
    const DAY = 86400000;

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function readList(storage, key) {
        try {
            const value = JSON.parse(storage.getItem(key) || '[]');
            return Array.isArray(value) ? value : [];
        } catch (_) { return []; }
    }

    // Reads the four local lists. Only reads: this browser's data is never changed by the import.
    function readLocal(storage) {
        const out = {};
        for (const [name, key] of Object.entries(LOCAL_KEYS)) out[name] = readList(storage, key);
        return out;
    }

    // The import button is shown only when this browser has books, transactions or reservations.
    function hasLocalData(storage) {
        const local = readLocal(storage);
        return local.books.length > 0 || local.transactions.length > 0 || local.reservations.length > 0;
    }

    const text = value => (value == null ? '' : String(value).trim());
    function iso(value) {
        if (value == null || value === '') return null;
        const time = new Date(value).getTime();
        return Number.isFinite(time) ? new Date(time).toISOString() : null;
    }

    // Builds the library_import_local payload. Local borrow/return transactions are paired into loans per book,
    // oldest first: a borrow opens a loan, the next return of that book closes it. Archived transactions were
    // cancelled entries (typo, wrong student) and are left out. Only ids and admission numbers of students are
    // sent (no names or phones): the database matches them to its own students by admission number.
    function buildPayload(local) {
        const notes = { archivedSkipped: 0, returnsWithoutBorrow: 0, borrowsWithoutReturn: 0 };
        const books = [];
        for (const b of local.books || []) {
            if (!b || typeof b !== 'object' || !text(b.id)) continue;
            const status = ['available', 'borrowed', 'archived'].includes(b.status) ? b.status : 'available';
            const tags = Array.isArray(b.tags) ? b.tags.map(text).filter(Boolean) : text(b.tags) ? text(b.tags).split(/[;,]/).map(text).filter(Boolean) : [];
            books.push({ id: text(b.id), title: text(b.title), author: text(b.author), isbn: text(b.isbn), tags, status });
        }
        const students = [];
        for (const s of local.students || []) {
            if (!s || typeof s !== 'object' || !text(s.id)) continue;
            students.push({ id: text(s.id), admissionNumber: text(s.admissionNumber) || text(s.id) });
        }
        const txs = (local.transactions || []).filter(tx => tx && typeof tx === 'object' && text(tx.id) && text(tx.bookId) && ['borrow', 'return'].includes(tx.type));
        const live = txs.filter(tx => {
            if (tx.archived) { notes.archivedSkipped++; return false; }
            return true;
        });
        const order = live.map((tx, i) => ({ tx, i, t: iso(tx.createdAt) ? new Date(tx.createdAt).getTime() : Infinity }))
            .sort((a, b) => a.t - b.t || a.i - b.i).map(x => x.tx);
        const loans = [], open = new Map();
        for (const tx of order) {
            const bookId = text(tx.bookId);
            if (tx.type === 'borrow') {
                // A second borrow while the book is still out means its return was never recorded: the earlier
                // loan is closed when the book was borrowed again, so only one loan per copy is open.
                const earlier = open.get(bookId);
                if (earlier) { earlier.returnedAt = iso(tx.createdAt) || earlier.issuedAt; notes.borrowsWithoutReturn++; }
                const loan = { id: text(tx.id), bookId, studentId: text(tx.studentId), issuedAt: iso(tx.createdAt), dueAt: iso(tx.dueDate), returnedAt: null };
                loans.push(loan);
                open.set(bookId, loan);
            } else {
                const loan = open.get(bookId);
                if (!loan) { notes.returnsWithoutBorrow++; continue; }
                loan.returnedAt = iso(tx.createdAt) || loan.issuedAt;
                open.delete(bookId);
            }
        }
        const reservations = [];
        for (const r of local.reservations || []) {
            if (!r || typeof r !== 'object' || !text(r.id)) continue;
            reservations.push({ id: text(r.id), bookId: text(r.bookId), studentId: text(r.studentId), status: text(r.status) || 'pending', createdAt: iso(r.createdAt) });
        }
        return { payload: { books, students, loans, reservations }, notes };
    }

    const n = (result, key) => Number(result && result[key]) || 0;
    // Everything in the import was already in the school database (a second run).
    function allDuplicates(result) {
        const fresh = ['books_new', 'copies_new', 'loans_new', 'reservations_new'].reduce((sum, k) => sum + n(result, k), 0);
        const dup = ['copies_duplicate', 'loans_duplicate', 'reservations_duplicate'].reduce((sum, k) => sum + n(result, k), 0);
        return fresh === 0 && dup > 0;
    }

    // The preview (dry_run true) or result (dry_run false) as HTML. Every value is escaped.
    // local.students gives a name for each unmatched local student id, so the librarian can recognise them.
    function renderResult(result, local, notes) {
        const dry = Boolean(result && result.dry_run);
        const names = new Map((local && local.students || []).filter(s => s && s.id != null).map(s => [text(s.id), text(s.name)]));
        const row = (label, fresh, dup, other) => `<tr><td>${escapeHtml(label)}</td><td data-count="new">${fresh}</td><td data-count="duplicate">${dup}</td><td>${other.map(escapeHtml).join('<br>') || '—'}</td></tr>`;
        const parts = [];
        const unmatched = Array.isArray(result && result.unmatched_students) ? result.unmatched_students : [];
        const headline = dry
            ? (allDuplicates(result) ? 'Everything here is already in the school database. Nothing new to import.' : 'Preview: nothing has been saved yet.')
            : (allDuplicates(result) ? 'Nothing new was imported: everything was already in the school database.' : 'Import finished.');
        parts.push(`<p class="import-headline" data-import-headline>${escapeHtml(headline)}</p>`);
        parts.push('<div class="table-wrap"><table class="import-table"><thead><tr><th>What</th><th>New</th><th>Already imported</th><th>Not imported</th></tr></thead><tbody>');
        parts.push(row('Books (titles)', n(result, 'books_new'), n(result, 'books_duplicate'),
            n(result, 'books_merged_isbn') ? [`${n(result, 'books_merged_isbn')} joined an existing book with the same ISBN`] : []));
        parts.push(row('Copies', n(result, 'copies_new'), n(result, 'copies_duplicate'),
            n(result, 'copies_conflict') ? [`${n(result, 'copies_conflict')} accession number already used`] : []));
        const other = (prefix, label) => [
            n(result, prefix + '_unmatched_student') && `${n(result, prefix + '_unmatched_student')} student not found`,
            n(result, prefix + '_unmatched_book') && `${n(result, prefix + '_unmatched_book')} book not found`,
            n(result, prefix + '_conflict') && `${n(result, prefix + '_conflict')} ${label}`,
        ].filter(Boolean);
        parts.push(row('Loans', n(result, 'loans_new'), n(result, 'loans_duplicate'), other('loans', 'copy already on loan')));
        parts.push(row('Reservations', n(result, 'reservations_new'), n(result, 'reservations_duplicate'), other('reservations', 'already reserved')));
        parts.push('</tbody></table></div>');
        if (n(result, 'skipped_invalid')) parts.push(`<p class="text-muted text-sm">${n(result, 'skipped_invalid')} entries were incomplete and skipped.</p>`);
        if (unmatched.length) {
            parts.push(`<p class="import-subhead"><strong>Students not found in the school list (${unmatched.length})</strong>: their loans and reservations are not imported. Check the admission number in the Ledger, then import again.</p>`);
            parts.push('<ul class="import-unmatched" data-unmatched>' + unmatched.map(id => {
                const name = names.get(text(id));
                return `<li><span class="tag">@${escapeHtml(id)}</span>${name ? ' ' + escapeHtml(name) : ''}</li>`;
            }).join('') + '</ul>');
        }
        const hints = [];
        if (notes && notes.archivedSkipped) hints.push(`${notes.archivedSkipped} archived transactions were left out.`);
        if (notes && notes.borrowsWithoutReturn) hints.push(`${notes.borrowsWithoutReturn} loans had no return recorded; each is closed when the book was next borrowed.`);
        if (notes && notes.returnsWithoutBorrow) hints.push(`${notes.returnsWithoutBorrow} returns had no matching borrow and were left out.`);
        if (hints.length) parts.push(`<p class="text-muted text-sm">${hints.map(escapeHtml).join(' ')}</p>`);
        parts.push(`<p class="text-muted text-sm">${escapeHtml(dry ? 'This browser\'s data stays as it is.' : 'This browser\'s data was not changed. Running the import again skips everything already imported.')}</p>`);
        return parts.join('');
    }

    // Loan status from its dates. Returned loans are never overdue. "Due soon" = due within 3 days.
    function dueStatus(dueAt, returnedAt, now = Date.now()) {
        if (returnedAt) return 'returned';
        if (dueAt == null || dueAt === '') return 'on-time';
        const due = new Date(dueAt).getTime();
        if (!Number.isFinite(due)) return 'on-time';
        if (due < now) return 'overdue';
        if (due - now <= 3 * DAY) return 'due-soon';
        return 'on-time';
    }

    function formatDate(value) {
        const d = new Date(value);
        return Number.isFinite(d.getTime()) ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
    }

    return { LOCAL_KEYS, escapeHtml, readLocal, hasLocalData, buildPayload, renderResult, allDuplicates, dueStatus, formatDate };
});
