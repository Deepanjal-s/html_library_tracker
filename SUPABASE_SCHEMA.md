# Supabase schema

The app no longer has a typed-in Supabase connection or manual push/pull sync, so the old `books` / `students` / `transactions` setup SQL that used to be here is gone with it.

- **School database (librarians and students):** the tables, row-level security, student functions and the one-time import function are migration `sql/013_library_books_loans.sql` in the backend repository `Pragament/expressjs_api_erp_supabase`. Student look-up for librarians (search, names on loans and the student count) is migration `sql/014_library_find_students.sql` in the same repository. Apply them with that repository's migration runner. The project is found from the school PIN; see the README section "School database".
- **Render server (`server.js`):** uses its own Supabase project from its environment (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`) with the tables `books`, `students`, `reservations`, `library_transactions` and the function `issue_reserved_book`. That server and its project are unchanged and not documented here.
