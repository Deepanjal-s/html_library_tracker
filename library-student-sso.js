// Student sign-in for Library Tracker through the shared school sign-in (sso.technikh.com),
// the same flow as HTML Studio and Slide Studio: school PIN, then class PIN or own password.
// Sign-in only: after it, the page shows who is signed in. Books, loans and reservations stay
// on their current backend, and the older admission + phone login keeps working unchanged.
import {createStudentSso} from './student-sso.js';
import {openPasswordDialog} from './student-password.js';

// No build step, so the sign-in server is chosen from the page address. Locally the SSO runs on
// localhost:3001; everywhere else it is the shared server.
const SSO_URL = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'http://localhost:3001' : 'https://sso.technikh.com';
let sso = null;
try { sso = createStudentSso({baseUrl: SSO_URL, appId: 'librarytracker'}); } catch (_) { /* sign-in stays unavailable */ }

let session = null; // {student:{name}, school?:{name}, expiresAt, mustSetPassword?} or null
let busy = false;

// The school PIN identifies the school, not the student, so it is remembered on this device after a
// successful sign-in (as in the Studios). The phone number, class PIN and password are never stored.
const PIN_KEY = 'libraryTracker.studentSchoolPin';
function storedPin() { try { return localStorage.getItem(PIN_KEY) || ''; } catch (_) { return ''; } }
function rememberPin(pin) { try { localStorage.setItem(PIN_KEY, pin); } catch (_) { /* this visit only */ } }
function forgetPin() { try { localStorage.removeItem(PIN_KEY); } catch (_) { /* nothing stored */ } }

const $ = id => document.getElementById(id);

function messageFor(error) {
    switch (error && error.code) {
        case 'PIN_REQUIRED': return 'Enter your school PIN.';
        case 'SCHOOL_PIN_REJECTED': return 'That school PIN did not work. Check it with your teacher.';
        case 'PIN_SERVICE_UNAVAILABLE': return 'The school PIN service is waking up. Try again in a minute.';
        case 'TOO_MANY_ATTEMPTS': return 'Too many tries. Wait 15 minutes and try again.';
        case 'SIGN_IN_REQUIRED': return 'Your student sign-in has ended. Sign in again.';
        case 'METHOD_UNAVAILABLE': return (error && error.message) || 'Your school does not use this sign-in method.';
        case 'ORIGIN_DENIED': return 'This copy of Library Tracker is not allowed to use school sign-in yet.';
        case 'SERVICE_UNAVAILABLE': return 'The school sign-in is starting up. Try again in a moment.';
        case 'APP_NOT_CONFIGURED': return 'School sign-in is not available on this page.';
        default: return (error && error.message) || 'Something went wrong. Try again.';
    }
}

// ---------- Who is signed in ----------
function render() {
    document.querySelectorAll('[data-student-sso-status]').forEach(box => {
        const signedIn = Boolean(session);
        box.querySelector('[data-sso-signed-out]').hidden = signedIn;
        box.querySelector('[data-sso-signed-in]').hidden = !signedIn;
        if (!signedIn) return;
        box.querySelector('[data-sso-name]').textContent = session.student.name;
        const school = box.querySelector('[data-sso-school]');
        school.textContent = session.school && session.school.name ? session.school.name : '';
        school.parentElement.hidden = !school.textContent;
        const until = box.querySelector('[data-sso-until]');
        until.textContent = session.expiresAt ? new Date(session.expiresAt).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) : '';
        until.parentElement.hidden = !until.textContent;
        box.querySelector('[data-sso-password]').hidden = !session.mustSetPassword;
    });
    const open = $('studentSsoOpenBtn');
    if (open) open.textContent = session ? `🎓 Continue as ${session.student.name}` : '🎓 Student sign-in (school PIN)';
}

function setSession(next) {
    session = next || null;
    render();
}

function showStudentPage() {
    $('loginPage').style.display = 'none';
    $('studentSsoPage').hidden = false;
}

function backToLogin() {
    $('studentSsoPage').hidden = true;
    $('loginPage').style.display = 'flex';
}

// ---------- Sign in ----------
const signInMethod = () => document.querySelector('input[name="student-method"]:checked')?.value || 'class_pin';
function showMethod() {
    const password = signInMethod() === 'password';
    $('student-password-fields').hidden = !password;
    $('student-class-pin-fields').hidden = password;
}
function clearSecrets() { for (const field of ['student-phone', 'student-class-pin', 'student-password']) $(field).value = ''; }
function setVisible(field, visible) {
    $(field).type = visible ? 'text' : 'password';
    $(`${field}-toggle`).textContent = visible ? 'Hide' : 'Show';
    $(`${field}-toggle`).setAttribute('aria-pressed', String(visible));
}

