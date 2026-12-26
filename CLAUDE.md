# CLAUDE.md

Fork of eyalzh/browser-control-mcp. The upstream reads the browser only; this fork adds page
interaction, a permission model, and an on-page overlay.

## Commands

```bash
npm install                            # npm, not pnpm: package-lock.json is committed
npm run build                          # nx: tsc (mcp-server), esbuild (firefox-extension)
npm run package                        # build + web-ext build → firefox-extension/web-ext-artifacts/*.zip
cd firefox-extension && npm test       # jest, extension only
cd mcp-server && npm start
```

## Structure

`mcp-server` (MCP over stdio, WebSocket to the extension) · `firefox-extension` (MV2, runs every
action) · `common` (shared message types and limits). Frames are HMAC-signed. Every session has a
server process of its own, and all of them share one port: the first to bind it is the hub, the
rest join it as peers. The extension probes a 16-port range and keeps a server only once it answers
a signed hello.

| File | Role |
| --- | --- |
| `common/server-messages.ts`, `common/extension-messages.ts` | Command and response types |
| `common/limits.ts`, `mcp-server/limits.ts` | Limits both sides apply, and the server's copy of them |
| `mcp-server/server.ts`, `mcp-server/browser-api.ts` | Tool definitions, round trip |
| `mcp-server/session-hub.ts` | Port discovery, hub and peer roles, routing between sessions, handover |
| `mcp-server/read-output.ts` | Text of read-page and find-text-in-page answers: header, outline, notices, find summary |
| `firefox-extension/background.ts` | Entry, WebSocket clients, popup channel, storage watchers |
| `firefox-extension/session-channel.ts` | One handler per session, and the connection it is reached through |
| `firefox-extension/message-handler.ts` | Executes every command; both permission gates |
| `firefox-extension/extension-config.ts` | Tool registry, permission mode, overlay settings, storage |
| `firefox-extension/tab-access.ts`, `tab-authorization.ts` | Permission mode, per-tab grants |
| `firefox-extension/injected-common.ts` | Shared injected source and its per-document install (`__bcmLib`): root walk, ref resolution, visibility, scroll anchor, read scan, value setter, click dispatch |
| `firefox-extension/frames.ts` | A tab's frames, and which of them the top document cannot walk into |
| `firefox-extension/page-snapshot.ts` | Snapshot that stamps `data-bcm-ref` |
| `firefox-extension/interaction-scripts.ts` | Click, type, key, scroll, select, execute, wait |
| `firefox-extension/overlay-runtime.ts` | The overlay, a real function whose `toString()` is injected |
| `firefox-extension/highlight-overlay.ts` | Overlay install and the builders that drive it |
| `firefox-extension/dialog-guard.ts`, `page-events.ts` | Dialog/console guard and its per-tab reports |
| `firefox-extension/popup.*`, `popup-messages.ts`, `options.*` | Popup, its contract, options page |

## Invariants

**Permissions**
- Two gates in `message-handler.ts`: tool switches (`COMMAND_TO_TOOL_ID`, `isCommandAllowed`,
  `DISABLED_BY_DEFAULT_TOOL_IDS`) and permission mode (`ensureTabAccess` on `PAGE_ACCESS_COMMANDS`).
- A tool id is a storage key, not the MCP name; renaming a tool keeps its id.
- `getConfig` fills `toolSettings` from defaults so popup and gate agree on a new tool; every
  switch lives in the popup, none in the options page.
- `getConfig` caches per JS context and hands every caller a deep copy. Setters read storage, never
  the cache, so none saves back a value another context changed before its `storage.onChanged`
  arrived; that event clears the cache, so a write from the options page reaches the background.
  A getter that reads one value reads the uncopied cache (`peekConfig`); one that hands on an
  object or array goes through `getConfig`.
- `<all_urls>` is the literal required host permission (`captureVisibleTab` compares it verbatim).
  The browser is no backstop; defaults stay locked.
- A tab this session opens follows `containerPolicy`: `auto` (default) takes the container
  `open-browser-tab` names, else the front tab's; `inherit` always copies the front tab; `fixed`
  pins `containerFixedId` (Zen gives a new tab the front tab's container when `tabs.create` names
  none). Only `auto` lets the tool argument choose; the others say they ignored it. The popup lists
  the containers seen on open tabs, so `contextualIdentities` is never asked for.
