const form = document.querySelector('#login'), button = document.querySelector('#submit');
const message = document.querySelector('#message'), retry = document.querySelector('#retry');
let setup = false;
async function connect() {
  retry.hidden = true;
  try {
    const response = await fetch('/api/auth/status');
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (result.user) { location.replace('/'); return; }
    setup = result.setupRequired;
    document.querySelector('#title').textContent = setup ? 'Create administrator account' : 'Sign in';
    document.querySelector('#description').textContent = setup ? 'Set up the first account for your household.' : 'Your conversations, your space.';
    button.textContent = setup ? 'Create administrator account' : 'Sign in';
    form.elements.password.autocomplete = setup ? 'new-password' : 'current-password';
    form.hidden = false; message.textContent = ''; form.elements.id.focus();
  } catch (error) { message.textContent = error.message || 'Could not reach Clara. Your entries are retained.'; retry.hidden = false; }
}
form.addEventListener('submit', async event => {
  event.preventDefault(); button.disabled = true; message.textContent = '';
  try {
    const response = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    form.elements.password.value = ''; location.replace('/');
  } catch (error) { message.textContent = error.message || 'Could not sign in. Try again when Clara is reachable.'; }
  finally { button.disabled = false; }
});
retry.addEventListener('click', connect);
await connect();
