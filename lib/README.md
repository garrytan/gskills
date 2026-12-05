# Shared helpers

Small modules that gskills' skills import instead of each writing their own. Each one does one job, takes its settings from environment variables or arguments, and returns a plain result object instead of printing. They need Node 20.11 or newer (or Bun) and no npm packages. Their tests are in [test/lib](../test/lib).

| Helper | What it does | Settings it reads |
|---|---|---|
| [env.mjs](env.mjs) | `readEnv`, `requireEnv` and `checkEnv` read named variables and report missing ones by name; `loadEnvFile` loads a `KEY=value` file you point it at. It never prints a value. | none |
| [fetch-page.mjs](fetch-page.mjs) | `fetchPage(url)` makes one plain request, following redirects only within the same site, with a timeout and a size cap, and returns the page text. When the site answers with a login, payment, subscriber or automated-visitor page, or a rate limit, it returns `blocked: true` with a `reason` and a sentence saying why, and stops there. It refuses addresses inside your own machine or network (see below). | none |
| [models.mjs](models.mjs) | Reads the model roster in [config/models.json](../config/models.json): `modelFor(role)`, `panel()` (one model per lab, for second opinions), `crossLabModels([role or id, ...])` (the models for checks that must come from different labs, such as two judges; it throws, naming the pair, when two resolve to the same lab) and `askModel(role, prompt)`, which calls the provider's API. A reply carries `served`, the model id the provider says answered, when the provider names one. A reply cut off at the token limit or left empty is `ok: false`. If the model refuses, the result says `refused: true` with the model's reason and the helper makes no further request. A network error or an overloaded server is retried once on the same model. A name that is both a model id and a role pointing at a different model is refused rather than guessed. | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY` (only the one for the model used), `GSKILLS_MODELS_FILE` (your own roster) |
| [storage.mjs](storage.mjs) | Uploads and downloads files in your own bucket on Amazon S3 or any storage service that speaks the same protocol and makes time-limited signed links. `uploadFile(config, file, key, { overwrite: false })` never replaces an object that is already there (see below). | `GSKILLS_STORAGE_ENDPOINT`, `GSKILLS_STORAGE_BUCKET`, `GSKILLS_STORAGE_ACCESS_KEY_ID`, `GSKILLS_STORAGE_SECRET_ACCESS_KEY`, optional `GSKILLS_STORAGE_REGION`, `GSKILLS_STORAGE_SESSION_TOKEN` (for temporary credentials) and `GSKILLS_STORAGE_VIRTUAL_HOST=1` |
| [browser.mjs](browser.mjs) | Runs your installed Chrome, Chromium or Edge headless, with a fresh empty profile each time and no flags from the caller (except `noSandbox`, for containers that need it), to get a page's HTML after its scripts run, take a screenshot or print a PDF. The page can't make the browser reach your own machine or network (see below). | `GSKILLS_BROWSER` (path to the browser, if it is not on your PATH) |
| [pdf.mjs](pdf.mjs) | `markdownToPdf(input, output)` turns a Markdown file into a PDF with pandoc. A failure keeps the line that says what went wrong. When typst 0.14 or newer meets a pandoc older than 3.8.3 (Ubuntu 24.04 ships 3.1.3), the error says which pandoc it found and that 3.8.3 or newer works. | `GSKILLS_PDF_ENGINE` (default `typst`) |
| [note-links.mjs](note-links.mjs) | `commitAndLink` commits the files you name in your GBrain notes repository with `gbrain git commit-push` and returns a web link to each file at that commit; `fileLinks` makes the links alone. | none |
| [citations.mjs](citations.mjs) | Numbers sources as you cite them, gives a repeated source the same number and renders Markdown footnotes. | none |
| [privacy-check.mjs](privacy-check.mjs) | `checkFiles(files)` and `checkBytes(file, data)` find text that looks private before it is kept or shared: key and token formats, private key blocks, email addresses, phone numbers and home-folder paths. Each finding is `{ file, line, kind }` and never carries the text; a file whose name looks private comes back as `{ file: null, line: 0 }`. Reserved example values pass. The public `sensitive-data` check uses the same rules. | none |
| [x-read.mjs](x-read.mjs) | Reads public posts, profiles and recent search results from the X API. | `X_BEARER_TOKEN` |
| [gbrain-verbs.mjs](gbrain-verbs.mjs) | `callVerb(call, op, args)` calls one of GBrain's household, ledger or policy tools over your MCP connection and returns what happened as one outcome with a stable code, whether anything was saved, and the next step (see below). `checkVerbs` says which tools your GBrain is missing and the release that added each one. `requestId` makes the id that lets GBrain recognise a repeated write. `ledgerMoney` and `amountLine` keep an estimate from ever reading as money saved. | none |

## Pages inside your own network

A page address from a web page, a note or a model's answer can point at your own machine or network instead of the public web, for example a router's admin page or a cloud server's metadata service, which hands out credentials. So `fetchPage` looks up every address a host name resolves to, before the first request and again before following each same-site redirect, and refuses when any of them is a loopback address (127.x.x.x, ::1), a private-network address (10.x.x.x, 172.16.x.x to 172.31.x.x, 192.168.x.x, the shared range 100.64.x.x to 100.127.x.x, IPv6 fc00::/7), a link-local address (169.254.x.x, fe80::/10), the unspecified address (0.x.x.x, ::), multicast (224.x.x.x to 239.x.x.x, ff00::/8), reserved IPv4 space (240.x.x.x and up, including the broadcast address), the benchmarking range 198.18.x.x to 198.19.x.x, IPv6 site-local fec0::/10, local-use translation 64:ff9b:1::/48, Teredo tunnels 2001::/32, a cloud metadata service (the IPv4 one at 169.254 followed by 169.254, and fd00:ec2::254), or any address of this machine's own network interfaces, public ones included, since a service listening there may trust requests from the machine itself. IPv4 addresses carried inside IPv6 ones (::ffff:127.0.0.1, the ::ffff:0:a.b.c.d translation form, and the 64:ff9b::/96 and 2002::/16 translation ranges) count as the IPv4 address. The name lookup counts against `timeoutMs`. It returns `blocked: true` with `reason: "internal-address"` and a sentence naming the address, and makes no request. Pass `allowInternal: true` when you mean to read a page on your own network.

The request then connects to exactly the addresses that were checked, with no second lookup, so a name server that changes its answer between the check and the request can't move it to an internal address. HTTPS still checks the site's certificate against the host name. When you pass your own `fetchImpl` (tests do), the check still runs but the connection is up to that function. A script that checks URLs itself can do the same in two steps: `checkTarget(url, lookup)` returns `{ addresses }` (or the internal address it refused), and `pinnedFetch(addresses)(url, { method, headers, signal })` makes one request to exactly those addresses. It reads gzip, deflate and brotli bodies, including stacked ones such as `gzip, br`, and rejects any other encoding with code `UNSUPPORTED_CONTENT_ENCODING`.

`browser.mjs` applies the same rule to everything a page asks for. The browser runs behind a small proxy on the loopback address that only gskills uses for that run: each image, script, frame, `fetch` call or redirect the page makes goes through it, and it looks the host up once, refuses internal addresses and connects to the checked address. Requests to the loopback address and WebRTC traffic that would skip the proxy are switched off. A page that is itself at an internal address comes back as `blocked: true` with `reason: "internal-address"`; a page whose own requests were refused still renders, and the result lists them in `blockedRequests`. Pass `allowInternal: true` to open a page on your own network, such as a local development server. Local files open as before, and their requests go through the same check.

`browser.mjs` stops the browser and every process it started when the page is done, when it runs out of time, and when your program is stopped with Ctrl-C or SIGTERM.

## Uploading without overwriting

By default `uploadFile` replaces whatever is stored at the key. With `overwrite: false` it sends the upload with the storage protocol's condition `If-None-Match: *`, so the service itself refuses to store it when an object is already at the key. When two uploads to the same key race, exactly one is stored and the other returns `ok: false, exists: true`. A result of `ok: true, conditional: true` means the service enforced the condition.

Some services that speak the S3 protocol do not support the condition and answer "not implemented". Then `uploadFile` checks whether the key exists first and uploads only if it does not, and returns `conditional: false`. That check and the upload are two separate requests, so two writers racing on such a service can both pass the check and the later upload wins. A service that ignores the condition silently, instead of saying it is not supported, will overwrite; check your service's documentation for conditional writes before you rely on `overwrite: false`.

## The model roster

[config/models.json](../config/models.json) lists current frontier models from each provider's public model pages and names one model for each role: `writer`, `reviewer`, `judge`, `vision` and `fast`. Each role has exactly one model. To use different models, copy the file, edit it and set `GSKILLS_MODELS_FILE` to your copy; `loadRoster` checks the file and says what is wrong with it.

## Calling GBrain's household, ledger and policy tools

`callVerb` takes `call(name, args)`, a function that sends one MCP `tools/call` to GBrain and returns its result, so it works with whatever MCP client your skill already has. Checked against GBrain 0.60.785.0:

- **Codex** registers GBrain with every tool listed, so a tool is called once.
- **Claude Code** registers GBrain with its starter set of tools, which has `household_due` but not `ledger`, `log_action` or the other household and policy tools, and not `household_due`'s `limit`, `about`, `handled_by` or `source_id`. GBrain answers such a call with `unknown_tool` or `param_not_on_surface` and tells the agent to call `request_tools {"surface":"full"}`. `callVerb` does that once, for this session only (GBrain saves nothing), and calls again.
- **When the brain's owner has turned that off** (`mcp.allow_session_widen false`), GBrain refuses `request_tools` and `callVerb` stops with `GSKILLS_GBRAIN_SURFACE` and the command GBrain gives for the person to run.

Every result has `outcome`, `code`, `wrote` (`yes`, `nothing` or `unknown`), `next` and `line`, one sentence a skill can show as it is:

| Code | Meaning |
|---|---|
| `GSKILLS_GBRAIN_VERB_MISSING` | This GBrain is older than the tool; `floor` is the release that added it. |
| `GSKILLS_GBRAIN_SURFACE` | This connection can't call the tool and couldn't widen itself. |
| `GSKILLS_GBRAIN_DENIED` | GBrain refused permission. |
| `GSKILLS_GBRAIN_INVALID` | A parameter was wrong, or a write had no `request_id`; nothing was sent for the latter. |
| `GSKILLS_GBRAIN_CONFLICT` | The record already exists, or the `request_id` belongs to a different write. |
| `GSKILLS_GBRAIN_REFUSED` | GBrain refused on purpose, for example an amount with no receipt page and no `estimated: true`, or a full card number. |
| `GSKILLS_GBRAIN_PENDING` | GBrain was busy. |
| `GSKILLS_GBRAIN_WRITE_UNKNOWN` | A write's reply was lost twice, so whether it was saved is unknown. |
| `GSKILLS_GBRAIN_UNREACHABLE` | A read got no reply. |
| `GSKILLS_GBRAIN_PARTIAL` | GBrain answered only part of a read. |
| `GSKILLS_GBRAIN_FAILED` | Anything else, with GBrain's own next step. |

A write (`household_add`, `household_mark`, `log_action`, `policy_reserve`) must carry a `request_id`. When GBrain is still writing it, or the reply is lost, `callVerb` repeats the same call once and GBrain replays it instead of saving it twice. It never repeats a write more than once.

GBrain counts an amount as evidenced only when it points at a page in your brain, such as a saved receipt; a web link doesn't count. `ledgerMoney` marks an amount with no such page `estimated: true` and keeps any link as a note, and `amountLine` writes an estimate as "Could save 5.99 USD a month (estimated, not confirmed)", never as "Saved".

Tests use the in-process stand-in in [test/gbrain/standin.mjs](../test/gbrain/standin.mjs) and an invented household in [test/gbrain/household.json](../test/gbrain/household.json). [test/gbrain/replies-0.60.785.0.json](../test/gbrain/replies-0.60.785.0.json) holds GBrain 0.60.785.0's real replies to the same calls, and a test checks that the stand-in answers them the same way.
