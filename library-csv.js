/* Library Tracker CSV reading and writing, with no page or network access, so Node tests can load it too:
   - parse(text) -> {headers, rows, errors}: headers are trimmed and lower-cased, each row is {line, values}, and
     errors is a list of {line, message}. A file with mistakes is still read as far as possible.
   - stringify(rows) -> CSV text from a list of rows (lists of cells; the first one is usually the headers).
   Browser: window.LibraryCsv. Node: require('./library-csv.js'). */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.LibraryCsv = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';
    // Excel runs a cell that starts with = + - @ tab or carriage return as a formula, even when the cell is quoted.
    // stringify() puts one ' (apostrophe) in front of such text, so Excel shows it as text, and parse() takes that one '
    // away again. Text that already looks like '=this gets one more ', so it comes back unchanged too. Spaces before
    // the sign count as well, because some programs skip them. Plain numbers such as -5 or +2.5 cannot do any harm:
    // they are left alone and stay numbers.
    const RISKY = /^'*(?:[\t\r]|\s*[=+\-@])/;
    const GUARDED = /^'+(?:[\t\r]|\s*[=+\-@])/;
    const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
    const unguard = value => (GUARDED.test(value) ? value.slice(1) : value);

    function cell(value) {
        let s = String(value == null ? '' : value);
        if (RISKY.test(s) && !NUMBER.test(s)) s = "'" + s;
        // Spaces at the ends are quoted too: parse() keeps them only inside quotes.
        return /[",\n\r]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }

    function stringify(rows) {
        // A row with one empty cell is written as "", or it would be read back as a blank line.
        return rows.map(row => row.map(cell).join(',') || (row.length ? '""' : '')).join('\n');
    }

    // Reads the quoted cell that opens at text[open]. Returns {value, end, problem}: end is the comma, line break or end
    // of the file after the cell, or -1 when this is not a proper quoted cell. A title like "Quoted" Words is not a
    // problem, but a quote that is never closed, or that closes too late (past a comma or line break), is.
    function readQuoted(text, open) {
        let value = '', from = open + 1;
        for (;;) {
            const quote = text.indexOf('"', from);
            if (quote === -1) return { value: '', end: -1, problem: true };
            value += text.slice(from, quote);
            if (text[quote + 1] === '"') { value += '"'; from = quote + 2; continue; }
            let end = quote + 1;
            while (text[end] === ' ' || text[end] === '\t' || text[end] === '\r') end++;
            const proper = end === text.length || text[end] === ',' || text[end] === '\n';
            return { value, end: proper ? end : -1, problem: !proper && /[,\n]/.test(value) };
        }
    }

    // Splits the text into {line, cells}, without blank lines.
    function readRecords(text, errors) {
        const records = [];
        let pos = 0, line = 1;
        while (pos < text.length) {
            const record = { line, cells: [] };
            let quotedRow = false;
            for (;;) {
                let start = pos;
                while (text[start] === ' ' || text[start] === '\t') start++;
                const quoted = text[start] === '"' ? readQuoted(text, start) : null;
                if (quoted && quoted.end !== -1) {
                    quotedRow = true;
                    record.cells.push(unguard(quoted.value));
                    line += text.slice(start, quoted.end).split('\n').length - 1;
                    pos = quoted.end;
                } else {
                    // A quote that is never closed, or has more text after it, is an ordinary character. The cell then
                    // ends at the next comma or line break, so one stray quote cannot swallow the rest of the file.
                    let end = pos;
                    while (end < text.length && text[end] !== ',' && text[end] !== '\n') end++;
                    if (quoted && quoted.problem) errors.push({ line, message: 'A quote mark (") is missing or in the wrong place.' });
                    record.cells.push(unguard(text.slice(pos, end).trim()));
                    pos = end;
                }
                if (text[pos] !== ',') break;
                pos++;
            }
            pos++; // the line break
            line++;
            if (quotedRow || record.cells.length > 1 || record.cells[0]) records.push(record);
        }
        return records;
    }

    // Short rows get '' for the missing cells; cells beyond the last header are left out. When two columns have the
    // same header, the first one is used.
    function parse(text) {
        const errors = [];
        const records = readRecords(String(text == null ? '' : text).replace(/^\uFEFF/, ''), errors);
        const headers = records.length ? records[0].cells.map(h => h.trim().toLowerCase()) : [];
        const columns = headers.map((h, i) => [h, i]).filter(([h, i]) => headers.indexOf(h) === i);
        const rows = records.slice(1).map(({ line, cells }) => {
            const values = {};
            for (const [header, i] of columns) values[header] = cells[i] === undefined ? '' : cells[i];
            return { line, values };
        });
        return { headers, rows, errors };
    }

    return { parse, stringify };
});
