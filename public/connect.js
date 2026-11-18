const $ = id => document.getElementById(id);
let expiry;
async function api(path, method = 'GET') {
  const response = await fetch(path, { method });
  if (response.status === 401) { location.replace('/login'); throw Error('Sign in again.'); }
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Could not create a pairing code.');
  return result;
}
$('pair').onclick = async () => {
  $('pair').disabled = true; $('pairing').hidden = true; $('message').textContent = ''; clearTimeout(expiry);
  try {
    const result = await api('/api/mobile/pair', 'POST');
    $('qr').src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.qr);
    $('open-app').href = result.uri;
    $('pairing').hidden = false;
    expiry = setTimeout(() => { $('pairing').hidden = true; $('qr').removeAttribute('src'); $('open-app').removeAttribute('href'); $('message').textContent = 'Code expired. Create another to connect your phone.'; }, Math.max(0, result.expiresAt - Date.now()));
  } catch (error) { $('message').textContent = error.message; }
  finally { $('pair').disabled = false; }
};
try { const { user } = await api('/api/auth/status'); if (user) $('identity').textContent = `Connecting as ${user.label}.`; else location.replace('/login'); }
catch (error) { $('message').textContent = error.message; }
