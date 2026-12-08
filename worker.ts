/**
 * Quick Canvas cloud guardian (phase 1: the connector feasibility test).
 *
 * A remote MCP server that a student adds to Claude as a custom connector. The student signs in on this Worker's
 * own page by pasting a Canvas access token. The token is stored only inside the OAuth grant's encrypted props
 * (workers-oauth-provider wraps each grant's key under the student's own Claude-side tokens), so a copy of the
 * KV store can't be read. Tools return Canvas data, never the token.
 *
 * Rules: Canvas is read-only (GET only), pinned to one host, no redirects followed with the token, and nothing here
 * ever logs, prints or returns the token. One codebase serves both modes:
 *   - regular: a student deploys their own copy (MODE = "self")
 *   - firework: Richie hosts one copy for friends (MODE = "firework")
 */
import { OAuthProvider, AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  CANVAS_HOST?: string; // default ucr.instructure.com
  MODE?: string; // "self" | "firework"
}
interface Props {
  token: string;
  canvasUserId: number;
  name: string;
}

const VERSION = '0.1.0';
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const host = (env: Env) => {
  const h = (env.CANVAS_HOST || 'ucr.instructure.com').toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.instructure\.com$/.test(h) || h === 'elearn.ucr.edu' ? h : 'ucr.instructure.com';
};

/* ---------------- Canvas: GET only, pinned host, token never leaves this function ---------------- */
class CanvasError extends Error {
  constructor(public status: number) {
    super(`canvas ${status}`);
  }
}
async function canvasGet(env: Env, token: string, path: string, all = false): Promise<any> {
  if (!path.startsWith('/api/v1/') || path.includes('://') || path.includes('..')) throw new Error('bad path');
  let url: string | null = `https://${host(env)}${path}`;
  const out: any[] = [];
  for (let page = 0; url && page < 20; page++) {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== host(env)) throw new Error('refused: not the pinned Canvas host');
    const r = await fetch(u.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (r.status !== 200) throw new CanvasError(r.status);
    const body = await r.json();
    if (!all) return body;
    out.push(...(Array.isArray(body) ? body : [body]));
    const next = (r.headers.get('Link') || '').split(',').find((p) => p.includes('rel="next"'));
    url = next ? next.slice(next.indexOf('<') + 1, next.indexOf('>')) : null;
  }
  return out;
}

