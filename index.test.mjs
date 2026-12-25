import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, test } from "node:test"
import { AigoPlugin } from "./index.mjs"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

// Replaces fetch and records each request as AIGO would read it.
function stub(answer) {
  const calls = []
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const text = await request.text()
    const call = { url: request.url, method: request.method, headers: request.headers, body: text ? JSON.parse(text) : undefined }
    calls.push(call)
    return answer(call, calls.length)
  }
  return calls
}

const grant = {
  device_code: "device-code",
  user_code: "BCDF-GHJK",
  verification_uri: "https://aigo.sh/console/cli-auth",
  verification_uri_complete: "https://aigo.sh/console/cli-auth?user_code=BCDF-GHJK",
  expires_in: 300,
  interval: 0.01,
}

test("sign-in uses client magpie, S256 PKCE and a stable device ID", async () => {
  const { auth } = await AigoPlugin()
  const calls = stub(({ url }, n) => {
    if (url === "https://api.aigo.sh/cli/oauth/device_authorization") return json(200, grant)
    return n === 2 ? json(400, { error: "authorization_pending" }) : json(200, { access_token: "aigo_at_1", refresh_token: "aigo_rt_1", expires_in: 86400, token_type: "Bearer" })
  })
  const started = Date.now()
  const flow = await auth.methods[0].authorize({}, {})
  assert.equal(flow.url, grant.verification_uri_complete)
  assert.equal(flow.method, "auto")
  assert.match(flow.instructions, /BCDF-GHJK/)
  const result = await flow.callback(undefined, {})

  const [start, pending, done] = calls
  assert.equal(start.body.client_id, "magpie")
  assert.equal(start.body.code_challenge_method, "S256")
  // AIGO takes only a 43-character base64url device ID and challenge, and device details that are not empty.
  assert.match(start.body.device_id, /^[A-Za-z0-9_-]{43}$/)
  assert.match(start.body.code_challenge, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(Object.keys(start.body.system_info).sort(), ["hostname", "os_arch", "os_name", "os_version"])
  assert.ok(Object.values(start.body.system_info).every((value) => typeof value === "string" && value.trim()))
  for (const call of [pending, done]) {
    assert.equal(call.url, "https://api.aigo.sh/cli/oauth/token")
    assert.equal(call.body.client_id, "magpie")
    assert.equal(call.body.grant_type, "urn:ietf:params:oauth:grant-type:device_code")
    assert.match(call.body.code_verifier, /^[A-Za-z0-9._~-]{43,128}$/)
    assert.equal(createHash("sha256").update(call.body.code_verifier).digest("base64url"), start.body.code_challenge)
  }
  assert.equal(result.type, "success")
  assert.equal(result.access, "aigo_at_1")
  assert.equal(result.refresh, "aigo_rt_1")
  assert.ok(result.expires >= started + 86400_000 && result.expires <= Date.now() + 86400_000)

  await auth.methods[0].authorize({}, {})
  assert.equal(calls.at(-1).body.device_id, start.body.device_id, "signing in again on this computer reuses its AIGO device")
  // AIGO ends that device's earlier tokens and its tokens name no member, so the new sign-in takes the account's place.
  assert.equal(auth.single, true)
})

test("sign-in refuses an approval link that isn't AIGO's own console page", async () => {
  const { auth } = await AigoPlugin()
  for (const link of ["https://evil.example/console/cli-auth?user_code=x", "http://aigo.sh/console/cli-auth?user_code=x", "https://api.aigo.sh/console/cli-auth?user_code=x", "https://aigo.sh/console/other?user_code=x"]) {
    stub(() => json(200, { ...grant, verification_uri_complete: link }))
    await assert.rejects(() => auth.methods[0].authorize({}, {}), /not valid/, link)
  }
})

test("sign-in reports AIGO's refusal instead of polling until the code expires", async () => {
  const { auth } = await AigoPlugin()
  stub(({ url }) => url.endsWith("/device_authorization") ? json(200, grant) : json(400, { error: "access_denied" }))
  const flow = await auth.methods[0].authorize({}, {})
  assert.deepEqual(await flow.callback(undefined, {}), { type: "failed", error: "AIGO: sign-in failed (access_denied)" })
})

test("refresh rotates both tokens, and only invalid_grant asks for a new sign-in", async () => {
  const { auth } = await AigoPlugin()
  const saved = { type: "oauth", access: "old", refresh: "aigo_rt_old", expires: 1 }
  const calls = stub(() => json(200, { access_token: "new", refresh_token: "aigo_rt_new", expires_in: 86400 }))
  const renewed = await auth.refresh(saved)
  assert.deepEqual(calls[0].body, { client_id: "magpie", grant_type: "refresh_token", refresh_token: "aigo_rt_old" })
  assert.equal(renewed.access, "new")
  assert.equal(renewed.refresh, "aigo_rt_new")

  stub(() => json(400, { error: "invalid_grant" }))
  await assert.rejects(() => auth.refresh(saved), (error) => error.signIn === "expired")
  stub(() => json(503, { error: "temporarily_unavailable" }))
  await assert.rejects(() => auth.refresh(saved), (error) => error.signIn === undefined && /temporarily_unavailable/.test(error.message))
})

test("requests carry the current token, the session, the subagent and the working folder, and never magpie's own headers", async () => {
  const { auth } = await AigoPlugin()
  let access = "first"
  const { baseURL, fetch: send } = await auth.loader(async () => ({ type: "oauth", access, refresh: "aigo_rt", expires: Date.now() + 60_000 }))
  assert.equal(baseURL, "https://api.aigo.sh/v1")
  const calls = stub(() => new Response("ok", { headers: { "content-encoding": "gzip", "content-length": "2", "x-aigo-call": "c1" } }))
  const ask = () => send("https://api.aigo.sh/v1/messages", {
    method: "POST",
    headers: {
      "anthropic-version": "2023-06-01",
      "x-api-key": "placeholder",
      "x-magpie-session": "session-1",
      "x-magpie-subagent": "agent-2",
      "x-magpie-parent-subagent": "agent-1",
      "x-magpie-work-dir": encodeURIComponent("/work/프로젝트"),
      "x-magpie-fallback": "1",
    },
    body: JSON.stringify({ model: "group/test" }),
  })

  const res = await ask()
  assert.equal(await res.text(), "ok")
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("x-aigo-call"), "c1")
  const [sent] = calls
  assert.equal(sent.url, "https://api.aigo.sh/v1/messages")
  assert.deepEqual(sent.body, { model: "group/test" })
  assert.equal(sent.headers.get("authorization"), "Bearer first")
  assert.equal(sent.headers.get("x-api-key"), null)
  assert.equal(sent.headers.get("anthropic-version"), "2023-06-01")
  assert.equal(sent.headers.get("x-session-id"), "session-1")
  // AIGO reads a subagent, and the subagent that spawned it, from the headers Claude Code names them in.
  assert.equal(sent.headers.get("x-claude-code-agent-id"), "agent-2")
  assert.equal(sent.headers.get("x-claude-code-parent-agent-id"), "agent-1")
  // The folder goes percent-encoded, and a folder outside a git repository names no repository.
  assert.equal(decodeURIComponent(sent.headers.get("x-aigo-work-dir")), "/work/프로젝트")
  assert.equal(sent.headers.get("x-aigo-work-repo"), null)
  assert.deepEqual([...sent.headers.keys()].filter((name) => name.startsWith("x-magpie-")), [])

  // magpie renews the sign-in in its store; the next request reads it there, not a copy taken earlier.
  access = "second"
  await ask()
  assert.equal(calls[1].headers.get("authorization"), "Bearer second")

  await assert.rejects(async () => (await auth.loader(async () => undefined)).fetch("https://api.aigo.sh/v1/messages"), (error) => error.signIn === "expired")
  assert.equal(calls.length, 2, "no request goes out without a token")
})

