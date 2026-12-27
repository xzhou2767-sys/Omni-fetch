---
name: omni-access
description: Use omni-fetch to access information platforms when existing search or browser tools lack the required session, execution, response evidence, or raw-data access.
---

Use existing tools when they already satisfy the task. The server supplies execution and evidence; you choose the access path and interpret platform content. Access contract 1, guide version 1.0.0.

Call `access_capabilities` before choosing a backend or requiring a constraint. Use `access` with a `command` object; consult [the interface](references/interface.md) for commands and limits. The server never discovers endpoints, changes identity, retries, chooses results, or continues platform pagination for you.

An anonymous session is independent. Authorized access requires an explicit binding and, when necessary, human login in that dedicated context. Never send cookies, authorization headers, storageState or arbitrary profile paths in tool arguments. `binding.capture` closes the session and saves only scoped credentials. Captured/restored storage is not proof of platform login.

Give each session its task, target origins, necessary network origins, and allowed actions. Normal reading within the user's task needs no extra click-by-click approval. Unknown effects are not automatically authorized: scripts, clicks and GET requests can affect accounts. The backend cannot enforce universal business read-only behavior or total browser traffic limits; a required unsupported limit must fail before execution. Read the effective constraint receipt, especially after changing policy. Scripts run in the page, with no host Node or Shell bindings. Script network blocking remains in effect until an explicit policy change permits scoped network access.

Use returned status, final URL, page/request/execution identifiers and raw sources to check that the material belongs to the current task. HTTP 200, a loaded page, a successful tool call and a successful information task are distinct. A challenge, login shell or error JSON is not a successful search and does not prove the platform universally requires login.

Raw references retain available data, including order, repetitions and unknown fields. Read `raw.read` ranges as base64 bytes, concatenate bytes, then decode; offsets are bytes, not characters. Check completeness, remaining bytes, capture loss, redactions and expiry. Raw/network/session/page references are local to the server process. Closing, revoking or expiry does not trigger a refetch. No content files are exported by default.

You identify the entry, ordering, relations and continuation for comments, trending lists and specific recommendation feeds. Raw transmission offsets are not native platform pagination. Verify comment ownership or ordering against the same page/response; leave unproved meaning unknown. Use only explicit continuation selected for the task.

When a method is useful again, record it with [the method template](references/method.md), using your existing file or memory tools only if the task authorizes saving. Recheck source, identity, scope and failure signs before reuse. Platform-specific steps written during exploration are dynamic platform knowledge; no server adapter is implied.

This file can be read as a normal MCP resource or through `access_guide`. Reading it does not activate a host skill or expand permissions. Skills extension support and host activation are reported separately in capabilities and validation.
