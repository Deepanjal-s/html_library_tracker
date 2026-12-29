// Unit tests for library-catalog-import.js: the admin "Bulk import" of books, kits and materials. Made-up data only.
// Run: node --test test/library_catalog_import.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../library-csv.js');
const B = require('../library-catalog-import.js');

const build = text => B.buildPayload(C.parse(text));
const messages = built => built.problems.map(p => `${p.line}: ${p.message}`);

test('every column goes into the payload; capitals and the order of the columns do not matter', () => {
    const built = build('Returnable,NAME,Type,Tags,ISBN,Author,Contents,Subject,Class,Unit\nNo,"Sun, Moon",BOOK, space ; class6 ;;,978-0,Asha Rao,,,,\nyes,Magnet Kit,kit,,,,"2 magnets, 1 compass",Science,6,box');
    assert.equal(built.error, '');
    assert.deepEqual(built.rows, [
        { row: 2, type: 'book', name: 'Sun, Moon', author: 'Asha Rao', isbn: '978-0', unit: '', class: '', subject: '', contents: '', tags: ['space', 'class6'], returnable: false },
        { row: 3, type: 'kit', name: 'Magnet Kit', author: '', isbn: '', unit: 'box', class: '6', subject: 'Science', contents: '2 magnets, 1 compass', tags: [], returnable: true },
    ]);
    assert.deepEqual([built.problems, built.unused], [[], []]);
});

test('a title column without a type column is a list of books', () => {
    const built = build('title,author\nRivers,Ravi Shah');
    assert.deepEqual(built.rows.map(r => [r.type, r.name, r.author]), [['book', 'Rivers', 'Ravi Shah']]);
});

test('with a type column, title works as name', () => {
    assert.deepEqual(build('type,title\nkit,Magnet Kit\n,No Type').rows.map(r => [r.type, r.name]), [['kit', 'Magnet Kit']]);
    assert.deepEqual(messages(build('type,title\n,No Type')), ['2: The type is missing. Use book, kit or material.']);
});

test('returnable: yes/no/true/false/1/0 in any capitals, empty is yes, anything else is a problem', () => {
    const built = build('type,name,returnable\n' + ['yes', 'NO', 'True', 'false', '1', '0', '', 'maybe', 'constructor'].map((v, i) => `kit,Kit ${i},${v}`).join('\n'));
    assert.deepEqual(built.rows.map(r => r.returnable), [true, false, true, false, true, false, true]);
    assert.deepEqual(messages(built), ['9: Returnable must be yes or no, not "maybe".', '10: Returnable must be yes or no, not "constructor".']);
});

test('stock, quantity and copies are not sent, and are named as not used', () => {
    const built = build('type,name,stock,Quantity,copies\nbook,Rivers,5,6,7');
    assert.deepEqual(built.unused, ['stock', 'quantity', 'copies']);
    assert.ok(!/stock|quantity|copies|on_hand/.test(JSON.stringify(built.rows)));
});

test('rows keep their line number: blank lines, rows of only commas and line breaks inside a cell', () => {
    const built = build('type,name,contents\r\nkit,A,"one\ntwo"\r\n\r\n,,\r\nkit,B,\r\n,"  ",\r\n');
    assert.deepEqual(built.rows.map(r => [r.row, r.name]), [[2, 'A'], [6, 'B']]);
    assert.deepEqual(built.problems, []);
});

test('bad rows are listed with their line, and the rest still goes in', () => {
    const built = build('type,name\ntoy,Ball\nkit,\nbook,Rivers');
    assert.deepEqual(messages(built), ['2: Unknown type "toy". Use book, kit or material.', '3: The name is missing.']);
    assert.deepEqual(built.rows.map(r => r.row), [4]);
});

test('an ISBN shortened by Excel, unreadable letters and a missing quote mark are problems, not wrong books', () => {
    const built = build('title,author,isbn\nA,,9.78014E+12\nB,,"9,78E+12"\nCaf\uFFFD,,\n"D, E,Asha Rao,1\nF,,080442957X\nG,,9780000000002');
    assert.deepEqual(built.problems.map(p => p.line), [2, 3, 4, 5]);
    assert.match(built.problems[0].message, /Excel has shortened the ISBN/);
    assert.match(built.problems[2].message, /CSV UTF-8/);
    assert.match(built.problems[3].message, /quote mark/);
    assert.deepEqual(built.rows.map(r => r.name), ['F', 'G']);
});

test('a quote mistake after a cell with line breaks belongs to its own row', () => {
    const built = build('type,name,contents,unit\nkit,A,"one\ntwo","x, y\nkit,B,,');
    assert.deepEqual(built.problems.map(p => p.line), [2]);
    assert.deepEqual(built.rows.map(r => r.name), ['B']);
});

test('a file that cannot be used is refused with the reason', () => {
    for (const [text, reason] of [
        ['', /needs a "name" column/], ['author,isbn\nx,1', /needs a "name" column/], ['name,author\nx,y', /needs a "type" column/],
        ['type,name', /no rows/], ['type,name\n,\n', /no rows/], ['type,"name, author\nbook,x', /column names has a quote mark/],
    ]) {
        const built = build(text);
        assert.match(built.error, reason, text);
        assert.deepEqual(built.rows, []);
    }
});

test('5000 rows are fine, 5001 are refused', () => {
    const file = n => 'title\n' + Array.from({ length: n }, (_, i) => `Book ${i}`).join('\n');
    assert.equal(build(file(5000)).rows.length, 5000);
    const over = build(file(5001));
    assert.deepEqual(over.rows, []);
    assert.equal(over.error, 'The file has 5001 rows, and at most 5000 can be imported at a time. Split it into smaller files.');
});

test('the template has every column and can be read back without a problem', () => {
    const built = build(C.stringify(B.templateRows()));
    assert.deepEqual(B.templateRows()[0], B.COLUMNS);
    assert.deepEqual(built.rows.map(r => r.type), ['book', 'kit', 'material']);
    assert.deepEqual([built.error, built.problems, built.unused], ['', [], []]);
});

test('problems from the file and from the database are put in file order, and all of them are counted', () => {
    const built = build('type,name\nkit,A\ntoy,B\nkit,C');
    const out = B.allProblems(built, { errors: [{ row: 4, message: 'Name is too long.' }, { row: 2, message: 'Name is too long.' }], errors_total: 1500 });
    assert.deepEqual(out.list.map(p => p.line), [2, 3, 4]);
    assert.equal(out.total, 1501);
    assert.equal(B.allProblems(built, {}).total, 1);
});

test('the problem rows CSV can be corrected and imported again', () => {
    const built = build('Name,Type,Shelf\n"=Ball, red",toy,A1\nRivers,book,A2\n,kit,');
    const rows = B.problemRows(built, B.allProblems(built, {}).list);
    assert.deepEqual(rows, [['line', 'problem', 'name', 'type', 'shelf'],
        [2, 'Unknown type "toy". Use book, kit or material.', '=Ball, red', 'toy', 'A1'], [4, 'The name is missing.', '', 'kit', '']]);
    const again = build(C.stringify(rows).replace(',toy,', ',material,'));
    assert.deepEqual(again.rows.map(r => [r.type, r.name]), [['material', '=Ball, red']]);
    assert.deepEqual(again.unused, ['shelf']);
    assert.deepEqual(B.problemRows(again, again.problems)[0], ['line', 'problem', 'name', 'type', 'shelf']);
});

test('in the browser it is window.LibraryCatalogImport', () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'library-catalog-import.js'), 'utf8'), { window });
    assert.equal(window.LibraryCatalogImport.MAX_ROWS, 5000);
});