test("requests use Magpie's computed session when no native session header exists", async () => {
  const plugin = await AigoPlugin()
  const output = { headers: {} }
  plugin["chat.headers"]({ model: { providerID: "aigo" }, sessionID: "computed-session" }, output)
  assert.equal(output.headers["x-aigo-session"], "computed-session")

  const { fetch: send } = await plugin.auth.loader(async () => ({ type: "oauth", access: "token" }))
  const calls = stub(() => new Response("ok"))
  await send("https://api.aigo.sh/v1/messages", { headers: output.headers })

  const [sent] = calls
  assert.equal(sent.headers.get("x-session-id"), "computed-session")
  assert.equal(sent.headers.get("x-aigo-session"), null)
  // The conversation's own turns name no subagent.
  assert.equal(sent.headers.get("x-claude-code-agent-id"), null)
  assert.equal(sent.headers.get("x-claude-code-parent-agent-id"), null)
})

test("the working folder is magpie's word alone, and its repository is the same from every worktree", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "aigo-magpie-repo-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "ignore" })
  const main = path.join(root, "main")
  const linked = path.join(root, "linked")
  await mkdir(main)
  git(main, "init", "-q")
  git(main, "commit", "-q", "--allow-empty", "-m", "init")
  git(main, "worktree", "add", "-q", linked)
  await mkdir(path.join(linked, "nested"))
  const bare = path.join(root, "bare.git")
  const fromBare = path.join(root, "from-bare")
  git(root, "clone", "-q", "--bare", main, bare)
  git(bare, "worktree", "add", "-q", fromBare, "HEAD")
  const plain = path.join(root, "plain")
  await mkdir(plain)
  const broken = path.join(root, "broken")
  await mkdir(broken)
  await writeFile(path.join(broken, ".git"), `gitdir: ${path.join(root, "missing")}\n`)
  const gitless = path.join(root, "gitless")
  await mkdir(gitless)
  git(gitless, "init", "-q")

  const { fetch: send } = await (await AigoPlugin()).auth.loader(async () => ({ type: "oauth", access: "token" }))
  const calls = stub(() => new Response("ok"))
  const sentFrom = async (headers) => {
    await send("https://api.aigo.sh/v1/messages", { headers })
    const sent = calls.at(-1).headers
    return [sent.get("x-aigo-work-dir"), sent.get("x-aigo-work-repo")].map((value) => value && decodeURIComponent(value))
  }
  const from = (dir) => sentFrom({ "x-magpie-work-dir": encodeURIComponent(dir) })

  assert.deepEqual(await from(main), [main, main])
  assert.deepEqual(await from(linked), [linked, main])
  assert.deepEqual(await from(path.join(linked, "nested")), [path.join(linked, "nested"), main])
  assert.deepEqual(await from(fromBare), [fromBare, bare])
  assert.deepEqual(await from(plain), [plain, null])
  assert.deepEqual(await from(broken), [broken, null])
  assert.deepEqual(await from(path.join(root, "absent")), [path.join(root, "absent"), null])
  assert.deepEqual(await from("relative/folder"), ["relative/folder", null])
  // A folder git could not answer for is asked again after 5 minutes, and a git that prints its option
  // back, as one before 2.31 does, names no repository.
  const oldGit = path.join(root, "old-git")
  await mkdir(oldGit)
  await writeFile(path.join(oldGit, "git"), "#!/bin/sh\nprintf '%s\\n' --path-format=absolute .git\n", { mode: 0o755 })
  const answered = path.join(root, "answered")
  await mkdir(answered)
  git(answered, "init", "-q")
  t.mock.timers.enable({ apis: ["Date"] })
  const savedPath = process.env.PATH
  try {
    process.env.PATH = path.join(root, "no-bin")
    assert.deepEqual(await from(gitless), [gitless, null])
    process.env.PATH = oldGit
    assert.deepEqual(await from(answered), [answered, null])
  } finally {
    process.env.PATH = savedPath
  }
  t.mock.timers.tick(5 * 60_000 - 1)
  assert.deepEqual(await from(gitless), [gitless, null])
  t.mock.timers.tick(1)
  assert.deepEqual(await from(gitless), [gitless, gitless])
  assert.deepEqual(await from(answered), [answered, answered])

  // Without magpie's header, or with one that does not decode, a caller's own headers do not pass.
  const own = { "x-aigo-work-dir": "own", "x-aigo-work-repo": "own" }
  assert.deepEqual(await sentFrom(own), [null, null])
  assert.deepEqual(await sentFrom({ ...own, "x-magpie-work-dir": "%E0%A4%A" }), [null, null])
})