/* ---------------- MCP (stateless Streamable HTTP, JSON responses) ---------------- */
const TOOLS = [
  {
    name: 'whoami',
    description: 'Check the Canvas connection. Returns your Canvas name and how many active courses you have.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'snapshot',
    description:
      'Read-only snapshot of your active Canvas courses: course codes, assignments with due dates, scores and assignment groups.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

async function runTool(env: Env, p: Props, name: string) {
  const courses = (await canvasGet(env, p.token, '/api/v1/courses?enrollment_state=active&per_page=100', true)).filter(
    (c: any) => c && c.id && !c.access_restricted_by_date
  );
  if (name === 'whoami') return { name: p.name, active_courses: courses.length, mode: env.MODE || 'self', version: VERSION };
  if (name === 'snapshot') {
    const out = [];
    for (const c of courses.slice(0, 12)) {
      const [assignments, groups] = await Promise.all([
        canvasGet(env, p.token, `/api/v1/courses/${c.id}/assignments?include[]=submission&per_page=100`, true).catch(() => []),
        canvasGet(env, p.token, `/api/v1/courses/${c.id}/assignment_groups?per_page=100`, true).catch(() => []),
      ]);
      out.push({
        id: c.id,
        code: c.course_code,
        name: c.name,
        groups: groups.map((g: any) => ({ id: g.id, name: g.name, weight: g.group_weight })),
        assignments: assignments.map((a: any) => ({
          id: a.id,
          name: a.name,
          due_at: a.due_at,
          points_possible: a.points_possible,
          group_id: a.assignment_group_id,
          score: a.submission ? a.submission.score : null,
          submitted: a.submission ? !!a.submission.submitted_at : false,
        })),
      });
    }
    return { generated_at: new Date().toISOString(), courses: out };
  }
  throw new Error('unknown tool');
}

const rpc = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props: Props }) {
    if (request.method === 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    let msg: any;
    try {
      msg = await request.json();
    } catch {
      return Response.json(rpcErr(null, -32700, 'Parse error'), { status: 400 });
    }
    const handle = async (m: any) => {
      if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcErr(m?.id ?? null, -32600, 'Invalid request');
      if (m.id === undefined) return null; // notification
      switch (m.method) {
        case 'initialize':
          return rpc(m.id, {
            protocolVersion: m.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'quick-canvas-guardian', version: VERSION },
            instructions: 'Read-only Canvas data for Quick Canvas. The Canvas token never leaves this server.',
          });
        case 'ping':
          return rpc(m.id, {});
        case 'tools/list':
          return rpc(m.id, { tools: TOOLS });
        case 'tools/call': {
          const name = m.params?.name;
          if (!TOOLS.some((t) => t.name === name)) return rpcErr(m.id, -32602, 'Unknown tool');
          try {
            const data = await runTool(env, ctx.props, name);
            return rpc(m.id, { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
          } catch (e) {
            const s = e instanceof CanvasError ? e.status : 0;
            const text =
              s === 401
                ? 'Canvas rejected the saved token (expired or deleted). Open the guardian page and replace it.'
                : s
                  ? `Canvas error ${s}.`
                  : 'Could not reach Canvas.';
            return rpc(m.id, { content: [{ type: 'text', text }], isError: true });
          }
        }
        default:
          return rpcErr(m.id, -32601, 'Method not found');
      }
    };
    if (Array.isArray(msg)) {
      const res = (await Promise.all(msg.map(handle))).filter(Boolean);
      return res.length ? Response.json(res) : new Response(null, { status: 202 });
    }
    const res = await handle(msg);
    return res ? Response.json(res) : new Response(null, { status: 202 });
  },
};

/* ---------------- sign-in page: the only place the token is ever typed ---------------- */
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="referrer" content="no-referrer">
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;background:#000;color:#f5f5f7;margin:0;padding:24px;display:grid;place-items:center;min-height:100vh}
main{max-width:520px;width:100%;background:#121011;border-radius:20px;padding:28px;box-shadow:0 0 0 .5px #ff3b3040 inset}
h1{font-size:24px;margin:0 0 8px}p,li{color:#c7c7cc}input[type=password]{width:100%;box-sizing:border-box;padding:14px;border-radius:12px;border:1px solid #3a3a3c;background:#1c1c1e;color:#fff;font-size:16px}
button{border:0;border-radius:999px;padding:12px 20px;font-size:16px;font-weight:600;cursor:pointer}.go{background:#ff3b30;color:#fff}.no{background:#2c2c2e;color:#fff}
.err{color:#ff6961}.small{font-size:13px;color:#8e8e93}</style><main>${body}</main></html>`;

function signInPage(details: { clientName: string; clientDomain?: string; redirectHost: string; redirectIsLoopback?: boolean }, handle: string, mode: string, error = '') {
  const who = details.clientDomain ? `${esc(details.clientName)} (${esc(details.clientDomain)})` : `${esc(details.clientName)} (unverified name)`;
  return page(
    'Connect Canvas',
    `<h1>Connect your Canvas</h1>
<p><b>${who}</b> wants read-only access to your Canvas data. Access goes to <b>${esc(details.redirectHost)}</b>.</p>
${details.redirectIsLoopback ? '<p class="err">This sends access to an app on your computer. Continue only if you just started this.</p>' : ''}
${mode === 'firework' ? '<p class="small">Firework mode: this server is run by Richie for friends. Your token is stored encrypted and is never shown to Claude or Quick Canvas. Delete the token in Canvas any time to cut off access.</p>' : '<p class="small">This is your own guardian. Your token is stored encrypted here and is never shown to Claude or Quick Canvas.</p>'}
<ol class="small"><li>Canvas → Account → Settings → <b>+ New Access Token</b>. Purpose: Quick Canvas. Set an expiry date (about a month).</li><li>Copy the token and paste it below. Don't paste it anywhere else.</li></ol>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" autocomplete="off"><input type="hidden" name="handle" value="${esc(handle)}">
<p><input type="password" name="canvas_token" placeholder="Canvas access token" required autocomplete="off" spellcheck="false"></p>
<p style="display:flex;gap:10px"><button class="go" name="decision" value="approve">Connect</button><button class="no" name="decision" value="deny" formnovalidate>Cancel</button></p></form>`
  );
}

async function authorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const mode = env.MODE || 'self';
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(signInPage(details, consent.handle, mode), { headers: consent.headers });
    }
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    const form = await req.formData();
    const handle = String(form.get('handle') || '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const token = String(form.get('canvas_token') || '').trim();
    let me: any = null;
    if (/^\d{3,6}~[A-Za-z0-9]{40,}$/.test(token)) {
      try {
        me = await canvasGet(env, token, '/api/v1/users/self');
      } catch {
        me = null;
      }
    }
    if (!me || !me.id) {
      // The handle stays valid for a retry; nothing was stored.
      return new Response(
        page('Connect Canvas', `<h1>That token didn't work</h1><p class="err">Canvas didn't accept it. Make a new token and paste only the token string. Then go back and try again.</p>`),
        { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }
    const approved = await oauth.approveConsent(req, handle, { scope: ['mcp:read', 'offline_access'] });
    const userId = `canvas:${host(env)}:${me.id}`;
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId,
      metadata: { name: String(me.name || '').slice(0, 80) },
      scope: approved.request.scope,
      props: { token, canvasUserId: me.id, name: String(me.name || '') } satisfies Props,
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && (error as any).redirectTo) return Response.redirect((error as any).redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.';
      return new Response(page('Connect Canvas', `<h1>Couldn't connect</h1><p class="err">${esc(message)}</p><p>Start again from Claude.</p>`), {
        status: 400,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    throw error;
  }
}

const defaultHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/authorize') return authorize(req, env);
    if (url.pathname === '/' || url.pathname === '')
      return new Response(
        page(
          'Quick Canvas guardian',
          `<h1>Quick Canvas guardian</h1><p>${env.MODE === 'firework' ? 'Firework mode (hosted for friends).' : 'Your own guardian.'} Add this address to Claude as a custom connector:</p><p><b>${esc(url.origin)}/mcp</b></p><p class="small">Claude → Settings → Connectors → Add custom connector. You'll paste your Canvas token on this site's sign-in page, never in Claude.</p>`
        ),
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    return new Response('Not found', { status: 404 });
  },
};

// The resource URL is this deployment's own origin, so one codebase works for Richie's copy and every student's.
const providers = new Map<string, any>();
function provider(origin: string) {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcpHandler as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      scopesSupported: ['mcp:read', 'offline_access'],
      requiredScopes: ['mcp:read'],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      clientIdMetadataDocumentEnabled: true,
    } as any);
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return provider(new URL(request.url).origin).fetch(request, env, ctx);
  },
};
