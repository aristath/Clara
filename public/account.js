async function api(path, method = 'GET', body) {
  const response = await fetch(path, { method, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  if (response.status === 401) { location.replace('/login'); throw new Error('Sign in again.'); }
  if (!response.ok) throw new Error(result.error || 'Clara could not complete this request.');
  return result;
}
function bindForm(id, operation) {
  const form = document.querySelector(id);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const button = form.querySelector('button[type="submit"]'), result = form.querySelector('.result');
    button.disabled = true; result.textContent = '';
    try { result.textContent = await operation(form); }
    catch (error) { result.textContent = error.message; }
    finally { button.disabled = false; }
  });
}
async function accounts() {
  const { users } = await api('/api/accounts');
  const list = document.querySelector('#accounts'); list.replaceChildren();
  for (const user of users) {
    const row = document.createElement('div'); row.className = 'account-row';
    const title = document.createElement('h3'); title.textContent = user.label;
    const detail = document.createElement('p'); detail.textContent = `${user.id} · ${user.admin ? 'Administrator' : 'User'}${user.disabled ? ' · Disabled' : ''}`;
    const actions = document.createElement('div'); actions.className = 'account-actions';
    const result = document.createElement('p'); result.setAttribute('role', 'status');
    const change = async (input, message) => {
      try { await api('/api/accounts/' + user.id, 'PATCH', input); await accounts(); document.querySelector('#message').textContent = message; }
      catch (error) { result.textContent = error.message; }
    };
    for (const [label, input, message] of [
      [user.disabled ? 'Enable account' : 'Disable account', { disabled: !user.disabled }, 'Account updated.'],
      ['Revoke all logins', { revoke: true }, 'All logins for this account have been revoked.'],
    ]) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
      button.addEventListener('click', () => change(input, message)); actions.append(button);
    }
    const password = document.createElement('input'); password.type = 'password'; password.autocomplete = 'new-password'; password.placeholder = 'New password'; password.setAttribute('aria-label', `New password for ${user.id}`);
    const reset = document.createElement('button'); reset.type = 'button'; reset.textContent = 'Reset password';
    reset.addEventListener('click', () => { if (password.value) void change({ password: password.value }, 'Password reset. Previous logins have been revoked.'); });
    actions.append(password, reset); row.append(title, detail, actions, result); list.append(row);
  }
}
document.querySelector('#logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', 'POST', {}); location.replace('/login'); }
  catch (error) { document.querySelector('#message').textContent = error.message; }
});
bindForm('#soul', async form => { await api('/api/profile/soul', 'PUT', { text: form.elements.text.value }); return 'SOUL saved.'; });
bindForm('#settings', async form => { await api('/api/profile/settings', 'PUT', JSON.parse(form.elements.settings.value)); return 'Settings saved. Use /reload in an idle chat to apply them.'; });
bindForm('#create-account', async form => {
  const input = Object.fromEntries(new FormData(form));
  await api('/api/accounts', 'POST', { ...input, admin: input.role === 'admin' });
  form.reset(); await accounts(); return 'Account created.';
});
try {
  const { user } = await api('/api/auth/status');
  if (!user) location.replace('/login');
  else {
    document.querySelector('#identity').textContent = user.label;
    const [soul, settings] = await Promise.all([api('/api/profile/soul'), api('/api/profile/settings')]);
    document.querySelector('#soul-text').value = soul.text ?? '';
    document.querySelector('#settings-text').value = JSON.stringify(settings.settings, null, 2);
    if (user.admin) { document.querySelector('#administration').hidden = false; await accounts(); }
  }
} catch (error) { document.querySelector('#message').textContent = error.message; }
