# School Library Manager

A browser-based school library tracker built in a single `index.html` file with HTML, CSS, and JavaScript. Librarians who sign in with the school PIN keep books, copies, loans and reservations in their school's own Supabase database; students see their loans and reserve books through the shared school sign-in. The older Google sign-in keeps its browser-only (localStorage) screens.

Production: **https://library.technikh.com** (see [CNAME](CNAME)).

## Features

- **Dashboard:** total, borrowed, and available book counts, recent activity, student search, and quick lending actions.
- **Catalog:** add, edit, and archive books; store author, ISBN, and tags; search, filter by status, and sort records.
- **Students:** import admission IDs, names, and classes from CSV.
- **Lending:** record borrow and return transactions using autocomplete, manual lookup, or camera scanning. Returns must match the current borrower.
- **History:** archive transactions with a reason and view their revision history. Books also store revision records.
- **Reports:** book status chart, monthly transaction counts, and a searchable catalog report.
- **Settings:** the school database (with **Import from this browser**), CSV export, archive reasons. For admins: **Bulk import** of books, kits and materials. With Google sign-in: CSV export, student CSV import and clearing local library records.
- **Sign-in:** librarian school PIN + email (school database), student school sign-in, and Google sign-in through Firebase Authentication.

## Run locally

No package installation or build step is required. From the repository directory, serve the files with a static server, for example:

```sh
python3 -m http.server 8000
```

