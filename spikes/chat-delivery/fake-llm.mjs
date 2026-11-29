// Fake OpenAI-compatible chat-completions server for the delivery spike: answers every request with "FAKE-REPLY: <last user text>"
// and logs the request (message count and the last user text, nothing else) to stdout. No real model, no key.
import { createServer } from 'node:http';
const PORT = Number(process.env.PORT ?? 9000);
const text = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((p) => p.text ?? '').join(''));
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return; }
    const j = JSON.parse(body || '{}');
    const users = (j.messages ?? []).filter((m) => m.role === 'user');
    const real = users.filter((m) => !text(m).startsWith('<system-reminder>') && !text(m).startsWith('Time sampled'));
    const last = text(real.at(-1) ?? users.at(-1)).slice(0, 200);
    console.log(JSON.stringify({ t: new Date().toISOString(), msgs: (j.messages ?? []).length, stream: !!j.stream, last }));
    const slow = /^SLOW (\d+)/.exec(last); // SLOW <seconds>: answer only after that long, to test long turns
    if (slow) await new Promise((r) => setTimeout(r, Number(slow[1]) * 1000));
    const names = (j.tools ?? []).map((t) => t.function?.name ?? t.name);
    if (process.env.LOG_TOOLS) console.log('tools:', names.join(','));
    const lastMsg = (j.messages ?? []).at(-1);
    const afterTool = lastMsg?.role === 'tool';
    const m = /^(?:RUN|ASK): (.+)$/s.exec(last);
    const escalate = last.startsWith('ASK: ');
    const shell = names.find((n) => /^(bash|shell|run_command|exec)/i.test(n)) ?? names.find((n) => /bash|shell/i.test(n));
    if (m && shell && !afterTool && j.stream) {
      const base2 = { id: 'fake-2', object: 'chat.completion.chunk', created: 1, model: j.model ?? 'fake' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ ...base2, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: shell, arguments: JSON.stringify({ command: m[1], description: "spike command", ...(escalate ? { sandbox_permissions: "danger-full-access", justification: "spike: needs wider access" } : {}) }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base2, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    const out = afterTool ? 'FAKE-REPLY: tool finished' : `FAKE-REPLY: ${last}`;
    const base = { id: 'fake-1', object: 'chat.completion.chunk', created: 1, model: j.model ?? 'fake' };
    if (j.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: out }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: out }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
    }
  });
}).listen(PORT, '0.0.0.0', () => console.log('fake llm on', PORT));
