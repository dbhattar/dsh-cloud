// A recording hop in front of the model for the credential spike. For each request it records only WHERE a canary string appears (which message roles,
// whether in the tool list) and which tools exist; it never writes a request body anywhere. With FORWARD=<base url> it passes the request on to the
// real model unchanged (the caller's Authorization header goes with it) and streams the answer back; without it, it answers with a canned reply
// (which ARTEX's planner does not accept, so that mode only shows the first requests).
//   CANARY=<string> FORWARD=https://openrouter.ai/api/v1 PORT=9000 node capture-llm.mjs
import { createServer } from 'node:http';
const PORT = Number(process.env.PORT ?? 9000);
const CANARY = process.env.CANARY ?? '';
const FORWARD = (process.env.FORWARD ?? '').replace(/\/+$/, '');
const text = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p?.text ?? '').join('') : '') + JSON.stringify(m?.tool_calls ?? '');
let called = false;
let n = 0;
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    if (req.method !== 'POST' || !/\/(chat\/completions|responses)$/.test(req.url)) { res.writeHead(404).end('{}'); return; }
    let j = {};
    try { j = JSON.parse(body || '{}'); } catch { /* not JSON */ }
    const msgs = j.messages ?? [];
    const tools = (j.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
    const where = [...new Set(msgs.filter((m) => CANARY && text(m).includes(CANARY)).map((m) => m.role))];
    const inTools = CANARY !== '' && JSON.stringify(j.tools ?? '').includes(CANARY);
    n += 1;
    console.log(JSON.stringify({ n, path: req.url, msgs: msgs.length, stream: !!j.stream, canaryInRoles: where, canaryInToolSchemas: inTools, hasCredTool: tools.includes('list_task_credentials'), toolCount: tools.length, bodyBytes: body.length }));
    if (FORWARD) {
      try {
        const up = await fetch(`${FORWARD}${req.url.replace(/^\/v1/, '')}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: req.headers.authorization ?? '' }, body });
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
        for await (const chunk of up.body) res.write(chunk);
        res.end();
      } catch { res.writeHead(502).end('{}'); }
      return;
    }
    const base = { id: `c-${n}`, object: 'chat.completion.chunk', created: 1, model: j.model ?? 'fake' };
    const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
    const call = !called && tools.includes('list_task_credentials');
    if (call) called = true;
    if (j.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_cred', type: 'function', function: { name: 'list_task_credentials', arguments: '{}' } }] } : { role: 'assistant', content: 'Nothing more to do.' };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    const message = call ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_cred', type: 'function', function: { name: 'list_task_credentials', arguments: '{}' } }] } : { role: 'assistant', content: 'Nothing more to do.' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `c-${n}`, object: 'chat.completion', created: 1, model: j.model ?? 'fake', choices: [{ index: 0, message, finish_reason: call ? 'tool_calls' : 'stop' }], usage }));
  });
}).listen(PORT, '0.0.0.0', () => console.log('capture llm on', PORT));
