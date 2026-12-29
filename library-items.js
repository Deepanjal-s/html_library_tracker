/* The "Kits & Materials" page: things the library keeps by number (kits, cardboard, scissors, glue), on the school's
   own Supabase (backend migration 015: library_items, library_item_moves, library_change_item_stock). Only in the
   school-database mode: library-cloud.js calls enter() and leave(), and the menu calls open(), which reads the list.
   Row-level security decides who may read and change; librarians and admins may do the same things here.
   The stock (on_hand) is changed only by library_change_item_stock, which also writes the history. The database
   refuses on_hand in an insert or update, and refuses every upsert, so a new item is an insert and an edit an update.
   Lending (migration 017) is in library-item-loans.js, loaded after this file: it uses LibraryItems.ui, and this file
   tells it about the page through window.LibraryItemLoans (reset, open, itemsChanged, rowButton, lend).
   Needs library-import.js, library-cloud.js, librarian-signin.js and the page's own toast(). */
(function () {
    'use strict';
    const esc = window.LibraryImport.escapeHtml;
    const $ = id => document.getElementById(id);
    const ITEM_COLS = 'id,kind,name,unit,class_level,subject,contents,returnable,on_hand,status';
    const MOVE_COLS = 'id,delta,on_hand_after,reason,note,created_at';
    const PAGE_ROWS = 1000;  // Supabase gives at most 1,000 rows per request
    const HISTORY_ROWS = 50;
    const MAX_STOCK = 100000;
    const WAIT_MS = 20000;   // a request without an answer after this counts as a lost connection
    const KIND = { kit: 'Kit', material: 'Material' };
    const REASON = { stock_in: 'Came in', damaged: 'Removed', correction: 'Counted', issue: 'Lent', return: 'Returned' };
    const MISSING = 'Kits and materials are not set up on the school database yet. Ask the admin to run migration 015.';

    let active = false, session = 0, loadSeq = 0, schoolId = null;
    let items = [], status = 'idle', listError = ''; // status: idle | loading | ready | missing | error
    let edit = null, stock = null, history = null;   // what each window is about; null when it is closed

    // ---------- Database ----------
    function client() {
        const sb = window.LibrarianSignin && window.LibrarianSignin.getClient();
        if (!sb) throw new Error('Your librarian sign-in has ended. Sign in again.');
        return sb;
    }
    async function q(request) {
        const { data, error } = await (AbortSignal.timeout ? request.abortSignal(AbortSignal.timeout(WAIT_MS)) : request);
        if (error) throw error;
        return data;
    }
    const isMissing = error => ['42P01', 'PGRST205', 'PGRST202'].includes(error && error.code);
    // Only an answer from the database (an SQL or PostgREST code) says that nothing was saved. Without one, or when the
    // server lost its own database connection (08..., PGRST00.), the change may have been saved.
    function isLost(error) {
        const code = String((error && error.code) || '');
        return !/^([0-9A-Z]{5}|PGRST\w+)$/.test(code) || /^(08|PGRST00)/.test(code);
    }
    function friendly(error) {
        console.warn('Library items:', error && error.message);
        if (isMissing(error)) return MISSING;
        if (error && error.code === 'PGRST116') return 'This item was not found. Open the page again to see the list as it is now.';
        if (error && /abort|timeout|timed out/i.test(`${error.name} ${error.message}`)) return 'The school database did not answer. Check the internet and try again.';
        return window.LibraryCloud.friendly(error);
    }
    async function load() {
        const seq = ++loadSeq, found = new Map();
        status = 'loading'; listError = '';
        render();
        try {
            const sb = client();
            for (let from = 0; ; from += PAGE_ROWS) {
                const page = await q(sb.from('library_items').select(ITEM_COLS).order('name').order('id').range(from, from + PAGE_ROWS - 1));
                if (seq !== loadSeq) return;
                page.forEach(item => found.set(item.id, item));
                if (page.length < PAGE_ROWS) break;
            }
            items = [...found.values()];
            status = 'ready';
        } catch (e) {
            if (seq !== loadSeq) return;
            status = isMissing(e) ? 'missing' : 'error';
            if (status === 'missing') items = [];
            listError = friendly(e);
        }
        render();
    }
    const itemOf = id => items.find(i => i.id === id) || null;
    const readItem = id => q(client().from('library_items').select(ITEM_COLS).eq('id', id).single());
    // Puts a changed item in the list. A list that is still loading may hold the old values, so it is read again.
    function put(item) {
        const merged = { ...itemOf(item.id), ...item };
        if (merged.name) items = [...items.filter(i => i.id !== item.id), merged];
        if (status === 'loading' || !merged.name) load(); else render();
    }

    // ---------- Page ----------
    $('page-items').innerHTML = `
        <div class="card">
            <h2 class="card-title">🧰 Kits &amp; Materials</h2>
            <div id="itemsView">
                <div class="search-bar">
                    <input type="search" id="itemsSearch" aria-label="Search kits and materials" placeholder="Search by name, class, subject, contents..." style="flex:2;" />
                    <select id="itemsFilter" aria-label="Show">
                        <option value="all">All</option>
                        <option value="kit">Kits</option>
                        <option value="material">Materials</option>
                        <option value="out">Out of stock</option>
                        <option value="archived">Archived</option>
                    </select>
                    <button type="button" class="btn btn-primary" id="itemsAddBtn">+ Add item</button>
                </div>
                <p class="text-muted text-sm" id="itemsCount" role="status"></p>
                <p class="signin-error" id="itemsError" role="alert" hidden></p>
                <button type="button" class="btn btn-outline btn-sm" id="itemsRetryBtn" hidden>🔄 Try again</button>
                <table class="items-table" id="itemsTable">
                    <thead><tr><th>Name</th><th>Kind</th><th>Unit</th><th>Class</th><th>Subject</th><th>Stock</th><th>Returnable</th><th>Actions</th></tr></thead>
                    <tbody id="itemsBody"></tbody>
                </table>
            </div>
            <p class="items-sr" id="itemsSay" role="status"></p>
        </div>`;
    document.body.insertAdjacentHTML('beforeend', `
        <dialog class="modal items-dialog" id="itemDialog" aria-labelledby="itemDialogTitle">
            <form id="itemForm" novalidate>
                <div class="modal-header"><h3 id="itemDialogTitle"></h3><button type="button" class="modal-close" data-items-close aria-label="Close">✕</button></div>
                <div class="form-row">
                    <div class="form-group"><label for="itemKind">Kind</label>
                        <select id="itemKind"><option value="kit">Kit</option><option value="material">Material</option></select></div>
                    <div class="form-group"><label for="itemUnit">Unit</label>
                        <input type="text" id="itemUnit" maxlength="30" placeholder="piece" /></div>
                </div>
                <div class="form-group"><label for="itemName">Name <span style="color:var(--danger);">*</span></label>
                    <input type="text" id="itemName" maxlength="200" aria-required="true" /></div>
                <div class="form-row">
                    <div class="form-group"><label for="itemClass">Class (optional)</label><input type="text" id="itemClass" maxlength="100" /></div>
                    <div class="form-group"><label for="itemSubject">Subject (optional)</label><input type="text" id="itemSubject" maxlength="100" /></div>
                </div>
                <div class="form-group"><label for="itemContents">Contents (optional)</label>
                    <textarea id="itemContents" rows="3" maxlength="2000" placeholder="What is in it"></textarea></div>
                <label class="items-check"><input type="checkbox" id="itemReturnable" /> Returnable (it comes back after use)</label>
                <p class="text-muted text-sm">Stock starts at 0. Use Update stock after saving.</p>
                <p class="signin-error" id="itemError" role="alert"></p>
                <div class="modal-footer"><button type="button" class="btn btn-outline" data-items-close>Cancel</button>
                    <button type="submit" class="btn btn-primary" id="itemSave">💾 Save</button></div>
            </form>
        </dialog>
        <dialog class="modal items-dialog" id="stockDialog" aria-labelledby="stockDialogTitle">
            <form id="stockForm" novalidate>
                <div class="modal-header"><h3 id="stockDialogTitle"></h3><button type="button" class="modal-close" data-items-close aria-label="Close">✕</button></div>
                <p class="mb-2">In stock now: <strong id="stockNow"></strong></p>
                <fieldset class="items-modes"><legend>What happened?</legend>
                    <label class="items-check"><input type="radio" name="stockMode" value="add" /> Add (more came in)</label>
                    <label class="items-check"><input type="radio" name="stockMode" value="remove" /> Remove (broken, lost or used up)</label>
                    <label class="items-check"><input type="radio" name="stockMode" value="set" /> Set (I counted them)</label>
                </fieldset>
                <div class="form-group"><label for="stockQty">How many</label>
                    <input type="text" id="stockQty" inputmode="numeric" autocomplete="off" maxlength="9" aria-required="true" /></div>
                <div class="form-group"><label for="stockNote">Note (optional, at most 300 characters)</label>
                    <textarea id="stockNote" rows="2" maxlength="300"></textarea></div>
                <p class="items-preview" id="stockPreview" role="status"></p>
                <p class="signin-error" id="stockError" role="alert"></p>
                <div class="modal-footer"><button type="button" class="btn btn-outline" data-items-close>Cancel</button>
                    <button type="submit" class="btn btn-primary" id="stockSave">💾 Save</button></div>
            </form>
        </dialog>
        <dialog class="modal items-dialog items-wide" id="historyDialog" aria-labelledby="historyDialogTitle">
            <div class="modal-header"><h3 id="historyDialogTitle" tabindex="-1"></h3><button type="button" class="modal-close" data-items-close aria-label="Close">✕</button></div>
            <p class="text-muted text-sm" id="historyCount" role="status"></p>
            <p class="signin-error" id="historyError" role="alert"></p>
            <table class="items-table" id="historyTable">
                <thead><tr><th>Date</th><th>Change</th><th>Stock after</th><th>Reason</th><th>Note</th></tr></thead>
                <tbody id="historyBody"></tbody>
            </table>
            <div class="modal-footer"><button type="button" class="btn btn-outline" id="historyMore">Show more</button>
                <button type="button" class="btn btn-primary" data-items-close>Close</button></div>
        </dialog>`);

    // A message for everyone: the toast is not read out by screen readers, the status line is.
    function say(text, type) { toast(text, type); $('itemsSay').textContent = text; }

    function shown() {
        const search = $('itemsSearch').value.trim().toLowerCase(), filter = $('itemsFilter').value;
        return items.filter(i => {
            if ((i.status === 'archived') !== (filter === 'archived')) return false;
            if (KIND[filter] && i.kind !== filter) return false;
            if (filter === 'out' && i.on_hand !== 0) return false;
            return !search || [i.name, i.class_level, i.subject, i.contents].some(v => String(v || '').toLowerCase().includes(search));
        }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : 1));
    }
    function countText(list) {
        const n = list.length, things = `item${n === 1 ? '' : 's'}`;
        if ($('itemsFilter').value === 'archived') return `${n} archived ${things}`;
        return `${n} ${things}, ${list.filter(i => i.on_hand === 0).length} out of stock`;
    }
    const btn = (action, item, label, cls = 'btn-outline') =>
        `<button type="button" class="btn btn-sm ${cls}" data-item-action="${action}" data-id="${esc(item.id)}" aria-label="${esc(`${label}: ${item.name}`)}">${label}</button>`;
    const cell = (label, html, empty) => `<td data-label="${label}"${empty ? ' class="items-blank"' : ''}>${html}</td>`;
    function rowHtml(i) {
        const archived = i.status === 'archived';
        const lend = window.LibraryItemLoans && window.LibraryItemLoans.rowButton(i); // "Lend", "Hand out" or nothing
        const actions = [archived ? '' : btn('stock', i, 'Update stock', 'btn-primary'), lend ? btn('lend', i, lend, 'btn-success') : '', btn('history', i, 'History'), btn('edit', i, 'Edit'),
            archived ? btn('restore', i, 'Restore') : btn('archive', i, 'Archive')];
        return `<tr data-item="${esc(i.id)}">
            <td class="items-name"><strong>${esc(i.name)}</strong>${archived ? ' <span class="tag">Archived</span>' : ''}${i.contents ? `<div class="items-contents text-muted text-sm">${esc(i.contents)}</div>` : ''}</td>
            ${cell('Kind', esc(KIND[i.kind] || i.kind))}
            ${cell('Unit', esc(i.unit))}
            ${cell('Class', esc(i.class_level || '—'), !i.class_level)}
            ${cell('Subject', esc(i.subject || '—'), !i.subject)}
            ${cell('Stock', `<strong data-stock>${esc(i.on_hand)}</strong>${i.on_hand === 0 ? ' <span class="badge badge-archived">Out of stock</span>' : ''}`)}
            ${cell('Returnable', i.returnable ? 'Yes' : 'No')}
            <td class="items-actions">${actions.join(' ')}</td></tr>`;
    }
    function setText(id, text) { if ($(id).textContent !== text) $(id).textContent = text; } // same text: not read out again
    function render() {
        const list = shown(), known = status === 'ready' || items.length > 0, focused = document.activeElement;
        const key = focused && $('itemsBody').contains(focused) ? { ...focused.dataset } : null;
        const old = status === 'error' && items.length ? ' The list below may be old.' : '';
        setText('itemsCount', known ? countText(list) : status === 'loading' ? 'Loading kits and materials…' : '');
        setText('itemsError', listError + old);
        $('itemsError').hidden = !listError;
        $('itemsRetryBtn').hidden = status !== 'error';
        $('itemsAddBtn').disabled = status === 'missing';
        $('itemsTable').hidden = !known;
        $('itemsBody').innerHTML = list.map(rowHtml).join('')
            || `<tr><td colspan="8" class="text-center text-muted">${items.length ? 'No kits or materials found.' : 'No kits or materials yet. Add the first one.'}</td></tr>`;
        if (key) focusAction(key.itemAction, key.id); // the buttons are new: keep the keyboard where it was
        if (window.LibraryItemLoans) window.LibraryItemLoans.itemsChanged();
    }
    // Focus on this button of this item, or its first button (Archive is Restore after archiving), or "Add item".
    function focusAction(action, id) {
        const buttons = [...$('itemsBody').querySelectorAll('[data-item-action]')].filter(b => b.dataset.id === id);
        (buttons.find(b => b.dataset.itemAction === action) || buttons[0] || $('itemsAddBtn')).focus();
    }

    // ---------- Windows ----------
    let opener = null;
    function openDialog(id, from, focusEl) {
        opener = from;
        $(id).showModal();
        focusEl.focus();
    }
    // The browser gives focus back to the button that opened the window. That button may be gone (the list was drawn again).
    function afterClose() {
        const at = document.activeElement; // for a moment this can still be a field of the closed window
        if (active && opener && (!at || at === document.body || at.closest('dialog:not([open])'))) (opener.focus || focusAction)(opener.action, opener.id);
        opener = null;
    }
    // aria-disabled, not disabled: a disabled button would lose the keyboard focus.
    function setBusy(button, on, label) {
        button.setAttribute('aria-disabled', String(on));
        button.textContent = label;
    }
    // An error stays in the window with what was typed; if the window was closed meanwhile, it is a toast.
    function showError(dialogId, errorId, text) {
        $(errorId).textContent = text;
        if (text && !$(dialogId).open) say(text, 'error');
    }

    // ---------- Add and edit ----------
    function openEdit(item) {
        if (edit && edit.busy) return;
        edit = { id: item ? item.id : null, busy: false };
        $('itemDialogTitle').textContent = item ? '✏️ Edit item' : '🧰 Add item';
        $('itemKind').value = item ? item.kind : 'kit';
        $('itemName').value = item ? item.name : '';
        $('itemUnit').value = item ? item.unit : 'piece';
        $('itemClass').value = (item && item.class_level) || '';
        $('itemSubject').value = (item && item.subject) || '';
        $('itemContents').value = (item && item.contents) || '';
        $('itemReturnable').checked = item ? item.returnable : true;
        $('itemError').textContent = '';
        setBusy($('itemSave'), false, '💾 Save');
        openDialog('itemDialog', { action: 'edit', id: item ? item.id : null }, item ? $('itemName') : $('itemKind'));
    }
    async function saveItem() {
        if (!edit || edit.busy) return;
        const sid = session, me = edit, text = id => $(id).value.trim();
        const fields = {
            kind: $('itemKind').value, name: text('itemName'), unit: text('itemUnit') || 'piece', class_level: text('itemClass') || null,
            subject: text('itemSubject') || null, contents: text('itemContents') || null, returnable: $('itemReturnable').checked,
        };
        const failed = message => showError('itemDialog', 'itemError', message);
        failed('');
        if (!fields.name) { failed('Name is required.'); $('itemName').focus(); return; }
        me.busy = true;
        setBusy($('itemSave'), true, 'Saving…');
        let sent = false;
        try {
            const sb = client();
            if (!me.id && !schoolId) {
                const id = await q(sb.rpc('ledger_school_id'));
                if (sid !== session) return;
                schoolId = id;
            }
            sent = true;
            const saved = await q(me.id
                ? sb.from('library_items').update(fields).eq('id', me.id).select(ITEM_COLS).single()
                : sb.from('library_items').insert({ school_id: schoolId, ...fields }).select(ITEM_COLS).single());
            if (sid !== session) return;
            $('itemDialog').close();
            put(saved);
            say(me.id ? `"${saved.name}" saved.` : `"${saved.name}" added. Use Update stock to set how many there are.`, 'success');
        } catch (e) {
            if (sid !== session) return;
            if (e && e.code === '23505') failed(duplicateText(fields));
            else if (!me.id && sent && isLost(e)) {
                console.warn('Library items:', e && e.message);
                failed('The connection was lost, so this item may or may not be saved. Close this window and look for it in the list before you save again.');
                load();
            } else failed(friendly(e));
        } finally {
            me.busy = false;
            if (sid === session) setBusy($('itemSave'), false, '💾 Save');
        }
    }
    function duplicateText({ kind, name }) {
        const same = items.find(i => i.kind === kind && i.name.trim().toLowerCase() === name.toLowerCase());
        return `This ${kind} is already in the list.${same && same.status === 'archived' ? ' It is archived: choose Archived in the list to restore it.' : ''}`;
    }

    // ---------- Archive and restore ----------
    const changing = new Set();
    async function setStatus(item, next) {
        if (changing.has(item.id)) return;
        if (next === 'archived' && !confirm(`Archive "${item.name}"? It leaves the list and its stock can no longer change. You can restore it later.`)) return;
        const sid = session;
        changing.add(item.id);
        try {
            const saved = await q(client().from('library_items').update({ status: next }).eq('id', item.id).select(ITEM_COLS).single());
            if (sid !== session) return;
            put(saved);
            say(next === 'archived' ? `"${saved.name}" archived.` : `"${saved.name}" restored.`, 'info');
        } catch (e) { if (sid === session) say(friendly(e), 'error'); }
        finally { changing.delete(item.id); }
    }

    // ---------- Update stock ----------
    const stockMode = () => document.querySelector('input[name="stockMode"]:checked').value;
    function stockQty() { const text = $('stockQty').value.trim(); return /^\d+$/.test(text) ? Number(text) : null; }
    function openStock(item) {
        if (stock && stock.busy) return;
        // unsure: the last change may or may not be saved, and the stock has not been read again yet.
        stock = { id: item.id, onHand: item.on_hand, busy: false, unsure: false, sends: 0 };
        $('stockDialogTitle').textContent = `Update stock: ${item.name}`;
        document.querySelector('input[name="stockMode"][value="add"]').checked = true;
        $('stockQty').value = '';
        $('stockNote').value = '';
        $('stockError').textContent = '';
        setBusy($('stockSave'), false, '💾 Save');
        renderStock();
        openDialog('stockDialog', { action: 'stock', id: item.id }, document.querySelector('input[name="stockMode"]:checked'));
    }
    function renderStock() {
        const item = itemOf(stock.id), qty = stockQty(), mode = stockMode(), now = stock.onHand;
        setText('stockNow', `${now}${item ? ` (unit: ${item.unit})` : ''}`);
        let text = 'Type a whole number to see the new stock.';
        if (qty != null) {
            const next = mode === 'add' ? now + qty : mode === 'remove' ? now - qty : qty;
            const sum = mode === 'add' ? ` (${now} + ${qty})` : mode === 'remove' ? ` (${now} - ${qty})` : ` (now ${now})`;
            text = next < 0 ? `There are only ${now} in stock.`
                : next === now ? `The stock stays ${now}. Nothing is added to the history.` : `New stock: ${next}${sum}`;
        }
        setText('stockPreview', text);
    }
    function stockProblem(mode, qty) {
        if (qty == null) return 'Enter a whole number.';
        if (mode !== 'set' && qty < 1) return 'Enter 1 or more.';
        return qty > MAX_STOCK ? `Enter ${MAX_STOCK} or less.` : '';
    }
    // Reads one item again: its stock may have been changed by someone else, or by our own change that got no answer.
    async function readStock(me, sid) {
        const sends = me.sends;
        const item = await readItem(me.id);
        if (sid !== session || stock !== me || sends !== me.sends) return; // a newer save knows better
        me.onHand = item.on_hand;
        put(item);
        renderStock();
    }
    async function saveStock() {
        if (!stock || stock.busy) return;
        const sid = session, me = stock, mode = stockMode(), qty = stockQty(), before = me.onHand;
        const failed = message => showError('stockDialog', 'stockError', message);
        failed('');
        if (!me.unsure) {
            const problem = stockProblem(mode, qty);
            if (problem) { failed(problem); $('stockQty').focus(); return; }
        }
        me.busy = true;
        setBusy($('stockSave'), true, me.unsure ? 'Checking…' : 'Saving…');
        try {
            if (me.unsure) { await checkStock(me, sid, failed); return; }
            me.sends++;
            const result = await q(client().rpc('library_change_item_stock', { p_item: me.id, p_mode: mode, p_qty: qty, p_note: $('stockNote').value.trim() || null }));
            if (sid !== session) return;
            const item = itemOf(me.id);
            $('stockDialog').close();
            put({ id: me.id, on_hand: result.on_hand }); // the database's number: someone else may have changed it too
            say(`${item ? `"${item.name}": ` : ''}${result.on_hand} in stock now.`, 'success');
        } catch (e) {
            if (sid !== session) return;
            if (isLost(e)) {
                console.warn('Library items:', e && e.message);
                me.unsure = true;
                me.before = before;
                setBusy($('stockSave'), true, 'Checking…');
                await checkStock(me, sid, failed);
            } else {
                failed(friendly(e)); // a refusal (P0001) comes with the database's own message
                // Shows the stock the message is about. Not awaited: the window can be used or closed meanwhile.
                if (e.code === 'P0001') readStock(me, sid).catch(() => {});
            }
        } finally {
            me.busy = false;
            if (sid === session) setBusy($('stockSave'), false, me.unsure ? '🔄 Check the stock' : '💾 Save');
        }
    }
    async function checkStock(me, sid, failed) {
        const lost = 'The connection was lost, so this change may or may not be saved.';
        try {
            await readStock(me, sid);
            if (sid !== session) return;
            me.unsure = false;
            failed(`${lost} The stock was ${me.before} and is ${me.onHand} now. Check this first, and save again only if your change is not in it.`);
        } catch (e) {
            if (sid === session) failed(`${lost} The stock cannot be read right now. Check the stock before you change it again.`);
        }
    }

    // ---------- History ----------
    function openHistory(item) {
        history = { id: item.id, moves: [], more: false, busy: false };
        $('historyDialogTitle').textContent = `History: ${item.name}`;
        renderHistory();
        openDialog('historyDialog', { action: 'history', id: item.id }, $('historyDialogTitle'));
        loadHistory();
    }
    async function loadHistory() {
        const me = history, sid = session;
        if (!me || me.busy) return;
        const from = me.moves.length;
        me.busy = true;
        $('historyError').textContent = '';
        setText('historyCount', 'Loading…');
        try {
            // One row more than is shown, to know if there are more.
            const rows = await q(client().from('library_item_moves').select(MOVE_COLS).eq('item_id', me.id)
                .order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + HISTORY_ROWS));
            if (sid !== session || me !== history) return;
            // A change made meanwhile moves the older rows down, so a row can come twice.
            me.moves.push(...rows.slice(0, HISTORY_ROWS).filter(r => !me.moves.some(m => m.id === r.id)));
            me.more = rows.length > HISTORY_ROWS;
            me.loaded = true;
        } catch (e) {
            if (sid !== session || me !== history) return;
            $('historyError').textContent = friendly(e);
            me.more = true; // the button tries again
        } finally { me.busy = false; }
        renderHistory();
        const next = $('historyBody').rows[from];
        if (from && next && $('historyDialog').open) next.focus(); // the first new row
    }
    function renderHistory() {
        const { moves, more, loaded } = history;
        setText('historyCount', !loaded ? '' : !moves.length ? 'No changes yet.' : more ? `The newest ${moves.length} changes` : `${moves.length} change${moves.length === 1 ? '' : 's'}`);
        $('historyTable').hidden = !moves.length;
        $('historyMore').hidden = !more;
        $('historyMore').textContent = loaded ? 'Show more' : 'Try again';
        $('historyBody').innerHTML = moves.map(m => `<tr tabindex="-1">
            ${cell('Date', esc(new Date(m.created_at).toLocaleString()))}
            ${cell('Change', `<strong>${m.delta > 0 ? '+' : ''}${esc(m.delta)}</strong>`)}
            ${cell('Stock after', esc(m.on_hand_after))}
            ${cell('Reason', esc(REASON[m.reason] || m.reason))}
            ${cell('Note', esc(m.note || '—'), !m.note)}</tr>`).join('');
    }

    // ---------- Mode ----------
    function reset() {
        session++; loadSeq++;
        items = []; status = 'idle'; listError = ''; schoolId = null;
        edit = stock = history = opener = null;
        changing.clear();
        for (const id of ['itemDialog', 'stockDialog', 'historyDialog']) if ($(id).open) $(id).close();
        if (window.LibraryItemLoans) window.LibraryItemLoans.reset();
        $('historyBody').innerHTML = '';
        $('itemsSearch').value = '';
        $('itemsFilter').value = 'all';
        $('itemsSay').textContent = '';
        render();
    }
    function enter() { reset(); active = true; }
    function leave() {
        active = false;
        reset();
        // This page has no menu entry outside the school-database mode: do not leave it open.
        if ($('page-items').classList.contains('active')) document.querySelector('#mainNav button[data-page="dashboard"]').click();
    }
    function open() {
        if (!active) return;
        if (window.LibraryItemLoans) window.LibraryItemLoans.open();
        return load();
    }

    $('itemsSearch').addEventListener('input', render);
    $('itemsFilter').addEventListener('change', render);
    $('itemsAddBtn').onclick = () => openEdit(null);
    $('itemsRetryBtn').onclick = () => { $('itemsSearch').focus(); load(); };
    $('itemsBody').addEventListener('click', event => {
        const el = event.target.closest('[data-item-action]'), item = el && itemOf(el.dataset.id);
        if (!item) return;
        const actions = { stock: openStock, history: openHistory, edit: openEdit, archive: i => setStatus(i, 'archived'), restore: i => setStatus(i, 'active'),
            lend: i => window.LibraryItemLoans.lend(i) };
        actions[el.dataset.itemAction](item);
    });
    $('itemForm').onsubmit = event => { event.preventDefault(); saveItem(); };
    $('stockForm').onsubmit = event => { event.preventDefault(); saveStock(); };
    $('stockForm').addEventListener('input', () => renderStock());
    $('historyMore').onclick = loadHistory;
    // busy(): the window waits for an answer. closed(): what to do when it is closed, before the focus goes back.
    function wireDialog(id, busy, closed) {
        const dialog = $(id);
        dialog.addEventListener('cancel', event => { if (busy()) event.preventDefault(); }); // Escape: wait for the answer
        dialog.addEventListener('close', () => { if (active) closed(); afterClose(); });
        dialog.querySelectorAll('[data-items-close]').forEach(b => { b.onclick = () => { if (!busy()) dialog.close(); }; });
    }
    wireDialog('itemDialog', () => edit && edit.busy, () => {});
    wireDialog('stockDialog', () => stock && stock.busy, () => { if (stock && stock.unsure) load(); }); // closed without knowing the stock
    wireDialog('historyDialog', () => false, () => {});

    window.LibraryItems = {
        enter, leave, open,
        ui: { client, q, isMissing, isLost, friendly, itemOf, readItem, put, load, isLoading: () => status === 'loading', render,
            say, setText, cell, setBusy, showError, openDialog, wireDialog },
    };
})();
