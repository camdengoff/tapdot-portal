/* DoorStep sign-in, for everyone: email + password, Google, one-time "set your password" links, and for
   admins a second step with a code from an authenticator app (server/adminauth.js). Admins who are
   also in a church can skip the code and just sign in to their churches. */
(function () {
  const $ = (s) => document.querySelector(s);
  // Settings arrive after # (password links, Google) or ? (connecting Claude: some in-app browsers drop #).
  // Temporary: short notes on each sign-in step (no emails, passwords or codes), to fix the Claude connect loop.
  const tr = (e) => { try { fetch('/api/trace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: 'login', e }), keepalive: true, credentials: 'same-origin' }).catch(() => {}); } catch (x) { /* never mind */ } };
  tr('load: next in ?=' + /[?&]next=/.test(location.search) + ' #=' + /next=/.test(location.hash) + ' why=' + (new URLSearchParams(location.search).get('why') || new URLSearchParams(location.hash.slice(1)).get('why') || '-') + ' popup=' + !!window.opener + ' cookies=' + navigator.cookieEnabled);
  const hash = new URLSearchParams(location.hash.slice(1));
  new URLSearchParams(location.search).forEach((v, k) => { if (!hash.has(k)) hash.set(k, v); });
  history.replaceState(null, '', location.pathname); // keep sign-in tokens out of browser history (both # and ?)
  const msg = (text, good) => { const m = $('#msg'); m.textContent = text || ''; m.hidden = !text; m.classList.toggle('good', !!good); };
  // If something breaks on this page, show it (a screenshot of it helps fix it).
  window.addEventListener('error', (e) => { tr('js error: ' + e.message); msg('Something went wrong on this page: ' + (e.message || 'unknown error')); });
  const FORMS = ['#signin', '#setpw', '#step2', '#needSetup', '#enroll', '#recovery', '#pwForm'];
  const show = (id) => { tr('show ' + id); FORMS.forEach((s) => { $(s).hidden = s !== id; }); const f = $(id).querySelector('input'); if (f) f.focus(); };
  const busy = (form, on) => form.querySelectorAll('button, input').forEach((el) => { el.disabled = on; });

  async function post(url, data) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}), credentials: 'same-origin' });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || 'Something went wrong. Please try again.');
    return out;
  }
  const submit = (form, fn) => { form.onsubmit = async (e) => { e.preventDefault(); tr('submit #' + form.id); busy(form, true); msg(''); try { await fn(); } catch (x) { tr('error on #' + form.id + ': ' + x.message); msg(x.message); if (/timed out/.test(x.message)) setTimeout(() => location.replace('login.html'), 2500); } busy(form, false); }; };
  const digits = (el) => el.addEventListener('input', () => { if (/^\d[\d\s]*$/.test(el.value)) el.value = el.value.replace(/\D/g, '').slice(0, 6); });

  // Coming from "Connect Claude" (/oauth/authorize): go back there after signing in. Kept in
  // sessionStorage so it survives the trip through Google (portal.js picks it up on /app/ too).
  let NEXT = hash.get('next') || '';
  try { if (NEXT) sessionStorage.setItem('doorstep-next', NEXT); else NEXT = sessionStorage.getItem('doorstep-next') || ''; } catch (e) { /* this visit only */ }
  if (!/^\/oauth\/authorize\?[^#]*$/.test(NEXT)) NEXT = '';
  tr('connect next kept=' + !!NEXT);
  // `r.ticket`: a one-time pass to the Allow screen, so connecting works even where the browser
  // doesn't keep the sign-in cookie (some in-app browsers).
  const go = (admin, r) => {
    try { sessionStorage.removeItem('doorstep-next'); } catch (e) { /* nothing stored */ }
    tr('go → ' + (NEXT ? 'authorize, ticket=' + !!(r && r.ticket) : admin ? 'admin' : 'portal'));
    location.replace(NEXT ? NEXT + (r && r.ticket ? '&ticket=' + encodeURIComponent(r.ticket) : '') : (admin ? '/app/#admin' : '/app/'));
  };
  const C = () => (NEXT ? { connect: NEXT } : {});

  // ── Step 1: password or Google ───────────────────────────────────────
  // The sign-in form works from the first moment (no waiting for the settings below), so a quick
  // Enter or a password manager's auto-submit never reloads the page instead of signing in.
  submit($('#signin'), async () => {
    const email = $('#email').value.trim();
    const r = await post('/api/auth/login', Object.assign({ email, password: $('#password').value }, C()));
    $('#password').value = '';
    if (r.admin) return adminStep(r, email, 'password');
    go(false, r);
  });
  async function showSignIn() {
    show('#signin');
    if (hash.get('error')) msg(hash.get('error'));
    // Sent back here from connecting Claude: say why (the code helps when reporting it).
    const WHY = {
      'no-cookie': 'Signed in, but this browser didn’t keep the sign-in.',
      'cookie-not-accepted': 'Signed in, but the sign-in this browser sent back wasn’t accepted.',
      'pass-used-or-unknown': 'The sign-in pass was already used or not found.',
      'pass-expired': 'The sign-in pass expired. Please sign in again.',
      'pass-other-request': 'The sign-in pass was for a different connection attempt.',
      'pass-garbled': 'The sign-in pass got cut off on the way.',
      'not-admin-now': 'Your admin access couldn’t be confirmed.',
      'no-church-access': 'This account isn’t in a church yet. Sign in as an admin with your code.',
    };
    const why = hash.get('why');
    if (why) msg((WHY[why] || 'Connecting didn’t finish.') + ' (code: ' + why + ')');
    $('#email').focus();
    try {
      const cfg = await (await fetch('/api/admin-auth/config')).json();
      $('#googleBtn').hidden = !cfg.google;
      $('#orLine').hidden = !cfg.google;
      $('#setupGoogle').hidden = !cfg.google;
      $('#pwLink').hidden = !cfg.setupKey;
    } catch (e) { /* Google stays hidden */ }
  }

  // ── Admins: step 2 (or adding the authenticator the first time) ──────
  let challenge = null, via = 'password';
  function adminStep(r, who, how) {
    challenge = r.challenge; via = how;
    $('#memberOnly').hidden = !r.member;
    if (r.enrolled) { $('#s2for').textContent = 'You’re signing in as an admin (' + who + ').'; show('#step2'); return; }
    if (via === 'google') startEnroll('').catch((e) => { show('#needSetup'); msg(e.message); }); else show('#needSetup');
  }
  async function startEnroll(setupCode) {
    const r = await post('/api/admin-auth/enroll', { challenge, setupCode });
    const qr = qrcode(0, 'M'); qr.addData(r.uri); qr.make();
    const img = new Image(); img.src = qr.createDataURL(6, 0); img.alt = '';
    $('#qr').replaceChildren(img);
    $('#secret').textContent = r.secret.replace(/(.{4})/g, '$1 ').trim();
    $('#otpLink').href = r.uri;
    show('#enroll');
  }
  digits($('#code'));
  submit($('#step2'), async () => { go(true, await post('/api/admin-auth/verify', Object.assign({ challenge, code: $('#code').value }, C()))); });
  $('#memberOnly').onclick = async () => {
    msg('');
    try { go(false, await post('/api/admin-auth/member', Object.assign({ challenge }, C()))); } catch (x) { msg(x.message); }
  };
  submit($('#needSetup'), async () => { await startEnroll($('#setupCode').value); $('#setupCode').value = ''; });
  digits($('#code2'));
  submit($('#enroll'), async () => {
    const r = await post('/api/admin-auth/confirm', Object.assign({ challenge, code: $('#code2').value }, C()));
    const list = r.recovery || [];
    $('#codes').replaceChildren(...list.map((c) => Object.assign(document.createElement('li'), { textContent: c })));
    const text = 'DoorStep admin recovery codes (each works once)\n\n' + list.join('\n') + '\n';
    $('#copyCodes').onclick = async () => { try { await navigator.clipboard.writeText(text); $('#copyCodes').textContent = 'Copied'; } catch (e) { prompt('Copy these:', list.join(' ')); } };
    $('#dlCodes').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = 'doorstep-recovery-codes.txt'; a.click(); };
    $('#saved').onchange = () => { $('#toAdmin').disabled = !$('#saved').checked; };
    $('#toAdmin').onclick = () => go(true, r);
    show('#recovery');
  });

  // ── Main admin password with the SETUP_KEY secret ────────────────────
  submit($('#pwForm'), async () => {
    await post('/api/admin-auth/password', { email: $('#pwEmail').value, key: $('#pwKey').value, password: $('#pwNew').value });
    $('#pwKey').value = $('#pwNew').value = '';
    showSignIn(); $('#email').value = $('#pwEmail').value; msg('Password saved. Sign in with it now.', true); $('#password').focus();
  });
  $('#pwLink').onclick = (e) => { e.preventDefault(); msg(''); show('#pwForm'); };

  // ── One-time "set your password" links ───────────────────────────────
  async function showSetPassword(token) {
    let info;
    try {
      const r = await fetch('/api/auth/link?token=' + encodeURIComponent(token));
      info = await r.json();
      if (!r.ok) throw new Error(info.error);
    } catch (e) { msg(e.message || 'This link has expired. Ask for a new one.'); showSignIn(); return; }
    show('#setpw');
    $('#setFor').textContent = 'For ' + info.email;
    $('#setName').value = info.name || '';
    $('#setPw').focus();
    $('#setpw').onsubmit = async (e) => {
      e.preventDefault();
      if ($('#setPw').value !== $('#setPw2').value) { msg('The two passwords don’t match.'); return; }
      busy(e.target, true); msg('');
      try {
        const r = await post('/api/auth/link', { token, password: $('#setPw').value, name: $('#setName').value.trim() });
        // An admin with no church: sign in now with the new password and the authenticator code.
        if (r.admin) { showSignIn(); $('#email').value = info.email; msg('Password saved. Sign in with it now.', true); $('#password').focus(); return; }
        go(false);
      }
      catch (x) { msg(x.message); busy(e.target, false); }
    };
  }

  if (hash.get('set')) showSetPassword(hash.get('set'));
  else if (hash.get('c')) adminStep({ challenge: hash.get('c'), enrolled: hash.get('enrolled') === '1', member: hash.get('member') === '1' }, hash.get('email') || '', 'google');
  else showSignIn();
})();