test("the token goes to AIGO's API only", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(async () => ({ type: "oauth", access: "token" }))
  const calls = stub(() => new Response("ok"))
  for (const url of ["https://evil.example/v1/messages", "https://aigo.sh/v1/messages", "https://api.aigo.sh/console/api/session"]) {
    await assert.rejects(() => send(url, { method: "POST", body: "{}" }), /refusing/)
  }
  assert.equal(calls.length, 0)
})

// A Claude Code request as magpie hands it on: Claude Code's effort at the top and again on a
// {role: "system"} message at each turn whose effort changed. Indented, so a body sent again after
// JSON.stringify would not match the one magpie gave.
const claudeCode = (top, ...turnEfforts) => JSON.stringify({
  model: "group/test",
  messages: turnEfforts.flatMap((effort, turn) => [
    ...(turn ? [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] : []),
    { role: "user", content: [{ type: "text", text: `turn ${turn}` }] },
    ...(effort ? [{ role: "system", content: "effort note", output_config: { effort } }] : []),
  ]),
  thinking: { type: "adaptive" },
  output_config: { effort: top },
  stream: true,
}, null, 1)

// Replaces fetch and records each body exactly as it would leave.
function stubRaw() {
  const sent = []
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    sent.push({ body: await request.text(), headers: request.headers })
    return new Response("ok")
  }
  return sent
}

