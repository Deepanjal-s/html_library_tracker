// Unit tests for library-import.js: the "Import from this browser" payload, the preview/result rendering,
// and loan due status. Made-up data only. Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../library-import.js');

function storage(values) {
    const data = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    const writes = [];
    return { getItem: k => (k in data ? data[k] : null), setItem: (k, v) => writes.push([k, v]), removeItem: k => writes.push([k, null]), writes };
}

const books = [
    { id: 'bk_1', title: ' TEST-001 Atlas ', author: 'Made-up Author', isbn: '978-0-00-000001-1', tags: ['maps', ' '], status: 'borrowed', borrowedBy: 'TEST-001' },
    { id: 'bk_2', title: 'TEST-002 Poems', author: '', isbn: '', tags: 'poetry; verse', status: 'archived' },
    { id: 'bk_3', title: 'TEST-003 Weird status', status: 'lost' },
    { title: 'no id: skipped' },
];
const students = [
    { id: 'TEST-001', admissionNumber: 'TEST-001', name: 'Test Student 001', phone: '9000000001', class: '8A' },
    { id: 's_2', admissionNumber: 'TEST-002', name: 'Test Student 002', phone: '9000000002' },
    { id: 'TEST-009', name: 'Test Student 009' },
];
const transactions = [
    { id: 'tx_3', bookId: 'bk_1', studentId: 'TEST-001', type: 'return', createdAt: '2026-11-05T10:00:00Z' },
    { id: 'tx_1', bookId: 'bk_1', studentId: 'TEST-001', type: 'borrow', createdAt: '2026-11-01T10:00:00Z', dueDate: '2026-11-15T10:00:00Z' },
    { id: 'tx_4', bookId: 'bk_1', studentId: 's_2', type: 'borrow', createdAt: '2026-12-01T10:00:00Z', dueDate: null },
    { id: 'tx_x', bookId: 'bk_2', studentId: 's_2', type: 'borrow', createdAt: '2026-11-02T10:00:00Z', archived: true },
    { id: 'tx_5', bookId: 'bk_3', studentId: 'TEST-009', type: 'borrow', createdAt: '2026-10-01T10:00:00Z' },
    { id: 'tx_6', bookId: 'bk_3', studentId: 'TEST-001', type: 'borrow', createdAt: '2026-10-10T10:00:00Z' },
    { id: 'tx_7', bookId: 'bk_2', studentId: 's_2', type: 'return', createdAt: '2026-10-11T10:00:00Z' },
    { id: 'tx_bad', type: 'borrow' },
];
const reservations = [{ id: 'res_1', bookId: 'bk_2', studentId: 's_2', status: 'pending', createdAt: '2026-12-02T10:00:00Z' }, { id: 'res_2', bookId: 'bk_1', studentId: 'TEST-001' }];

test('hasLocalData: shown only when books, transactions or reservations exist', () => {
    assert.equal(L.hasLocalData(storage({})), false);
    assert.equal(L.hasLocalData(storage({ lib_books: [], lib_transactions: [], lib_reservations: [] })), false);
    assert.equal(L.hasLocalData(storage({ lib_students: students })), false, 'students alone are not library data');
    assert.equal(L.hasLocalData(storage({ lib_books: 'not json' })), false);
    assert.equal(L.hasLocalData(storage({ lib_books: { a: 1 } })), false, 'a non-list is ignored');
    assert.equal(L.hasLocalData(storage({ lib_books: books })), true);
    assert.equal(L.hasLocalData(storage({ lib_transactions: transactions })), true);
    assert.equal(L.hasLocalData(storage({ lib_reservations: reservations })), true);
});

test('readLocal only reads this browser\'s data', () => {
    const s = storage({ lib_books: books, lib_students: students, lib_transactions: transactions, lib_reservations: reservations, lib_reasons: ['x'] });
    const local = L.readLocal(s);
    assert.deepEqual(Object.keys(local).sort(), ['books', 'reservations', 'students', 'transactions']);
    assert.equal(local.books.length, 4);
    assert.deepEqual(s.writes, [], 'nothing written or removed');
});

test('buildPayload: books, students (ids and admission numbers only), reservations', () => {
    const { payload } = L.buildPayload({ books, students, transactions, reservations });
    assert.deepEqual(payload.books, [
        { id: 'bk_1', title: 'TEST-001 Atlas', author: 'Made-up Author', isbn: '978-0-00-000001-1', tags: ['maps'], status: 'borrowed' },
        { id: 'bk_2', title: 'TEST-002 Poems', author: '', isbn: '', tags: ['poetry', 'verse'], status: 'archived' },
        { id: 'bk_3', title: 'TEST-003 Weird status', author: '', isbn: '', tags: [], status: 'available' },
    ]);
    assert.deepEqual(payload.students, [
        { id: 'TEST-001', admissionNumber: 'TEST-001' }, { id: 's_2', admissionNumber: 'TEST-002' }, { id: 'TEST-009', admissionNumber: 'TEST-009' },
    ]);
    const text = JSON.stringify(payload);
    for (const secret of ['Test Student', '9000000001', '9000000002', '8A']) assert.ok(!text.includes(secret), `no ${secret} in the payload`);
    assert.deepEqual(payload.reservations, [
        { id: 'res_1', bookId: 'bk_2', studentId: 's_2', status: 'pending', createdAt: '2026-12-02T10:00:00.000Z' },
        { id: 'res_2', bookId: 'bk_1', studentId: 'TEST-001', status: 'pending', createdAt: null },
    ]);
});

