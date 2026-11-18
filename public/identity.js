const media = document.createElement('a'); media.id = 'open-media-library';
const connect = document.createElement('a'); connect.id = 'open-connect'; connect.href = '/connect'; connect.textContent = 'Connect';
document.querySelector('#new-chat')?.before(connect);
const footer = document.createElement('nav'); footer.id = 'sidebar-footer'; footer.setAttribute('aria-label', 'Sidebar shortcuts');
for (const [href, label, icon] of [
  ['/settings', 'Settings', '<path d="M4 7h6m4 0h6M4 17h2m4 0h10"/><circle cx="12" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'],
  ['#inner-life/presence', 'Inner life', '<path d="M12 5a3 3 0 0 0-5.8-1A4 4 0 0 0 3 10a4 4 0 0 0 1.2 7.8A4 4 0 0 0 12 18V5Zm0 0a3 3 0 0 1 5.8-1A4 4 0 0 1 21 10a4 4 0 0 1-1.2 7.8A4 4 0 0 1 12 18"/><path d="M8 8a3 3 0 0 1-3 3m3 2a3 3 0 0 0 3 3m5-8a3 3 0 0 0 3 3m-3 2a3 3 0 0 1-3 3"/>'],
  ['/media', 'Media library', '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m21 15-5-5L5 21"/>'],
  ['/account', 'Account', '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>'],
]) {
  const link = href.startsWith('#') ? document.querySelector('#open-inner-life') : href === '/media' ? media : document.createElement('a'); link.href = href; link.title = label; link.setAttribute('aria-label', label);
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
