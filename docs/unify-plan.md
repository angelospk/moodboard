# Unification plan (plan A), 2026-12-12

Source: Astra report `/home/harold/work/moodboard-astra-2026-12-12/REPORT.md` (§3 gaps, §5 simplification,
§6 screens, §8 checks). Owner (Angelos) approved plan A on 2026-12-12 with these product decisions:

- **Project opens on the Map, as now.** No new grid-first view. Unify underneath.
- **Revocation within 60 s, fail closed.** Done in U0.
- **Inbox.** Saving with no project chosen (extension, paste) puts the image in "Εισερχόμενα" (Inbox) =
  inspirations with an empty `project_id`. The save form shows the most recent project with "Αλλαγή";
  choosing nothing means Inbox.
- Defaults for the other report questions: share shows "as the visitor sees it" first; sources hidden on
  cropped items; AI acts only on request (find similar / suggest groups), shows ≤3 candidates, allows an
  empty result, and asks before it changes a tag or text.

## Rules for every step

- Branch `unify/uN-<name>` from `main`; tests first; one step = one merge to `main` + deploy.
- Gates: `npm test --prefix web`, `npm run check --prefix web`, `npm test --prefix worker`,
  `go -C server test ./...`; Codex review via agent-bridge (max 2 rounds); CodeRabbit
  (`coderabbit --agent --base-commit <base>`; on rate limit, skip and run later on the combined range).
- Proof in a headless browser against a local build with synthetic data; before/after video for visible
  changes. No production writes except the deploy itself. Deploy: web = push to `main` (Pages);
  Worker = `cd worker && npx wrangler deploy`; backend = `server/deploy.sh`.
- Prefer removal. Each step must shrink or hold the line count of the area it touches.

## Status

| Step | What | State |
|---|---|---|
| Slice | Viewer prev/next + counter on narrow screens, Close fits at 320 px | done, `d35b57f` |
| U0 | Worker: cached public image only after board confirmed ≤60 s; browser max-age ≤ what is left | done, `e29c98f`, deployed. CodeRabbit combined U0–U5 review completed: permission-expiring-during-render finding fixed, three regressions tested; Worker redeployed |
| U1 | One board read model for owner and guest | done: one `BoardViewer` (`web/src/lib/viewer.svelte.ts`) + `tagStats` for both pages; Board takes `pb`/`canSave`/owner callbacks as optional, warms cards itself; guest has no anon client, no no-ops. Lines (2 pages + Board + board.ts + viewer) 4,586 → 4,584. Same-shape loader moved to U2 (it changes the owner loader anyway). Codex APPROVE (round 2). Proof: `/home/harold/work/moodboard-unify/u1-after.json` (same cards, zones and viewer steps as owner and guest) |
| U2 | Map loads one project, not the whole library; one API-URL source | done: map asks one filtered inspirations list (`listInspirations(pb, scope)`), menu counts from `GET /api/mb/projects/counts` (re-asked when the menu opens), live rows of other projects stay off the map; API URL has one build-time source `web/src/env.ts` (`PB_URL`) for app + app.html; guest thumbnail preload removed. Cold open, 10 Mbps/80 ms, median of 7, 150 rows in another project: guest 909 → 815 ms, owner 1,217 → 1,043 ms. Lines (loader, page, board.ts, inspirations.ts, pb.ts, app.html, guest page, routes.go, mb.go, env.ts) 3,635 → 3,669 (+34): the new count route and the live-scope filter outweigh the removed preload (−30); no further cut without dropping a feature. Codex: round 2 REVISE, 1 fixed (cache invalidation on skipped live rows), 1 declined as rare (counts while the menu stays open; they refresh on the next open). CodeRabbit: rate limit again. Proof: `/home/harold/work/moodboard-unify/u2-after-trace.json`, `u2-perf-*.json` |
| U3 | Image sizes: 480 map, ≤2048 viewer, 4096 only on zoom/loupe | done: `ImageViewer.svelte` drops the idle 450 ms prefetch and the hover/focus warm-up; 1,343 → 1,330 lines. Local trace (Worker stand-in resizes `?w=`): idle 1 → 0 requests of 4096 px, zoom 1, loupe 1, HD swap 0 px drift with the HD badge. Codex APPROVE (round 1). Proof: `/home/harold/work/moodboard-unify/u3-{before,after}.json` + `.mp4` |
| U4 | One save form, one editor, one TagInput; Sources = a filter; Inbox | done: the one editor is the map panel (`/i/<id>` redirects to `/map?project=<p|none>&i=<id>`; the panel gained move-to-project, colours, chat); `/new` is the one web save form (starts at the most recent project, «Αλλαγή», empty = Εισερχόμενα); `web/src/lib/shared/` (tag rules, upload body, recent project, editor link, TagInput, ProjectPick) is imported by the extension as `@shared` (CI installs web deps); `/sources` redirects to the images view with a «Πηγή» filter; QuickAdd (unused) deleted. Dropped from the old full page: near-duplicates and bulk move/source of similar images. Lines (QuickAdd, /new, panel, /i/[id], 2 TagInputs → /new, panel, /i redirect, shared) 2,362 → 1,378; with /sources (614 → 6) the touched code is −1,948 net. Also fixed: an SWR answer during a navigation (redirect) was dropped by SvelteKit (`refreshLate`). Codex: round 2 REVISE, all 7 findings fixed (3 after round 2, verified by the browser run, not re-reviewed); CodeRabbit ran: 1 fixed (colour key), 1 declined (`?site=` sync, nothing links to it), 2 refuted. Proof: `/home/harold/work/moodboard-unify/u4-after.json` + `.mp4`, `u4-before.mp4` |
| U5 | AI off the main path, on request; MCP and 3D out of main nav | done, server and Worker deployed; web deploy follows main push: GET groups uses existing vectors and makes no model call; explicit naming reports real Gemini tokens; weak/self-pinned images go to «Για έλεγχο» with mark/restore/undo; panel AI and viewer similar appear on request (≤3 results, empty allowed). ProjectSummary was already manual; MCP/3D were already absent from main nav. Touched production code +227 lines (tests excluded, including +7 for the U0 permission expiry fix): added review-zone actions, explicit naming/cost and ordered writes exceed removals; the no-growth target was not met. Web 344 tests, worker 125 tests, Go ./..., svelte-check all pass. Codex round 2 REVISE: all findings fixed; final confirmed-write fix verified by deferred-response unit test and browser, no third round per review policy. CodeRabbit combined U0–U5: 8 findings, 2 fixed, 3 refuted, 3 nits declined with follow-ups in the ledger. Proof: `/home/harold/work/moodboard-unify/u5-after.json`, `u5-races.json`, before/after MP4. See `docs/u5-review.md` |