test('buildPayload: borrow/return transactions are paired into loans, oldest first', () => {
    const { payload, notes } = L.buildPayload({ books, students, transactions, reservations });
    const byId = Object.fromEntries(payload.loans.map(l => [l.id, l]));
    assert.deepEqual(Object.keys(byId).sort(), ['tx_1', 'tx_4', 'tx_5', 'tx_6']);
    assert.deepEqual(byId.tx_1, { id: 'tx_1', bookId: 'bk_1', studentId: 'TEST-001', issuedAt: '2026-11-01T10:00:00.000Z', dueAt: '2026-11-15T10:00:00.000Z', returnedAt: '2026-11-05T10:00:00.000Z' });
    assert.equal(byId.tx_4.returnedAt, null, 'the current loan stays open');
    assert.equal(byId.tx_4.dueAt, null, 'no local due date: the database sets 14 days');
    assert.equal(byId.tx_5.returnedAt, '2026-10-10T10:00:00.000Z', 'a borrow without a return is closed by the next borrow of that book');
    assert.equal(byId.tx_6.returnedAt, null);
    assert.equal(notes.archivedSkipped, 1);
    assert.equal(notes.borrowsWithoutReturn, 1);
    assert.equal(notes.returnsWithoutBorrow, 1, 'tx_7 returns a book that was never borrowed');
    assert.equal(payload.loans.filter(l => !l.returnedAt && l.bookId === 'bk_1').length, 1, 'at most one open loan per copy');
});

test('buildPayload: empty or broken local data gives an empty payload', () => {
    const { payload } = L.buildPayload({ books: [null, 5, 'x'], students: [null], transactions: [{}], reservations: [{}] });
    assert.deepEqual(payload, { books: [], students: [], loans: [], reservations: [] });
    assert.deepEqual(L.buildPayload({}).payload, { books: [], students: [], loans: [], reservations: [] });
});

const preview = {
    dry_run: true, books_new: 2, books_duplicate: 0, books_merged_isbn: 1, copies_new: 3, copies_duplicate: 0, copies_conflict: 0,
    loans_new: 2, loans_duplicate: 0, loans_unmatched_student: 1, loans_unmatched_book: 0, loans_conflict: 0,
    reservations_new: 1, reservations_duplicate: 0, reservations_unmatched_student: 0, reservations_unmatched_book: 1, reservations_conflict: 0,
    skipped_invalid: 0, unmatched_students: ['TEST-009'],
};

test('renderResult: preview shows new / duplicate counts and the unmatched students with their local names', () => {
    const html = L.renderResult(preview, { students }, { archivedSkipped: 1, borrowsWithoutReturn: 1, returnsWithoutBorrow: 0 });
    assert.match(html, /Preview: nothing has been saved yet/);
    assert.match(html, /<td>Books \(titles\)<\/td><td data-count="new">2<\/td><td data-count="duplicate">0<\/td><td>1 joined an existing book with the same ISBN<\/td>/);
    assert.match(html, /<td>Copies<\/td><td data-count="new">3<\/td>/);
    assert.match(html, /<td>Loans<\/td><td data-count="new">2<\/td><td data-count="duplicate">0<\/td><td>1 student not found<\/td>/);
    assert.match(html, /<td>Reservations<\/td><td data-count="new">1<\/td><td data-count="duplicate">0<\/td><td>1 book not found<\/td>/);
    assert.match(html, /Students not found in the school list \(1\)/);
    assert.match(html, /<li><span class="tag">@TEST-009<\/span> Test Student 009<\/li>/);
    assert.match(html, /1 archived transactions were left out/);
    assert.match(html, /This browser&#39;s data stays as it is/);
});

test('renderResult: a second run is all duplicates', () => {
    const second = { ...preview, dry_run: true, books_new: 0, books_duplicate: 3, books_merged_isbn: 0, copies_new: 0, copies_duplicate: 3,
        loans_new: 0, loans_duplicate: 2, reservations_new: 0, reservations_duplicate: 1 };
    assert.equal(L.allDuplicates(second), true);
    assert.equal(L.allDuplicates(preview), false);
    assert.match(L.renderResult(second, { students }), /Everything here is already in the school database/);
    assert.match(L.renderResult({ ...second, dry_run: false }, { students }), /Nothing new was imported/);
    assert.match(L.renderResult({ ...preview, dry_run: false }, { students }), /Import finished\..*not changed/s);
});

test('renderResult escapes everything that came from this browser or the database', () => {
    const html = L.renderResult({ ...preview, unmatched_students: ['<img src=x onerror=alert(1)>'] }, { students: [{ id: '<img src=x onerror=alert(1)>', name: '<b>x</b>' }] });
    assert.ok(!html.includes('<img'), 'no raw tag');
    assert.ok(!html.includes('<b>x</b>'));
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(L.escapeHtml(`a&b"c'<>`), 'a&amp;b&quot;c&#39;&lt;&gt;');
});

test('dueStatus: overdue, due soon (3 days), on time, returned; no fines', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    assert.equal(L.dueStatus('2026-12-20T12:00:00Z', null, now), 'overdue');
    assert.equal(L.dueStatus('2026-12-23T12:00:00Z', null, now), 'due-soon');
    assert.equal(L.dueStatus('2027-01-04T12:00:00Z', null, now), 'on-time');
    assert.equal(L.dueStatus('2026-12-01T12:00:00Z', '2026-12-02T12:00:00Z', now), 'returned', 'a returned loan is never overdue');
    assert.equal(L.dueStatus(null, null, now), 'on-time');
    assert.equal(L.formatDate('nonsense'), '—');
});
