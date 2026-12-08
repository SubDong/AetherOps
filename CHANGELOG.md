# Changelog

All notable changes to AetherOps are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Unreleased items are what `master` contains beyond the last tagged version. `v0.0.1-beta.1` (2026-11-10)
was the first tag and `v0.1.0` the second; `v0.1.0` is also where the version number was reset to this
project's own scheme, so the `1.0.26` section below is a snapshot of what the fork inherited, not a
predecessor release. `v0.1.5` (2026-11-26) is the third and carries everything below it. Version numbers
are plain `major.minor.patch` with no `-beta` suffix, because the built-in update check compares them
numerically (`Number("0-beta")` is `NaN`, so a suffix silently means "already up to date"); beta status
is carried by the `0.x` line and the release label. Record the tag — or the commit, for a build that
predates one — that you run.

## [Unreleased]

### Added

- **The assistant now fills the model's context window with real history instead of a fixed 100k budget
  and an 800-character summary.** Every provider profile carries a context window (`ai_config.context_window`,
  migration `0014`): empty means *auto* — the `context_length` of that model in the pricing catalog, with a
  conservative 32,768 fallback — and a hand-typed value wins over the catalog and is never overwritten by a
  later refresh, the same rule a hand-set cost tier already follows. The window is turned into a budget when
  the engine is built (`server/service/ai-context.ts`): `maxContextTokens` is the window minus an output
  reserve (`maxTokens`, clamped to 2 048 … 40 % of the window), `maxToolOutput` is 12 % of that budget clamped
  to 4 000 … 32 000 characters, `maxMessages` is budget / 2 000 clamped to 50 … 400 — previously `agent-core`
  fell back to 100 000 tokens whatever the model was, so a 200k window ran at half capacity and a 32k one only
  found out when the provider answered `context_length_exceeded`. History is then packed rather than replayed:
  the most recent whole turns travel verbatim (so `tool_calls` and their `tool` results stay paired, over-long
  results truncated head+tail with the omitted count written inline), older turns collapse into one structured
  summary capped at 25 % of the budget, and a turn that alone exceeds the budget keeps its place with its tool
  results squeezed to a quarter of it. A `before_prompt_build` hook on the first iteration replaces the
  `<conversation_history>` pair that `agent-core` builds (itself a ≤800-character compression) with the packed
  history, and the stored-history cap moved from 50 to 400 messages, since the packing — not the row count —
  decides how much actually rides along. Each answer in the panel shows `used / window`, marked *earlier turns
  compacted* when the summary path was taken, with the window's origin (manual / catalog / default) in the
  tooltip, and the numbers come back with the transcript instead of being recomputed. **Boundary:** the budget
  is fixed per engine, so editing the window rebuilds the engine on the next turn while a running turn keeps
  the one it started with; a window larger than the model's real limit is not caught here, it fails at the
  provider; the summary is text, not a re-query, so a fact that never made it in is gone; nothing is offloaded
  to disk, so a single result bigger than the cap is trimmed rather than kept whole; the token estimate is
  deliberately rough (CJK 1 token/char, otherwise 4 chars/token) and `agent-core` still counts exactly for its
  own compaction. Asserted in `scripts/verify-p8-context.mjs` (60 assertions: window precedence, budget
  scaling, the token estimator, packing with `tool` / `tool_calls` pair integrity at every step, the engine
  contract — the budget reaches the engine and a changed window rebuilds it — and the hook that swaps
  `agent-core`'s placeholder for the packed history; the two catalog-dependent assertions report SKIP when
  the catalog cannot be fetched, leaving 58 passing). Documented under *Context window and history packing* in
  [docs/ai-models-and-cost.md](docs/ai-models-and-cost.md#context-window-and-history-packing) /
  [docs/ai-models-and-cost.zh.md](docs/ai-models-and-cost.zh.md#上下文窗口与历史装箱).

### Changed

- **A command that needs approval now stops the turn instead of being reported back to the model.**
  `execute_command` / `run_on_hosts` used to answer `NEEDS_CONFIRM`, hand the decision to the model and let it
  carry on with the rest of the turn while the card sat in the panel; the front end then sent one more message
  after the click to resume. That made a single instruction — `mkdir -p … && cat > … << 'EOF'` — a race: the
  approval belonged to one turn and the command ran in another, and anything the model queued in between was
  already running. The tool now registers the approval, emits `confirm_required`, and **awaits** the click in
  place (`waitForApproval`); approving resolves the waiter with the token and the same call continues into the
  terminal and returns its output, denying resolves it with `null` and the tool returns `NOT_EXECUTED` with the
  reason. The event carries `blocking: true`, so the panel updates the card and sends nothing further —
  previously that extra resume message ran an already-approved command a second time. A stopped turn
  (`stopAgent`) and an expired approval resolve the waiters as well, so the turn closes instead of hanging for
  five minutes. **Boundary:** a caller with no interactive front end (scripts, anything without a
  `confirmSink`) still gets the old `NEEDS_CONFIRM` text and registers no waiter, because waiting there would
  stall for the full TTL; several waiters are woken by one click, since the model may send the same command
  twice in a turn; a `deny` that arrives for an approval already resolved is refused rather than retroactively
  cancelling a command that is running.
- **Commands in one chat now run in order.** `agent-core` dispatches the tool calls of one assistant turn in
  parallel (`executeToolGroupParallel`, and `startEarlyExecution` starts a call as soon as its arguments
  parse), and the model habitually splits one job into several commands — `mkdir -p` then a heredoc, a
  `systemctl daemon-reload` then a restart. A per-`ownerId:chatId` lock (`withChatLock`) now queues command
  execution, approval wait included, so the second command does not start until the first has returned;
  `execute_command` and `run_on_hosts` share the same lock, so a batch cannot interleave either. A failed
  command releases the next one instead of leaving the chat blocked. **Boundary:** read-only tools
  (`read_terminal`, `query_metrics`, `search_audit`, …) are not queued; the lock lives in one process, so two
  instances serving the same account against the same database do not serialize against each other; and a
  command that is waiting on an approval holds the queue for up to the five-minute TTL, which is the point —
  the alternative is a later command overtaking it.

### Fixed

- **`0014` was the only `ALTER` migration without the re-entrancy probe.** It opened with a bare
  `ALTER TABLE ai_config ADD COLUMN`, while every other `ALTER` since 0002 sits behind an `information_schema`
  existence check plus `PREPARE`. The migrator records a version only after the whole file succeeds, so an
  `ALTER` that landed while the `schema_version` insert did not would be re-run on the next start and die on
  `ER_DUP_FIELDNAME`, blocking startup. It now follows the same pattern; the bare statement moved to
  `sqliteSql`, where DDL runs inside a transaction and needs no probe.

- **Changing a model configuration left the old engine serving the old settings.** `resetProviderAndEngine`
  deleted `engines` entries by `ownerId:profileId`, but the cache key is `ownerId:profileId:terminalSessionId`,
  so the delete never matched and an engine kept its stale provider, key and model until the process
  restarted. It now clears by prefix (`startsWith`), together with the new budget fingerprint map. The same
  fingerprint is what makes a window change take effect: the engine is rebuilt when the derived budget differs
  from the one it was constructed with.
- **`packHistory` could return a single turn larger than the budget.** The over-sized-turn fallback sat inside
  `if (!kept.length)` after a loop that always keeps at least the newest turn, so it could never run: one huge
  tool result went out at `maxToolOutput` characters regardless of the budget. The check now runs before the
  loop — a turn that alone exceeds the budget is kept and its tool results squeezed to a quarter of it.
- **The approval card stayed on "Confirming…" forever.** `approveStep` moved the card to `approving` and
  waited for `confirm_approved`, and that handler treated `approving` as a duplicate delivery and returned
  early — the one state that was actually waiting for the event was the state that ignored it, so the token
  arrived and nothing ever resumed. The guard now skips only `approved` / `denied`. Dismissing a card sends
  `decision: 'deny'` instead of only greying it out locally, so the server stops waiting and the model is told
  the command did not run; a `confirm_denied` that arrives later still attaches its reason to a card dismissed
  earlier. The confirm copy now says the agent is waiting on the decision, and *Confirmed, running it now*
  replaces *Confirmed, re-running*. Asserted in `scripts/verify-p2-approval.mjs` (76 assertions, up from 68):
  the blocking call has not returned while the card is pending, approving continues the same call, a denied
  command returns `NOT_EXECUTED`, and with one command waiting on approval a second one in the same chat has
  not written to the terminal yet.
- **A local terminal can no longer be opened without the server-shell password, and the gate is one
  implementation instead of two copies.** A connection submitted as `{type:'local', shell:'/bin/bash'}` used to
  hand any account a shell on the host running AetherOps with no password at all — the gate only guarded
  `__local__`. `toRow` no longer accepts a client-supplied `type` (rows are always `ssh`), the service layer
  refuses `local` on both add and update with a readable error, and the session layer sends `__local__` *and*
  the `type='local'` rows left behind by earlier versions through `requireServerShellPassword()` before any
  process is created. `connection.shell` resolves against an allowlist (the usual shells by short name and
  under `/usr/bin/*`, plus `powershell.exe` / `pwsh.exe` / `cmd.exe` and their short names), so
  `/usr/bin/python3` is refused rather than spawned. The second route to the same hole — log monitoring's local
  `tail`, which never checked the password — now calls the shared `assertServerShellPassword()` in
  `server/service/server-shell.service.ts`, and the panel branches on the returned `code` (`not_set` → tell
  the user to ask an administrator, `required` → ask again, up to three times). An upload that hits
  `Permission denied` no longer retries with `sudo mv`: it falls back to a same-user `mv` only, the temporary
  name is 128 bits of `crypto.randomBytes` instead of `/tmp/.aetherops_upload_${Date.now()}`, and a failed
  move removes the temporary file and says what to check. **Boundary:** a legacy `local` row whose `shell` is
  an absolute path outside the allowlist (say `…\WindowsPowerShell\v1.0\powershell.exe`) now fails with
  "shell not allowed" until the field is cleared or shortened; the gate is defence in depth, not a permission
  boundary — anyone who can open a local terminal can already `cat` and `rm` whatever they like.
- **File operations go through path gates, and the sensitive-path matcher no longer guesses from substrings.**
  The seven local-session file branches called `fs` with no check at all — arbitrary read, write and recursive
  delete — and the SSH / SFTP branches were just as open. Reads now refuse the application data directory
  (`connections.key`, `ai-config.key`, `config.json`, `aetherops.db`) and credential paths; writes, `mkdir` and
  `rename` additionally refuse the filesystem root and the system trees (`/bin` `/boot` `/dev` `/etc` `/lib*`
  `/proc` `/run` `/sbin` `/sys` `/usr`, and `Windows` / `Program Files*` / `ProgramData` / `Recovery` on
  Windows); removal adds top-level directories, the home directory itself and `/var` / `C:\Users`. Both the
  literal path and its `realpath` are checked, and the checked path is what the `fs` call then uses, so a
  junction or symlink cannot be used to slip past. Remote paths get the same three tiers with their own rules
  (must start with `/`, `..` segments refused outright rather than silently normalised, no shell-metacharacter
  filtering because SFTP never reaches a shell). `isSensitiveReadPath` switched from `includes` to path-segment
  matching: `/dev/null` is refused while `/home/dev/notes.txt` is not, `id_rsa.bak` is refused while
  `my.keyboard.log` is not, and `.aws` / `.kube` are refused as whole subtrees. **Boundary:** remote *writes*
  deliberately do not refuse credential paths — appending to `~/.ssh/authorized_keys` and rotating `server.key`
  are ordinary operations that a terminal user can already perform; the upload path is untouched because it
  composes a relative path against the remote shell's cwd.
- **A child shell no longer inherits the application's secrets.** `buildShellEnv` passed the whole
  `process.env` down, so `env` in a terminal printed `AETHEROPS_DB_PASSWORD`, `AETHEROPS_REDIS_PASSWORD`,
  `AETHEROPS_ALERTS_WEBHOOK_SECRET` and `AETHEROPS_LAUNCH_TOKEN`. Variables are now dropped when their name
  starts with `AETHEROPS_`, when it is exactly `MYSQL_PWD` / `PGPWD`, or when it contains `PASSWORD` `PASSWD`
  `SECRET` `TOKEN` `BEARER` `CREDENTIAL` `APIKEY` `API_KEY` `PRIVATE_KEY` `ACCESS_KEY` `ENCRYPTION_KEY`; only
  the *names* of what was dropped are logged. **Boundary:** a blacklist rather than the allowlist the review
  preferred — a Windows shell needs `SystemRoot`, `PATHEXT`, `PSModulePath`, `ProgramFiles`, `APPDATA` and
  more, where one omission breaks every command, while one omission here is a security gap.
- **Terminal traffic is no longer written to disk, and a chunked upload belongs to the account that started
  it.** `server.js` logged every raw WebSocket frame, so `mysql -p` / `sudo` passwords and key material
  typed into a terminal sat in `server.log` in the clear; the raw-frame log is gone and only `type` +
  `sessionId` remain. `pendingUploads` was a global map keyed by a client-chosen `uploadId` with no ownership
  check, no TTL and no cap — one account could finish another account's upload and write to its host, and
  abandoned uploads leaked. Entries now carry `ownerId`, `takeOwnUpload()` treats somebody else's id as
  non-existent, entries expire after five minutes, an account may hold three at a time, a disconnect releases
  what that socket had open, and `end` re-checks the target session's owner before writing.
  **Boundary:** expiry is swept on entry to `start` / `chunk` / `end` rather than by a timer, which is enough
  under normal traffic; already-written history in `logs/` and `~/.aetherops/server.log` is not cleaned up.
- **A damaged encryption key now stops the process instead of destroying every stored credential.** The
  key-loading fallback chain `unlink`ed and recreated the key file when it could not read it — invalidating
  every `enc:v1:` value in the database — and finally fell back to `sha256(hostname:homedir:aetherops)`, a
  key anyone can compute. `server/utils/secret-key.ts` (new) is shared by `connections.key` and
  `ai-config.key`: a readable primary key is used and a `<name>.backup` written if missing; an unreadable
  primary recovers from that backup; two missing files means first start, so a key is generated with its
  backup; and a file that exists but cannot be read throws with instructions instead of being replaced. The
  only self-healing left is one `chmod 0600` retry. Start-up decrypts one stored credential as a check and
  logs an error if it fails. **Boundary:** an empty or wrongly-permissioned key file used to be silently
  regenerated, and now refuses to start — a deliberate fail-fast; the check covers the connections table
  only, since an AI key that fails to decrypt already warns.
- **The AI command gate judges every segment, so a newline can no longer hide `rm -rf /`.** Every risk rule
  was anchored `(?:^|[;&|(]\s*)` on a pattern without the `m` flag, and normalisation folded `\s+` into a
  single space — so a command on a second line was classified `safe` (`echo ok\nrm -rf /` measured SAFE).
  `assessDangerousCommand` now splits the command into segments (quoted text separately, then on `\n` `;`
  `&&` `||` `|` `&` `$(` and backticks), normalises and matches each one from `^`, and adds indirect-execution
  rules (`sh -c`, `eval`, `source`, `python -c`, `node -e`, `base64 -d`, script writes) at the `confirm` tier;
  anything over 100 000 characters is `blocked` outright. The system prompt no longer contains the
  "scripting strategy" section that produced these samples in the first place. The Windows path helper quotes
  each `Remove-Item` target as a PowerShell literal, so a path with a space is one argument, and the recycle-bin
  name gets random bytes appended so two deletes in the same millisecond cannot collide.
  **Boundary:** `echo "rm -rf /"` is now refused because quoted text is a segment of its own — the gate would
  rather stop a harmless `echo` than miss `rm -rf /` inside `bash -c`; it is still a gate and not a sandbox,
  since it only reads command text.
- **A forged "Run" button in an AI answer can no longer execute in the user's terminal.** `renderMarkdown`
  escaped code blocks but not the body, while `sanitizeHtml` allowed `BUTTON` and `data-action` — so a
  `<button class="code-action-btn" data-action="run">` in an answer passed straight through and
  `handleMessagesClick` emitted `terminal-command` with `execute: true`. The reachable injection sources are
  everything the assistant reads: terminal output, logs, audit search results, remote files. The body is now
  escaped as a whole before the markdown transforms, `BUTTON` and `data-action` left the allowlist, `target`
  / `rel` are `A`-only, the renderer's own button is appended *after* sanitising, and clicking Run shows the
  full command for confirmation first. Code-block placeholders moved from `\x00` to a random token, because
  `DOMParser` rewrites NUL to U+FFFD.
- **Credentials are no longer sent to the browser in the clear.** Listing connections returned `password`,
  `privateKey` and `passphrase` verbatim, and `listProfiles` returned every AI `apiKey` — one XSS, one
  tampered log or one browser extension was enough to take all of them. Connections now ship a `********`
  placeholder and the editor treats an empty field as "unchanged"; a placeholder written back is never stored
  as the real value. AI profiles ship `sk-****mnop` (three leading and four trailing characters, or plain
  `****` for keys of eight characters or less, since head-and-tail on a short key is the key) plus a
  `hasApiKey` boolean, from all three exits that used to leak — `listProfiles`, `saveProfile` and
  `reanalyzeCosts`. A masked or empty value coming back means "unchanged", so renaming a model cannot overwrite
  the key with `****abcd`. The one plaintext exit is `/api/ai/revealProfileKey`, behind the `aiConfig`
  permission and writing an audit event: "let me check this is the key I think it is" is a real need, and who
  looked at which key matters more than the key. **Boundary:** the legacy `getConfig` / `getFullConfig` still
  return plaintext, because an older desktop or VSCode build would happily use `****` as a key; clearing the
  input is not clearing the key — delete the profile for that.
- **Connection handling stops trusting what the client sends.** `getSSHConfig` spread the user-submitted
  `options` over the computed config, so `host`, `port`, `agent`, `privateKey` and `debug` could be overridden
  wholesale; `options` is now filtered to a whitelist of numeric tuning keys, each clamped, and anything else
  is dropped with only its key name logged. `testConnection` takes the caller's `ownerId`, refuses masked
  credentials instead of dialling with `********`, refuses cloud metadata and reserved addresses
  (`blockedDialTarget`, also applied inside `getSSHConfig`), and writes an `audit_events` row with
  `tool='connection-test'`. Private-key conversion uses `fs.mkdtemp` with mode `0700` instead of a fixed
  `/tmp` path, and no longer strips a passphrase with `ssh-keygen -p -N ""` — a protected key is now reported
  as needing one rather than silently unprotected. `/api/audit/export` caps a single page at 10 000 rows and
  the route limits the date range; exceeding either is an error rather than a quiet truncation, because a
  silently truncated export is worse than no export. **Boundary:** a passphrase-protected key that used to
  work now asks for its passphrase — the user believed it was protected and it was not.
- **Deleting an account now removes all of its data, in one transaction, and a script keeps the table list
  honest.** `purgeOwnerData()` deletes from a hand-written list of tables (the repository deliberately has no
  foreign keys), and `ai_chats` / `ai_usage` / `ai_budget` were missing from it, so deleting an account left
  dangling `owner_id`s. The list is complete, and `scripts/verify-owner-tables.mjs` (new) reconciles it against
  `information_schema` so the next table that gets an `owner_id` and is not registered fails a check instead
  of being remembered. The purge itself runs inside a transaction — synchronous on lite, which has one
  connection and must not `await` mid-transaction, and `transaction(async (conn) => …)` on MySQL, using the
  passed connection because the `query()` helpers would take a second one and make the transaction a fiction
  — and `deleteUserAndData` wraps the purge and the `users` row together, so a failure cannot leave an
  account with no data or data with no account. `purgeOwnerData`'s signature is unchanged, since three
  verification scripts call it directly. **Boundary:** `auth_sessions` is not part of it — it is `user_id`
  scoped and may live in Redis, so the caller clears it with `kickUser()` first; only account deletion is
  transactional, other multi-table writes are not.
- **Content-Security-Policy and the usual security headers are now sent by all three hosts.**
  `server/utils/csp.ts` (new) computes the `script-src` hashes from the `index.html` actually being served and
  caches them by mtime, so the two build-time inline scripts stay allowed without `'unsafe-inline'` and a
  rebuilt bundle cannot silently invalidate a hard-coded hash. `server.js` sends them globally, the Vite dev
  middleware sends a looser `script-src` (HMR injects inline scripts and eval source maps), and Electron's
  `app://` handler wraps its HTML responses; `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`
  and `Referrer-Policy: strict-origin-when-cross-origin` ride along. `AETHEROPS_CSP=off` disables the whole
  thing without a code change. **Boundary:** `style-src` keeps `'unsafe-inline'` — Vue's `:style` bindings,
  xterm's DOM rendering and the bootstrap modal write style attributes directly, and removing it blanks the
  page; `base-uri` is `'self'` rather than `'none'` because `index.html` carries the deployment prefix in
  `<base href>`. Session tokens still live in `localStorage`; moving them to an `HttpOnly` cookie needs the
  Electron and VSCode hosts to be able to send one first.
- **Login, uploads and AI calls are rate limited.** Nothing limited anything: a password could be brute
  forced offline (scrypt is tens of milliseconds, enough for a dictionary), and uploads and AI calls could be
  scripted into a denial of service or a bill. `server/utils/rate-limit.ts` (new) locks a password after five
  failures per IP or ten per account for fifteen minutes and puts uploads (30/min), AI (60/min) and
  self-registration (10/hour) behind token buckets, wired into all three hosts. The check runs *before* scrypt,
  so a locked attempt costs no hashing and leaks no timing; only `invalid_grant` is counted, because
  `cipher_required` and `invalid_request` are client bugs rather than credential guesses; and failures during
  a lockout do not extend it, or sustained brute-forcing would keep the victim out forever.
  **Boundary:** the thresholds are fixed on purpose — a security parameter that can be configured can be set
  to zero — with `AETHEROPS_RATE_LIMIT=off` as the single switch; counters live in an in-process LRU rather
  than Redis, so two instances keep separate tallies and a restart releases a lockout; the Electron host has
  no HTTP entry, so every desktop user on a machine shares one `'ipc'` bucket.
- **The HTTP and WebSocket fronts are tighter: origin checks, body limits, dotfiles, and a shutdown that
  tells clients.** `isAllowedOrigin` used to pass any request without an `Origin` header and any `localhost`
  origin, so any page on the victim's machine could call the API cross-site. Reads still pass without an
  origin (a same-origin `GET` does not send one) but every non-`GET`/`HEAD`/`OPTIONS` request and every
  WebSocket upgrade must carry one, and loopback origins are only accepted when the host is loopback too —
  `NODE_ENV` is not a usable signal here, because `server.js` never sets it under `pm2`. The IPv6 parsing bug
  that made `[::1]:9801` and `::1` unrecognisable is fixed, since it is now the only loopback test.
  `AETHEROPS_REQUIRE_ORIGIN=off` restores the old behaviour. JSON bodies are capped at 4 MB in both hosts
  (`AETHEROPS_JSON_BODY_LIMIT` to change it; over the limit the socket is destroyed rather than the body
  read to the end, and `server.js` has a 413 handler so the front end does not get express' HTML error page).
  Static serving and the SPA fallback both use `dotfiles: 'deny'`, so a `.env` that ends up in `dist/` is not
  handed to anonymous visitors. An unhandled rejection is logged and the process keeps running; ten within a
  minute triggers a graceful shutdown that closes WebSocket clients with `1012 Server restarting`, drains the
  pool and Redis, and exits — with a five-second timer in case the drain itself hangs.
  `AETHEROPS_STRICT_REJECTION=1` restores exit-on-rejection. `uncaughtException` still exits immediately: after
  a synchronous error the process state is not trustworthy and a graceful shutdown could write half-finished
  data. Electron's IPC closes the matching gaps — `file:upload` and `file:download` apply the shared name
  normalisation and byte limit, and `clipboard:read` authenticates instead of answering anyone.
- **Token revocation is atomic, and the storage layer stops leaking connections and stale credentials.**
  `remove()` was DEL token → GET index → compare → DEL index, and a re-login between those steps made the
  in-flight request delete the *new* token's index — "logged out the moment I logged in"; `kick()` had the
  same shape. Both are single Lua scripts now, keeping the "only clear the index if it still points at this
  token" guard inside the script; the sqlite branch was already one `DELETE`. `getRedis()` judged reuse by
  `isReady`, so during a reconnect every request built a new client and abandoned the old one; it now reuses
  by `isOpen` (commands queue on a reconnecting client and run when it is back), tracks a generation so stale
  callbacks are dropped, and quits the previous client before overwriting the reference. The pool signature
  includes a hash of the password, so changing it no longer leaves the pool dialling with the old one until a
  restart — the hash, not the password, because the signature sits on `globalThis`. `limit` / `offset` are
  `Math.trunc`ed in five repositories, where a decimal or `1e3` used to make the driver throw a 500, and
  host metrics gained a 10 000-row ceiling because it passes `limit` through.
- **A session token is re-checked against the account row on every request, so deleting, disabling or
  re-permissioning an account takes effect immediately.** The payload in the token store is a snapshot taken
  at login, and nothing re-read it: a deleted account's token kept working until the token expired (two hours
  by default), and a permission withdrawn by an administrator kept applying to live sessions. `authenticate`
  now reads the `users` row by primary key, refuses a missing account and a `disabled` one — removing the
  token and its index on the way out, through the same atomic script, so a later request does not repeat the
  query — and overwrites `username`, `displayName`, `role`, `status` and `permissions` in the payload with
  what the database says before renewing. `pending` is deliberately allowed through: the login flow admits a
  pending account so it can render the "waiting for authorisation" screen, its permission bits are all off and
  business endpoints still answer 403. **Boundary:** every request costs one extra primary-key query, and a
  database error is treated as "not authenticated" — passing the request when the account state cannot be
  read would turn the hardening into "no check at all when the database is down".
- **An unreachable auth backend now answers "unavailable" instead of "your token is invalid".** The
  re-check above made every request depend on one `users` query, and a thrown error was reported as
  `401` — which the front end reads as "log in again" (`src/utils/request.ts` and `src/service/base.ts`
  clear the local token on `401` and nothing else), so a single database hiccup logged out every user
  while their tokens still had more than an hour left. All three hosts now separate the two outcomes:
  `authenticate` returning `null` is still an invalid token — `401` with `error: 'unauthorized'`, and a
  WebSocket close of `1008` — while a thrown error answers `503` with `Retry-After: 5` and `error:
  'auth_unavailable'`, and closes a WebSocket with `1011`. Electron's `resolveAuth()` returns
  `{ user, unavailable }` so `api:request`, `assertSessionAccess` and `terminal:message` can tell them
  apart, and on failure it neither caches nor evicts: an unreadable account row does not mean the token
  died, so the next message retries instead of inheriting a wrong verdict. **Boundary:** both codes are
  still fail-closed and nothing is let through — `503` only stops the front end from deleting a token
  that is perfectly good, and the same token works again as soon as the database recovers; the Vite dev
  middleware has no close code available at the upgrade stage, so it writes `HTTP/1.1 503 Service
  Unavailable`; the terminal socket still ignores the close code, so a `1011` costs the same five
  reconnect attempts as a `1008` and the terminal gives up anyway — the server side now says the right
  thing, but making the terminal act on it is a separate change. Asserted by an end-to-end probe against
  an isolated instance on the same database and build (33 assertions): with `findUserById` patched to
  throw, a valid token gets `503` / `1011` while a missing or bogus one still gets `401` / `1008`, the
  token stays in Redis with a positive TTL and its index intact, login keeps working because it reads by
  username, and the original token succeeds again once the query recovers.
- **The terminal no longer gives up when the auth backend hiccups.** A WebSocket closed with `1011` means
  the server could not read the account row — the token is fine and nobody is logged out — but
  `terminal-tab.vue` treated every close code alike: five attempts with exponential backoff (about 26
  seconds) and then the terminal stayed dead until someone reopened it, so a thirty-second database
  hiccup looked exactly like a permanent outage. `src/utils/reconnect-policy.ts` now owns the budget and
  splits it in two: `1011` gets its own counter, twelve attempts and a 30-second cap per delay (about 3.6
  minutes in total, long enough to ride out a restart), while every other close code keeps the
  five-attempt behaviour unchanged. The two budgets never spend each other, so a database hiccup cannot
  use up the retries a genuinely dead SSH session needs. Both counters reset when the session reports
  `connected` and when the user picks *Reconnect* from the right-click menu, and the terminal says which
  case it is in — a new `tab.reconnectingAuth` line while retrying and `tab.authUnavailableGiveUp` once it
  stops, instead of "max reconnect attempts reached" for a token that was never invalid. **Boundary:**
  `1008` (invalid token, no terminal permission) and `1012` (graceful shutdown) deliberately stay on the
  short budget, because an invalid token does not become valid by waiting; the Electron host has no
  WebSocket close code at all — its IPC adapter reports `1000` — so this only changes the browser path,
  and the desktop client still learns about an unavailable auth backend through an `error` message that
  does not reconnect; the budget is plain arithmetic in one module so it can be tested without a browser,
  but the wiring in the component is only checked statically, since this environment has no browser
  automation. Asserted by a Node probe (68 assertions, not part of the repository): both delay sequences
  and limits, that neither budget spends the other, the resets on connect and on a manual reconnect, that
  a `NaN` counter can never reach `setTimeout`, and that the component passes the close code through.

## [0.1.5] — 2026-11-26

### Added

- **A lite storage backend: one SQLite file instead of MySQL + Redis.** `storage.mode` now picks the
  backend per deployment — `enterprise` keeps the existing MySQL + Redis pair, `lite` puts business
  data *and* login tokens in a single `aetherops.db`, and the default `auto` resolves to `lite` when
  neither `database.host` nor `redis.host` / `redis.url` is set, so a personal install configures
  nothing at all. The dispatch sits in `server/db/pool.ts`: all 20 repositories keep calling
  `query` / `execute` / `queryOne` and were not touched. The SQL differences are translated in
  `server/db/dialect.ts` — `ON DUPLICATE KEY UPDATE` → `ON CONFLICT … DO UPDATE`, `VALUES(col)` →
  `excluded.col`, `GREATEST` → `MAX`, `INSERT IGNORE` → `INSERT OR IGNORE`, `CAST(… AS UNSIGNED)` →
  `… AS INTEGER`, `DATE_FORMAT` registered as a function — with time columns stored as fixed-width UTC
  text and mapped back to `Date` on read, so the same rows mean the same thing on both sides. Login
  tokens move behind a `TokenStore` (`server/db/token-store.ts`): Redis Lua in enterprise, an
  `auth_sessions` table with a `user_id` unique index in lite, both reproducing single-session takeover
  and sliding renewal. Migrations `0001`–`0012` are not replayed on SQLite: a fresh file executes one
  merged baseline (`server/db/sqlite-schema.ts`) and records `0000-baseline` (checksum kept, so drift
  is still caught) plus the twelve versions as applied; `0013` onwards is one shared chain, and the
  concurrency guard switches from `GET_LOCK` to `BEGIN IMMEDIATE`. **Boundary:** it uses the built-in
  `node:sqlite`, so there is no native module and no rebuild step — that module is unflagged from Node
  22.13, which the project's 22.17 floor already covers, and the image and CI moved to 24 because it
  is the current LTS, not because lite requires it; there is **no** MySQL → SQLite migration tool, so
  the backend is chosen at deployment time and cannot be switched on an instance that already holds
  data; lite is one process against one connection on one file — the personal / single-host case, not
  a stand-in for a shared instance; the audit log's keyword search uses ngram `MATCH … AGAINST` on
  MySQL and falls back to `LIKE` on SQLite, so a query still filters but by substring instead of
  segmented terms; a backup has to take `aetherops.db`, `-wal` and `-shm` together, because a
  checkpoint may not have run. Asserted in `scripts/verify-storage-lite.mjs` (68 assertions).
  Documented under *Storage backends* in
  [docs/configuration.md](docs/configuration.md#storage-backends-lite-sqlite-vs-enterprise) /
  [docs/configuration.zh.md](docs/configuration.zh.md#存储后端lite-sqlite-与企业级).
- **A read-only watch token, so an always-on screen no longer has to hold a login session.**
  Migration `0012` adds `auth_watch_tokens` — one row per issued token, scoped by `owner_id`, storing
  the SHA-256 of the token rather than the token itself, with an absolute `expires_at`, a `revoked_at`
  and a `last_used_at`. `/api/auth/createWatchToken` returns the plaintext exactly once,
  `listWatchTokens` reports label / state / created / expires / last used, `revokeWatchToken` kills one
  row. A token carries the `aow_` prefix, arrives as `kind: 'watch'` on the auth context, holds only
  the `monitor` bit, and `/api/watch/overview` answers in one round trip with the alert counts and
  latest rows, the open incidents, per-host metric summaries and a whitelisted connection list. The
  *Account → Watch tokens* page issues with an optional label and offers copy / *Open wallboard*;
  `/watch` is a public route rendering a dark wallboard — five counters, one card per connection
  (CPU / memory / disk, marked stale after 10 minutes without a sample), the alert table and the
  incident table — that refreshes every 30 s, every 120 s while the tab is hidden, and stops instead
  of retrying once the token is refused. **Boundary:** the prefix gate lives in `handleRoutes`
  (`kind === 'watch'` admits only `/api/watch/*`) and not in the permission table, because the token's
  permission bit *is* `monitor` and `/api/monitor/*` / `/api/alerts/*` ask for the same one; account
  routes refuse a watch token outright, so it cannot change a password, issue another token or manage
  accounts; no terminal, no file transfer, no batch — the WebSocket handshake never accepts the
  prefix, and the three hosts (`server.js`, the Vite dev middleware, Electron IPC) pass `allowWatch`
  only for paths under `/api/watch/`; the token **never renews** — `expires_at` is fixed at issue time,
  so an expired token means issuing a new one and there is no "valid forever" option; it is not a
  session and never occupies the single-session slot, so the wallboard and an operator's browser can
  be logged in as the same account at the same time; every authenticated request reads the row — that
  is what makes revocation immediate — at the cost of one indexed `SELECT` per poll; a `disabled`
  account or a withdrawn `monitor` bit kills the token without touching the row; `last_used_at` is
  written at most once per 5 minutes; deleting an account clears its token rows with the rest of its
  data, and issuing prunes rows that expired more than 7 days ago; `auth.watchTokenTtlSeconds = 0`
  disables issuing. Asserted in `scripts/verify-auth.mjs` — issue, read `/api/watch/overview`, any
  non-watch API 401, the operator's own session still alive, revoke, 401. The deployment
  answer for "a screen that outlives a session" — give the screen its own account — is in
  [docs/deployment.md](docs/deployment.md#the-on-call-wallboard) /
  [docs/deployment.zh.md](docs/deployment.zh.md#值班大屏); the token model and the two gates are in
  [docs/accounts-and-permissions.md](docs/accounts-and-permissions.md#read-only-watch-tokens) /
  [docs/accounts-and-permissions.zh.md](docs/accounts-and-permissions.zh.md#只读监控令牌).
- **Alerts can be handed to a person: claim, assignment, an on-call roster, and rule-based
  incidents.** Migration `0011` adds `alerts.assignee_id` / `alerts.incident_id` (with the two
  indexes the list actually filters on), a new `incidents` table and `alert_oncall`. *Claim* is one
  click that acknowledges the row **and** puts your name on it; *Assign* moves only the assignee —
  the first acknowledger is kept (`acked_by` is not overwritten by a later claim), because "who saw
  it first" and "who owns it now" are two different facts. Assignment only accepts active accounts,
  and the list renders the account id as a display name. The on-call roster is account +
  minute-of-day window (`start > end` means the window crosses midnight, and it is half-open, so a
  shift ending at 08:00 hands over to the one starting at 08:00); it decides **only** who is
  @-mentioned in the webhook payload (`onCall: { userId, username, displayName, mention:
  '@username' }`) — no new notification channel, no mail, no IM: that stays the receiver's job.
  Incidents are rule-based: three unresolved alerts on the same connection within a rolling 30
  minutes become one incident, later hits on that host join it, a manual *Merge* action attaches a
  row by hand, and an incident closes itself when its last alert is resolved. **Boundary:** no
  root-cause inference — the grouping says "these looked like one event", nothing more; the
  threshold counts rows whose `last_seen` falls inside the window, so an alert older than 30
  minutes neither counts toward the third hit nor gets attached by it; two connections never merge,
  because "same host" is the only evidence available; assignment is a label and not a permission —
  an assignee still needs the `monitor` bit to open the panel, and an empty string clears it;
  claiming or assigning sends no webhook, since delivery still fires only on *created* /
  *escalated*; incidents have no delete path — they are pruned together with their alerts after the
  30-day retention, and an `open` one is never pruned. Asserted in `scripts/verify-p6-collab.mjs`.
  Documented under `alerts` in [docs/configuration.md](docs/configuration.md#alerts) /
  [docs/configuration.zh.md](docs/configuration.zh.md#alerts).
- **`recall_fix`: how this exact error was fixed last time.** A failure that looks familiar can now
  be answered from data instead of a fresh guess: give the error line (or its 16-character
  fingerprint) and the tool returns up to three `execute_command` rows on that host which succeeded
  *after the error first appeared* and whose own output no longer carries the error, newest first,
  each with host and timestamp. Two details are the whole point. The time floor is
  `error_fingerprints.first_seen`, not `last_seen`: keyed on the latest sighting, the command that
  fixed the *first* occurrence falls outside the window and the tool would answer "nothing found"
  precisely when it has the answer. And a zero exit code is not a fix: a `service nginx restart`
  that returns 0 while its output still ends with the same `[emerg]` is filtered out, so the model
  is not handed the command that already failed. **Boundary:** it only reads stored history and
  never dials a host; it only knows commands executed through this app, so a fix typed by hand into
  a terminal is invisible and the answer says so when the candidate list is empty; the host defaults
  to the terminal this chat is attached to and has to be passed explicitly when there is none; a
  failure that was never recorded as a fingerprint returns `FINGERPRINT_NOT_FOUND` rather than an
  empty answer; `run_on_hosts` results are not candidates (one row covers N hosts, so it cannot be
  attributed to one machine). Asserted in `scripts/verify-p6-collab.mjs` — the "fixed once, broke
  again" fixture, with a second command that exited 0 without fixing anything, returns exactly the
  one real fix.
- **Per-account skills can be written from the UI.** Until now the `skills` table had a schema and a
  service layer but no write path, so a new skill meant editing `data/skills/*.md` — which also made
  it shared by everyone and impossible to remove from the app. `/api/ai/saveSkill` and
  `/api/ai/deleteSkill` (gated by `skills` + `ai`) now create, update and delete a skill owned by
  one account, and the skills panel carries the editor: id, name, one-line purpose, tags and the
  Markdown body. An id must match `^[a-z0-9][a-z0-9._-]{0,63}$`, a built-in id cannot be
  overwritten, the body must be non-empty and at most 20,000 characters, and tags are trimmed,
  de-duplicated and capped at eight. Deleting an id that does not exist — or that belongs to a
  built-in — answers 404 instead of 200-with-nothing. **Boundary:** user skills only — the built-in
  playbooks in `data/skills/` stay files on disk and read-only in this editor; a saved skill reaches
  the model on the *next* turn, because the catalog is built per run, not mid-stream; `load_skill`
  and the catalog both read the caller's own rows, so one account's skill is invisible to another.
- **Queued messages in the AI chat, so a follow-up no longer has to wait for the turn to end.** The
  input box used to be disabled while a turn ran. It now stays editable: Enter — or the send button,
  which turns into a queue button — appends the message to a queue drawn above the input. Each row
  carries the message, its skill badge, an edit action and a delete action. The head of the queue
  is sent as soon as the turn ends (`done`, `error` or a stop): that is what makes a series of
  instructions possible without babysitting the panel. Editing pulls a row out of the queue and puts
  its text in the input box; sending or cancelling returns it *at its original position*, so editing
  does not silently reorder the queue. Queued items enter the transcript only when they are actually
  sent, so a question never lands in front of the answer it was queued behind. A stopped answer
  carries a *Stopped (answer incomplete)* badge, and the client finalises the turn after 8 s if
  the provider never closes the stream. **Boundary:** the queue belongs to one chat and is cleared
  when another chat is opened or a new one is started; it lives in the tab's memory rather than the
  database, so reloading the page drops it; if creating the chat row fails, the queue stays parked
  and resumes on the next send instead of replaying the same failure once per item.
- **Per-minute host metrics retention + a `query_metrics` tool.** A server-side timer samples every
  60 s (first round 15 s after boot), reusing the panel's `SystemStatusService` so both report the same
  numbers, and merges each sample into a new `host_metrics_minute` table — one row per owner /
  connection / minute holding the average, peak and sample count for CPU %, memory %, disk % and load
  1/5/15, plus disk capacity, with a 7-day retention. The agent gets a third built-in tool beside
  `execute_command` / `read_terminal`: `query_metrics` answers questions about the past — average,
  maximum with its timestamp, minimum, trend, and how many minutes sat above 80 % CPU / 90 % memory /
  85 % disk — over a window of 1 minute to 24 hours, which no single `top` snapshot can do. Rows are
  scoped by `owner_id`, and a metric the platform cannot report is stored as `NULL` rather than `0` —
  so is the first CPU sample of a session, which has no previous sample to diff against.
  **Boundary:** the collector walks the list of live sessions and never opens a connection by itself,
  so a host nobody is connected to has no history for that period, and a three-minute session leaves
  three minutes of history; an empty window says so explicitly instead of returning zeros. Sampling
  idle hosts through a connection-driven scheduler is a separate, opt-in switch — see the next entry.
  See [README.md](README.md#host-metrics-history--query_metrics) and
  [README.zh.md](README.zh.md#主机指标留存与-query_metrics).
- **Optional unattended sampling (`metrics.offlineSampling`) with a per-connection `sampling: 'skip'`
  opt-out.** Off by default. When enabled, the collector also samples hosts that have **no** open
  terminal, by building a one-shot SSH channel from the saved connection: one handshake per host per
  minute, 2 in parallel, 45 s of round budget, a rotating cursor so a candidate list longer than one
  round's capacity is not starved, and a per-connection hash that staggers each host's first sample
  across the minute so enabling the switch does not fire every host at once. Failures back off
  exponentially (1→2→4→8→15 min, and 30 min upward when authentication itself fails, which is what
  `fail2ban` notices), with the log line throttled to once per 10 minutes. Hosts that do have a live
  session keep using it, so the switch adds logins only where there would otherwise be no data. Every
  dial is a real SSH login the target's `sshd` auth log will show — hence off by default, hence
  migration `0008` adding `connections.sampling` (`''` = follow the global switch, `skip` = never dial
  this connection unattended; it affects neither opening a terminal nor the status panel). The
  connection's `startupScript` is not replayed, so a jump-host connection is sampled on the machine it
  actually logs into — the bastion, matching the status panel. A stored baseline older than 5 minutes
  is discarded rather than diffed against, so a sample that resumes after a gap is not averaged across
  the whole of it. Documented under `metrics` in
  [docs/configuration.md](docs/configuration.md#metrics) / [docs/configuration.zh.md](docs/configuration.zh.md#metrics),
  with the four questions that come up before enabling it — default-off rationale, jump-host target,
  failure backoff, per-connection `skip` — in [docs/offline-sampling-faq.md](docs/offline-sampling-faq.md) /
  [docs/offline-sampling-faq.zh.md](docs/offline-sampling-faq.zh.md).
- **A per-connection sampling drop-down in the connection editor.** The connection form now carries
  its own collapsible *Offline sampling* card — *Follow the global setting* (the default) or *Skip
  (never dial this host)* — which writes `sampling: 'skip'`, until now reachable only through the
  API or a direct `UPDATE` even though the README and the FAQ described it as a form setting.
  Connections marked `skip` carry a `no sampling` badge in the connection list, so the exceptions
  are visible where the connections are listed instead of having to open each one. The form submits
  the field on every save, empty string included, because that is the only way a user can undo a
  `skip` set elsewhere; an absent field still means "keep the current value", so other clients are
  unaffected. See [docs/offline-sampling-faq.md](docs/offline-sampling-faq.md).
- **`search_audit`: the agent can search its own command history.** `audit_events` has carried
  `connection_id` since the first migration, but only in the `SELECT` list — never in the `WHERE`
  clause — so "what did we run on this host before, and what did we do about it" could not be asked.
  The repository now filters on `connection_id` and on an `occurred_at` range (served by the existing
  `idx_audit_occurred`, so no migration), `/api/audit/getLogs` accepts the same field, and a fourth
  built-in tool exposes the table to the agent: keyword, host, status, tool and a window of 1 hour to
  30 days, capped at 50 rows per call and rendered as two lines per entry so a long tail cannot flood
  the context. The system prompt lists it beside `query_metrics` and adds a working principle to check
  history before guessing. Owner scoping is unchanged — the account comes from the run context, never
  from tool arguments — and an empty result names the coverage gap instead of implying the command
  never ran. **Boundary:** only what this app ran is recorded (agent tool calls and file transfers);
  commands typed by hand into a terminal are not in the table. The tool's own calls land in
  `audit_events` through the same `after_tool` hook as every other tool. See
  [README.md](README.md#command-audit--replay) / [README.zh.md](README.zh.md#命令审计与回放).
- **Three reach tools: `list_connections`, `read_file`, `run_on_hosts`.** The agent could run one
  command in the terminal it was bound to and search stored history; it could not see the rest of the
  account's estate. `list_connections` returns id / name / type / host / user / enabled plus which of
  them currently hold an open terminal session — never a password, key or passphrase, because the
  entity it reads is already decrypted and the output is rebuilt from a field whitelist. `read_file`
  returns the head of a config or log file on such a host over the existing SFTP channel, reading a
  byte range instead of the whole file: the file-transfer path buffers up to 200 MB and a 2 GB log
  would take the process with it, so it stats first and reports `truncated` instead. Credential-shaped
  paths (`/etc/shadow`, `~/.ssh`, cloud/registry configs, `*.pem` / `*.key` / `id_*`) are refused, and
  that policy is deliberately *not* the monitor's `isSensitiveLogPath` — the latter bans all of `/etc`
  because its path is concatenated into `tail -f`, which would make `/etc/nginx/nginx.conf` unreadable
  here. `run_on_hosts` runs one command across up to 10 connections, or across every connection with
  an open session, reusing `BatchService` in chunks of 2 with a 45 s total budget and a per-host
  timeout (the batch panel keeps its own concurrency, untouched), and refuses high-risk commands before
  the fan-out instead of once per host. **Boundary:** none of the three dials a connection — they reach
  only hosts that already have an open terminal session and say so rather than reporting the host as
  unreachable; `scope=all_open` skips connections marked `sampling: 'skip'`; each tool is gated by its
  own permission bit (`connections` / `files` / `batch`) passed down from the WebSocket user, and a
  missing bit denies instead of defaulting to allow; all three are audited through the same
  `after_tool` hook. See [README.md](README.md#ai-agent) / [README.zh.md](README.zh.md#ai-agent).
- **Open-source community files**: [LICENSE](LICENSE) (MIT, with the upstream attribution kept in
  `packages/vscode/LICENSE`), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), this
  changelog, and issue / pull request templates under `.github/`.
- **Bilingual documentation.** Every file in `docs/` now exists twice — `foo.md` (English) and
  `foo.zh.md` (Simplified Chinese) — each with a language switch line at the top, cross-links that stay
  inside their own language copy, and a row in both README tables. The two copies are **peers**: no
  "English wins" disclaimer, and
  [CONTRIBUTING.md](CONTRIBUTING.md#documentation) requires changing both in the same pull request.
- **`pnpm docker:build`** (`scripts/docker-build.mjs`) as a one-command image build. It runs the checks
  that would otherwise only surface halfway through the build — the files the `Dockerfile` copies,
  whether the daemon is reachable, whether `.dockerignore` leaks a local build artifact or a foreign
  `node_modules` into the context, and whether the working tree is dirty — then tags
  `aetherops:<package.json version>` plus `:latest` with OCI `title` / `version` / `revision` /
  `created` labels so an image can be traced back to a commit. `--platform` switches to
  `docker buildx --load`, `--push` publishes each ref, `--dry-run` prints the command without needing
  a daemon, and unrecognized flags are passed through. Documented in
  [docs/deployment.md](docs/deployment.md#one-command) /
  [docs/deployment.zh.md](docs/deployment.zh.md#一条命令).
- **Medium-risk commands are held for a human decision instead of being only allowed or refused.** The
  command gate used to answer yes/no — `rm -rf /var/log/nginx` ran straight away while `rm -rf /` was
  rejected. It now classifies every command as `safe`, `confirm` or `blocked` and reports which rule
  matched. `confirm` is the new middle tier: the tool executes nothing, returns `NEEDS_CONFIRM` to the
  model and pushes a card into the chat carrying the rule code and the exact command, with *Run it* /
  *Do not run*. Clicking *Run it* trades the request for a single-use token (`ai-agent-confirm`) that
  the next turn carries back; the tool compares owner, chat, command text and execution scope before
  writing a byte, then burns the token. `blocked` (`rm -rf /`, `mkfs`, `dd of=/dev/sda`, writes to a
  raw device, `curl | bash`, fork bombs) never offers a card — those still have to be typed in a
  terminal by hand. **Boundary:** requests live in memory with a 5-minute TTL and die with the process,
  so a restart invalidates every outstanding card — intended, not a defect; the token is per command,
  per chat *and* per scope, so approving on one terminal never authorises the same command across
  `run_on_hosts` targets, and a token approved for two hosts is refused once the target list grows;
  cards are display state and are not restored after a page reload (the request still expires on its
  own); `sudo` prefixes are stripped before matching so `sudo rm -rf ...` cannot slip past; the gate reads
  command text and is not a sandbox (`bash -c "$(cat script)"` is outside what it can see); the legacy
  `safe` field keeps its old meaning for the batch panel (`confirm` counts as `safe` there, because a
  human clicking Execute *is* the confirmation), so `batch.service` needed no change. See
  [README.md](README.md#safety-rails) / [README.zh.md](README.zh.md#安全机制).
- **Skills load on demand: a catalog in the system prompt, the full text only when asked for.** A skill
  used to reach the model one way only — a human picked it and the whole Markdown went into that run's
  prompt — so the model could not choose a runbook and every selected skill cost its full length in
  context. Every run now starts with a catalog: one line per skill (`id — name: one-line purpose`),
  built by `SkillService.listSkills()` from what the account can actually see. When a task matches an
  entry the model calls the new `load_skill` tool and receives that skill's body; a manually selected
  skill is still injected in full *and* the catalog is still there, so an explicit pick and a
  self-loaded runbook can be combined in the same turn. A skill written without `description` derives
  its one-line purpose from the first heading of its body — no migration for skills that predate the
  field — and a purpose longer than 200 characters is clipped instead of turning the catalog back into
  prose. **Boundary:** `load_skill` resolves id first, then name, and refuses to guess on a miss — it
  returns `SKILL_NOT_FOUND` with the ids that do exist; one call is capped at 20k characters and the
  truncation is announced in the result, so the model asks for the rest rather than inventing it;
  repeated loads inside one turn are served from a per-turn cache in the run context, which dies with
  the run; the tool only reads the caller's own skills, owner taken from the run context and never from
  arguments; with no skill service wired the catalog is omitted and the tool answers
  `SKILLS_UNAVAILABLE` instead of pretending the library is empty. Prompt growth is now one line per
  skill: going from 3 to 10 skills adds seven lines, not seven documents (asserted in
  `scripts/verify-p3-skills.mjs`). See [README.md](README.md#skills) /
  [README.zh.md](README.zh.md#skills-技能).
- **Failure fingerprints: the same error on the same host is one row, not N audit lines.** `audit_events`
  records every tool call as a separate row and prunes it after 30 days, which answers "what did this
  command return" but never "is this an old problem, how many times has it happened, and when did it
  start". Migration `0009` adds `error_fingerprints`, keyed on owner + connection + fingerprint: the
  first occurrence inserts a row, every later one increments `occurrences` and moves `last_seen` while
  `first_seen` stays put, and `sample_text` / `command` follow the latest occurrence so the row always
  describes the most recent report. The fingerprint is `sha256(normalized representative line)[:16]`,
  produced by a single pure module, `server/utils/fingerprint.ts`, that folds timestamps (ISO, syslog,
  bare time), UUIDs, long hex and `0x` literals, PIDs, line/column numbers and the digits inside paths,
  lowercases the result and hashes the first 200 characters. Only one line is hashed — the first that
  matches a failure signature — so a run of `tail` output cannot split one error across many rows. This
  stage is **write-only**: there is no endpoint, no panel and no tool, and rows are pruned after 30 days
  by `last_seen` at startup and every six hours. **Boundary:** the audit hook's own `status: 'error'`
  was not a usable trigger — the engine's soft-failure detector only matches a few prefixes, so
  `bash: foo: command not found` is recorded as `success` — hence a second `after_tool` hook that
  decides for itself: the engine's `isError` flag *or* a deliberately narrow failure-signature list
  (`: command not found`, `No such file or directory`, `Permission denied`, `[emerg]` / `[error]`,
  `fatal:`, `Traceback`, `npm ERR!`, `docker: Error response from daemon`, `Connection refused`, …).
  Control-flow replies (`NEEDS_CONFIRM`, `BLOCKED`, `PERMISSION_DENIED`, `NO_LIVE_SESSION`,
  `Invalid arguments`) are never recorded, because a policy refusal is not a host failure; a bare
  `ERROR` inside grep output is not either. Only `execute_command` is aggregated — `run_on_hosts`
  returns one blob for N hosts while the hook carries a single session, so recording it would blame the
  wrong machine — and a run whose session is already gone has no connection to attribute to, so the
  write is skipped rather than guessed. Fingerprinting never blocks anything: a database error is
  logged and the command result is untouched (asserted in `scripts/verify-p4-fingerprints.mjs`). The
  same module will back P5's alert de-duplication, so the two phases cannot drift into two different
  keys. Documented under *Storage layout* in
  [docs/configuration.md](docs/configuration.md#storage-layout) /
  [docs/configuration.zh.md](docs/configuration.zh.md#存储布局).
- **Alerts leave the page: an error is now a stateful entity you can acknowledge, resolve and silence.**
  A log-monitor rule hit used to be a line in a 200-entry in-memory buffer that vanished on reload and
  could not reach anyone who was not looking at the panel. Migration `0010` adds `alerts` — one row per
  owner / connection / fingerprint carrying `level`, `message`, `first_seen`, `last_seen`, `occurrences`
  and a state of `open` / `acked` / `resolved` — plus `alert_mutes` for rule-level silence windows. The
  chat panel gains a fourth tab listing them with the occurrence count, the rule that fired, the
  connection and the account that acknowledged it; *Acknowledge* and *Resolve* act on a row and *Mute*
  silences that rule for 30 m / 2 h / 24 h. De-duplication is a database fact rather than a read-then-write:
  `status = 'resolved'` would make a plain unique key reject the next occurrence, so a stored generated
  column `open_key` equals the fingerprint until the row is resolved and `NULL` afterwards, backed by
  `UNIQUE (owner_id, connection_id, open_key)`; a concurrent insert that hits `ER_DUP_ENTRY` falls back
  to the update path instead of failing. A repeat hit only bumps `occurrences` and `last_seen`, never
  undoes an acknowledgement; an escalation (`warning` → `error` → `critical`) reopens the row, clears
  `acked_by` / `acked_at` and pages again, and a hit after *Resolve* starts a fresh row. Pushes go to
  `alerts.webhookUrl` with `X-AetherOps-Event` (`created` / `escalated`), an `X-AetherOps-Timestamp` and
  `X-AetherOps-Signature: sha256=<hmac-sha256(secret, "<timestamp>.<body>")>`, and only for new and
  escalated alerts — debounced per fingerprint for 5 minutes and retried after 30 s / 2 m / 10 m (three
  retries, four attempts), fire-and-forget so an unreachable receiver produces one log line and no
  blocked monitor. **Boundary:** only log-rule matches raise alerts (`source: 'log'`, `rule` being the
  monitor's pattern); command failures stay fingerprints until a later phase, so nothing here fires on
  `execute_command`; an alert belongs to owner + connection, not to a terminal session, and the three
  spellings of the local connection (`''`, `local`, `__local__`) are folded into `__local__` so one
  local error cannot split into three rows; silence suppresses delivery only, matching lines are still
  counted while muted; retention deletes resolved rows older than 30 days and never an `open` / `acked`
  one; pending retries live in the process, so a restart drops them while the rows themselves survive;
  the same `fingerprintLine` export that P4 introduced produces the key, and the endpoint keeps the
  monitor's permission bit. Asserted in `scripts/verify-p5-alerts.mjs` (100 hits on one line → one open
  row, `occurrences = 100`, one webhook). Documented under `alerts` in
  [docs/configuration.md](docs/configuration.md#alerts) /
  [docs/configuration.zh.md](docs/configuration.zh.md#alerts).

### Changed

- **The build stage's base image and Debian mirror are build arguments, so a blocked apt mirror no
  longer strands a build.** `BUILD_IMAGE` (default `node:24-slim`) and `DEBIAN_MIRROR` (default
  `mirrors.aliyun.com`) now exist as `ARG`s, and the toolchain layer installs python3/make/g++ only
  when the base image does not already have them — `--build-arg BUILD_IMAGE=node:24` skips the apt
  step entirely. **Boundary:** this is a build-time escape hatch, not a runtime setting (the server
  reads neither value); with no arguments the build pulls the same base and mirrors as before, so a
  rebuild produces the same image; the skip is decided by probing the base image, so a slim image
  that happens to carry the toolchain also skips the install.

- **The login session lifetime is a configuration value, not a constant.** `auth.tokenTtlSeconds`
  (default `7200`) drives the issued token's TTL and the renewal threshold —
  `max(30, min(1000, ttl / 4))` — and `AETHEROPS_AUTH_TOKEN_TTL_SECONDS` overrides it at the
  environment layer; startup validation rejects anything below 60 s, because with a threshold of 15 s
  no poll interval can renew a token before it lapses. The default is unchanged, so an existing
  deployment issues exactly the tokens it issued before. **Boundary:** raising the TTL lengthens one
  browser's session, not a screen's — a session is still single-issue per account, so the wallboard
  stays the job of a read-only token (previous entry); the renewal threshold stops growing at 1000 s,
  so a long TTL is refreshed when 1000 s remain rather than at a quarter of its length; the lifetime
  and the threshold are both derived from that one key at issue and renewal time, so there is no
  second constant to keep in step (the config layer still caches the file after the first load, so a
  changed value takes effect on the next process start or config reload). Documented in
  [docs/configuration.md](docs/configuration.md#auth) /
  [docs/configuration.zh.md](docs/configuration.zh.md#auth).
- **A tab left in the background polls the server-status panel every 60 s instead of every 2 s.** The
  panel keeps its 2 s cadence while visible; when `document.hidden` is set the timer switches to 60 s
  and a return to the foreground refreshes immediately, so a tab parked behind the wallboard stops
  being a 2-second request stream. It still polls — that is the point: each poll is an authenticated
  request, so a background tab keeps its session renewing instead of dropping the user on a login
  screen the moment they come back. The wallboard page applies the same rule with its own numbers
  (30 s visible, 120 s hidden), and its token does not renew at all, so there the slower cadence only
  saves load. **Boundary:** 60 s is well inside the renewal threshold of any sane TTL (1000 s at the
  default, 30 s at the 60 s minimum), so a hidden tab renews as before; with `auth.tokenTtlSeconds`
  at its floor a hidden tab can still miss a renewal and be logged out — that configuration is asking
  for short sessions. Documented in [docs/configuration.md](docs/configuration.md#auth).
- **`.dockerignore` tightened** to also exclude `packages`, `docs`, `.github`, `*.vsix`, `dist.rootbak`
  and `temp/`. The `Dockerfile` uses `COPY . .`, so anything left out of this file is shipped into
  the build context: the first time it is just slow, the second time it is wrong, because stale local
  build output gets mixed into an image whose dependencies were installed with `--frozen-lockfile`.
- **The verification suites left `temp/` and became a gate.** Eight scripts assert P1–P6 and the lite
  backend — agent reach, approval tiers, skills, fingerprints, alerts, collaboration and SQLite
  storage — but they lived in
  `temp/`, which `.gitignore` excludes: the only record of them was a note in this file, and they ran
  only when somebody remembered to type the path. They now live in `scripts/verify-*.mjs` beside
  `verify-auth.mjs`, behind one entry point: `scripts/verify-all.mjs` (`pnpm verify`; `--offline` for
  the four suites that need no database; `--list`; or a named subset such as `pnpm verify p5-alerts`)
  runs the migrations once, spawns each suite as its own process, prints a summary table and exits
  non-zero if any suite failed. A new reusable workflow, `.github/workflows/verify.yml`, runs the docs
  check, both type checks and the eight suites against a throwaway `mysql:8.0` service; `build.yml`
  (desktop artifacts) and `build-vsix.yml` (VSIX + Marketplace / Open VSX) each call it and `needs:`
  it, so a red suite now means no package is produced — until now the release path only installed
  and built. The same workflow runs `scripts/verify-docs.mjs`, which turns the `docs/` pairing rule
  into assertions instead of review attention: every `foo.md` has a `foo.zh.md`, the language switch
  line points at its twin, the h1–h4 structure matches heading for heading, both README tables list
  every document, the *Known limitations* / *已知边界* sections carry the same number of items, links
  resolve and code fences pair up. **Boundary:** the suites assert the *compiled* server
  (`dist/server/**`), so `pnpm build-server` comes first, exactly as in CI; four of them need a real
  MySQL and the offline subset is the four that need none (one of those builds its own temporary
  SQLite file), which makes `pnpm verify:offline` a fast pre-commit check rather than a substitute for
  the full run; the assertions are behavioural fixtures, not coverage — a phase that changes shape
  needs its fixture changed too, and green proves the recorded behaviours still hold, nothing more;
  the docs check proves structure and links, never that two prose paragraphs say the same thing. See
  [CONTRIBUTING.md](CONTRIBUTING.md#test-scripts).
- **The version line is this project's own from here on.** `package.json` read `1.0.26`, inherited with
  the fork and never bumped, so installers, the `latest.yml` the updater compares against and the Docker
  image tag all carried a number that no tag ever mentioned. It reads `0.1.0` at that tag and `0.1.5`
  here — the same number as the tag — so release label, installer file names, update manifest and
  in-app version finally agree. The number is plain `major.minor.patch`, no `-beta` suffix:
  `electron/updater.js` splits on `.` and calls `Number()`, so a suffix becomes `NaN` and the update
  check reports "already up to date" forever.
  **Boundary:** the number goes *down* — semver puts `0.1.0` below `1.0.26`, so the update check will not
  offer this build to anyone running 1.0.26; they download it once by hand. `packages/vscode` deliberately
  keeps its own line (`0.1.25`): the VSIX version has to equal whatever follows `aetherops-v` in the tag,
  and it ships on a different cadence from the app.
- **The upstream MIT notice is archived outside the extension package.** Upstream declares MIT in its
  README, but the only full copy of the text lives at `packages/vscode/LICENSE` — a path that a future
  VSIX rewrite would carry away with it. The same text now also sits at `LICENSES/AICmd-MIT.txt`, and
  both READMEs point there. Housekeeping, not a relicence: the notice still travels with every build,
  which is the single obligation MIT imposes.
- **The root `LICENSE` is plain MIT text again, so GitHub reports MIT instead of `Other`.** Explaining the
  lineage in the middle of the file — a paragraph between the copyright block and *Permission is hereby
  granted* — made GitHub's licence detection answer `NOASSERTION`: the sidebar printed `Other`, and the
  repository dropped out of `license:mit` searches, which reads as "terms unclear" to a stranger deciding
  whether to use the software. The explanation moved to [LICENSES/README.md](LICENSES/README.md); both
  copyright lines (this project and upstream `fefeding`) stay inside the copyright block of `LICENSE`,
  where detector tolerance exists and where the MIT obligation is actually discharged. Nothing about the
  terms changed — only where the prose about them lives.

### Fixed

- **A host with an open terminal stopped being sampled, and its wallboard card stayed grey, because another
  instance kept deleting its `sessions` row.** `cleanupZombieSessions()` ran every 30 s over *every* row of
  `sessions` and deleted the ones with no handle in this process — correct only while the table belongs to one
  instance. Two AetherOps sharing one MySQL (here a second server on another machine, visible as a different
  client IP) delete each other's live rows: each one's "zombie" is the other's open terminal. The next
  `loadSessionsFromDb()` cleared `sessionMetadata` and refilled it from a now-empty table, and everything
  downstream reads that map — `HostMetricsService.collectOnce()` walks `ssh.getSessions()`, so with no metadata
  there was nothing to collect, and with `metrics.offlineSampling` off `collectOffline()` returns on its first
  line: the round ended without a success line *or* a failure line, and the card read `-` for as long as the
  terminal stayed open. `loadSessionsFromDb()` now **merges** instead of overwriting — a row that vanished while
  this process still holds the handle is restored from memory — and the periodic sweep only touches ids this
  process created (`createdSessionIds`), so one instance can no longer delete another's rows. Two diagnostics
  came with it: `AETHEROPS_TRACE_SESSION_DELETE=1` prints the stack of every `deleteSessionMeta` call, and
  "metadata empty but N live handles" logs once per 5 minutes. **Boundary:** the table is still shared and
  last-writer-wins for name / system context; a row deleted while this process holds no handle for it is still
  lost, and a restart rebuilds purely from the table, as before; an instance older than this build keeps
  deleting — the merge makes this process tolerate that, it does not stop the other one, which has to be
  upgraded or stopped; rows left behind by a crashed run are no longer swept by the periodic timer (this process
  never created them), so they wait for the tab that restores them or for an explicit delete. Verified against
  the live deployment: with a probe holding one session open and the deletion still arriving every 30 s from
  the other host, `sessions` fell to 0 rows while minute buckets kept being written — `cpu` null on the first
  round (no previous sample to diff against), then 10.46, 22.65, 18.01 on the next three, where before the fix
  the same probe wrote one bucket and stopped. The `AFTER DELETE` trigger used to attribute the deletion (by
  `CONNECTION_ID()` and client IP) and its audit table were dropped afterwards.
- **Every host card on the wallboard was grey with `-` for CPU, memory and disk, even where history existed.**
  Two layers were wrong at once, and only the first one is a bug. `HostMetricsService.listHosts()` returned
  `latest: null` unconditionally — a placeholder that looked like "no data yet" but meant the board could
  never show a reading — and the repository behind it selected only `MAX(bucket)` and `SUM(samples)`, so the
  page had nothing to read even when the last minute bucket held values. `listMetricHosts` now groups per
  connection and joins `host_metrics_minute` back on that last bucket to return its whole row, mapped through
  the same `toMinuteMetricRow` as the time-series query (one mapping, so `DECIMAL` strings become numbers in
  one place), and `listHosts()` runs it through `toPoints`, so the board and `query_metrics` cannot drift.
  The second layer is not a bug and is now stated instead of implied: with `metrics.offlineSampling` off (the
  default) a host is sampled only while a terminal is open to it, so a card with no sample is the normal state
  of a mostly idle estate. `/api/watch/overview` therefore carries `sampling: { offlineSampling }`, and the host
  panel adds up to three one-line notes below the cards — only hosts with a session are sampled (turn the switch
  on to cover the rest), N connections are set to `sampling: 'skip'`, and CPU stays blank for one round because
  it is derived from two consecutive samples. **Boundary:** the four cards of a host with no sample still read
  `-` and stay dimmed after 10 minutes; the fix makes an existing sample visible, it does not create one — a
  host that has never been sampled needs a terminal or the opt-in switch; the connection list still decides
  which cards exist, so a host with samples but no saved connection shows in `hosts` and not on the board;
  `sampling` is optional in the client type, so a board left open against an older server shows the cards
  without the notes. Asserted end to end on a scratch port: a synthetic minute bucket for a throwaway account
  comes back through `/api/watch/overview` with `cpuAvg` / `memAvg` / `diskAvg`, `lastAt` equal to the bucket,
  and a non-stale card (10/10 checks); the scratch rows, connection, token and account were removed afterwards.
- **A refresh threw away every terminal tab together with its scrollback; the workspace now lives in
  `sessionStorage`.** The tab bar was rebuilt from the server's `sessions` table, which preserved the
  wrong thing: closing the browser and opening it again brought the tabs back — empty, because the
  table only ever held metadata — while an ordinary F5 could leave nothing to rebuild from at all
  (a reconnect that failed, a server restart, an already-pruned table), and what the terminal had
  printed was gone in every case. The workspace now belongs to the browser tab: `aetherops.workspace.v1`
  holds the tab list and the active tab, `aetherops.termbuf.v1.<tabId>` holds the last ~120 000
  characters that terminal received — flushed on a 1.5 s timer and once more on `pagehide`, replayed
  into a fresh xterm before the new session connects, with a divider line marking where the replay
  ends. `sessionStorage` is dropped when the tab or the browser closes, which is the requested
  lifetime; signing out clears it as well, so the next account does not inherit the previous one's
  terminals. Restored tabs also ask the server not to run its startup `cls` (`clearScreen: false`,
  honoured by `createLocalSession`) — that clear landed right after the replay and erased it. That alone
  was not enough: on Windows `pwsh` clears the screen by itself as it starts, so the history disappeared
  again the moment the new session began. A restored tab therefore holds the new session's startup output
  until the banner has finished (first `ESC[2J`/`ESC[3J` plus a 400 ms grace, so the server's `chcp` /
  `cls` tail is caught too, and a 1.5 s ceiling), strips the erase-display
  and cursor-home sequences out of the held frames (`src/utils/terminal-restore.ts`), and only then writes
  history → divider → startup output, so the screen ends up as "everything from before, and the new shell
  continuing below it" rather than a cleared viewport.
  **Boundary:** the shell process still ends when the WebSocket closes — the text above the divider is
  a replay, not a reattached PTY, so a command that was still running is gone; a local server shell
  asks for its password again after a refresh, because that secret is deliberately never written to
  disk; frames the server marks as binary are replayed only when they decode as text (Chinese output
  travels that way), and ZMODEM frames are skipped, since replaying a transfer into xterm only paints
  garbage; `sessionStorage` quotas are handled by dropping buffers, never the tab list.
  Verified by `vue-tsc`, `vite build`, a Node harness over the real snapshot module (15 checks: round
  trip, malformed JSON, 12-tab cap, tail trimmed from a whole line, quota fallback, cleanup) and a
  WebSocket-level run against a real `pwsh` on a scratch port (8 checks: `clearScreen: false` drops the
  `cls` echo, the banner does carry its own `ESC[2J`, the filter removes exactly that and keeps the
  text). Not exercised end to end in a browser — no automation was available in this environment, so
  the F5 round trip itself is untested by machine.
- **The AI chat's stop button did not stop anything the UI could see.** Clicking it aborted the run on
  the server, but the abort path returned without emitting a terminal event — and the "already produced
  output → give up" check ran first, while an abort mid-stream always has produced output — so the
  client received nothing and stayed on "Generating…" with the input box disabled for good. The run now
  emits a `stopped` event before either return, the abort is no longer recorded as a provider failure
  (a user pressing stop must not lower a model's measured health), and the abort controller is deleted
  only if it is still the current one, so a provider that closes late cannot remove the next turn's
  stop handle.
- **`pnpm build` stopped after Vite finished, so the server bundle was never compiled.**
  `vite.config.ts` imports `server/index` at module scope, because the dev server must reuse the same
  service singletons; importing it constructs `MonitorService`, whose 5 s analysis `setInterval` was
  created without `unref()`. The event loop therefore never drained: `vite build` printed the asset list
  and stayed alive, the `&&` chain in `build-only` ended there, and `tsc -p tsconfig.server.json` never
  ran — `dist/public` looked fresh while `dist/server` silently kept whatever an older build had left.
  Anything that runs `pnpm build` inherited the hang, including the Docker image build and CI. The timer
  is now `unref()`d, matching how `SSHService` has guarded its periodic cleanup timer.
- **Restarting the dev server no longer leaks MySQL connections.** Editing `vite.config.ts` — or any
  module it imports — makes Vite re-evaluate the whole config module graph *inside the same process*.
  `db/pool.ts` kept its pool in a module-scope variable, so the second evaluation saw `null`, opened a
  second pool, and nothing ever `end()`ed the first: one extra connection per restart, permanently,
  because `mysql2` only schedules its idle reaper when `maxIdle < connectionLimit` and both defaulted to
  the same value. The target instance allows 50 connections and is shared, so a morning of restarts
  exhausted it and every other client — including a running `server.js` — failed with
  `Too many connections`. The pool, the Redis client and the service graph are now held on `globalThis`
  under `Symbol.for(...)` keys, so a re-evaluated module reuses the live instance instead of building a
  second one; `initServices()` caches its promise (no duplicated metrics timer) and clears it on failure
  so a host that starts before MySQL can retry; and the pool finally sets `maxIdle` below
  `connectionLimit` with a 60 s `idleTimeout`, so connections a burst opened are released again.
  **Boundary:** measured on the dev server — five restarts, connection count stayed at 1, where a single
  restart used to make it 2. The same `maxIdle` / `idleTimeout` pair also bounds idle connections in a
  long-running process, but it cannot help a process that was killed and replaced: the old instance has
  to be gone before the new one is useful.

### Security

- **Passwords no longer cross the network as plaintext.** Login, self-service registration, self-service
  password change, admin account creation, admin password reset and the "default server shell" gate now
  carry their password fields as an AES-256-GCM envelope
  (`ao1.<base64url(iv)>.<base64url(ciphertext||tag)>`, key derived from a fixed passphrase, a fresh IV per
  message, and a 10-minute freshness window so a captured packet cannot be replayed), and passwords the
  server generates are sealed on the way back as well. The server **rejects plaintext** on those fields
  with `400 cipher_required` — there is no readable fallback. The envelope exists because the common
  deployment is plain HTTP on a LAN with no reverse proxy; the key necessarily ships in the client bundle,
  so it defends against plaintext on the wire (capture, proxy logs, middleboxes) and TLS in front remains
  the stronger control. See `server/utils/transport-crypto.ts`, `src/utils/transport-crypto.ts` and
  [docs/accounts-and-permissions.md](docs/accounts-and-permissions.md#transport-encryption).

Add entries under `Added` / `Changed` / `Fixed` / `Removed` / `Security` as part of the pull request
that makes the change, not afterwards.

## 1.0.26 — 2026-11-02

The state of the fork at the time it was prepared for open-source publication. `1.0.26` was the version
inherited from upstream and never bumped; it was never tagged and no artifacts exist for it, and the
number was replaced by this project's own line in `v0.1.0`. Grouped by theme, because the
underlying history was written as a handful of large feature commits rather than release increments.

### Added

- **Accounts and RBAC.** `users` table with `admin` / `user` roles, `pending` / `active` / `disabled`
  status and ten independent permission bits (terminal, batch, AI, connections, AI configuration,
  files, monitor, audit, skills, snippets). OAuth2-style bearer tokens stored as SHA-256 keys in Redis
  with a 7200 s sliding TTL, atomic single-session issue, permission snapshots that revoke a session on
  change, and `scrypt` password hashing. Self-service registration lands as `pending` with all bits
  off; the last usable administrator cannot be demoted, disabled or deleted.
- **MySQL-backed storage with versioned migrations.** Business data moved out of per-user JSON files
  into MySQL, every table scoped by `owner_id`; `schema_version` records applied migrations with a
  checksum, and pending migrations run automatically before the port binds.
- **Unified configuration layer.** Single `~/.aetherops/config.json` (mode `0600`, template generated
  on first run) with `server` / `database` / `redis` / `auth` / `debug` sections, an
  `AETHEROPS_*` environment namespace, documented precedence, and startup validation that fails loudly
  instead of half-loading.
- **Multiple AI provider profiles per account.** OpenAI, Anthropic, Tencent, Azure OpenAI and any
  OpenAI-compatible custom endpoint, with a live "Test" check, per-profile temperature, max tokens,
  enable flag and sort order.
- **Automatic model routing.** A virtual `auto` model scored locally per turn (instruction length, code
  present, action vs explanation, troubleshooting, context size, tool-chain depth, history length),
  mapped onto a 1–5 cost tier, matched against profile tiers with a measured health penalty. Reasons
  are surfaced in the UI; zero additional API calls.
- **Cost governance.** A public pricing catalog (OpenRouter, cached, best-effort, never guessed),
  derived cost tiers, `ai_usage` rows per call with a price snapshot fixed at write time, per-account
  budgets (`chatTokenLimit`, `dailyTokenLimit`, `dailyCostLimit`) enforced before the call, and a cost
  insights view including a `savedUsd` baseline comparison and a `partial` flag when prices are unknown.
- **Per-conversation AI chats** (`ai_chats`) with their own model binding, plus display history,
  tool-call steps, duration and token counts persisted per message.
- **OS-family-aware server status.** Target detection across Windows, macOS, Linux and
  HarmonyOS/OpenHarmony with a Unix-like fallback, per-family collection scripts, a single
  cmd/PowerShell-compatible Windows payload, UTF-8 handling for localized output, an honest
  `supported` flag per metric ("not collectable" instead of a fabricated zero), and a CPU history graph.
- **SFTP file manager** reusing the live SSH connection (browse, upload, download, mkdir, rename,
  delete) alongside in-terminal ZMODEM (`rz`/`sz`).
- **Command snippets library**, stored per account.
- **Admin oversight.** Member audit trails, file-transfer records, connection inventory with secrets
  stripped, live session listings, force disconnect, plus account create / update / reset-password /
  delete and emergency disconnect from the user-management view.
- **File-transfer auditing** as its own tool category: direction, path, bytes, duration, result.
- **Separate `batch` permission** (migration `0005`), seeded from `can_use_terminal` so existing
  accounts keep the access they already had.
- **VS Code extension host** (`packages/vscode`) that launches the same backend, adapts to the editor
  theme, and ships the backend runtime inside the VSIX; Electron desktop host for Windows/macOS/Linux
  with a GitHub Releases update check (notify only).
- **Build and release automation.** Docker image (multi-stage, Node 22, pnpm 10), GitHub Actions for
  desktop artifacts and the VSIX with Marketplace / Open VSX publishing, a pinned-dependency check, and
  verification scripts (`scripts/verify-auth.mjs`, `scripts/migrate.mjs`, `scripts/smoke-terminal.mjs`).
- Documentation set under `docs/` (eight topics, maintained as an English / Simplified Chinese pair
  each): getting started, configuration reference, deployment, accounts and permissions, AI models and
  cost, jump hosts, skills guide, troubleshooting.

### Changed

- Renamed from the upstream project: `AICMD_*` environment variables became `AETHEROPS_*`, the data
  directory `~/.aicmd` → `~/.aetherops`, VS Code commands → `aetherops.*`, the terminal probe marker →
  `__AETHEROPS_SYS__`.
- Startup order now validates configuration, probes MySQL and Redis and applies migrations **before**
  binding the port; an unavailable dependency aborts with a readable `[FATAL]` instead of leaving a
  listening server that errors on every query.
- Build chain standardized on **pnpm 10** across Docker, CI and local development; `@cicctencent/agent-core`
  and `vite` pinned to exact versions and verified before every build.
- Terminal WebSocket connections are refused (`1008`) unless the origin, the token and the `terminal`
  permission all check out; messages arriving during authentication are buffered and replayed instead of
  dropped, and high-frequency output is dropped under backpressure rather than blocking the shell.
- Jump-host sessions collect environment information from the **target** machine: cached context is
  ignored, an 8 s settle window waits for the hop, the OS family is probed before the script runs, and
  prompt lines are stripped from the captured output.
- `README.md` / `README.zh.md` rewritten against the current code; `docs/deployment.md`,
  `docs/jump-host.md` and `docs/skills-guide.md` rewritten — the previous revisions described the
  upstream single-user, file-based architecture.

### Removed

- The single global access token and the `auth.disabled` switch. Authentication cannot be turned off;
  those keys are read, discarded and reported as deprecated. Development uses real accounts.
- File-based persistence for connections, sessions, AI configuration, chat history and audit logs
  (they live in MySQL now). A first start still migrates an existing `~/.aicmd/` directory, including
  the `.key` files, so stored credentials remain decryptable.

### Known gaps at this point

Recorded here rather than hidden, and expanded in the README's *Known limitations* section:

- No per-account UI or API for creating skills; the table and service layer exist, the write path does not
  (added later — see the *Per-account skills* entry under Unreleased).
- `scripts/smoke-terminal.mjs` predates the account system and sends no token, so it cannot pass
  against a current build.
- The VS Code extension's **native sidebar** still calls `/api/connection/*` without a bearer token, so
  it reports `HTTP 401` while the WebView (where signing in works) is fine. Connection management inside
  the WebView is the working path; see `packages/vscode/README.md`.
- HarmonyOS support is verified against captured fixtures, not continuous real-device testing; CPU
  utilization may be unavailable on BSD-family targets.
- No high-availability mode: one server process, one Redis, one MySQL. Live terminal sessions are
  in-process state.
- No release tags or published artifacts yet; installation is from source or Docker.

### Attribution

AetherOps is a fork of [AICmd](https://github.com/fefeding/ai-cmd) by fefeding (MIT). The upstream
copyright notice is retained in [`packages/vscode/LICENSE`](packages/vscode/LICENSE). See
[LICENSE](LICENSE) for this repository's terms.
