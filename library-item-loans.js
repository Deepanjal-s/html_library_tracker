/* Lending on the "Kits & Materials" page (backend migration 017: library_item_loans, library_issue_item,
   library_return_item): the "Lend" / "Hand out" button and window, the "Lent out" view, and "Take back".
   library-items.js owns the page and the items; it calls the few functions at the end of this file, and this file uses
   its LibraryItems.ui. Only the two database functions change loans and stock, and both guard against counting twice:
   - lending sends a request id (p_request). The same id again gives the first answer, so "Try again" is safe;
   - a return sends how many the screen showed as still out (p_left). If that is no longer true, it is refused.
   Students come from migration 014 (library_find_students, library_get_students), never from the students table.
   Needs library-import.js and library-items.js. */
(function () {
    'use strict';
    const { escapeHtml: esc, formatDate } = window.LibraryImport;
    const ui = window.LibraryItems.ui, { q, client, itemOf, say, setText, setBusy, showError, cell } = ui;
    const $ = id => document.getElementById(id);
    const LOAN_COLS = 'id,item_id,student_id,qty,returned_qty,lost_qty,issued_at,due_at,closed_at,note,lost_note';
    const PAGE_ROWS = 1000;  // Supabase gives at most 1,000 rows per request
    const FINISHED_ROWS = 50;
    const ID_CHUNK = 50;     // library_get_students takes at most 50 ids
    const MIN_CHARS = 2, FOUND_ROWS = 20, DEBOUNCE_MS = 250;
    const MAX_QTY = 1000, DUE_DAYS = 14;
    const MISSING = 'Lending is not set up on the school database yet. Ask the admin to run migration 017.';
    const MISSING_STUDENTS = 'Student search is not set up on the school database yet. Ask the admin to run migration 014.';

    let session = 0, loadSeq = 0;
    let installed = null;          // is migration 017 there? null: not known yet
    let view = 'items';            // items | loans
    let status = 'idle', error = '', namesError = ''; // status: idle | loading | ready | missing | error
    let openLoans = [], finished = [], finishedNext = 0, finishedMore = false;
    let lend = null, back = null;  // what each window is about
    const unsettled = new Map();   // item id -> a lend try without an answer; "Lend" on that item goes on with it
    const students = new Map();    // id -> student, or null when the school does not know the id

    const isLate = loan => !loan.closed_at && Boolean(loan.due_at) && new Date(loan.due_at).getTime() < Date.now();
    const leftOf = loan => loan.qty - loan.returned_qty - loan.lost_qty;
    const itemName = id => (itemOf(id) || {}).name || 'Unknown item';
    const studentName = id => (students.get(id) || {}).name || 'Unknown student';
    const studentDetails = s => [s.class && `Class ${s.class}`, s.section && `Section ${s.section}`, s.admission && `Admission no. ${s.admission}`].filter(Boolean).join(' · ');
    const wholeNumber = id => { const text = $(id).value.trim(); return /^\d+$/.test(text) ? Number(text) : null; };
    const showing = () => $('loansFilter').value === 'finished' ? finished : openLoans;

    // ---------- Database ----------
    function friendly(e, missing = MISSING) {
        if (!ui.isMissing(e)) return ui.friendly(e);
        console.warn('Library lending:', e.message);
        return missing;
    }
    // The Lend buttons are there only when lending is set up.
    function setInstalled(value) {
        if (installed === value) return;
        installed = value;
        ui.render();
    }
    async function probe() {
        const sid = session;
        try {
            await q(client().from('library_item_loans').select('id').limit(1));
            if (sid === session) setInstalled(true);
        } catch (e) {
            if (sid === session) setInstalled(ui.isMissing(e) ? false : installed !== false); // no connection says nothing about it
        }
    }
    function remember(row) {
        const s = { id: row.id, name: row.name || '', class: row.class || '', section: row.section || '', admission: row.admission_number || '' };
        students.set(s.id, s);
        return s;
    }
    // Names that cannot be read do not stop the list: it says so and shows "Unknown student".
    async function readNames(loans) {
        const sid = session, want = [...new Set(loans.map(l => l.student_id))].filter(id => !students.has(id)), chunks = [];
        for (let i = 0; i < want.length; i += ID_CHUNK) chunks.push(want.slice(i, i + ID_CHUNK));
        let problem = '';
        await Promise.all(chunks.map(async ids => {
            try {
                const rows = await q(client().rpc('library_get_students', { p_ids: ids }));
                if (sid !== session) return;
                rows.forEach(remember);
                ids.forEach(id => { if (!students.has(id)) students.set(id, null); });
            } catch (e) { problem = friendly(e, MISSING_STUDENTS); }
        }));
        return problem;
    }
    // Page by page by id: a loan that is closed meanwhile cannot push another one out of the list.
    async function readOpen(current) {
        const rows = [];
        for (;;) {
            let request = client().from('library_item_loans').select(LOAN_COLS).is('closed_at', null).order('id').limit(PAGE_ROWS);
            if (rows.length) request = request.gt('id', rows.at(-1).id);
            const page = await q(request);
            if (!current()) return rows;
            rows.push(...page);
            if (page.length < PAGE_ROWS) return rows;
        }
    }
    // One row more than is shown, to know if there are more.
    const readFinished = from => q(client().from('library_item_loans').select(LOAN_COLS).not('closed_at', 'is', null)
        .order('closed_at', { ascending: false }).order('id', { ascending: false }).range(from, from + FINISHED_ROWS));

    // Reads what the view shows: the open loans, or the finished ones from the newest (more: the next 50).
    async function load(more = false) {
        const seq = ++loadSeq, current = () => seq === loadSeq, wantFinished = $('loansFilter').value === 'finished';
        const from = more ? finishedNext : 0;
        status = 'loading'; error = '';
        render();
        try {
            const rows = wantFinished ? await readFinished(from) : await readOpen(current);
            if (!current()) return;
            const page = wantFinished ? rows.slice(0, FINISHED_ROWS) : rows;
            const problem = await readNames(page);
            if (!current()) return;
            namesError = problem;
            if (wantFinished) {
                // A loan finished meanwhile moves the older rows down, so a row can come twice.
                finished = more ? [...finished, ...page.filter(l => !finished.some(f => f.id === l.id))] : page;
                finishedNext = from + page.length;
                finishedMore = rows.length > FINISHED_ROWS;
            } else openLoans = page;
            status = 'ready';
            setInstalled(true);
            // An item that someone else added after the list was read has no name here yet.
            if (!ui.isLoading() && page.some(l => !itemOf(l.item_id))) ui.load();
        } catch (e) {
            if (!current()) return;
            status = ui.isMissing(e) ? 'missing' : 'error';
            error = friendly(e);
            if (status === 'missing') { openLoans = []; finished = []; setInstalled(false); }
        }
        render();
    }

    // ---------- Page ----------
    $('itemsView').insertAdjacentHTML('beforebegin', `
        <div class="items-views" role="group" aria-label="View">
            <button type="button" class="btn btn-outline" id="itemsViewBtn" aria-pressed="true">Items</button>
            <button type="button" class="btn btn-outline" id="loansViewBtn" aria-pressed="false">Lent out</button>
        </div>`);
    $('itemsView').insertAdjacentHTML('afterend', `
        <div id="loansView" hidden>
            <div class="search-bar" id="loansBar">
                <input type="search" id="loansSearch" aria-label="Search lent out items" placeholder="Search by item or student..." style="flex:2;" />
                <select id="loansFilter" aria-label="Show loans">
                    <option value="all">All</option>
                    <option value="late">Late</option>
                    <option value="finished">Finished</option>
                </select>
            </div>
            <p class="text-muted text-sm" id="loansCount" role="status"></p>
            <p class="signin-error" id="loansError" role="alert" hidden></p>
            <button type="button" class="btn btn-outline btn-sm" id="loansRetryBtn" hidden>🔄 Try again</button>
            <table class="items-table" id="loansTable">
                <thead><tr id="loansHead"></tr></thead>
                <tbody id="loansBody"></tbody>
            </table>
            <button type="button" class="btn btn-outline" id="loansMore" hidden>Show more</button>
        </div>`);
    document.body.insertAdjacentHTML('beforeend', `
        <dialog class="modal items-dialog" id="lendDialog" aria-labelledby="lendDialogTitle">
            <form id="lendForm" novalidate>
                <div class="modal-header"><h3 id="lendDialogTitle"></h3><button type="button" class="modal-close" data-items-close aria-label="Close">✕</button></div>
                <p class="mb-2">In stock now: <strong id="lendNow"></strong></p>
                <fieldset class="items-fields" id="lendFields">
                    <div class="form-group" id="lendFind"><label for="lendSearch">Student: name or admission number</label>
                        <input type="text" id="lendSearch" autocomplete="off" maxlength="100" aria-describedby="lendFound" />
                        <p class="text-muted text-sm" id="lendFound" role="status"></p>
                        <div class="items-found" id="lendResults" role="group" aria-label="Students found"></div></div>
                    <div class="form-group items-chosen" id="lendChosen" hidden><span id="lendStudent"></span>
                        <button type="button" class="btn btn-outline btn-sm" id="lendChange">Change student</button></div>
                    <div class="form-row">
                        <div class="form-group"><label for="lendQty">How many</label>
                            <input type="text" id="lendQty" inputmode="numeric" autocomplete="off" maxlength="6" aria-required="true" /></div>
                        <div class="form-group" id="lendDueBox"><label for="lendDue">Due date (end of that day)</label>
                            <input type="date" id="lendDue" max="9999-12-31" aria-required="true" /></div>
                    </div>
                    <div class="form-group"><label for="lendNote">Note (optional, at most 300 characters)</label>
                        <textarea id="lendNote" rows="2" maxlength="300"></textarea></div>
                </fieldset>
                <p class="items-preview" id="lendPreview" role="status"></p>
                <p class="signin-error" id="lendError" role="alert"></p>
                <div class="modal-footer"><button type="button" class="btn btn-outline" data-items-close>Cancel</button>
                    <button type="button" class="btn btn-outline" id="lendCheck" hidden>Check if it was saved</button>
                    <button type="submit" class="btn btn-primary" id="lendSave"></button></div>
            </form>
        </dialog>
        <dialog class="modal items-dialog" id="backDialog" aria-labelledby="backDialogTitle">
            <form id="backForm" novalidate>
                <div class="modal-header"><h3 id="backDialogTitle"></h3><button type="button" class="modal-close" data-items-close aria-label="Close">✕</button></div>
                <p class="mb-2" id="backWho"></p>
                <p class="mb-2">Still out: <strong id="backLeft"></strong></p>
                <div class="form-row">
                    <div class="form-group"><label for="backReturned">How many came back</label>
                        <input type="text" id="backReturned" inputmode="numeric" autocomplete="off" maxlength="6" aria-required="true" /></div>
                    <div class="form-group"><label for="backLost">How many are lost or broken</label>
                        <input type="text" id="backLost" inputmode="numeric" autocomplete="off" maxlength="6" aria-required="true" /></div>
                </div>
                <div class="form-group"><label for="backNote">Note (optional, at most 300 characters)</label>
                    <textarea id="backNote" rows="2" maxlength="300"></textarea></div>
                <p class="items-preview" id="backPreview" role="status"></p>
                <p class="signin-error" id="backError" role="alert"></p>
                <div class="modal-footer"><button type="button" class="btn btn-outline" data-items-close>Cancel</button>
                    <button type="submit" class="btn btn-primary" id="backSave"></button></div>
            </form>
        </dialog>`);

    function setView(next) {
        view = next;
        $('itemsView').hidden = view !== 'items';
        $('loansView').hidden = view !== 'loans';
        $('itemsViewBtn').setAttribute('aria-pressed', String(view === 'items'));
        $('loansViewBtn').setAttribute('aria-pressed', String(view === 'loans'));
    }
    function found() {
        const search = $('loansSearch').value.trim().toLowerCase();
        const rows = showing().filter(l => {
            const s = students.get(l.student_id);
            return !search || [itemName(l.item_id), studentName(l.student_id), s && s.admission].some(v => String(v || '').toLowerCase().includes(search));
        });
        if ($('loansFilter').value === 'finished') return rows; // newest first, as they were read
        const due = l => l.due_at ? new Date(l.due_at).getTime() : Infinity;
        return rows.sort((a, b) => (due(a) === due(b) ? 0 : due(a) - due(b)) || (a.id < b.id ? -1 : 1)); // the longest late first
    }
    function countText(rows) {
        if ($('loansFilter').value !== 'finished') return `${rows.length} open, ${rows.filter(isLate).length} late`;
        const all = `${finishedMore ? 'the newest ' : ''}${finished.length} finished loan${finished.length === 1 ? '' : 's'}`;
        if ($('loansSearch').value.trim()) return `${rows.length} found in ${all}.${finishedMore ? ' Show more to search in older ones.' : ''}`;
        return all[0].toUpperCase() + all.slice(1);
    }
    function resultText(loan) {
        const parts = [loan.returned_qty && `${loan.returned_qty} came back`, loan.lost_qty && `${loan.lost_qty} lost`].filter(Boolean);
        return parts.join(', ') || `${loan.qty} handed out`;
    }
    function rowHtml(l) {
        const s = students.get(l.student_id), late = isLate(l), name = itemName(l.item_id);
        const start = `<tr data-loan="${esc(l.id)}">
            <td class="items-name"><strong>${esc(name)}</strong>${l.note ? `<div class="items-contents text-muted text-sm">${esc(l.note)}</div>` : ''}${l.lost_note ? `<div class="items-contents text-muted text-sm">Lost or broken: ${esc(l.lost_note)}</div>` : ''}</td>
            ${cell('Student', `${esc(studentName(l.student_id))}${s ? `<div class="text-muted text-sm">${esc(studentDetails(s))}</div>` : ''}`)}`;
        if (l.closed_at) return `${start}
            ${cell('Result', esc(resultText(l)))}
            ${cell('Lent on', esc(formatDate(l.issued_at)))}
            ${cell('Finished on', esc(formatDate(l.closed_at)))}</tr>`;
        return `${start}
            ${cell('Still out', `<strong data-left>${esc(leftOf(l))}</strong>${leftOf(l) === l.qty ? '' : ` of ${esc(l.qty)}`}`)}
            ${cell('Lent on', esc(formatDate(l.issued_at)))}
            ${cell('Due on', `${l.due_at ? esc(formatDate(l.due_at)) : '—'}${late ? ' <span class="badge badge-archived">Late</span>' : ''}`)}
            <td class="items-actions"><button type="button" class="btn btn-sm btn-primary" data-take-back="${esc(l.id)}" aria-label="${esc(`Take back: ${name}, ${studentName(l.student_id)}`)}">Take back</button></td></tr>`;
    }
    function render() {
        const isFinished = $('loansFilter').value === 'finished', all = showing(), rows = found();
        const list = $('loansFilter').value === 'late' ? rows.filter(isLate) : rows;
        const known = status === 'ready' || all.length > 0, focused = document.activeElement;
        const key = focused && $('loansBody').contains(focused) ? focused.dataset.takeBack : null;
        const old = status === 'error' && all.length ? ' The list below may be old.' : '';
        const problem = error ? error + old : namesError;
        setText('loansCount', known ? countText(rows) : status === 'loading' ? 'Loading loans…' : '');
        setText('loansError', problem);
        $('loansError').hidden = !problem;
        $('loansRetryBtn').hidden = status === 'loading' || status === 'missing' || !problem;
        $('loansBar').hidden = status === 'missing';
        $('loansTable').hidden = !known;
        $('loansTable').setAttribute('aria-busy', String(status === 'loading'));
        $('loansMore').hidden = !isFinished || !known || !finishedMore;
        $('loansHead').innerHTML = ['Item', 'Student', ...(isFinished ? ['Result', 'Lent on', 'Finished on'] : ['Still out', 'Lent on', 'Due on', 'Actions'])]
            .map(h => `<th>${h}</th>`).join('');
        const none = all.length ? 'No loans found.' : isFinished ? 'No finished loans yet.' : 'Nothing is lent out.';
        $('loansBody').innerHTML = list.map(rowHtml).join('') || `<tr><td colspan="6" class="text-center text-muted">${none}</td></tr>`;
        if (key) focusLoan(null, key); // the buttons are new: keep the keyboard where it was
    }
    // Focus on "Take back" of this loan, or on the search when the loan has left the list.
    function focusLoan(action, id) {
        ([...$('loansBody').querySelectorAll('[data-take-back]')].find(b => b.dataset.takeBack === id) || $('loansSearch')).focus();
    }
    async function showMore() {
        const from = finished.length, sid = session;
        if (status === 'loading') return;
        await load(true);
        const next = finished[from];
        if (sid !== session || !next || $('loansView').hidden) return;
        const row = [...$('loansBody').rows].find(r => r.dataset.loan === next.id); // the first new row
        if (row) { row.tabIndex = -1; row.focus(); }
    }

    // ---------- Lend: the student ----------
    const find = { seq: 0, timer: null, rows: [], failed: false };
    function clearFind(text) {
        clearTimeout(find.timer);
        find.seq++; find.rows = []; find.failed = false;
        $('lendResults').innerHTML = '';
        setText('lendFound', text);
    }
    function searchStudents(wait) {
        const query = $('lendSearch').value.trim();
        clearFind(query.length < MIN_CHARS ? 'Type at least 2 letters of a name or admission number.' : 'Searching…');
        if (query.length < MIN_CHARS) return;
        const seq = find.seq, sid = session, current = () => seq === find.seq && sid === session;
        find.timer = setTimeout(async () => {
            try {
                const rows = await q(client().rpc('library_find_students', { p_query: query, p_limit: FOUND_ROWS }));
                if (!current()) return; // something else was typed, or the window was closed
                find.rows = rows.map(remember);
                $('lendResults').innerHTML = find.rows.map(s => `<button type="button" data-student="${esc(s.id)}"><strong>${esc(s.name || 'Unknown student')}</strong><br />${esc(studentDetails(s))}</button>`).join('');
                const n = rows.length;
                setText('lendFound', !n ? 'No students found.' : n === FOUND_ROWS ? `The first ${n} students. Type more to find others.` : `${n} student${n === 1 ? '' : 's'} found. Choose one.`);
            } catch (e) {
                if (!current()) return;
                find.failed = true;
                setText('lendFound', friendly(e, MISSING_STUDENTS));
            }
        }, wait);
    }
    function pick(student) {
        if (!lend || lend.busy || lend.tried) return;
        lend.student = student;
        clearFind('');
        renderLend();
        $('lendQty').focus();
        $('lendQty').select();
    }

    // ---------- Lend: the window ----------
    const pad = (n, size) => String(n).padStart(size, '0');
    function dayText(days) { // today + days in local time, as a date field wants it
        const now = new Date(), d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
        return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
    }
    function endOfDay(text) {
        const [y, m, d] = text.split('-').map(Number);
        return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
    }
    const lendWord = () => (lend.returnable ? 'Lend' : 'Hand out');

    function openLend(item) {
        if (lend && lend.busy) return;
        const again = unsettled.get(item.id);
        // tried: what the last try sent, while nobody knows if it was saved. Until that is settled, nothing can be changed.
        lend = again || { id: item.id, name: item.name, returnable: item.returnable, onHand: item.on_hand, request: crypto.randomUUID(), student: null, busy: false, tried: null, sends: 0 };
        if (again) lend.onHand = item.on_hand;
        $('lendSearch').value = '';
        $('lendQty').value = '1';
        $('lendDue').value = dayText(DUE_DAYS);
        $('lendDue').min = dayText(0);
        $('lendNote').value = '';
        $('lendError').textContent = '';
        clearFind('Type at least 2 letters of a name or admission number.');
        if (again) showTried();
        renderLend();
        ui.openDialog('lendDialog', { action: 'lend', id: item.id }, again ? $('lendSave') : $('lendSearch'));
        if (again) $('lendError').textContent = 'The connection was lost the last time, so this may or may not be saved. "Try again" is safe: it is never counted twice.';
    }
    // Puts back what was sent: it may have been changed while the answer was awaited.
    function showTried() {
        const { args, due } = lend.tried;
        lend.student = lend.tried.student;
        $('lendQty').value = args.p_qty;
        $('lendDue').value = due;
        $('lendNote').value = args.p_note || '';
        clearFind('');
    }
    function renderLend() {
        const { name, onHand, student, tried, returnable, busy } = lend, qty = wholeNumber('lendQty'), item = itemOf(lend.id);
        setText('lendDialogTitle', `${lendWord()}: ${name}`);
        setText('lendNow', `${onHand}${item ? ` (unit: ${item.unit})` : ''}`);
        $('lendFields').disabled = Boolean(tried);
        $('lendFind').hidden = Boolean(student);
        $('lendChosen').hidden = !student;
        $('lendStudent').innerHTML = student ? `<strong>${esc(student.name || 'Unknown student')}</strong><br />${esc(studentDetails(student))}` : '';
        $('lendDueBox').hidden = !returnable;
        $('lendCheck').hidden = !tried;
        if (!busy) setBusy($('lendSave'), false, tried ? '🔄 Try again' : `📤 ${lendWord()}`);
        setText('lendPreview', tried ? 'Not known yet if this was saved.'
            : qty == null || qty < 1 ? 'Type a whole number to see the new stock.'
            : qty > onHand ? `There are only ${onHand} in stock.`
            : `New stock: ${onHand - qty} (${onHand} - ${qty})${returnable ? '' : '. Nothing to bring back.'}`);
    }
    function lendProblem(qty, due) {
        if (!lend.student) return ['Choose a student from the list.', 'lendSearch'];
        if (qty == null) return ['Enter a whole number.', 'lendQty'];
        if (qty < 1) return ['Enter 1 or more.', 'lendQty'];
        if (qty > MAX_QTY) return [`Enter ${MAX_QTY} or less.`, 'lendQty'];
        if (lend.returnable && !/^\d{4}-\d\d-\d\d$/.test(due)) return ['Choose a due date.', 'lendDue'];
        if (lend.returnable && due < dayText(0)) return ['The due date cannot be in the past.', 'lendDue'];
        return null;
    }
    // Reads the item again: the stock, or if it comes back, may have been changed by someone else.
    async function readLendItem(me, sid) {
        const sends = me.sends, item = await ui.readItem(me.id);
        if (sid !== session) return;
        ui.put(item);
        if (sends !== me.sends) return; // a newer try knows better
        Object.assign(me, { name: item.name, returnable: item.returnable, onHand: item.on_hand });
        if (lend === me) renderLend();
    }
    // The answer of the database, for this try or for an earlier one with the same request id.
    function lent(me, student, result) {
        me.tried = null;
        unsettled.delete(me.id);
        if (lend === me) $('lendDialog').close();
        ui.put({ id: me.id, on_hand: result.on_hand });
        if (view === 'loans') load();
        const what = `${result.qty} × "${me.name}" ${result.closed ? 'handed out' : 'lent'} to ${student.name || 'Unknown student'}.`;
        say(`${what}${result.closed || !result.due_at ? '' : ` Due ${formatDate(result.due_at)}.`} ${result.on_hand} in stock now.`, 'success');
    }
    async function saveLend() {
        if (!lend || lend.busy) return;
        const sid = session, me = lend, failed = message => showError('lendDialog', 'lendError', message);
        failed('');
        let sent = me.tried; // "Try again" sends exactly the same
        if (!sent) {
            const qty = wholeNumber('lendQty'), due = $('lendDue').value, problem = lendProblem(qty, due);
            if (problem) { failed(problem[0]); $(problem[1]).focus(); return; }
            sent = { student: me.student, due, args: {
                p_item: me.id, p_student: me.student.id, p_qty: qty, p_due_at: me.returnable ? endOfDay(due) : null,
                p_note: $('lendNote').value.trim() || null, p_request: me.request,
            } };
        }
        me.busy = true;
        me.sends++;
        setBusy($('lendSave'), true, 'Saving…');
        try {
            const result = await q(client().rpc('library_issue_item', sent.args));
            if (sid === session) lent(me, sent.student, result);
        } catch (e) {
            if (sid !== session) return;
            if (ui.isLost(e)) {
                console.warn('Library lending:', e && e.message);
                keepTry(me, sent);
                failed('The connection was lost, so this may or may not be saved. "Try again" is safe: it is never counted twice.');
            } else if (me.tried && e.code !== 'P0001') {
                failed(`${friendly(e)} It is still not known if the first try was saved.`); // e.g. the sign-in ended: says nothing about it
            } else {
                me.tried = null; // refused: nothing was saved, so everything can be changed
                unsettled.delete(me.id);
                failed(friendly(e));
                if (ui.isMissing(e)) setInstalled(false);
                // Shows the numbers the message is about. Not awaited: the window can be used or closed meanwhile.
                if (e.code === 'P0001') readLendItem(me, sid).catch(() => {});
            }
        } finally {
            me.busy = false;
            if (sid === session && lend === me) renderLend();
        }
    }
    function keepTry(me, sent) {
        me.tried = sent;
        unsettled.set(me.id, me);
        showTried();
        renderLend();
        if ($('lendDialog').open) $('lendSave').focus(); // the fields are locked now
        else ui.render(); // the button stays, also when the stock is 0
    }
    // To change something after a lost connection: was the first try saved? The request id stays the same, so if that
    // try still arrives later, the database refuses the changed one instead of lending twice.
    async function checkLend() {
        if (!lend || lend.busy || !lend.tried) return;
        const sid = session, me = lend, { student } = me.tried, failed = message => showError('lendDialog', 'lendError', message);
        me.busy = true;
        setBusy($('lendCheck'), true, 'Checking…');
        try {
            const [loan] = await q(client().from('library_item_loans').select(LOAN_COLS).eq('request_id', me.request).limit(1));
            const item = await ui.readItem(me.id);
            if (sid !== session) return;
            if (loan) { lent(me, student, { qty: loan.qty, due_at: loan.due_at, closed: Boolean(loan.closed_at) && !loan.due_at, on_hand: item.on_hand }); return; }
            me.tried = null;
            unsettled.delete(me.id);
            Object.assign(me, { name: item.name, returnable: item.returnable, onHand: item.on_hand });
            ui.put(item);
            renderLend();
            failed('It was not saved. You can change it and save again.');
            if ($('lendDialog').open) $('lendQty').focus();
        } catch (e) {
            if (sid === session) failed(`This cannot be checked right now, so it may or may not be saved. ${friendly(e)}`);
        } finally {
            me.busy = false;
            setBusy($('lendCheck'), false, 'Check if it was saved');
            if (sid === session && lend === me) renderLend();
        }
    }
    function lendClosed() {
        clearFind('');
        if (!lend || !lend.tried) return;
        ui.load();
        say(`"${lend.name}": this may or may not be saved. Press ${lendWord()} on this item again to finish it.`, 'warning');
    }

    // ---------- Take back ----------
    function openBack(loan) {
        if (back && back.busy) return;
        // unsure: the last return may or may not be saved, and the loan has not been read again yet.
        back = { id: loan.id, itemId: loan.item_id, left: leftOf(loan), student: studentName(loan.student_id), busy: false, unsure: false, sends: 0 };
        $('backDialogTitle').textContent = `Take back: ${itemName(loan.item_id)}`;
        $('backWho').textContent = `Lent to ${back.student}${loan.due_at ? `, due ${formatDate(loan.due_at)}` : ''}`;
        $('backReturned').value = back.left;
        $('backLost').value = '0';
        $('backNote').value = '';
        $('backError').textContent = '';
        renderBack();
        ui.openDialog('backDialog', { focus: focusLoan, id: loan.id }, $('backReturned'));
        $('backReturned').select();
    }
    function backProblem(returned, lost) {
        if (returned == null) return ['Enter a whole number. 0 is allowed.', 'backReturned'];
        if (lost == null) return ['Enter a whole number. 0 is allowed.', 'backLost'];
        if (returned + lost < 1) return ['Enter 1 or more.', 'backReturned'];
        if (returned + lost > back.left) return [`Only ${back.left} ${back.left === 1 ? 'is' : 'are'} still out.`, 'backReturned'];
        return null;
    }
    const staysText = left => !left ? 'Nothing stays out. The loan is finished.' : `${left} ${left === 1 ? 'stays' : 'stay'} out.`;
    function renderBack() {
        const returned = wholeNumber('backReturned'), lost = wholeNumber('backLost'), problem = backProblem(returned, lost);
        setText('backLeft', String(back.left));
        $('backSave').hidden = back.left === 0;
        if (!back.busy) setBusy($('backSave'), false, back.unsure ? '🔄 Check the loan' : '📥 Take back');
        setText('backPreview', back.left === 0 ? 'Nothing is out any more. The loan is finished.' : problem ? problem[0] : `After saving: ${staysText(back.left - returned - lost)}`);
    }
    // Puts a changed loan in the list. A list that is still loading may hold the old numbers, so it is read again.
    function putLoan(loan) {
        openLoans = openLoans.filter(l => l.id !== loan.id);
        if (!loan.closed_at) openLoans.push(loan);
        if (status === 'loading') load(); else render();
    }
    async function readLoan(me, sid) {
        const sends = me.sends;
        const [loan] = await q(client().from('library_item_loans').select(LOAN_COLS).eq('id', me.id).limit(1));
        if (sid !== session || back !== me || sends !== me.sends) return; // a newer try knows better
        if (!loan) throw new Error('This loan was not found. Open the page again to see the list as it is now.');
        me.left = loan.closed_at ? 0 : leftOf(loan);
        putLoan(loan);
        renderBack();
    }
    async function saveBack() {
        if (!back || back.busy || back.left === 0) return;
        const sid = session, me = back, returned = wholeNumber('backReturned'), lost = wholeNumber('backLost'), before = me.left, note = $('backNote').value.trim() || null;
        const failed = message => showError('backDialog', 'backError', message);
        failed('');
        if (!me.unsure) {
            const problem = backProblem(returned, lost);
            if (problem) { failed(problem[0]); $(problem[1]).focus(); return; }
        }
        me.busy = true;
        setBusy($('backSave'), true, me.unsure ? 'Checking…' : 'Saving…');
        try {
            if (me.unsure) { await checkBack(me, sid, failed); return; }
            me.sends++;
            const result = await q(client().rpc('library_return_item', { p_loan: me.id, p_left: before, p_returned: returned, p_lost: lost, p_note: note }));
            if (sid !== session) return;
            const loan = openLoans.find(l => l.id === me.id);
            $('backDialog').close();
            if (loan) putLoan({ ...loan, returned_qty: loan.qty - loan.lost_qty - lost - result.left, lost_qty: loan.lost_qty + lost, lost_note: lost && note ? [loan.lost_note, note].filter(Boolean).join('; ') : loan.lost_note, closed_at: result.closed ? new Date().toISOString() : null });
            ui.put({ id: me.itemId, on_hand: result.on_hand });
            const what = [returned && `${returned} came back`, lost && `${lost} lost or broken`].filter(Boolean).join(', ');
            say(`"${itemName(me.itemId)}" from ${me.student}: ${what}. ${staysText(result.left)} ${result.on_hand} in stock now.`, 'success');
        } catch (e) {
            if (sid !== session) return;
            if (ui.isLost(e)) {
                console.warn('Library lending:', e && e.message);
                me.unsure = true;
                me.before = before;
                setBusy($('backSave'), true, 'Checking…');
                await checkBack(me, sid, failed);
            } else {
                failed(friendly(e));
                if (e.code === 'P0001') readLoan(me, sid).catch(() => {}); // not awaited, as for lending
            }
        } finally {
            me.busy = false;
            if (sid === session && back === me) renderBack();
        }
    }
    async function checkBack(me, sid, failed) {
        const lost = 'The connection was lost, so this may or may not be saved.';
        try {
            await readLoan(me, sid);
            if (sid !== session) return;
            me.unsure = false;
            ui.load(); // the stock may have changed with it
            if (me.left === me.before) { failed(`${lost} ${me.left} ${me.left === 1 ? 'is' : 'are'} still out, as before. Check this, then save again.`); return; }
            // The numbers were probably saved. They are cleared, so that Enter does not send them a second time.
            $('backReturned').value = '';
            $('backLost').value = '0';
            failed(`${lost} ${me.before} ${me.before === 1 ? 'was' : 'were'} out and ${me.left} ${me.left === 1 ? 'is' : 'are'} out now. ${me.left ? 'Check this first, and enter only what is not in it.' : 'Nothing more to take back.'}`);
        } catch (e) {
            if (sid === session) failed(`${lost} The loan cannot be read right now. Check it before you save again.`);
        }
    }
    function backClosed() {
        if (back && back.unsure) { load(); ui.load(); } // closed without knowing what is out
    }

    // ---------- Called by library-items.js ----------
    function reset() {
        session++; loadSeq++;
        installed = null; status = 'idle'; error = namesError = '';
        openLoans = []; finished = []; finishedNext = 0; finishedMore = false;
        lend = back = null;
        unsettled.clear(); students.clear();
        clearFind('');
        for (const id of ['lendDialog', 'backDialog']) if ($(id).open) $(id).close();
        for (const id of ['lendStudent', 'backWho']) $(id).textContent = '';
        $('loansSearch').value = '';
        $('loansFilter').value = 'all';
        setView('items');
        render();
    }
    function open() { return view === 'loans' ? load() : probe(); }
    function itemsChanged() { if (view === 'loans') render(); }
    // The text of the lending button of this item; '' for no button.
    function rowButton(item) {
        if (!installed || item.status !== 'active' || (item.on_hand < 1 && !unsettled.has(item.id))) return '';
        return item.returnable ? 'Lend' : 'Hand out';
    }

    $('itemsViewBtn').onclick = () => { setView('items'); };
    $('loansViewBtn').onclick = () => { if (view !== 'loans') { setView('loans'); load(); } };
    $('loansSearch').addEventListener('input', render);
    $('loansFilter').addEventListener('change', () => load());
    $('loansRetryBtn').onclick = () => { $('loansSearch').focus(); load(); };
    $('loansMore').onclick = showMore;
    $('loansBody').addEventListener('click', event => {
        const el = event.target.closest('[data-take-back]'), loan = el && openLoans.find(l => l.id === el.dataset.takeBack);
        if (loan) openBack(loan);
    });
    $('lendSearch').addEventListener('input', () => searchStudents(DEBOUNCE_MS));
    $('lendSearch').addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault(); // Enter here does not lend: it takes the only student found
        if (find.rows.length === 1) pick(find.rows[0]);
        else if (find.failed) searchStudents(0);
    });
    $('lendResults').addEventListener('click', event => {
        const el = event.target.closest('[data-student]'), student = el && find.rows.find(s => s.id === el.dataset.student);
        if (student) pick(student);
    });
    $('lendChange').onclick = () => {
        if (!lend || lend.busy) return;
        lend.student = null;
        renderLend();
        $('lendSearch').focus();
        $('lendSearch').select();
        searchStudents(0);
    };
    $('lendForm').addEventListener('input', () => renderLend());
    $('lendForm').onsubmit = event => { event.preventDefault(); saveLend(); };
    $('lendCheck').onclick = checkLend;
    $('backForm').addEventListener('input', () => renderBack());
    $('backForm').onsubmit = event => { event.preventDefault(); saveBack(); };
    ui.wireDialog('lendDialog', () => lend && lend.busy, lendClosed);
    ui.wireDialog('backDialog', () => back && back.busy, backClosed);

    window.LibraryItemLoans = { reset, open, itemsChanged, rowButton, lend: openLend };
})();
