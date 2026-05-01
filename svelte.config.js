import adapter from '@sveltejs/adapter-node';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	compilerOptions: {
		// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
		runes: ({ filename }) => (filename.split(/[/\\]/).includes('node_modules') ? undefined : true)
	},
	kit: {
		adapter: adapter(),
		// LAN-only deployment; the server isn't reachable from the public internet,
		// so blanket-trusting all origins is fine. `['*']` is the non-deprecated
		// replacement for the old `checkOrigin: false`. SvelteKit's CSRF check runs
		// in `internal_respond` BEFORE hooks fire, so any hook-based workaround is
		// architecturally too late — only this option actually disables it.
		//
		// Upload size is controlled by adapter-node's runtime BODY_SIZE_LIMIT env var.
		// The Pi systemd service sets this explicitly so phone camera photos are not
		// rejected by the adapter before /api/assets can handle them.
		csrf: { trustedOrigins: ['*'] },
	}
};

export default config;