- A tab this session opened stays its own until it closes or the session ends. The hold running out
  (`holdReleaseMs`) drops only the claim and the overlay, so the tab is still listed as held and
  its own window can still be resized.
- The audit log lives under its own storage key (`auditLog`), not in `config`, and its writes are
  chained: concurrent commands rewriting `config` whole would drop entries and overwrite settings.
  The options page clears it through the background, so the clear joins that chain.

**Connection**
- A command waits `CONNECTION_WAIT_MS` for the extension. A drop rejects every pending request at
  once and never resends one, since it may already have run; retrying is the client's call.
- The server exits when stdin ends or closes and when its parent process is gone (polled), so an
  orphan never stays the hub.
- A session is its `sessionId`, one per server process, signed into every request; never its port.
  The hub passes frames on as the text it got and routes an answer by `correlationId`.
- A server joins a hub anywhere in the range before it binds, and binds the lowest free port only
  when there is none. `isPortInUse` connects instead of binding: a probe that binds takes the port
  from a session claiming it, and the sessions split over several hubs.
- When the hub leaves, its peers rescan on their own. A full range fails the call, not the process,
  and the next call scans again.
- The hub lists its sessions to the extension after `welcome` and on each change. A session that
  left the list has ended, and its tabs are released. One whose connection closed keeps its handler
  and tabs for `SESSION_GRACE_MS`, so it survives a hub change; a port switched off in the popup
  ends its sessions at once.
- A request without a `sessionId` comes from a server that serves one session: its port stands in
  for the id, and it gets no grace.
- A connection counts only after the server answers the extension's signed `hello` with a signed
  `welcome`; the extension drops a server that misses pongs for `PONG_TIMEOUT_MS`.
- The extension opens a WebSocket only to a port that answered a plain HTTP request: Firefox holds
  back a socket to a host:port that refused one for up to 60 s, and dials one localhost socket at a
  time.
- Port slots are synced when the popup changes ports and when a connection closes; nothing polls.

**Limits**
- A bound the server's schema and the extension both apply lives in `common/limits.ts`. The
  server resolves `common` only at compile time, so `mcp-server/limits.ts` repeats it, and
  `limits-mirror.test.ts` fails when the two differ: change both.

**Pages and refs**
- Every injection goes through `runScript`, never `browser.tabs.executeScript` directly: a frozen
  page never settles, so the stall timer is the only way out.
- Shared helpers live per document on `window.__bcmLib` and `window.__bcmOverlay`, each stamped
  with a version hash. A builder opens with `RESOLVER_PRELUDE` (attach with its own prelude), which
  returns `__bcmNeeds:lib` or `__bcmNeeds:overlay` when they are missing or stale; `runScript`
  then resends once with the install code prepended. The prelude stays the first statement, so a
  sentinel leaves no side effect; never paste the helpers' source into a builder.
- `popup` and `options` import `extension-config`, which must not import an injected-source module
  (`page-snapshot`, `injected-common`): both pages would bundle every script.
- `openUrl` and `navigateTab` settle alike: `waitForCommit` then `awaitDomQuiet`. `complete` fires
  on subresources, not on render, so refs taken then die; no commit means no quiet. `verifyGuard`
  runs after it, since the guard's report lands after the commit that released the command.
- `navigateTab` hands a same-origin address to the page first (`routeWithinPage`); `tabs.update`
  only when the page did nothing. A commit, not the tab's `loading` status, says the hand-over
  started a load: the tab reads loading while the document being left finishes too.
- Quiet probes inject `runAt: "document_start"`; the default waits for a load event that a page
  holding an unfinished subresource never fires.
- A ref outlives a read: `__bcmRefOf` maps element→ref, so a stamped element keeps its number and
  only unseen ones are minted. `window.__bcmRefSeq` climbs per document and never restarts, so a
  number `__bcmSweepRefs` frees is never reused — a stale ref dies instead of moving. Refs still
  die on re-render; `window.__bcmRefs` is trusted over the attribute because markup copies carry
  the attribute.