Open [localhost:8000](http://localhost:8000). The app loads its libraries from CDNs, so an internet connection is required to load those dependencies and use Google sign-in. Camera scanning requires browser permission and a secure context such as HTTPS or localhost; manual entry is also available.

For deployment, serve the repository as a static site over HTTPS (production: `https://library.technikh.com`) and configure that domain in Firebase Authentication.

## Firebase configuration

`index.html` contains a `firebaseConfig` object and initializes Firebase's Google auth provider. To use your own Firebase project:

1. Replace `firebaseConfig` with your project's web app configuration.
2. Enable Google as a sign-in provider in Firebase Authentication.
3. Configure authorized domains for local development and deployment.
4. Open the app and select **Sign in with Google**.

The app shows its main interface to any user accepted by Firebase sign-in. Although the login screen says access is for authorized school staff, the code contains no staff email/domain allowlist or role check.

## School PIN sign-in (librarians and students)

These sit next to the Google sign-in and the admission + phone student login, which are unchanged.

- **Librarians:** *Librarian: school PIN + email* asks for the school PIN (the same PIN service as Ledger and LevelUp), then the staff email and password on that school's Supabase project. The account needs an active `app_access` row for the school with app `library` and role `librarian` (or `admin`/`super_admin`), or a Ledger `admin`/`super_admin` row. Others are refused and signed out again. [school-connection.js](school-connection.js), [librarian-signin.js](librarian-signin.js).
- **Students:** *Student sign-in (school PIN)* uses the shared school sign-in at `sso.technikh.com` (app id `librarytracker`), the same as HTML Studio and Slide Studio: school PIN, then class PIN + phone, or the student's own password, plus "Set or change my password". The page then shows the student's name. The same card is in the Student Portal tab. [student-sso.js](student-sso.js), [student-password.js](student-password.js), [library-student-sso.js](library-student-sso.js).
- Only the school PIN is remembered on the device. Phone numbers, class PINs and passwords are never stored.
- The sign-in server accepts only the exact site origins in its `ALLOWED_ORIGINS`. In production that must include `https://library.technikh.com` (same site as `sso.technikh.com`, so the student session cookie works). On `*.dev.technikh.com` the app uses `https://sso.dev.technikh.com`, which must allow `https://library.dev.technikh.com`. Locally, serve the app on `http://localhost:<port>` and run the SSO on `http://localhost:3001`.

## School database (librarians and students)

The school's Supabase project is found from the school PIN ([school-connection.js](school-connection.js)); there is no Supabase URL or key to type, and none is stored by this app. The tables and rules are in the backend repository (`expressjs_api_erp_supabase`, migration `013_library_books_loans.sql`): `library_books`, `library_copies`, `library_loans`, `library_reservations`. Row-level security lets only the school's librarians (app `library`, role `librarian`/`admin`/`super_admin`) and Ledger admins read and change them.

**Librarians** (signed in with *Librarian: school PIN + email*; [library-cloud.js](library-cloud.js)):
- **Catalog:** one row per physical copy. A book with no active copy (no copies, or only archived ones) is marked **Out of stock** and has an **Add copy** button; a book whose copies are all on loan is not out of stock. The *Out of stock* filter lists each such title once, and the dashboard shows how many there are. Archived copies keep their own rows. Add a book with its first copy's accession number, add more copies (➕), edit the book (✏️), archive or restore a copy. Books with the same ISBN are one book: add a copy instead of a second book.
- **Loans:** issue (📤) and return (📥) from the catalog or **Borrow / Return**. The due date is set by the database: 14 days after issue. Overdue loans are marked in the catalog, the loans list (Transactions tab, with an *Overdue* filter), the Reservations tab and the dashboard. There are no fines.
- **Reservations:** approve, issue (uses a free copy of that book) or cancel.
- **Students** come from the school Ledger and are read-only here. They are found through functions from backend migration `014_library_find_students.sql`, which work for library-only librarians too: `library_find_students` searches as you type (2 or more letters of a name or the start of an admission number; the issue form, the dashboard's student search and the Students page), and `library_get_students` gives the names on existing loans and reservations (50 ids per call, kept in memory until sign-out). `library_count_students` gives the number of active students for the dashboard's "Students (N)" and the Students page's "Total Students" (only a number, no names); if it is refused or not there, those show "—" / blank. The app never reads the `students` table itself. If migration 014 is not applied yet, the student boxes say "ask the admin to run migration 014" and loans show `Student #xxxxxx`.
- **Import from this browser** (Settings, and a banner on the dashboard): shown only when this browser still has `lib_books`, `lib_transactions` or `lib_reservations`. It builds one payload from this browser's data ([library-import.js](library-import.js)), shows a preview from `library_import_local(payload, true)` (new, already imported, students not found), and imports only after **Import now**. Borrow/return transactions are paired into loans; archived transactions are left out; students are matched by admission number. This browser's data is never changed or deleted, and running the import again shows everything as already imported.

**Students** (signed in with *Student sign-in (school PIN)*; [library-student-sso.js](library-student-sso.js), [library-student-api.js](library-student-api.js)): **My loans** (overdue, due soon, on time; past loans), **My reservations** (cancel a pending one), and **Reserve a book** with free-copy counts. These call `GET /api/library/catalog`, `/my-loans`, `/my-reservations`, `POST /api/library/reservations` and `POST /api/library/reservations/:id/cancel` on the sign-in server, which always uses the signed-in student.

## Tests

From the repository root:
- `node --test test/library_import.test.cjs`: import payload, preview/result text, due-date status.
- `node test/library_cloud_browser.cjs`: librarian books, copies, loans and reservations, import (preview, confirm, second run all duplicates) and the student pages, against stubbed servers.
- `node test/library_sign_in_browser.cjs`: librarian and student sign-in, stubbed.

The browser tests need Playwright (`PLAYWRIGHT_MODULE=<path>` to use another install, `PLAYWRIGHT_EXECUTABLE=<path>` for a browser binary, `SUPABASE_JS=<path to dist/umd/supabase.js>` to run offline).

## Still on Firebase and the Render server

Google sign-in (Firebase) and the Render server ([server.js](server.js), `html-library-tracker.onrender.com`) are unchanged. A librarian who signs in with Google uses this browser's data and the server's routes as before, and the old admission + phone student login still goes to the Render server. See the pull request text for the exact list.

## CSV formats

### Students

The dashboard's **Import CSV** accepts an admission/ID column, a name column, and an optional class column:

```csv
admission,name,class
00123,Asha Rao,6A
00124,Ravi Shah,7B
```

Existing students with the same ID are updated. **Import students CSV** (Settings) instead requires headers named `id` and `name`, with optional `class`.

### Books, kits and materials: Bulk import

Only for an admin of the school library or the Ledger, signed in with the school PIN + email: **Settings > Bulk import**, or **Import** in the Catalog. It needs backend migration 016 (`library_import_catalog`). It replaces the old book import of the Google sign-in mode.

1. Download the template or use your own CSV file, with at most 5000 rows.
2. Choose the file. The preview shows what is new, what is already there and which rows have a problem. Nothing is saved yet.
3. **Import now** saves what is new. Problem rows can be downloaded, corrected and imported again.

| Column | |
| --- | --- |
| `type` | `book`, `kit` or `material`. A file with a `title` column and no `type` column is a list of books. |
| `name` (or `title`) | Needed in every row. |
| `author`, `isbn`, `tags` | For books. Put `;` between tags. |
| `unit`, `class`, `subject`, `contents`, `returnable` | For kits and materials. `returnable` is yes or no; empty means yes. |

```csv
type,name,author,isbn,tags,unit,class,subject,contents,returnable
book,Example Book,Example Author,9780000000002,fiction;class6,,,,,yes
kit,Example Science Kit,,,,box,6,Science,"1 magnet, 2 wires, 1 bulb",yes
```

- **Stock always starts at 0.** A `stock`, `quantity` or `copies` column is not used. New books are **Out of stock** until a librarian adds a copy.
- **Duplicates are listed and not added**, whether they are already in the library or twice in the file. Capitals and extra spaces do not matter. Books match on ISBN, or on title and author when one of the two has no ISBN; the same title with two different ISBNs is two books. Kits and materials match on type and name.
- What is already in the library, and its stock, never changes.

In the book editor, enter tags with leading hashes, such as `#fiction #class6`. CSV tag values omit the hashes.

### Export and import notes

- **Export All CSV** downloads separate books, students, and transactions files.
- With Google sign-in, only students can be imported from CSV.
- Reading and writing CSV is done by [library-csv.js](library-csv.js). A value may contain commas, line breaks and quote marks when it is inside double quotes, with each quote mark in the value written twice: `"Rama, ""the brave"" King"`. Export adds these quotes by itself.
- Windows and Unix line endings, a UTF-8 byte order mark and blank lines are accepted. Missing cells at the end of a row count as empty; cells beyond the last header are ignored.
- If a quote mark is missing or in the wrong place, the file is still imported and a message names the line to check.
- Exported text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a `'` in front, so Excel does not run it as a formula. Import takes that `'` away again. Plain numbers such as `-5` are not changed.
- CSV exports omit revision arrays and some timestamps, so CSV is not a complete history backup.

## Storage and behavior notes

- With Google sign-in, books, students, transactions and archive reasons persist in localStorage for the current browser origin. They are not separated by signed-in account, and signing out does not erase them. School-database data is never copied into localStorage.
- **Clear Local Data** (Google sign-in only) empties local books, students, and transactions after confirmation. It retains archive reasons and does not delete anything in the school database.
- Archiving a transaction can automatically make its book available when the current borrower matches that transaction's student.
- Revision history is written by the client; it is not a tamper-proof database audit log.
- Due dates, overdue marking and reservations are on the school database (see above). There are no fines.

## Dependencies and files

All runtime dependencies are loaded directly in `index.html`:

| Library | Version in app | Purpose |
| --- | --- | --- |
| Firebase compat SDK | 10.7.1 | Google authentication |
| Supabase JS | Major version 2 | Librarian sign-in and the school database |
| html5-qrcode | 2.3.8 | Camera scanning |
| Chart.js | 4.4.0 | Reports |

- [index.html](index.html): application UI, styles, and logic.
- School PIN sign-in: see the section above.
- [library-cloud.js](library-cloud.js), [library-import.js](library-import.js), [library-student-api.js](library-student-api.js): school database screens, import, student library calls.
- [library-catalog-import.js](library-catalog-import.js): reads a bulk import file. Tests: `node --test test/library_catalog_import.test.cjs` and `node test/library_bulk_import_browser.cjs`.
- [library-csv.js](library-csv.js): reads and writes CSV files. Tests: `node --test test/library_csv.test.cjs`.
- [SUPABASE_SCHEMA.md](SUPABASE_SCHEMA.md): where the database schema lives now.
- [LICENSE](LICENSE): GNU Affero General Public License, version 3.

There is no build step. See **Tests** above.
