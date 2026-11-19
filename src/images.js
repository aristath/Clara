import { open, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import { imageType } from 'clara-chat/src/media.js';
import { Files } from './files.js';

export function imageExtension(config) {
  return pi => pi.registerTool({
    name: 'show_image', label: 'Show image',
    description: 'Display an existing photo or image in the current web chat immediately. Supply a local file path or HTTP(S) image URL. This does not generate, copy, or import the image into the media library.',
    parameters: Type.Object({ source: Type.String({ description: 'Existing image file path or HTTP(S) image URL.' }), alt: Type.Optional(Type.String({ description: 'Short description of the image.' })) }),
    async execute(_id, { source, alt }) {
      try {
        if (/^https?:\/\//i.test(source)) {
          const url = new URL(source);
          if (url.username || url.password) throw new Error('Use an image URL without embedded credentials.');
          source = url.href;
        } else {
          if (source.startsWith('file:')) source = fileURLToPath(source);
          if (source.startsWith('~/')) source = join(homedir(), source.slice(2));
          source = config.admin ? await realpath(resolve(config.workspace, source)) : await new Files(config.workspace).path(source);
          const file = await open(source, 'r');
          try {
            if (!(await file.stat()).isFile()) throw new Error('Choose an image file.');
            const head = Buffer.alloc(32), { bytesRead } = await file.read(head, 0, head.length, 0);
            if (!imageType(head.subarray(0, bytesRead))) throw new Error('This file is not a supported image.');
          } finally { await file.close(); }
        }
        return { content: [{ type: 'text', text: 'Image displayed in the chat.' }], details: { display_image: { source, alt: alt ?? 'Photo' } } };
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
    },
  });
}