function openSignIn() {
    $('student-signin-error').textContent = '';
    $('student-signin-form').reset();
    for (const field of ['student-phone', 'student-pin', 'student-password']) setVisible(field, false);
    showMethod();
    const pin = storedPin();
    $('student-pin').value = pin;
    $('student-pin-forget').hidden = !pin;
    $('student-signin-dialog').showModal();
    $(pin ? 'student-admission' : 'student-pin').focus();
}

function closeSignIn() {
    clearSecrets();
    $('student-signin-dialog').close();
}

function signedIn(next, pin) {
    setSession(next);
    rememberPin(pin);
    if ($('student-signin-dialog').open) closeSignIn();
    // From the sign-in page, go to the student's page; inside the librarian app, stay on the portal.
    if (!document.getElementById('app').classList.contains('visible')) showStudentPage();
}

async function submitSignIn(event) {
    event.preventDefault();
    if (busy) return;
    const admission = $('student-admission').value.trim();
    const phone = $('student-phone').value.trim();
    const pin = $('student-pin').value.trim();
    const password = $('student-password').value;
    const byPassword = signInMethod() === 'password';
    const error = $('student-signin-error');
    if (!pin) { error.textContent = messageFor({code: 'PIN_REQUIRED'}); $('student-pin').focus(); return; }
    if (!admission || !(byPassword ? password : phone)) {
        error.textContent = byPassword ? 'Enter your admission number and password.' : 'Enter your admission number and phone number.';
        return;
    }
    if (!sso) { error.textContent = messageFor({code: 'APP_NOT_CONFIGURED'}); return; }
    busy = true;
    $('student-signin-submit').disabled = true;
    $('student-signin-submit').textContent = 'Signing in…';
    try {
        signedIn(byPassword ? await sso.loginWithPassword({admission, password, pin})
            : await sso.loginWithClassPin({admission, phone, classPin: $('student-class-pin').value.trim(), pin}), pin);
    } catch (e) {
        error.textContent = messageFor(e);
        if (e && e.code === 'SCHOOL_PIN_REJECTED') {
            if (pin === storedPin()) forgetPin();
            $('student-pin-forget').hidden = !storedPin();
            $('student-pin').focus();
        }
    } finally {
        clearSecrets();
        busy = false;
        $('student-signin-submit').disabled = false;
        $('student-signin-submit').textContent = 'Sign in';
    }
}

function setPassword() {
    const error = $('student-signin-error');
    if (!sso) { error.textContent = messageFor({code: 'APP_NOT_CONFIGURED'}); return; }
    const signinOpen = $('student-signin-dialog').open;
    openPasswordDialog({
        sso, pin: (signinOpen && $('student-pin').value.trim()) || storedPin(),
        admission: signinOpen ? $('student-admission').value.trim() : '',
        onSignedIn: signedIn,
    });
}

async function signOut() {
    try { if (sso) await sso.logout(); } catch (_) { /* cleared on this page either way */ }
    setSession(null);
}

// ---------- Startup ----------
async function restore() {
    if (!sso) return;
    try { setSession(await sso.restore()); }
    catch (e) { if (e.status === 401) setSession(null); /* offline or server asleep: keep what is shown */ }
}

function init() {
    $('studentSsoOpenBtn').onclick = () => (session ? showStudentPage() : openSignIn());
    $('studentSsoBackBtn').onclick = backToLogin;
    document.querySelectorAll('[data-sso-signin]').forEach(b => { b.onclick = openSignIn; });
    document.querySelectorAll('[data-sso-signout]').forEach(b => { b.onclick = signOut; });
    document.querySelectorAll('[data-sso-set-password]').forEach(b => { b.onclick = setPassword; });
    $('student-signin-form').onsubmit = submitSignIn;
    $('student-signin-cancel').onclick = closeSignIn;
    $('student-signin-dialog').addEventListener('close', clearSecrets);
    document.querySelectorAll('input[name="student-method"]').forEach(radio => { radio.onchange = showMethod; });
    $('student-set-password').onclick = setPassword;
    for (const field of ['student-password', 'student-phone', 'student-pin']) {
        $(`${field}-toggle`).onclick = () => setVisible(field, $(field).type === 'password');
    }
    $('student-pin-forget').onclick = () => {
        forgetPin();
        $('student-pin').value = '';
        $('student-pin-forget').hidden = true;
        $('student-pin').focus();
    };
    render();
    restore();
    // A sign-out in another student app shows up here when the tab regains focus.
    window.addEventListener('focus', restore);
}

init();
