# U5 review ledger

Base: `0e60de8`. Implementation: `bb237b1`, `249cee7`, plus final fixes.

| ID | Severity | Result | Evidence |
|---|---|---|---|
| CR1 / C2 | concurrency | fixed | Naming increments `conceptRun`; browser tests both GET/POST response orders. |
| CR2 | concurrency | fixed | A new load clears `namingSince`; browser verifies cancelled progress and ignores late POST. |
| C1 | concurrency | fixed | `groupWriter` orders writes per image, suppresses superseded completion/error notices; deferred-response tests cover mark/fit/undo and failure. |
| C3 | important | fixed | A review image can return even when it is its group's anchor; clear the self pin. Browser marks and restores an actual anchor. |
| C4 | important | fixed | Partial naming retains the naming button. Browser injects a partial naming response and checks retry. |
| C5 (round 2) | concurrency | fixed after final review | Every successful queued write updates confirmed `group_with`, including a superseded success. A later failed write cannot lose that value. Unit test and browser run mark success → queued fit failure → fit → Undo, then read the saved record and confirm the self pin. |

Codex jobs: `a0484dea20e344c89092772ef42f6e75`, `764a3c1bdabe4861920213277a7aafac`.
Round 2 confirmed C1–C4 fixed and found C5. No third Codex review (bridge policy: two rounds).
The repeated concurrency issue is covered by deterministic deferred-write tests in `web/tests/concepts.test.ts`.
The old unqueued `setGroupWith` helper was removed, so future callers use the ordered writer.

Final verification: 344 web tests; 125 worker tests; Go `./...`; svelte-check zero errors/warnings.
Browser proof (synthetic local server, isolated Chromium):
`/home/harold/work/moodboard-unify/u5-after.json` and `u5-races.json`.
Scripts: `u5.py`, `u5-races.py`, server overlay `overlay5.json` in that directory.
The complete U5 flow reports zero model calls on open and one call only after naming; no browser errors.

CodeRabbit combined range (`d35b57f` through U5): completed, eight findings.

| ID | Severity | Result | Evidence |
|---|---|---|---|
| CR-final-1 | security question | disagreed | `worker/src/index.js:permitLeft` caps browser freshness at remaining confirmation lifetime; existing 59-second test passes. |
| CR-final-2 | visible behavior | fixed | Mobile CSS keeps the empty-similar-results message visible with a pager; isolated 390 px browser proof `u5-mobile.json` and `u5-mobile-empty.mp4`. |
| CR-final-3 | nit | declined, follow-up | ProjectPick keyboard focus after select replacement; no destination loss, outside remaining U5 behavior. |
| CR-final-4 | correctness question | disagreed | `web/src/lib/inspirations.ts:listInspirations` explicitly handles `all`, `none`, and project IDs; projectload tests pass. |
| CR-final-5 | nit | declined, follow-up | Expanding a retained panel image after changing its level outside the active filter; panel editing/saving remains supported. |
| CR-final-6 | nit | declined, follow-up | Site filter URL sync, already declined in U4; no links change `?site=` within the reused route. |
| CR-final-7 | security question | disagreed | `server/mb/share.go:handlePublicBoardSrc` and `publicImage` use the same public-project, owner, project and nonempty-image checks. No independent hidden-image restriction exists in either path. |
| CR-final-8 | security | fixed | Revalidate permission/version after a render outlives its confirmation. Three new tests fail before the fix and pass after it: revoked, changed image, still public. Worker deployed after all 125 tests pass. |

Review ownership: final fixes checked locally; no third Codex round. CodeRabbit final output: `/tmp/u5-coderabbit.log`.

