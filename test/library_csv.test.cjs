// Unit tests for library-csv.js: reading and writing CSV. Made-up data only.
// Run: node --test test/library_csv.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../library-csv.js');

const cells = text => C.parse(text).rows.map(r => Object.values(r.values));

test('the examples in the README are read as before', () => {
    assert.deepEqual(C.parse('admission,name,class\n00123,Asha Rao,6A\n00124,Ravi Shah,7B\n'), {
        headers: ['admission', 'name', 'class'],
        rows: [{ line: 2, values: { admission: '00123', name: 'Asha Rao', class: '6A' } },
            { line: 3, values: { admission: '00124', name: 'Ravi Shah', class: '7B' } }],
        errors: [],
    });
    const book = C.parse('id,title,author,isbn,status,tags,borrowedBy\nbk_001,Example Book,Example Author,9780000000000,available,fiction;class6,');
    assert.deepEqual(book.rows[0].values, { id: 'bk_001', title: 'Example Book', author: 'Example Author', isbn: '9780000000000', status: 'available', tags: 'fiction;class6', borrowedby: '' });
});

test('headers are trimmed and lower-cased; the first of two equal headers is used', () => {
    const out = C.parse(' ID , "Name ",name\n1,Asha,Other');
    assert.deepEqual(out.headers, ['id', 'name', 'name']);
    assert.deepEqual(out.rows[0].values, { id: '1', name: 'Asha' });
});

test('quoted cells: commas, doubled quotes, line breaks, spaces around the quotes', () => {
    assert.deepEqual(cells('a,b\n"One, two","She said ""hi"""\n"line 1\nline 2","x\r\ny"\n  "p,q"  , plain \n"",""""'),
        [['One, two', 'She said "hi"'], ['line 1\nline 2', 'x\r\ny'], ['p,q', 'plain'], ['', '"']]);
});

test('spaces are trimmed outside quotes and kept inside them', () => {
    assert.deepEqual(cells('a,b\n  x  ,"  y  "'), [['x', '  y  ']]);
});

test('CRLF, LF and mixed line endings, with or without a last line break', () => {
    const want = [['1', '2'], ['3', '4']];
    for (const text of ['a,b\n1,2\n3,4', 'a,b\r\n1,2\r\n3,4\r\n', 'a,b\r\n1,"2"\r\n3,4\n']) assert.deepEqual(cells(text), want);
});

test('a UTF-8 BOM is ignored, also before a quoted header', () => {
    assert.deepEqual(C.parse('\uFEFFid,name\n1,Asha').headers, ['id', 'name']);
    assert.deepEqual(C.parse('\uFEFF"id",name\n1,Asha').headers, ['id', 'name']);
});

test('blank lines are skipped and line is the real line where the row starts', () => {
    const out = C.parse('\n  \nid,name\r\n\r\n1,"two\r\nlines"\n\n2,b\n   \n3,"x\n\ny"\n4,d\n');
    assert.deepEqual(out.headers, ['id', 'name']);
    assert.deepEqual(out.rows.map(r => [r.line, r.values.id]), [[5, '1'], [8, '2'], [10, '3'], [13, '4']]);
});

test('short rows get empty cells, long rows lose the extra cells', () => {
    assert.deepEqual(cells('a,b,c\n1\n1,2,3,4,5\n,,'), [['1', '', ''], ['1', '2', '3'], ['', '', '']]);
});

test('empty input gives no headers, rows or errors', () => {
    for (const text of ['', '\uFEFF', '\n\r\n  \n', null, undefined]) assert.deepEqual(C.parse(text), { headers: [], rows: [], errors: [] });
    assert.deepEqual(C.parse('a,b'), { headers: ['a', 'b'], rows: [], errors: [] });
});

test('an unclosed quote is reported with its line, and the other rows are still read', () => {
    const out = C.parse('id,title\n1,Fine\n2,"Not closed\n3,Also fine\n');
    assert.deepEqual(out.rows.map(r => Object.values(r.values)), [['1', 'Fine'], ['2', '"Not closed'], ['3', 'Also fine']]);
    assert.equal(out.errors.length, 1);
    assert.equal(out.errors[0].line, 3);
    assert.match(out.errors[0].message, /quote mark/);
    for (const text of ['"', 'a\n"', 'a,"', 'a\n"""', '"a""']) assert.equal(C.parse(text).errors.length, 1, text);
});