- `expectedOrigin` is checked once, in `dispatch`: a command carrying it fails when the tab has
  left that origin, since refs taken before the move no longer describe the page.
- Roots are walked with `__bcmRoots()`, never `document` alone. A frame that walk cannot enter is
  injected into on its own (`executeScript({frameId})`, list from `frames.ts`). The frame decides
  that by reaching for each ancestor's document, since a URL comparison misses sandboxed and
  self-navigated frames. A frame its detached parent can walk into is left off the list, or it
  would be read twice. `__bcmUnreachableFrames` names only what stayed out of reach.
- A ref carries its frame outside the extension (`f3e12` is `e12` in frame 3) and is split again in
  `routeFrames`, so the counter stays per document. A command acts in one document: two refs naming
  different frames are refused. A capture of an element in such a frame crops the frame element in
  the outermost document that can be walked, since nothing in the top viewport places that
  element's own box.
- Hidden elements are listed only with the popup switch on, marked hidden and untrusted: a read
  keeps document order, finds and media lists put them last. A shown label
  stands in for a hidden control only when clicking it operates the control (checkbox, radio,
  file), even one its own `display:none` or `hidden` takes out, but not one an ancestor hides:
  a text field parked off the page is a trap even when its label shows.
- Visibility is judged in one place, `injected-common.ts`: `__bcmVisible` for an element,
  `__bcmTextShown` for a text node. Both look through the ancestors (opacity, clip, zero-size
  overflow, skipped rendering, the frame's own element) and at the reachable area; a text also at
  the box and colour it is drawn with. Never judge by an element's own style alone, and never
  read `innerText` for page text.
- Verdicts are cached for one synchronous pass. A script that reads the page opens with
  `__bcmBeginPass()`, and again after it changed or scrolled the page.
- Left as visible on purpose: text cut off at the end side of an overflow box (carousels,
  clamped text). A control's name may come from visually hidden text. Hidden text a read left out
  is reported by length only (`hiddenText`).
- `__bcmSensitive` decides what is masked: `password`/`hidden` inputs and the `autocomplete`
  tokens for passwords, one-time codes and card numbers. A masked field, checkbox and radio
  included, reports length, never value, lends no own text to its name, and a masked `<select>`
  lists no options.
- An unscoped read past the popup's outline thresholds returns an outline; `full: true` or
  `offset > 0` reads whole. Region refs number above `__bcmHighestRef()`. Of the controls only
  popup triggers become regions (`aria-haspopup`, or `aria-expanded` with `aria-controls` or
  `aria-owns`), since tabs naming their panels would use up the limit. A region's control count
  takes in visible pointer-only controls. Shallow regions get slots first and the list stays in
  document order; `outlineOmitted` counts what did not fit.
- A read follows what `aria-owns` or an expanded `aria-controls` points at wherever it is
  rendered, and the popups that popup opens in turn. The popup counts as hidden when an ancestor
  is `display:none`; ancestors' `visibility` is not judged, since a descendant can turn it back.
- `controlsOnly` drops text items in `pushItem`, not in `flush`: a heading never reaches `flush`.
  That mode builds no outline.
- `find-text-in-page` matches case-insensitively unless asked, and falls back to control names
  (`FIND_NAME_ATTRIBUTES`) only when rendered text matched nothing in the top document and every
  detached frame, so the script runs even when `browser.find.find` counted zero. A frame past a
  full budget still runs with none left, so it can report that more exist. The summary keeps the
  browser's count when no match got a ref, and says "for more" only on `moreMatches`.
- A read reports collapsed content by label and size only, never its text.
- Scroll positions are reported against `scrollMax`, not `scrollHeight`.
- A synthetic Enter submits in a single-line field and inserts a line break in a multiline one
  (`__bcmMultiline`).
- `wait-for-page` keeps its text baseline in `textBaselines` per tab and scope; a navigation drops
  it. The wait lives in the background, not in a script, because it can outlast `runScript`.
  A fade-in shows text without a DOM insertion, so the watch also reads again on style changes and
  while an animation that ends is running; one that never ends is ignored as a spinner.
- An element wait probes once, then watches inside the page in slices of `WAIT_WATCH_SLICE_MS`; a
  slice cut short, by a navigation among others, hands over to a plain probe.
- The watch samples on uneven gaps (`settleMs`, then ×0.75 and ×1.25), so a spinner whose period
  divides them cannot read the same every time, and ends on a new line seen three samples running,
  never once missing. Removals count only while nothing else churns, so text removed beside a
  ticking element goes unreported; `timeoutMs: 0` answers off one sample and cannot apply the rule.

**Overlay**
- `overlayRuntime.toString()` is injected inside `OVERLAY_INSTALL_CODE`, once per document, so it
  cannot reference module scope: values arrive through `attach` options or `setMarkSvg`, and its
  free `__bcmRect` binds to the lib's. The preview page calls it directly and shims `__bcmRect`.
- Attach sends only options and applies the palette and timings every call; `background.ts`
  reapplies on storage change.
- The host lands in the page, so the quiet wait skips records that only add or remove it; counting
  our own drawing as page activity restarts the wait on every redraw.
- Holding and acting are separate clocks: `holdReleaseMs` (popup) vs `statusResetMs`. A read
  and an `execute-js` are sent with `resetAfterMs: 0`.
- `attendedTabId` is the tab being worked in; the tab a command leaves is drawn `resting`, unless
  a command still runs there (`busyTabs`).
- Favicon mark: a link is read only when inserted, so reclaiming re-inserts it; `onTabUpdated`
  re-injects when `favIconUrl` is not ours, throttled by `MARK_RECLAIM_GAP_MS`.
- The scroll script asks `window.__bcmOverlay.beginSwipe()` for the sweep length and glides the
  page with `__bcmSweepEase` for exactly that long; the sweep plays once. `sweepMs` is an
  overlay timing. The easing exists twice on purpose (`sweep-ease.ts`, runtime `sweepEase`).
- The lead (`leadMs`) is waited only when the overlay points at an element.
- `execute-js` draws the panel twice: the script, re-indented by `format-script.ts`, before it
  runs, and the result or the error after. A result lands only on a panel a script already
  opened, and neither draw is awaited: the answer goes first, and a frozen page must still fail.
- Overlay failures are swallowed; they never break an interaction.

**Dialogs**
- The guard is registered for the target origin before the tab moves (`contentScripts.register`
  at `document_start`), re-injected on `webNavigation.onCommitted`, and checked by `verifyGuard`.
- Guard reports are queued and flushed on a microtask; unanswered ones survive `pagehide` through
  `sessionStorage` under the same id.
- Dialogs and console messages ride every response, and ride the thrown `ExtensionError` when a
  command fails.
- A command asks `DIALOG_GUARD_PROBE` before sending the guard's source; a `document_start`
  injection sends the source outright, since it may still reach the document being left.

## Adding a tool

`common/server-messages.ts` → `common/extension-messages.ts` → `extension-config.ts`
(`COMMAND_TO_TOOL_ID`, `PAGE_ACCESS_COMMANDS`) → `message-handler.ts` → `mcp-server/browser-api.ts`
→ `mcp-server/server.ts`. A numeric bound both sides apply goes in
`common/limits.ts` and `mcp-server/limits.ts`.

Injected scripts are strings in template literals: escape backslashes (`\\s`), embed values
through `jsValue()`. When a builder gains an option no test executes, add a case to
`__tests__/injected-parse.test.ts`.

## Language

- UI strings: `_locales/{en,ko}/messages.json`, both files, `default_locale` en. Popup strings
  are written in Korean first, in the style of the existing entries.
- Docs: `README.md` (default) and `README.ko.md`.
- Tool names, descriptions, parameters and errors are English: they are prompts for a model.
- Code and comments are English.

## Notes

- Target is Zen Browser (Gecko). Compact mode hides the toolbar (`Alt+Shift+B` opens the popup);
  split view puts both tabs in `captureVisibleTab`.
- `default_popup` means `browserAction.onClicked` never fires.
- Network requests are recorded only while the network tool's switch is on.
- `setup.ps1` builds and packages the zip and can install Claude Code and Codex; `sync-secret.ps1`
  registers the extension's key with them once the extension is installed (README, Setup). Shared
  helpers live in `setup-common.ps1`.
