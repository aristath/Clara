import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [sveltekit()],
	ssr: {
		// jsdom's dependency tree includes package-relative JSON requires
		// (notably css-tree/data/patch.json). Leaving jsdom external lets Node
		// resolve those assets from node_modules in the adapter-node build.
		external: ['jsdom']
	},
	resolve: process.env.VITEST
		? { conditions: ['browser'] }
		: undefined,
});