test('two stray quotes do not swallow the rows between them', () => {
    const out = C.parse('id,title\n1,"Open\n2,Fine\n3,"Again\n4,Last');
    assert.deepEqual(out.rows.map(r => r.values.id), ['1', '2', '3', '4']);
    assert.deepEqual(out.errors.map(e => e.line), [2, 4]);
});

test('quote marks inside or around part of an unquoted value stay as they are', () => {
    const out = C.parse('title,author\n5" Disk,A\n"Quoted" Words,B');
    assert.deepEqual(out.rows.map(r => r.values.title), ['5" Disk', '"Quoted" Words']);
    assert.deepEqual(out.errors, []);
});

test('5000 rows are read quickly, also with quotes, an unclosed quote or stray quotes', () => {
    const lines = n => Array.from({ length: 5000 }, (_, i) => n(i));
    const files = {
        plain: lines(i => `${i},Book ${i},Author`),
        quoted: lines(i => `${i},"Book, ""${i}""\nPart 2","Author"`),
        unclosed: ['0,"Open,Author', ...lines(i => `${i},""Book"" ${i},Author`).slice(1)],
        stray: lines(i => `${i},"Book ${i},Author`),
    };
    for (const [name, rows] of Object.entries(files)) {
        const start = process.hrtime.bigint();
        const out = C.parse('id,title,author\n' + rows.join('\n'));
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        assert.equal(out.rows.length, 5000, name);
        assert.ok(ms < 1000, `${name}: ${ms} ms`);
    }
});

test('stringify quotes only what needs it', () => {
    assert.equal(C.stringify([['id', 'title'], [1, 'Plain'], ['a,b', 'say "hi"'], ['x\ny', ' z '], [null, undefined], [true, 0]]),
        'id,title\n1,Plain\n"a,b","say ""hi"""\n"x\ny"," z "\n,\ntrue,0');
});

test('text that Excel could run as a formula is written as text', () => {
    const risky = ['=1+1', '+1+1', '-1+1', '@SUM(A1)', '\t=1', '\r=1', '\tx', '\rx', ' =1+1', '=HYPERLINK("http://x.test","a,b")', '-', '+91 90000 00001', '-1,234'];
    for (const value of risky) {
        const out = C.stringify([[value]]);
        assert.match(out, /^"?'/, JSON.stringify(value));
        assert.equal(C.parse('h\n' + out).rows[0].values.h, value);
    }
    assert.equal(C.stringify([['=1+1']]), "'=1+1");
});

test('ordinary numbers stay numbers', () => {
    for (const n of [-5, 5, -2.75, 0, 1e21, '-5', '+5', '+2.5', '-.5', '-1e3', '00123', '9780000000000']) assert.equal(C.stringify([[n]]), String(n));
});

test('round trip: everything exported comes back the same', () => {
    const values = ['', 'plain', '=1+1', "'=1+1", "''=1+1", "'quoted'", "'-5", '-5', '+5', '-x', '@x', '\ttab', '\rcr', 'a\tb', 'a\rb', 'cr\r', ' both ',
        'a,b', '"', '""', '"a"', 'a"b', 'line\nbreak', 'crlf\r\nbreak', '\n', '\n=1', ' ', '\u00a0x', '\uFEFFx', '<b>&amp;</b>', 'పుస్తకం', '📚;tag', '00123'];
    for (const value of values) {
        // Alone, and next to other cells in every position.
        assert.deepEqual(cells(C.stringify([['h'], [value]])), [[value]], JSON.stringify(value));
        assert.deepEqual(cells(C.stringify([['a', 'b', 'c'], [value, 'x', value], ['y', value, 'z']])), [[value, 'x', value], ['y', value, 'z']]);
    }
    const out = C.parse(C.stringify([values.map((_, i) => 'c' + i), values]));
    assert.deepEqual(Object.values(out.rows[0].values), values);
    assert.deepEqual(out.errors, []);
});

test('in the browser it is window.LibraryCsv', () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../library-csv.js'), 'utf8'), { window });
    assert.equal(window.LibraryCsv.stringify([['a', 'b,c']]), 'a,"b,c"');
});
