/* The admin "Bulk import" of books, kits and materials, with no page or network access, so Node tests can load it too:
   - buildPayload(parsed) turns what LibraryCsv.parse() read into the rows for
     public.library_import_catalog({rows}, dry_run) (backend migration 016), and lists the rows that cannot be sent,
   - allProblems(built, result) adds the rows that the database refused, and
   - templateRows() and problemRows() give the rows of the two CSV files to download.
   Duplicates are found by the database, not here. The page part is in library-cloud.js.
   Browser: window.LibraryCatalogImport. Node: require('./library-catalog-import.js'). */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.LibraryCatalogImport = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';
    const MAX_ROWS = 5000; // library_import_catalog takes no more than this in one call
    const TYPES = ['book', 'kit', 'material'];
    const COLUMNS = ['type', 'name', 'author', 'isbn', 'tags', 'unit', 'class', 'subject', 'contents', 'returnable'];
    const RETURNABLE = { '': true, yes: true, true: true, 1: true, no: false, false: false, 0: false };
    const EXAMPLES = [
        ['book', 'Example Book', 'Example Author', '9780000000002', 'fiction;class6', '', '', '', '', 'yes'],
        ['kit', 'Example Science Kit', '', '', '', 'box', '6', 'Science', '1 magnet, 2 wires, 1 bulb', 'yes'],
        ['material', 'Example Chart Paper', '', '', '', 'sheet', '', 'Art', '', 'no'],
    ];

    const PROBLEM_COLUMNS = ['line', 'problem']; // added in front by problemRows(); the import does not use them

    const templateRows = () => [COLUMNS, ...EXAMPLES];

    // What is wrong with one row, or '' when it can be sent. The database checks the rest (such as text that is too long).
    function problemOf(row, returnable) {
        if (!TYPES.includes(row.type)) return row.type ? `Unknown type "${row.type}". Use book, kit or material.` : 'The type is missing. Use book, kit or material.';
        if (!row.name) return 'The name is missing.';
        if (!Object.hasOwn(RETURNABLE, returnable)) return `Returnable must be yes or no, not "${returnable}".`;
        // Excel turns a long number into 9.78E+12. Different books would then get the same ISBN and look like duplicates.
        if (/^\d+([.,]\d+)?e\+?\d+$/i.test(row.isbn)) return `Excel has shortened the ISBN to "${row.isbn}". Format the column as text and type the ISBN again.`;
        if (JSON.stringify(row).includes('\uFFFD')) return 'Some letters cannot be read. Save the file as "CSV UTF-8" and try again.';
        return '';
    }

    // parsed: {headers, rows, errors} from LibraryCsv.parse(). Returns
    //   error: why the whole file is refused ('' when it is fine),
    //   rows: the rows to send, each with its line number in the file,
    //   problems: [{line, message}] for the rows that are not sent,
    //   unused: the columns of the file that are not used, and
    //   file: {headers, rows}, kept for problemRows().
    function buildPayload(parsed) {
        const headers = [...new Set(parsed.headers)].filter(h => h && !PROBLEM_COLUMNS.includes(h));
        const lines = parsed.rows.filter(r => Object.values(r.values).some(v => v.trim())); // Excel can add rows of only commas
        const out = { error: '', rows: [], problems: [], unused: headers.filter(h => h !== 'title' && !COLUMNS.includes(h)), file: { headers, rows: lines } };
        const refuse = error => Object.assign(out, { error });

        const firstLine = parsed.rows.length ? parsed.rows[0].line : Infinity;
        if (parsed.errors.some(e => e.line < firstLine)) return refuse('The line with the column names has a quote mark (") that is missing or in the wrong place.');
        if (!headers.includes('name') && !headers.includes('title')) return refuse('The file needs a "name" column (or "title" for a list of books). Download the template to see the columns.');
        const bookList = !headers.includes('type') && headers.includes('title');
        if (!bookList && !headers.includes('type')) return refuse('The file needs a "type" column with book, kit or material. A list with only books can have a "title" column instead.');
        if (!lines.length) return refuse('The file has no rows below the column names.');
        if (lines.length > MAX_ROWS) return refuse(`The file has ${lines.length} rows, and at most ${MAX_ROWS} can be imported at a time. Split it into smaller files.`);

        lines.forEach(({ line, values }, i) => {
            const text = column => (values[column] || '').trim();
            const row = { row: line, type: bookList ? 'book' : text('type').toLowerCase(), name: text('name') || text('title') };
            for (const column of ['author', 'isbn', 'unit', 'class', 'subject', 'contents']) row[column] = text(column);
            row.tags = text('tags').split(';').map(t => t.trim()).filter(Boolean);
            const returnable = text('returnable').toLowerCase();
            row.returnable = RETURNABLE[returnable];
            // A cell can hold line breaks, so a quote mistake belongs to the last row that starts at or before its line.
            const next = i + 1 < lines.length ? lines[i + 1].line : Infinity;
            const quote = parsed.errors.find(e => e.line >= line && e.line < next);
            const message = quote ? quote.message : problemOf(row, returnable);
            if (message) out.problems.push({ line, message });
            else out.rows.push(row);
        });
        return out;
    }

    // The rows found here and the ones the database refused, in file order. The database lists at most 1000 of its own;
    // total counts them all.
    function allProblems(built, result) {
        const refused = (result && result.errors) || [];
        const list = [...built.problems, ...refused.map(e => ({ line: e.row, message: e.message }))].sort((a, b) => a.line - b.line);
        return { list, total: built.problems.length + Math.max(refused.length, Number(result && result.errors_total) || 0) };
    }

    // The problem rows with their own columns, so they can be corrected and imported again.
    function problemRows(built, problems) {
        const { headers, rows } = built.file, byLine = new Map(rows.map(r => [r.line, r.values]));
        return [[...PROBLEM_COLUMNS, ...headers], ...problems.map(p => {
            const values = byLine.get(p.line) || {};
            return [p.line, p.message, ...headers.map(h => values[h] || '')];
        })];
    }

    return { MAX_ROWS, COLUMNS, templateRows, buildPayload, allProblems, problemRows };
});
