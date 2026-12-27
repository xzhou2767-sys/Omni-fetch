# Access contract 1 — guide 1.0.0

MCP: `access_capabilities({})`, `access_guide({file: "SKILL.md"})`, `access({command: ...})`. Resources: `skill://omni-access/SKILL.md`, `skill://omni-access/references/interface.md`, `skill://omni-access/references/method.md`.

CLI: `node dist/cli/index.js access` consumes one JSON command per stdin line and returns one JSON result per line. It remains alive until stdin EOF so references can be reused. A separate invocation creates a new reference domain; use MCP or the same CLI process for multi-call tasks. `node dist/cli/index.js access capabilities` needs no browser.

Examples below use a caller-selected origin `https://example.org`; they are not platform rules.

```json
{"operation":"session.open","engine":"http","policy":{"task":"Read the selected public source","origins":["https://example.org"],"actions":["request"]}}
{"operation":"execute","sessionRef":"<returned>","steps":[{"action":"request","url":"https://example.org/","context":"http"}],"limits":{"timeoutMs":30000,"maxRequests":4,"maxRawBytes":1048576}}
{"operation":"raw.read","sessionRef":"<returned>","rawRef":"<returned>","offset":0,"length":65536}
{"operation":"session.close","sessionRef":"<returned>"}
```

`session.open`: `engine` http/browser (default http), `policy`, optional `bindingRef`, `headed` and limits. Origins must be exact HTTP(S) origins. `networkOrigins` defaults to the same list. Authorized binding origins cannot expand; other network origins receive no managed cookies/authentication headers. Browser subresources may need explicitly selected network origins. No browser attaches to the user's main profile or the existing Bilibili/X accounts.

`binding.create`: explicit origins, returns a new opaque binding. Open it with browser engine and `headed:true` for manual login when needed. `binding.capture` persists filtered cookies/localStorage/IndexedDB in `data/access/bindings`, invalidates execution references and closes the session. `binding.revoke` waits for the same root lock; a profile in use by another process cannot be revoked concurrently. A revoked binding cannot be reopened. No arbitrary paths or secret arguments are accepted.

`session.status`, `session.policy` (full replacement policy), `session.close` take a sessionRef. A policy specifies task, origins, optional networkOrigins, actions and `scriptNetwork` blocked/scoped. Changing policy rechecks subsequent references against the new range. Close or cancel a busy session before replacing policy.

`execute`: an explicit ordered `steps` array. Actions: request; navigate(url, optional pageRef); observe(pageRef, format dom/accessibility); click(pageRef, selector); fill(pageRef, selector, value); scroll(pageRef,x,y); wait(pageRef, selector or ms); script(pageRef, expression). All steps use one time/operation/request/retained-data budget. There is no hidden retry or native pagination. Failure stops the sequence; prior actions may have executed. A failed or cancelled execution closes the session; uncertainty and confirmed closing are returned.

Request contexts: http is a separate credential-free Node request; session is the browser API request context sharing cookies, without executing page signatures; page runs fetch in the chosen page's JS environment and uses its origin/CORS/native client environment. They are not interchangeable. Browser HTTP(S) routing fetches each admitted request without automatic redirects and fulfills its response; browser TLS/network behavior may therefore differ from an uncontrolled client. Request accepts method, public headers, and optional string body. Authentication header input is rejected. HTTP status and body are facts; platform semantics remain unknown. HTTP/session redirects are bounded, recorded and scope-checked; authorized cross-origin redirect stops. Browser/page automatic redirects stop before following, with status/location evidence: explicitly choose a subsequent URL. Network-only origin requests carrying cookies or known credentials are blocked because Chromium Cookie headers cannot safely be overwritten.

`network.list`: sessionRef, optional pageRef, offset and limit; returns observed records. `network.read`: sessionRef and requestRef, returns metadata and any body references. Browser requests retain page and initiating execution linkage. Background requests without an active operation are blocked. Body capture covers document/xhr/fetch; streaming/other resources may have only metadata. Missing body differs from a real empty body. Service workers/downloads/WebSockets are disabled; traffic coverage is not universal.

`raw.read`: sessionRef/rawRef, offset in bytes (default 0), length (default 65536, maximum 1 MiB). Data is base64 with explicit ranges, total/remaining bytes, type, source, completeness, loss and expiry. Decode concatenated bytes after all chosen slices. `raw.release` releases one reference. Raw lifetime is ten minutes; global retained store capacity 64 MiB, no disk spool. A response can be partial when the capture budget is exhausted; retained slices remain available without extra network access.

Default execution limits: timeoutMs 30000 (50–120000); maxOperations 16 (1–64); maxRequests 64 (1–512 routed or explicit requests); maxRawBytes 4 MiB (up to 32 MiB); maxOutputBytes 64 KiB (32 bytes–1 MiB, script serialized output). The raw-store and session/page/record safety caps are published in capabilities. Request counts cover observed/routed or explicitly issued requests, not all browser internals. Retained bytes are hard capped; transferred/browser-buffered bytes are not. Cleanup may extend beyond the execution deadline. Required limits `origin`, `operations`, `retainedBytes` are supported; `readOnly`, `totalNetworkBytes`, `allBrowserTraffic` fail before execution.

Errors distinguish invalid arguments, scope mismatch, unsupported execution, network error, timeout, cancellation, exhausted budget, expired references, binding change and runtime errors. No platform login/deletion/rate-limiting conclusion is inferred from an HTTP status alone. Secrets are removed before storage/range slicing; known material and removal categories are recorded. Unknown secrets cannot be universally detected. Binary capture support is described in actual capabilities.
