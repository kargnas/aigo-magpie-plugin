// AIGO (https://api.aigo.sh) as a magpie provider. It signs in with AIGO's device flow, leaves
// renewing the rotating tokens to magpie (auth.refresh), sends every request with the current
// access token and the session, subagent and working folder magpie names, and reads the remaining usage
// AIGO stored.
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { startDashboard } from "./dashboard.mjs"

const ID = "aigo"
const ORIGIN = "https://api.aigo.sh"
// AIGO answers the API and the console on separate hosts. A member approves a sign-in on the console.
const CONSOLE_ORIGIN = "https://aigo.sh"
const BASE = `${ORIGIN}/v1`
const SESSION_FALLBACK_HEADER = "x-aigo-session"
const SUBAGENT_HEADERS = [["x-magpie-subagent", "x-claude-code-agent-id"], ["x-magpie-parent-subagent", "x-claude-code-parent-agent-id"]]
const WORK_DIR_HEADER = "x-aigo-work-dir"
const WORK_REPO_HEADER = "x-aigo-work-repo"
// AIGO keeps one device session per (member, client, device ID). Its own client ID keeps this
// plugin's sessions apart from a CLI's, so signing in here never logs a CLI out.
const CLIENT_ID = "magpie"
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
const NPM = "@ai-sdk/openai-compatible"
// AIGO's API takes Chat Completions, Messages and Responses alike. Listing all three has magpie send each
// agent's request in the protocol the agent wrote it in.
const ALSO = ["@ai-sdk/anthropic", "@ai-sdk/openai"]
const LOCALES = Object.fromEntries(readdirSync(new URL("./locales/", import.meta.url))
  .filter((file) => file.endsWith(".json"))
  .map((file) => [file.slice(0, -5), JSON.parse(readFileSync(new URL(`./locales/${file}`, import.meta.url), "utf8"))]))
const labelsOf = (key) => Object.fromEntries(Object.entries(LOCALES).map(([lang, strings]) => [lang, strings[key]]))
const SIGN_IN_LABELS = labelsOf("signInLabel")
const KEEP_EFFORT = "keep-claude-code-effort"
const KEEP_EFFORT_LABELS = labelsOf("keepEffortLabel")
const KEEP_EFFORT_DESCRIPTIONS = labelsOf("keepEffortDescription")
const CARD_ACTIONS = [["console", "consoleAction"], ["reload", "reloadAction"]]
  .map(([id, key]) => ({ id, label: LOCALES.en[key], labels: labelsOf(key) }))
const PAGE_PORT = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie.page.service.port
let dashboard
const OS_NAMES = { aix: "AIX", android: "Android", darwin: "macOS", freebsd: "FreeBSD", linux: "Linux", openbsd: "OpenBSD", sunos: "SunOS", win32: "Windows" }

// magpie marks an account as needing a new sign-in only for an error whose signIn is "expired".
class SignInExpired extends Error {
  constructor(reason) {
    super(`AIGO: ${reason}. Sign in again.`)
    this.signIn = "expired"
  }
}

// AIGO refuses a sign-in whose device details are empty, too long or hold control characters.
function bounded(value, maximum) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").trim().slice(0, maximum) || "unknown"
}

function systemInfo() {
  return {
    hostname: bounded(os.hostname(), 255),
    os_name: bounded(OS_NAMES[os.platform()] ?? os.platform(), 32),
    os_version: bounded(os.release(), 128),
    os_arch: bounded(os.arch(), 32),
  }
}

// One device ID per computer and home folder: signing in again here updates the same AIGO device,
// and the name given to it on the AIGO console, instead of adding a device each time.
function deviceId() {
  return createHash("sha256").update(["aigo-magpie-plugin", os.hostname(), os.homedir()].join("\0")).digest("base64url")
}

async function post(path, body, signal) {
  const res = await fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
  })
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) }
}

function tokens(body) {
  if (typeof body?.access_token !== "string" || typeof body.refresh_token !== "string" || !(body.expires_in > 0)) {
    throw new Error("AIGO: the token response is not valid")
  }
  return { access: body.access_token, refresh: body.refresh_token, expires: Date.now() + body.expires_in * 1000 }
}

