// Student library calls on the shared school sign-in server (backend migration 013 routes). The student is
// always the one in the signed-in session: nothing sent here can name another student. Uses the same
// session cookie and CSRF token as student-sso.js, which is left unchanged.
export function createLibraryApi({baseUrl, sso, fetcher = (...args) => fetch(...args)}) {
    const base = new URL(baseUrl);
    async function call(path, {method = 'GET', body, csrf = false} = {}) {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (csrf) {
            if (!sso.getSession()) await sso.restore();
            headers['X-CSRF-Token'] = sso.getSession().csrfToken;
        }
        let response;
        try {
            response = await fetcher(new URL(path, base), {method, credentials: 'include', cache: 'no-store', headers,
                ...(body !== undefined ? {body: JSON.stringify(body)} : {}), signal: AbortSignal.timeout(90000)});
        } catch {
            throw Object.assign(new Error('No internet connection to the school library. Try again.'), {code: 'OFFLINE'});
        }
        let result = null;
        try { result = await response.json(); } catch { /* empty or not JSON */ }
        if (!response.ok) {
            const error = new Error((result && result.error && result.error.message) || 'The school library did not answer. Try again in a moment.');
            error.code = result && result.error && result.error.code;
            error.status = response.status;
            throw error;
        }
        return result ? result.data : null;
    }
    return {
        catalog: () => call('/api/library/catalog'),
        myLoans: () => call('/api/library/my-loans'),
        myReservations: () => call('/api/library/my-reservations'),
        reserve: bookId => call('/api/library/reservations', {method: 'POST', body: {bookId}, csrf: true}),
        // The sign-in server accepts only JSON POSTs, so cancel sends an empty JSON body.
        cancel: reservationId => call(`/api/library/reservations/${encodeURIComponent(reservationId)}/cancel`, {method: 'POST', body: {}, csrf: true}),
    };
}
