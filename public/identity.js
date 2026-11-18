const media = document.createElement('a'); media.href = '/media'; media.textContent = 'Media library'; media.id = 'open-media-library';
document.querySelector('#open-inner-life')?.before(media);
const footer = document.createElement('nav'); footer.id = 'sidebar-footer'; footer.setAttribute('aria-label', 'Settings and account');
for (const [href, label, icon] of [
  ['/settings', 'Settings', '<path d="M4 7h6m4 0h6M4 17h2m4 0h10"/><circle cx="12" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'],
  ['/account', 'Account', '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>'],
]) {
  const link = document.createElement('a'); link.href = href; link.title = label; link.setAttribute('aria-label', label);
  link.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
  footer.append(link);
}
document.querySelector('#sessions-drawer')?.append(footer);
async function verify() {
  try {
    const response = await fetch('/api/auth/status');
    if (!response.ok) return; // A network/storage outage must not erase login state.
    const { user } = await response.json();
    if (!user) location.replace('/login');
    else if (user.id !== document.querySelector('meta[name="clara-user"]')?.content) location.reload();
    else if(user.admin&&!window.claraVoiceLoaded){window.claraVoiceLoaded=true;await import('/voice.js');}
  } catch { /* Retain the current view during an outage. */ }
}
window.addEventListener('pageshow', verify);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void verify(); });
setInterval(() => { if (!document.hidden) void verify(); }, 60_000);

void verify();