## Steps

**U1 — one board read model.** `routes/map/+page.svelte` (owner, 1679 lines) and `routes/s/[id]/+page.svelte`
(guest, 287) both feed `routes/map/Board.svelte` (2070) and compute view state (viewStep, group selection,
positions) twice; the guest passes an anonymous client and no-op callbacks. Make one loader in `web/src/lib`
that returns the same shape for both roles (owner: PocketBase, filtered by project; guest: public JSON), one
derived-state module for cards/groups/positions/order, and give Board optional owner actions instead of
no-op callbacks. Done when both pages use the same module, duplicated logic is deleted, all tests pass, and
a browser run shows the same board as owner and guest.

**U2 — load one project.** Owner and guest loaders return the same board shape (from U1). `map/+page.ts` calls `listInspirations()` → `getFullList` for the whole library.
Load the current project plus a project list with counts; "search everywhere" asks separately. Replace the
API URL / thumbnail preload copy in `web/src/app.html` with one build-time source. Done when opening a
project makes one data request for that project only (trace proves it) and cold open is not slower.

**U3 — image sizes.** `ImageViewer.svelte` (~154–160) prefetches 4096 after 450 ms without any zoom (Astra
recorded 480 → 2048 → 4096 idle). Rule: map 480, viewer ≤2048, 4096 only when the user zooms or uses the
loupe; HD swap keeps the same point (±1 CSS px) with a visible "HD" cue. Done when an idle viewer trace has
zero 4096 requests and a zoom trace has one.

**U4 — one form, one editor.** QuickAdd + `/new`, InspirationPanel + `/i/[id]`, two TagInputs = 2,362 lines;
target 1,100–1,450. Old links open the shared form/editor with the same id. Extension shares tag rules and
payload. `/sources` becomes a filter (keep the URL as a redirect). Add Inbox (empty `project_id`) per the
decision above. Done when the old routes redirect, the line target holds, and save → edit → reopen works
from home, map and extension payload in a browser run.

**U5 — AI on request.** Concepts: grouping uses existing vectors on GET; naming sends ≤3 thumbnails per
group that needs a name, only when the user asks; weak fits (<0.35) go to a "Για έλεγχο" group with a
"Δεν ταιριάζει" action; show cost per job from real logs. ProjectSummary refresh is manual. MCP and 3D leave
the main navigation. Done when opening a ready group makes zero model calls (test) and the UI shows no AI
control until asked.

## Handoff notes (for the thread that does U4–U5)

- Local browser harness: `/home/harold/work/moodboard-unify/` (`harness_test.go` added to `server/mb` through
  `-overlay`, `common.py`, one script per step). Run:
  `PB_URL=http://127.0.0.1:18649 npm run build --prefix web`, then
  `BROWSER_PY=/home/harold/.local/share/greek-subs/.venv/bin/python SCRIPT=<abs script> go -C server test -overlay=/home/harold/work/moodboard-unify/overlay.json ./mb -run '^TestUnifyHarness$' -count=1 -v`.
  It seeds project A (6 images, public), B (`EXTRA_B` rows, private), C (2 images 2600 px, public), one
  Inbox image; the script gets `pidA pidB pidC` and `DEMO_EMAIL`/`DEMO_PASS`; `WEB_BUILD=<dir>` serves
  another build (a `git worktree` of the base, with `web/node_modules` symlinked) for "before" runs.
- The web build reads the API address from `PB_URL` (`web/src/env.ts`), not `VITE_PB_URL`.
- Deploy order when the web calls a new route: `server/deploy.sh` first, check the route answers 401
  without auth, then push `main`.
- Known flake: `TestPublicBoardNeverRevealsStoredFileName` failed 1 of ~10 runs (404 on the public
  file; likely the start-up clean-copy backfill racing `ensureClean`). Server untouched; follow-up.
- CodeRabbit (free tier, 3 reviews) hit its rate limit on every try on 2026-12-12; one retry per step.
- U4 starts from: QuickAdd 324 + `/new` 245 + InspirationPanel 717 + `/i/[id]` 744 + web TagInput 182
  + extension TagInput 196 lines; `/sources` 614.
- After U4: editing = the map panel only (`InspirationPanel`); open an image with `editorHref()` from
  `#lib/shared/save.js`. Files in `web/src/lib/shared/` may import only each other, svelte and pocketbase
  (`web/tests/shared.test.ts` checks it): the extension builds them too.
- `npm run check --prefix extension` has one old error (`tests/i18n.test.ts:36`, key `common.cancel`); not a gate.
