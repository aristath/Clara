const link = document.createElement('a'); link.href = '/account'; link.textContent = 'Your account';
document.querySelector('#open-inner-life')?.after(link);
const media = document.createElement('a'); media.href = '/media'; media.textContent = 'Media library'; media.id = 'open-media-library';
document.querySelector('#open-inner-life')?.before(media);
const settings=document.createElement('a');settings.href='/settings';settings.textContent='Settings';link.before(settings);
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
