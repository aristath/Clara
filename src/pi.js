import * as pi from '@earendil-works/pi-coding-agent';
export { pi };
export const sdkURL = new URL(import.meta.resolve('@earendil-works/pi-coding-agent'));
export async function piInternal(path) { return import(new URL(path, sdkURL)); }