// The browser goes to AIGO's own approval page only, whatever the response says.
function approvalURL(value) {
  try {
    const url = new URL(value)
    return url.origin === CONSOLE_ORIGIN && url.pathname === "/console/cli-auth" ? url.href : null
  } catch {
    return null
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

async function poll(grant, verifier, signal) {
  const deadline = Date.now() + grant.expires_in * 1000
  let interval = (grant.interval > 0 ? grant.interval : 5) * 1000
  while (Date.now() < deadline) {
    await sleep(interval, signal)
    const res = await post("/cli/oauth/token", { client_id: CLIENT_ID, grant_type: DEVICE_GRANT, device_code: grant.device_code, code_verifier: verifier }, signal)
    if (res.ok) return { type: "success", ...tokens(res.body) }
    const error = res.body?.error
    // A 5xx is AIGO being redeployed or busy; the approval still stands, so keep polling.
    if (error === "authorization_pending" || res.status >= 500) continue
    if (error === "slow_down") {
      interval += 5000
      continue
    }
    return { type: "failed", error: `AIGO: sign-in failed (${error ?? `HTTP ${res.status}`})` }
  }
  return { type: "failed", error: "AIGO: the sign-in code expired. Start the sign-in again." }
}

async function authorize(_inputs, { signal } = {}) {
  const verifier = randomBytes(32).toString("base64url")
  const res = await post("/cli/oauth/device_authorization", {
    client_id: CLIENT_ID,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    device_id: deviceId(),
    system_info: systemInfo(),
  }, signal)
  const grant = res.body
  if (!res.ok) throw new Error(`AIGO: sign-in could not start (${grant?.error ?? `HTTP ${res.status}`})`)
  const url = approvalURL(grant?.verification_uri_complete)
  if (!url || typeof grant.device_code !== "string" || typeof grant.user_code !== "string" || !(grant.expires_in > 0)) {
    throw new Error("AIGO: the sign-in response is not valid")
  }
  let pending
  return {
    url,
    method: "auto",
    instructions: `Sign in to the AIGO console in your browser, check that it shows this code, and approve the sign-in. Code: ${grant.user_code}`,
    callback(_code, { signal: wait } = {}) {
      pending ??= poll(grant, verifier, wait).catch((error) => ({ type: "failed", error: error?.message ?? String(error) }))
      return pending
    },
  }
}

async function refresh(auth) {
  if (auth?.type !== "oauth" || typeof auth.refresh !== "string") return undefined
  const res = await post("/cli/oauth/token", { client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: auth.refresh })
  if (res.ok) return tokens(res.body)
  // invalid_grant: the refresh token was already spent, the device was signed out on the AIGO
  // console, or the member was disabled. Any other answer keeps the sign-in for a later retry.
  if (res.body?.error === "invalid_grant") throw new SignInExpired("the sign-in was revoked or replaced")
  throw new Error(`AIGO: token refresh failed (${res.body?.error ?? `HTTP ${res.status}`})`)
}

function sessionFrom(headers) {
  return headers.get("x-magpie-session") || headers.get(SESSION_FALLBACK_HEADER) || ""
}

// magpie names the folder the agent says it works in, percent-encoded, and leaves the header out when the
// agent says none.
function workDirFrom(headers) {
  try {
    return decodeURIComponent(headers.get("x-magpie-work-dir") ?? "")
  } catch {
    return ""
  }
}

const GIT_TIMEOUT_MS = 2000
const GIT_RETRY_MS = 5 * 60_000
const repositories = new Map()

// Every worktree of a repository shares one common git dir, so AIGO counts their requests as one project.
// A common dir with a dot name (.git, .bare) lies in the folder that names the repository. A bare
// repository and a submodule's module dir name it themselves. A git before 2.31 prints the option back
// instead of an absolute path, and names no repository.
function askGit(dir) {
  return new Promise((resolve) => {
    try {
      execFile("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
        const commonDir = error ? "" : stdout.trim()
        if (!path.isAbsolute(commonDir) || commonDir.includes("\n")) return resolve("")
        resolve(path.basename(commonDir).startsWith(".") ? path.dirname(commonDir) : commonDir)
      })
    } catch {
      resolve("")
    }
  })
}

// git runs once for a folder with a repository. A folder without one is asked again after GIT_RETRY_MS,
// so a slow git or a later `git init` does not leave the folder without its repository.
function repositoryOf(dir) {
  const kept = repositories.get(dir)
  if (kept && Date.now() < kept.askAgainAt) return kept.repository
  const asked = { repository: askGit(dir), askAgainAt: Infinity }
  asked.repository.then((found) => {
    if (!found) asked.askAgainAt = Date.now() + GIT_RETRY_MS
  })
  repositories.set(dir, asked)
  return asked.repository
}

// A group's effort in magpie (Auto, a member's fixed effort, a rule) changes only output_config.effort
// at the top of an Anthropic Messages request, which costs the conversation its prompt cache. Claude
// Code sends its own effort at the top and again as the output_config of a {role: "system"} message at
// each turn whose effort changed, and the last of those is the effort it asked for this turn. The top's
// effort is put back to it, as Claude Code sent it; a request without such a message (a session title,
// a model that refuses them) goes as it came.
function withClaudeCodeEffort(request) {
  const effort = request.messages.findLast((message) => typeof message?.output_config?.effort === "string")?.output_config.effort
  if (!effort || request.output_config?.effort === effort) return false
  request.output_config = { ...request.output_config, effort }
  return true
}

const LOADED_TOOL = /^Tool (\S+) is loaded and can be called now\.$/
// Claude Code lists this from its first request on: the first deferred tool in a request changes the prompt
// the cache is keyed on, so without it the first ToolSearch load restarts the cache.
const DEFERRED_PLACEHOLDER = {
  name: "DeferredToolPlaceholder",
  description: "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
  input_schema: { type: "object", properties: {} },
  defer_loading: true,
}

// The tools a tool result says ToolSearch loaded, when it says nothing else: magpie writes the lines as one
// string or as one text block each.
function loadedTools(content) {
  const texts = typeof content === "string" ? [content]
    : Array.isArray(content) && content.length > 0 && content.every((block) => block?.type === "text" && typeof block.text === "string")
      ? content.map((block) => block.text)
      : []
  const names = texts.flatMap((text) => text.split("\n")).map((line) => LOADED_TOOL.exec(line)?.[1])
  return names.length > 0 && names.every(Boolean) ? names : undefined
}

// After compacting a conversation, Claude Code keeps the tools ToolSearch had loaded, deferred, and names them in a
// user or system note, one per line up to a blank line.
const LOADED_BEFORE_COMPACTION = /were loaded earlier in this conversation, but their schemas are no longer in your context\.[^\n]*The tools are:\n((?:\S+(?:\n|$))+)/g

function loadedBeforeCompaction(message) {
  if (message?.role !== "user" && message?.role !== "system") return []
  const texts = typeof message.content === "string" ? [message.content]
    : Array.isArray(message.content) ? message.content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text)
      : []
  return texts.flatMap((text) => [...text.matchAll(LOADED_BEFORE_COMPACTION)].flatMap((match) => match[1].split("\n").filter(Boolean)))
}