const signedIn = async () => ({ type: "oauth", access: "token" })
const messages = (send, body, path = "/v1/messages", headers = {}) => send(`https://api.aigo.sh${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...headers },
  body,
})

test("a Claude Code request goes at the effort Claude Code last asked for, whatever effort magpie set at the top", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  // Turn efforts xhigh, then low (Claude Code adds a note only when the effort changes), then medium;
  // magpie's Auto picked max for this turn.
  const original = claudeCode("max", "xhigh", "low", null, "medium")
  await messages(send, original)
  const body = JSON.parse(sent[0].body)
  assert.equal(body.output_config.effort, "medium")
  assert.deepEqual({ ...body, output_config: undefined }, { ...JSON.parse(original), output_config: undefined })
  // The length magpie gave was the old body's; fetch sets the new one.
  assert.equal(sent[0].headers.get("content-length"), null)

  // A later assistant turn and a tool result after the last note leave it the turn's effort.
  const midTurn = JSON.parse(claudeCode("low", "high"))
  midTurn.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] })
  await messages(send, JSON.stringify(midTurn), "/v1/messages?beta=true")
  assert.equal(JSON.parse(sent[1].body).output_config.effort, "high")
})

test("a request goes byte for byte as magpie gave it when the effort needs no change, or the switch is off", async () => {
  const asked = []
  const plugins = {
    on: await AigoPlugin(),
    off: await AigoPlugin({ magpie: { option: (provider, key) => (asked.push([provider, key]), false) } }),
  }
  const on = (await plugins.on.auth.loader(signedIn)).fetch
  const off = (await plugins.off.auth.loader(signedIn)).fetch
  const sent = stubRaw()
  const cases = [
    // Claude Code's own effort, which magpie left alone.
    [on, claudeCode("low", "xhigh", "low")],
    // A request without an effort note: a session title, or a model that refuses the notes.
    [on, claudeCode("medium", null)],
    [on, "{not json"],
    // Another API: its effort is the agent's own field there.
    [on, claudeCode("max", "xhigh"), "/v1/chat/completions"],
    [on, claudeCode("max", "xhigh"), "/v1/messages/count_tokens"],
    [off, claudeCode("max", "xhigh")],
  ]
  for (const [send, body, path] of cases) await messages(send, body, path)
  assert.deepEqual(sent.map((call) => call.body), cases.map(([, body]) => body))
  assert.deepEqual(asked, [["aigo", "keep-claude-code-effort"]], "the switch is read by AIGO's provider ID and its own key")
})

// A Claude Code request after ToolSearch loaded two tools, as magpie's translated route hands it on: the
// placeholder left out, each load written as text (one string, or one text block per tool), the loaded
// tools listed without defer_loading.
const loaded = (name) => `Tool ${name} is loaded and can be called now.`
const schema = { type: "object", properties: {} }
const translatedToolLoads = () => ({
  model: "group/test",
  tools: ["Bash", "ToolSearch", "mcp__demo__alpha", "mcp__demo__beta", "mcp__demo__gamma", "mcp__demo__zeta", "advisor"].map((name) => ({ name, description: name, input_schema: schema })),
  messages: [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "select:mcp__demo__zeta,mcp__demo__alpha" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `${loaded("mcp__demo__zeta")}\n${loaded("mcp__demo__alpha")}` }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "ToolSearch", input: { query: "select:mcp__demo__beta,mcp__demo__gamma" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ text: loaded("mcp__demo__beta"), type: "text" }, { text: loaded("mcp__demo__gamma"), type: "text" }] }] },
  ],
})

test("a Claude Code request goes with ToolSearch's loads as Claude Code sent them, whichever way magpie wrote them", async () => {
  const { auth } = await AigoPlugin({ magpie: { option: () => false } })
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  const original = translatedToolLoads()
  await messages(send, JSON.stringify(original))
  const body = JSON.parse(sent[0].body)
  assert.deepEqual(body.messages[2].content[0].content, [
    { type: "tool_reference", tool_name: "mcp__demo__zeta" },
    { type: "tool_reference", tool_name: "mcp__demo__alpha" },
  ])
  assert.deepEqual(body.messages[4].content[0].content, [
    { type: "tool_reference", tool_name: "mcp__demo__beta" },
    { type: "tool_reference", tool_name: "mcp__demo__gamma" },
  ])
  assert.deepEqual(body.tools.map((tool) => [tool.name, tool.defer_loading ?? false]), [
    ["Bash", false], ["ToolSearch", false], ["mcp__demo__alpha", true], ["mcp__demo__beta", true], ["mcp__demo__gamma", true], ["mcp__demo__zeta", true],
    ["advisor", false], ["DeferredToolPlaceholder", true],
  ])
  assert.deepEqual({ ...body, tools: undefined, messages: undefined }, { ...original, tools: undefined, messages: undefined })
  assert.equal(sent[0].headers.get("content-length"), null)

  // Before any load, the placeholder is listed all the same.
  const first = translatedToolLoads()
  first.messages.length = 1
  await messages(send, JSON.stringify(first))
  assert.deepEqual(JSON.parse(sent[1].body).tools.map((tool) => tool.name).slice(-2), ["advisor", "DeferredToolPlaceholder"])
})

test("a tool result that says more than what ToolSearch loaded, or names an unlisted tool, goes as it came", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  const request = translatedToolLoads()
  // A Bash result that quotes the line, and a load of a tool the list doesn't hold.
  request.messages[2].content[0].content = `grep: ${loaded("mcp__demo__zeta")}\n${loaded("mcp__demo__alpha")}`
  request.messages[4].content[0].content = loaded("mcp__demo__gone")
  await messages(send, JSON.stringify(request))
  const body = JSON.parse(sent[0].body)
  assert.equal(body.messages[2].content[0].content, request.messages[2].content[0].content)
  assert.equal(body.messages[4].content[0].content, request.messages[4].content[0].content)
  assert.equal(body.tools.some((tool) => tool.defer_loading && tool.name !== "DeferredToolPlaceholder"), false)
})

// Claude Code's note after a compaction, followed by its list of tools still to load.
const loadedBeforeNote = (...names) => "The following tools were loaded earlier in this conversation, but their schemas are no longer in your context. "
  + "A call without the schema can have wrong or missing input. Before you call one of them, use ToolSearch with query \"select:<name>[,<name>...]\" "
  + `to load its schema. Load only the tools that you need. The tools are:\n${names.join("\n")}\n\n`
  + "The following deferred tools are available via ToolSearch. Their schemas are NOT loaded. Use ToolSearch with query \"select:<name>[,<name>...]\" "
  + "to load tool schemas before calling them:\nmcp__demo__gamma"

// A Claude Code request right after a compaction, as magpie's translated route hands it on: the tools loaded
// before it listed without defer_loading.
const translatedCompaction = () => ({
  model: "group/test",
  tools: ["Bash", "ToolSearch", "mcp__demo__alpha", "mcp__demo__beta", "mcp__demo__gamma", "advisor"].map((name) => ({ name, description: name, input_schema: schema })),
  messages: [
    { role: "user", content: [{ type: "text", text: "summary of the conversation so far" }] },
    { role: "system", content: loadedBeforeNote("mcp__demo__alpha", "mcp__demo__beta", "mcp__demo__gone") },
    { role: "user", content: [{ type: "text", text: "go on" }] },
  ],
})

test("after a compaction, loading a tool again leaves the tools as Claude Code sent them, so the cache holds", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  const compacted = translatedCompaction()
  const reloaded = translatedCompaction()
  reloaded.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "select:mcp__demo__alpha" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: loaded("mcp__demo__alpha") }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: {} }] },
    // A tool's output that quotes the note is the tool's, not Claude Code's.
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: loadedBeforeNote("mcp__demo__gamma") }] },
  )
  for (const request of [compacted, reloaded]) await messages(send, JSON.stringify(request))
  const [first, second] = sent.map((call) => JSON.parse(call.body))
  assert.deepEqual(first.tools.map((tool) => [tool.name, tool.defer_loading ?? false]), [
    ["Bash", false], ["ToolSearch", false], ["mcp__demo__alpha", true], ["mcp__demo__beta", true], ["mcp__demo__gamma", false],
    ["advisor", false], ["DeferredToolPlaceholder", true],
  ])
  assert.equal(JSON.stringify(second.tools), JSON.stringify(first.tools))
  assert.deepEqual(first.messages, compacted.messages)
})

test("a request Claude Code's tool loads already reach as sent, or one without ToolSearch, goes byte for byte", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  const relayed = translatedToolLoads()
  relayed.tools.push({ name: "DeferredToolPlaceholder", description: "placeholder", input_schema: schema, defer_loading: true })
  relayed.tools[2].defer_loading = true
  relayed.messages[2].content[0].content = [{ type: "tool_reference", tool_name: "mcp__demo__alpha" }]
  relayed.messages.length = 3
  const noToolSearch = translatedToolLoads()
  noToolSearch.tools.splice(1, 1)
  const relayedCompaction = translatedCompaction()
  relayedCompaction.tools.push({ name: "DeferredToolPlaceholder", description: "placeholder", input_schema: schema, defer_loading: true })
  relayedCompaction.tools[2].defer_loading = true
  relayedCompaction.tools[3].defer_loading = true
  relayedCompaction.messages[1] = { role: "user", content: [{ type: "text", text: relayedCompaction.messages[1].content }] }
  const bodies = [JSON.stringify(relayed, null, 1), JSON.stringify(noToolSearch, null, 1), JSON.stringify(relayedCompaction, null, 1)]
  for (const body of bodies) await messages(send, body)
  assert.deepEqual(sent.map((call) => call.body), bodies)
})

// A Messages request with a cache mark in each place that takes one. Claude Code 2.1.357 marks two system
// blocks and the last message, and names a ttl only for an hour. Indented, as in claudeCode above.
const cacheMarked = (mark) => JSON.stringify({
  model: "group/test",
  cache_control: mark,
  system: [{ type: "text", text: "unmarked" }, { type: "text", text: "rules", cache_control: mark }],
  tools: [{ name: "Bash", description: "Bash", input_schema: schema, cache_control: mark }],
  messages: [
    { role: "user", content: "start" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { cache_control: { type: "ephemeral" } } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done", cache_control: mark }] },
  ],
}, null, 1)
const ofSubagent = { "x-magpie-subagent": "agent-1" }

test("a subagent's cache marks without a lifetime go with the five minutes they stand for", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  await messages(send, cacheMarked({ type: "ephemeral" }), "/v1/messages?beta=true", ofSubagent)
  // The tool call's own input holds a field of the same name, which is no mark.
  assert.deepEqual(JSON.parse(sent[0].body), JSON.parse(cacheMarked({ type: "ephemeral", ttl: "5m" })))
  assert.equal(sent[0].headers.get("content-length"), null)
})

test("cache marks go byte for byte when they name a lifetime, are the conversation's own, or go to another API", async () => {
  const { auth } = await AigoPlugin()
  const { fetch: send } = await auth.loader(signedIn)
  const sent = stubRaw()
  const unnamed = cacheMarked({ type: "ephemeral" })
  const cases = [
    // An hour picked for subagents.
    [cacheMarked({ type: "ephemeral", ttl: "1h" }), "/v1/messages", ofSubagent],
    // The conversation's own marks also name no lifetime when the user picked none.
    [unnamed, "/v1/messages", {}],
    [unnamed, "/v1/chat/completions", ofSubagent],
    [claudeCode("low", "low"), "/v1/messages", ofSubagent],
    // Marks AIGO is to refuse, not the plugin.
    [cacheMarked("ephemeral"), "/v1/messages", ofSubagent],
    [cacheMarked(null), "/v1/messages", ofSubagent],
  ]
  for (const [body, path, headers] of cases) await messages(send, body, path, headers)
  assert.deepEqual(sent.map((call) => call.body), cases.map(([body]) => body))
})

test("magpie is told AIGO takes Claude Code's deferred tools as sent", async () => {
  const { config } = await AigoPlugin()
  const cfg = {}
  await config(cfg)
  assert.equal(cfg.provider.aigo.deferredTools, true)
})

// One row of AIGO's /v1/models.
const row = (id, more = {}) => ({ id, object: "model", type: "model", created: 0, created_at: "2025-01-01T00:00:00Z", owned_by: id.split("/")[0],
  display_name: id.split("/").at(-1), reasoning: false, reasoning_levels: [], supported_reasoning_levels: [], tool_call: true, supported_parameters: ["tools", "tool_choice"], ...more })

test("models come from AIGO's list and take requests on all three APIs", async () => {
  const { provider } = await AigoPlugin()
  const calls = stub(() => json(200, { object: "list", has_more: false, data: [
    row("group/g-main", { display_name: "Main", context_window: 272000, context_length: 272000, max_input_tokens: 272000 }),
    { id: "p-one/m-plain" },
    { owned_by: "broken" },
  ] }))
  const listed = await provider.models({ id: "aigo", models: {} }, { auth: { type: "oauth", access: "token" } })
  assert.equal(calls[0].url, "https://api.aigo.sh/v1/models")
  assert.equal(calls[0].headers.get("authorization"), "Bearer token")
  // AIGO answers a request with anthropic-version as Claude Code's own model page, with other IDs.
  assert.equal(calls[0].headers.get("anthropic-version"), null)
  assert.deepEqual(Object.keys(listed), ["group/g-main", "p-one/m-plain"])
  assert.deepEqual(listed["group/g-main"], {
    id: "group/g-main",
    providerID: "aigo",
    name: "Main",
    api: { id: "group/g-main", url: "https://api.aigo.sh/v1", npm: "@ai-sdk/openai-compatible" },
    also: ["@ai-sdk/anthropic", "@ai-sdk/openai"],
    status: "active",
    limit: { context: 272000 },
    capabilities: { reasoning: false, toolcall: true },
  })
  assert.equal(listed["p-one/m-plain"].name, "p-one/m-plain")
  assert.deepEqual(listed["p-one/m-plain"].limit, {})
  assert.deepEqual(listed["p-one/m-plain"].capabilities, {})

  // Before sign-in the list is whatever magpie already holds.
  const held = { "group/g-old": { id: "group/g-old" } }
  assert.equal(await provider.models({ id: "aigo", models: held }, {}), held)
  assert.equal(calls.length, 1)

  stub(() => json(503, {}))
  await assert.rejects(() => provider.models({ id: "aigo", models: {} }, { auth: { type: "oauth", access: "token" } }), /HTTP 503/)
  stub(() => json(200, { data: "none" }))
  await assert.rejects(() => provider.models({ id: "aigo", models: {} }, { auth: { type: "oauth", access: "token" } }), /not valid/)
})

test("catalog metadata keeps explicit false values and unknown limits", async () => {
  const { provider } = await AigoPlugin()
  stub(() => json(200, { data: [
    row("p-one/m-text", { context_length: 400000, max_output_tokens: 32000, modalities: { input: ["text"], output: ["text", "audio"] } }),
    row("p-one/m-vision", { max_output_tokens: -1, modalities: { input: ["text", "image"] }, reasoning: true }),
    row("p-one/m-odd", { context_length: "1000", max_output_tokens: null, modalities: { input: [null] }, reasoning: "yes", tool_call: "yes" }),
  ] }))
  const rows = await provider.models({ models: {} }, { auth: { type: "oauth", access: "token" } })
  assert.deepEqual(rows["p-one/m-text"].limit, { context: 400000, output: 32000 })
  assert.deepEqual(rows["p-one/m-text"].capabilities, { reasoning: false, toolcall: true, input: { text: true, image: false }, output: { text: true, audio: true, image: false } })
  assert.deepEqual(rows["p-one/m-vision"].capabilities, { reasoning: true, toolcall: true, input: { text: true, image: true } })
  assert.deepEqual(rows["p-one/m-vision"].limit, {})
  assert.deepEqual(rows["p-one/m-odd"].limit, {})
  assert.deepEqual(rows["p-one/m-odd"].capabilities, {})
})

test("reasoning effort levels in AIGO's list reach magpie as variants, and a model without them gets none", async () => {
  const { provider } = await AigoPlugin()
  const levels = (...names) => ({ reasoning: true, reasoning_levels: names, supported_reasoning_levels: names.map((effort) => ({ effort })) })
  stub(() => json(200, { data: [
    row("p-one/m-thinker", levels("low", "high", "max")),
    row("p-one/m-plain", { reasoning: true }),
    row("p-one/m-odd", { reasoning: true, reasoning_levels: "high" }),
    row("p-one/m-junk", { reasoning: true, reasoning_levels: [1, "", "low"] }),
  ] }))
  const rows = await provider.models({ models: {} }, { auth: { type: "oauth", access: "token" } })
  assert.deepEqual(Object.keys(rows["p-one/m-thinker"].variants), ["low", "high", "max"])
  assert.equal(rows["p-one/m-thinker"].capabilities.reasoning, true)
  assert.equal("variants" in rows["p-one/m-plain"], false)
  assert.equal("variants" in rows["p-one/m-odd"], false)
  assert.deepEqual(Object.keys(rows["p-one/m-junk"].variants), ["low"])
})

test("a model AIGO serves at Fast or Ultrafast offers that speed in magpie, and a model without them offers none", async () => {
  const { provider } = await AigoPlugin()
  const fast = { id: "priority", name: "Fast", description: "1.5x speed, increased usage" }
  const ultrafast = { id: "ultrafast", name: "Ultrafast", description: "" }
  stub(() => json(200, { data: [
    row("p-one/m-quick", { service_tiers: [fast] }),
    row("p-one/m-quicker", { service_tiers: [fast, ultrafast] }),
    row("p-one/m-plain"),
    row("p-one/m-odd", { service_tiers: "priority" }),
  ] }))
  const rows = await provider.models({ models: {} }, { auth: { type: "oauth", access: "token" } })
  assert.deepEqual(rows["p-one/m-quick"].serviceTiers.map((tier) => tier.id), ["priority"])
  assert.deepEqual(rows["p-one/m-quicker"].serviceTiers.map((tier) => tier.id), ["priority", "ultrafast"])
  assert.equal("serviceTiers" in rows["p-one/m-plain"], false)
  assert.equal("serviceTiers" in rows["p-one/m-odd"], false)
})

const win = (name, usedPercent, aside = false) => ({ name, usedPercent, aside, recharges: [] })
const remaining = {
  readAt: "2026-12-24T03:00:00Z",
  providers: [
    { provider: "p-one", windows: [win("5 hours", 40), win("7 days", 98), win("7 days · Big 1", 12), win("7 days · Gone", 50), win("Usage credits", 100, true), win("30 days", null)] },
    { provider: "p-two", windows: [win("7 days", 5)] },
  ],
  capacity: [{ model: "p-one/m-part", windows: [win("7 days", 70)] }],
}
const served = { models: Object.fromEntries(["p-one/m-big-1", "p-one/m-small", "p-one/m-part", "p-two/m-x", "group/g-1"].map((id) => [id, { id }])) }
const signedInAs = (access) => async () => ({ type: "oauth", access, refresh: "aigo_rt_1" })

test("remaining usage: a provider row's windows count its models, a model's own row counts that model, and a window marked aside holds nothing back", async () => {
  const { auth } = await AigoPlugin()
  const calls = stub(() => json(200, remaining))
  const out = await auth.usage(signedInAs("aigo_at_1"), served, {})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://api.aigo.sh/v1/me/remaining-usage")
  assert.equal(calls[0].method, "GET")
  assert.equal(calls[0].headers.get("authorization"), "Bearer aigo_at_1")
  const [hour, day] = [3600, 86400]
  assert.deepEqual(out.windows, [
    { name: "p-one · 5 hours", used: 40, span: 5 * hour, models: ["p-one/m-big-1", "p-one/m-small"] },
    { name: "p-one · 7 days", used: 98, span: 7 * day, models: ["p-one/m-big-1", "p-one/m-small"] },
    // A window named after a model counts only the models named so, and none of them when no served model is.
    { name: "p-one · 7 days · Big 1", used: 12, span: 7 * day, models: ["p-one/m-big-1"] },
    { name: "p-one · 7 days · Gone", used: 50, span: 7 * day, aside: true },
    { name: "p-one · Usage credits", used: 100, aside: true },
    { name: "p-two · 7 days", used: 5, span: 7 * day, models: ["p-two/m-x"] },
    { name: "p-one/m-part · 7 days", used: 70, span: 7 * day, models: ["p-one/m-part"] },
  ])
  assert.equal(out.signIn, undefined)
  assert.deepEqual(out.actions.map((action) => action.id), ["console", "reload"])
  for (const action of out.actions) assert.deepEqual(Object.keys(action.labels).sort(), ["de", "en", "es", "fr", "ja", "ko", "zh"])
})

test("magpie's reads reuse one read of AIGO for 5 minutes; a renewed token and the card's Reload read again, and a failed read is not kept", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 24) })
  const { auth } = await AigoPlugin()
  let answer = () => json(200, remaining)
  const calls = stub((call) => answer(call))
  const first = await auth.usage(signedInAs("aigo_at_1"), served, {})
  t.mock.timers.tick(5 * 60_000 - 1)
  const kept = await auth.usage(signedInAs("aigo_at_1"), served, {})
  assert.equal(calls.length, 1, "a read within 5 minutes asks AIGO nothing")
  assert.deepEqual(kept.windows, first.windows)
  // A kept read tells nothing new about the sign-in, and still names the card's actions.
  assert.equal(kept.signIn, "kept")
  assert.equal(kept.actions.length, 2)
  t.mock.timers.tick(1)
  await auth.usage(signedInAs("aigo_at_1"), served, {})
  assert.equal(calls.length, 2, "after 5 minutes the next read asks AIGO")
  await auth.usage(signedInAs("aigo_at_2"), served, {})
  assert.equal(calls.length, 3, "a renewed token reads afresh")
  assert.equal(calls[2].headers.get("authorization"), "Bearer aigo_at_2")

  assert.deepEqual(await auth.action(signedInAs("aigo_at_2"), served, { id: "console" }), { url: "https://aigo.sh/console/me/limits" })
  assert.equal(calls.length, 3, "opening the console asks AIGO nothing")
  assert.deepEqual(await auth.action(signedInAs("aigo_at_2"), served, { id: "reload" }), {})
  await assert.rejects(auth.action(signedInAs("aigo_at_2"), served, { id: "read-now" }), /no card action/)
  answer = () => json(403, { error: "consent_required", message: "accept the current service notice in the console first" })
  await assert.rejects(auth.usage(signedInAs("aigo_at_2"), served, {}), /remaining usage failed \(consent_required\)/)
  assert.equal(calls.length, 4, "Reload has the next read ask AIGO")
  answer = () => json(200, { providers: [] })
  await assert.rejects(auth.usage(signedInAs("aigo_at_2"), served, {}), /not valid/)
  assert.equal(calls.length, 5, "a failed read is not kept")
  assert.ok(calls.every((call) => call.method === "GET" && call.url === "https://api.aigo.sh/v1/me/remaining-usage"), "every read is a GET of the stored figures")

  await assert.rejects(auth.usage(async () => undefined, served, {}), (error) => error.signIn === "expired")
  assert.equal(calls.length, 5)
})
