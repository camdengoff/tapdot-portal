/* DoorStep portal sign-in: email + password, Google, and one-time "set your password" links. */
(function () {
  const $ = (s) => document.querySelector(s);
  const hash = new URLSearchParams(location.hash.slice(1));
  const msg = (text, good) => { const m = $('#msg'); m.textContent = text || ''; m.hidden = !text; m.classList.toggle('good', !!good); };

  async function post(url, data) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), credentials: 'same-origin' });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(out.error || 'Something went wrong. Please try again.'), { admin: !!out.admin, out });
    return out;
  }
  // Coming from "Connect Claude" (/oauth/authorize): go back there after signing in. Google sign-in
  // lands on /app/ first, which picks this up from sessionStorage (see portal.js).
  const NEXT = /^\/oauth\/authorize\?[^#]*$/.test(hash.get('next') || '') ? hash.get('next') : '';
  if (NEXT) { try { sessionStorage.setItem('doorstep-next', NEXT); } catch (e) { /* password sign-in still returns */ } }
  const adminNext = () => '/admin/#next=' + encodeURIComponent(NEXT);
  if (NEXT) {
    // Admins can connect with admin access (every church) through their admin sign-in.
    const a = document.createElement('p');
    a.className = 'muted small adminConnect';
    a.innerHTML = 'Connecting Claude as a DoorStep admin? <a href="#">Sign in with your authenticator</a>';
    a.querySelector('a').onclick = (e) => { e.preventDefault(); location.replace(adminNext()); };
    const f = document.querySelector('#signin');
    if (f) f.appendChild(a);
  }
  const afterSignIn = () => {
    try { sessionStorage.removeItem('doorstep-next'); } catch (e) { /* nothing stored */ }
    location.replace(NEXT || '/app/');
  };
  const busy = (form, on) => form.querySelectorAll('button, input').forEach((el) => { el.disabled = on; });

  async function showSignIn() {
    $('#signin').hidden = false;
    if (hash.get('error')) msg(hash.get('error'));
    try {
      const cfg = await (await fetch('/api/config')).json();
      $('#googleBtn').hidden = !cfg.google;
      $('#orLine').hidden = !cfg.google;
    } catch (e) { /* Google stays hidden */ }
    $('#email').focus();
    $('#signin').onsubmit = async (e) => {
      e.preventDefault();
      busy(e.target, true); msg('');
      try { await post('/api/auth/login', { email: $('#email').value, password: $('#password').value, connect: !!NEXT }); afterSignIn(); }
      catch (x) {
        // An admin connecting Claude: carry on at the admin sign-in (authenticator code), then back.
        if (x.admin && NEXT) {
          const o = x.out;
          location.replace(adminNext() + (o.challenge ? '&c=' + encodeURIComponent(o.challenge) + '&enrolled=' + (o.enrolled ? 1 : 0) + '&email=' + encodeURIComponent(o.email || '') + '&via=password' : ''));
          return;
        }
        msg(x.message); busy(e.target, false);
      }
    };
  }

  async function showSetPassword(token) {
    history.replaceState(null, '', location.pathname); // keep the link out of browser history
    let info;
    try {
      const r = await fetch('/api/auth/link?token=' + encodeURIComponent(token));
      info = await r.json();
      if (!r.ok) throw new Error(info.error);
    } catch (e) { msg(e.message || 'This link has expired. Ask for a new one.'); showSignIn(); return; }
    $('#setpw').hidden = false;
    $('#setFor').textContent = 'For ' + info.email;
    $('#setName').value = info.name || '';
    $('#setPw').focus();
    $('#setpw').onsubmit = async (e) => {
      e.preventDefault();
      if ($('#setPw').value !== $('#setPw2').value) { msg('The two passwords don’t match.'); return; }
      busy(e.target, true); msg('');
      try {
        const r = await post('/api/auth/link', { token, password: $('#setPw').value, name: $('#setName').value.trim() });
        // Admins with no church sign in on their own admin sign-in page (not linked from here).
        if (r.admin) { $('#setpw').hidden = true; msg('Password saved. Now sign in from your admin sign-in page.', true); return; }
        location.replace('/app/');
      }
      catch (x) { msg(x.message); busy(e.target, false); }
    };
  }


  if (hash.get('set')) showSetPassword(hash.get('set'));
  else showSignIn();
})();