// magpie's translated route (taken, among others, whenever magpie runs the advisor itself) leaves out Claude
// Code's DeferredToolPlaceholder, writes each tool ToolSearch loaded as a line of text in place of its
// tool_reference block, and lists the tool without defer_loading, so each load changes `tools` and restarts
// the prompt cache. It lists the tools loaded before a compaction without defer_loading too. A Claude Code
// request (one offering ToolSearch) is put back as Claude Code sent it.
function withDeferredTools(request) {
  if (!Array.isArray(request.tools)) return false
  const tools = new Map(request.tools.map((tool) => [tool?.name, tool]))
  if (!tools.has("ToolSearch")) return false
  let changed = false
  for (const message of request.messages) {
    for (const name of loadedBeforeCompaction(message)) {
      const tool = tools.get(name)
      if (!tool || tool.defer_loading) continue
      tool.defer_loading = true
      changed = true
    }
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type !== "tool_result") continue
      const names = loadedTools(block.content)
      if (!names?.every((name) => tools.has(name))) continue
      block.content = names.map((name) => ({ type: "tool_reference", tool_name: name }))
      for (const name of names) tools.get(name).defer_loading = true
      changed = true
    }
  }
  if (!tools.has(DEFERRED_PLACEHOLDER.name)) {
    request.tools.push(structuredClone(DEFERRED_PLACEHOLDER))
    changed = true
  }
  return changed
}

