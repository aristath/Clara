import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { remoteTools } from '../src/mcp.js';

test('trusted HTTP MCP tools keep their account credentials and independent failures do not remove healthy tools', async t => {
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer controlled-owned-token');
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return; }
    let raw = ''; for await (const chunk of request) raw += chunk;
    const rpc = JSON.parse(raw);
    if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
    const result = rpc.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'controlled', version: '1' } } :
      rpc.method === 'tools/list' ? { tools: [{ name: 'todo_query', description: 'Owned tasks', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] } :
        { content: [{ type: 'text', text: 'Owned task result' }] };
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const handlers = {}, tools = [], warnings = [], permitted = new Set();
  remoteTools({ todos: { url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: 'Bearer controlled-owned-token' } }, unavailable: { url: 'invalid' } }, permitted)({
    on(name, handler) { handlers[name] = handler; }, registerTool(tool) { tools.push(tool); },
  });
  await handlers.session_start({}, { ui: { notify(message) { warnings.push(message); } } });
  t.after(() => handlers.session_shutdown());
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'mcp__todos__todo_query');
  assert.equal(permitted.has(tools[0].name), true);
  const result = await tools[0].execute('controlled', {}, new AbortController().signal, undefined, {});
  assert.match(result.content[0].text, /Owned task result/);
  assert.equal(warnings.length, 1);
});
