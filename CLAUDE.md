# robin-digest

## Architecture
Content curation pipeline: discover feeds, fetch content, curate with Claude API, store and serve.
All curation prompts live in `pipelines/*.yaml` — never hardcode prompts in TypeScript.

## UI
Carbon Design System light theme (IBM Plex Sans/Mono, #0f62fe primary, #161616/#f4f4f4).

## Database
Migrations use ALTER TABLE with existence checks — never destructive recreates.

## Transport
HTTP only (no stdio transport). Served via Express.

## Access
Repo is public; the pages are private. Cloudflare Access covers `/digests`, `/dailydirection`, `/sources` and their subpaths, but not `/admin` or new top-level paths. Everything except `/` goes through `requireOwner` in `src/auth.ts`; mount private browser APIs under a covered path. Never commit topic names, vault content or unpublished titles.

## Work context
`src/context/` reads Rutter session notes from the vault. Questions change only when a whole batch publishes or the owner acts; never write partial results to `ctx_questions`. The extraction prompt is `pipelines/context/extraction.yaml`.

## Verification
Run `npm test` on Node 22 (production's version); `better-sqlite3` 11 can crash intermittently on Node 24.
After changes: trigger pipeline manually, check `/digests` and `/dailydirection` pages.

## Commands
- Build: `npm run build`
- Dev: `npm run dev`
- Start: `npm run start`

## Model swaps
Claude 5.x Sonnet rejects `temperature` (400) and thinks by default; thinking tokens count toward `max_tokens`. After changing a model ID, drop sampling params, grep every `maxTokens` call site (generator.ts sets its own) and keep it generous — Haiku 5.5 thinks too, and trigger a direction run to confirm it parses.