// A cache mark without a ttl asks for five minutes, and Claude Code names a ttl only for an hour. A subagent's
// marks name the five minutes, so its cache is kept, and counted, no longer than Claude Code asked. The
// conversation's own marks go as they came: without a ttl they also mean that the user picked no lifetime.
function withSubagentCacheLifetime(request) {
  const unnamed = [request, request.tools, request.system, request.messages.map((message) => message?.content)].flat(2)
    .filter((part) => part?.cache_control?.type === "ephemeral" && !part.cache_control.ttl)
  for (const part of unnamed) part.cache_control.ttl = "5m"
  return unnamed.length > 0
}

function asClaudeCodeSent(body, keepsEffort, ofSubagent) {
  let request
  try {
    request = JSON.parse(Buffer.from(body).toString("utf8"))
  } catch {
    return undefined
  }
  if (!Array.isArray(request?.messages)) return undefined
  const effort = keepsEffort && withClaudeCodeEffort(request)
  const tools = withDeferredTools(request)
  const lifetime = ofSubagent && withSubagentCacheLifetime(request)
  return effort || tools || lifetime ? JSON.stringify(request) : undefined
}

async function send(getAuth, keepsEffort, input, init) {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.origin !== ORIGIN || !url.pathname.startsWith("/v1/")) {
    throw new Error(`AIGO: refusing to send the sign-in to ${url.origin}${url.pathname}`)
  }
  const auth = await getAuth()
  if (auth?.type !== "oauth" || typeof auth.access !== "string") throw new SignInExpired("not signed in")
  const headers = new Headers(request.headers)
  // AIGO reads the session from x-session-id, the subagent a request is of (with the subagent that
  // spawned it) from the headers Claude Code names them in, and the folder the agent works in and its
  // repository from x-aigo-work-dir and x-aigo-work-repo, percent-encoded. magpie's own headers are for
  // the plugin alone.
  const session = sessionFrom(headers)
  headers.delete(SESSION_FALLBACK_HEADER)
  if (session) headers.set("x-session-id", session)
  for (const [from, to] of SUBAGENT_HEADERS) if (headers.get(from)) headers.set(to, headers.get(from))
  const workDir = workDirFrom(headers)
  const repository = path.isAbsolute(workDir) ? await repositoryOf(workDir) : ""
  for (const [name, folder] of [[WORK_DIR_HEADER, workDir], [WORK_REPO_HEADER, repository]]) {
    if (folder) headers.set(name, encodeURIComponent(folder))
    else headers.delete(name)
  }
  for (const name of [...headers.keys()]) if (name.startsWith("x-magpie-")) headers.delete(name)
  // AIGO refuses a request whose x-api-key and Bearer differ, so the Bearer is the only credential sent.
  headers.delete("x-api-key")
  headers.set("authorization", `Bearer ${auth.access}`)
  let body = request.body ? await request.arrayBuffer() : undefined
  const restored = body && request.method === "POST" && url.pathname === "/v1/messages"
    ? asClaudeCodeSent(body, keepsEffort(), headers.has("x-claude-code-agent-id")) : undefined
  if (restored) {
    body = restored
    headers.delete("content-length")
  }
  const res = await fetch(url, {
    method: request.method,
    headers,
    body,
    signal: request.signal,
    redirect: "error",
  })
  // fetch has decoded the body, so the upstream encoding and length no longer describe it.
  const out = new Headers(res.headers)
  out.delete("content-encoding")
  out.delete("content-length")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
}

