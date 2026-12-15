import { InputError, ServiceError, runAgent } from './engine.mjs';

const MAX_BYTES = 650_000;
const MODEL = 'gemini-3.1-flash-lite';

async function readInput(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    throw new InputError('Use application/json.');
  if (Number(request.headers.get('content-length')) > MAX_BYTES)
    throw new InputError('Request exceeds the upload limit.');
  if (!request.body) throw new InputError('Send a JSON request.');
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new InputError('Request exceeds the upload limit.');
    }
    text += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(text + decoder.decode()); }
  catch { throw new InputError('Malformed JSON request.'); }
}

export function makeModel(env, http) {
  let calls = 0;
  return async (instruction, data, json = false) => {
    if (!env.GEMINI_API_KEY) throw new ServiceError('The demo is awaiting its Gemini API key.', 503);
    if (++calls > 4) throw new ServiceError('This request reached its model call limit.', 429);
    if (!(await env.MODEL_LIMIT.limit({ key: 'gemini' })).success)
      throw new ServiceError('The demo is busy. Try again in a minute.', 429);
    let body;
    try {
      const response = await http('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: instruction }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(data) }] }],
          generationConfig: { maxOutputTokens: 1650, thinkingConfig: { thinkingLevel: 'MINIMAL' },
            ...(json ? { responseMimeType: 'application/json' } : {}) }
        })
      });
      if (response.status === 429) throw new ServiceError('Gemini’s free quota is exhausted. Try again after the quota resets.', 429);
      if ([401, 403, 404].includes(response.status))
        throw new ServiceError('Gemini is unavailable for the configured project or key.', 503);
      if (response.status === 503) throw new ServiceError('Gemini is temporarily busy. Try again shortly.', 503);
      if (!response.ok) throw new ServiceError('Gemini could not complete the request.');
      body = await response.json();
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        throw new ServiceError('Gemini timed out. Try a narrower question.');
      if (error instanceof SyntaxError)
        throw new ServiceError('Gemini returned an invalid response.');
      throw new ServiceError('The Worker could not reach Gemini. Try again shortly.');
    }
    const candidate = body.candidates?.[0];
    const answer = candidate?.content?.parts?.filter(part => !part.thought)
      .map(part => typeof part.text === 'string' ? part.text : '').join('').trim();
    if (!answer || candidate.finishReason === 'MAX_TOKENS')
      throw new ServiceError('Gemini could not produce a complete answer. Try a narrower question.');
    return answer;
  };
}

export async function searchCrossref(query, http) {
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({ query, rows: '5', select: 'DOI,title,abstract,published,publisher' });
  try {
    const result = await http(url, { redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { accept: 'application/json' } });
    if (!result.ok) throw new Error('Crossref unavailable');
    const { message } = await result.json();
    const sources = message.items.slice(0, 5).flatMap(item => {
      const title = item.title?.[0];
      if (typeof title !== 'string' || !/^10\.\d{4,9}\/[!-~]+$/.test(item.DOI ?? '')) return [];
      const abstract = typeof item.abstract === 'string'
        ? item.abstract.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1150) : '';
      const year = item.published?.['date-parts']?.[0]?.[0] ?? 'year unavailable';
      return [{ title: title.slice(0, 235), url: 'https://doi.org/' + encodeURI(item.DOI).replace(/[?#]/g, encodeURIComponent),
        location: abstract ? 'Crossref abstract excerpt' : 'Crossref bibliographic record',
        excerpt: abstract || `${title.slice(0, 235)} (${year}). Publisher: ${String(item.publisher ?? 'unlisted').slice(0, 120)}.` }];
    });
    return { available: true, sources };
  } catch { return { available: false, sources: [] }; }
}

export async function handle(request, env, http = (url, options) => globalThis.fetch(url, options)) {
  const origin = request.headers.get('origin');
  const allowed = origin === env.ALLOWED_ORIGIN && Boolean(origin);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'Origin',
    ...(allowed ? { 'access-control-allow-origin': origin } : {})
  };
  const send = (body, status = 200) => Response.json(body, { status, headers });
  if (new URL(request.url).pathname !== '/api/agent') return send({ error: 'Route not found.' }, 404);
  if (!allowed) return send({ error: 'This site is not configured to use the agent service.' }, 403);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
    ...headers, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'Content-Type',
    'access-control-max-age': '600'
  } });
  if (request.method !== 'POST') return send({ error: 'Use POST.' }, 405);
  try {
    const ip = request.headers.get('cf-connecting-ip') || 'local';
    if (!(await env.VISITOR_LIMIT.limit({ key: ip })).success)
      throw new ServiceError('Too many requests. Try again in a minute.', 429);
    const input = await readInput(request);
    const model = makeModel(env, http);
    return send(await runAgent(input, { model, search: query => searchCrossref(query, http) }));
  } catch (error) {
    if (error instanceof InputError) return send({ error: error.message }, 400);
    if (error instanceof ServiceError) return send({ error: error.message }, error.status);
    return send({ error: 'The agent encountered an unexpected error.' }, 500);
  }
}

export default { fetch: (request, env) => handle(request, env) };
