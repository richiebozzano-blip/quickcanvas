# Quick Canvas cloud guardian

A small Cloudflare Worker that lets Quick Canvas read Canvas on any device (Windows, Chrome, iOS, Android, Linux)
without a Mac. You add it to Claude as a custom connector. You paste your Canvas token only on this Worker's own
sign-in page; it is stored encrypted inside your OAuth grant and is never shown to Claude or Quick Canvas.
Canvas access is read-only (GET), pinned to ucr.instructure.com. Design: docs/proposals/cloud-guardian.md.

Modes (wrangler.jsonc `vars.MODE`): `firework` = Richie's hosted copy for friends; `self` = a student's own copy.

## Deploy
Students (regular mode): the **Deploy to Cloudflare** button, once this folder is a public GitHub repo:
    https://deploy.workers.cloudflare.com/?url=<repo URL>
It creates the Worker and its KV namespace on the student's own free account. Put the repo URL in
`GUARDIAN_REPO` in portal/app.html to light up the button in Quick Canvas.

Richie (Firework mode, Node 20+):
    npm install
    npx wrangler login
    npx wrangler deploy -c wrangler.firework.jsonc
Put the resulting https://quick-canvas-firework.<account>.workers.dev address in `FIREWORK_URL` in portal/app.html.

Then in Claude: Settings → Connectors → Add custom connector → name "Quick-canvas-cloud-guardian MCP" (exactly; Quick Canvas finds it by this name),
URL https://<your-worker>.workers.dev/mcp → Connect → paste your Canvas token on the guardian page.

## Status
Phase 1 (connector test): sign-in, token check, encrypted grant, read-only tools `whoami` and `snapshot`.
Tested locally: discovery, 401 challenge, client registration, sign-in page, bad-token rejection, cancel.
Not yet tested: a real sign-in end to end, and Quick Canvas calling it as a connector.