async function models(provider, { auth }) {
  if (auth?.type !== "oauth") return provider.models
  const res = await fetch(`${BASE}/models`, {
    headers: { accept: "application/json", authorization: `Bearer ${auth.access}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`AIGO: the model list failed (HTTP ${res.status})`)
  const body = await res.json().catch(() => null)
  if (!Array.isArray(body?.data)) throw new Error("AIGO: the model list is not valid")
  return Object.fromEntries(body.data.filter((m) => typeof m?.id === "string" && m.id).map((m) => [m.id, {
    id: m.id,
    providerID: ID,
    name: typeof m.display_name === "string" && m.display_name ? m.display_name : m.id,
    api: { id: m.id, url: BASE, npm: NPM },
    also: ALSO,
    status: "active",
    limit: {
      ...(Number.isInteger(m.context_length) && m.context_length > 0 ? { context: m.context_length } : {}),
      ...(Number.isInteger(m.max_output_tokens) && m.max_output_tokens > 0 ? { output: m.max_output_tokens } : {}),
    },
    capabilities: {
      ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
      ...(typeof m.tool_call === "boolean" ? { toolcall: m.tool_call } : {}),
      ...Object.fromEntries(["input", "output"].flatMap((direction) => {
        const values = m.modalities?.[direction]
        if (!Array.isArray(values) || !values.every((value) => typeof value === "string" && value)) return []
        // Explicit image=false tells magpie that a text-only model takes no images.
        return [[direction, { ...Object.fromEntries(values.map((value) => [value, true])), image: values.includes("image") }]]
      })),
    },
    // magpie offers Fast and Ultrafast only on a model whose serviceTiers name them, and reads each tier's id.
    ...(Array.isArray(m.service_tiers) ? { serviceTiers: m.service_tiers } : {}),
    ...variantsOf(m.reasoning_levels),
  }]))
}

// magpie reads a reasoning model's effort levels from the names of its OpenCode variants; without
// them it guesses the levels from its own models.dev copy by model name, which does not know every
// model AIGO lists. AIGO lists the levels the model takes. magpie never reads a variant's value, so
// each is empty.
function variantsOf(levels) {
  if (!Array.isArray(levels)) return {}
  const names = levels.filter((level) => typeof level === "string" && level)
  return names.length ? { variants: Object.fromEntries(names.map((level) => [level, {}])) } : {}
}

// AIGO's figures change at most once in 5 minutes, and a running magpie asks this hook each minute, so a
// good read is kept that long.
const USAGE_KEPT_MS = 5 * 60_000
// shortcut: the span is read from the window's English name ("5 hours", "7 days · <model>"); read it from
// AIGO's answer once AIGO tells it.
const SPAN = /^(\d+) (minute|hour|day|week)s?\b/
const SPAN_SECONDS = { minute: 60, hour: 3600, day: 86400, week: 604800 }

// magpie's auth.usage hook: `magpie quota`, the Usage page, the menu bar and Quota first routing read it.
// The figures are AIGO's overall ones, not this member's own, and reading them starts no new reading. A
// window without a figure has a null usedPercent. AIGO tells no reset time; without one magpie takes a
// window to renew a full span from now. kept holds the last good read of the current access token. A failed
// read is not kept, so magpie's next read asks AIGO again.
async function usage(kept, getAuth, provider, { signal } = {}) {
  const auth = await getAuth()
  if (auth?.type !== "oauth" || typeof auth.access !== "string") throw new SignInExpired("not signed in")
  const ids = Object.keys(provider?.models ?? {})
  // A kept read says nothing new about the sign-in ("kept"): without it magpie would take the read as a
  // clean one and clear the account's expired mark, though the token may have lapsed since.
  if (kept.token === auth.access && Date.now() - kept.at < USAGE_KEPT_MS) return { windows: windowsOf(kept.body, ids), signIn: "kept" }
  const res = await fetch(`${BASE}/me/remaining-usage`, {
    headers: { accept: "application/json", authorization: `Bearer ${auth.access}` },
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
  })
  const body = await res.json().catch(() => null)
  // A failed read stays an error, not 0% used: magpie then keeps the account's usage unknown.
  // A 401 here leaves the sign-in to the next model request, which renews or expires it as before.
  if (!res.ok) throw new Error(`AIGO: remaining usage failed (${typeof body?.error === "string" ? body.error : `HTTP ${res.status}`})`)
  if (!Array.isArray(body?.providers) || !Array.isArray(body.capacity)) throw new Error("AIGO: the remaining usage is not valid")
  Object.assign(kept, { token: auth.access, at: Date.now(), body })
  return { windows: windowsOf(body, ids) }
}

function windowsOf(body, ids) {
  const lower = (value) => String(value ?? "").toLowerCase()
  const partial = new Set(body.capacity.map((row) => lower(row?.model)))
  // A provider's windows count its models, but a model with a row of its own counts that row's windows.
  const rows = [
    ...body.providers.map((row) => [row?.provider, row?.windows, ids.filter((id) => lower(id).startsWith(`${lower(row?.provider)}/`) && !partial.has(lower(id)))]),
    ...body.capacity.map((row) => [row?.model, row?.windows, ids.filter((id) => lower(id) === lower(row?.model))]),
  ]
  // A window without a figure is left out, never sent as 0% used.
  return rows.flatMap(([of, windows, served]) => (Array.isArray(windows) ? windows : []).filter((w) => Number.isFinite(w?.usedPercent)).map((w) => {
    const name = String(w.name ?? "")
    const span = SPAN.exec(name)
    // magpie names a window of one model after it, as in "7 days · <model>": it counts the models named so.
    // A window AIGO marks aside, and one that names no model on the list, is shown too, but neither holds
    // back routing.
    // The name may write the model as people read it ("Big 1") and the ID as machines do ("big-1").
    const plain = (value) => lower(value).replace(/[^a-z0-9]+/g, "")
    const scope = name.includes(" · ") ? plain(name.slice(name.lastIndexOf(" · ") + 3)) : undefined
    const models = w.aside === true ? [] : scope === undefined ? served : served.filter((id) => scope && plain(id).includes(scope))
    return { name: `${of} · ${name}`, used: w.usedPercent, ...(span ? { span: Number(span[1]) * SPAN_SECONDS[span[2]] } : {}), ...(models.length ? { models } : { aside: true }) }
  }))
}

export async function AigoPlugin(input, options = {}) {
  // The page is an extra and never decides whether AIGO loads. Without this plugin loaded, magpie sends
  // AIGO requests with no token: each is a 401, and magpie then shows the account as signed out.
  if (input?.magpie && input.directory) {
    dashboard ??= startDashboard({ directory: input.directory, port: options.port ?? PAGE_PORT })
      .catch((error) => console.error(`AIGO page: ${error.message}`))
  }
  const usageRead = {}
  // A host without magpie's option switches (an older magpie) keeps the switch's default.
  const keepsEffort = () => (input?.magpie?.option ? input.magpie.option(ID, KEEP_EFFORT) : true)
  return {
    config: async (config) => {
      config.provider ??= {}
      const p = (config.provider[ID] ??= {})
      p.name ??= "AIGO"
      p.npm ??= NPM
      p.api ??= BASE
      // magpie declares Claude Code's deferred tools to a plugin that doesn't take them, so each tool search load
      // changes `tools` and restarts the prompt cache. AIGO takes them as Claude Code sends them.
      p.deferredTools ??= true
    },
    provider: { id: ID, models },
    "chat.headers": ({ model, sessionID }, output) => {
      if (model?.providerID === ID && sessionID) output.headers[SESSION_FALLBACK_HEADER] = sessionID
    },
    auth: {
      provider: ID,
      // AIGO rotates the refresh token on every renewal and refuses the old one.
      rotating: true,
      // AIGO's tokens name no member, so magpie cannot tell two sign-ins apart, and a member's new sign-in
      // on this computer ends the tokens of the one before it. Signing in again takes the account's place.
      single: true,
      methods: [{ type: "oauth", label: SIGN_IN_LABELS.en, labels: SIGN_IN_LABELS, authorize }],
      // magpie shows each as an Off/On switch in the provider's editor and hands the user's value to
      // input.magpie.option, read again on each request.
      options: [{
        key: KEEP_EFFORT,
        label: KEEP_EFFORT_LABELS.en,
        labels: KEEP_EFFORT_LABELS,
        description: KEEP_EFFORT_DESCRIPTIONS.en,
        descriptions: KEEP_EFFORT_DESCRIPTIONS,
        default: true,
      }],
      refresh,
      // magpie runs only an action the card's last reading named, so a kept reading names them too.
      usage: async (...args) => ({ ...(await usage(usageRead, ...args)), actions: CARD_ACTIONS }),
      action: async (_getAuth, _provider, { id }) => {
        if (id === "console") return { url: `${CONSOLE_ORIGIN}/console/me/limits` }
        if (id === "reload") {
          // magpie reads the card again after every action; this has that read ask AIGO for what it stored.
          usageRead.at = 0
          return {}
        }
        throw new Error(`AIGO: no card action ${id}`)
      },
      loader: async (getAuth) => ({ baseURL: BASE, fetch: (url, init) => send(getAuth, keepsEffort, url, init) }),
    },
  }
}
