import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { readAccess, startDashboard } from "./dashboard.mjs"

async function configDir(t, auth) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aigo-page-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (auth) await writeFile(path.join(dir, "plugin-auth.json"), JSON.stringify(auth))
  return dir
}

test("the page reads only AIGO's own sign-in from magpie's store", async (t) => {
  const dir = await configDir(t, {
    "other#one": { type: "oauth", access: "other-access" },
    aigo: { type: "oauth", access: "aigo-access", refresh: "aigo-refresh" },
  })
  assert.equal(await readAccess(dir), "aigo-access")
  await writeFile(path.join(dir, "settings.json"), JSON.stringify({ noAccountDiscovery: true }))
  assert.equal(await readAccess(dir), undefined)
  assert.equal(await readAccess(await configDir(t)), undefined)
  assert.equal(await readAccess(await configDir(t, { aigo: { type: "api", key: "k" }, zgap: { type: "oauth", access: "zgap-access" } })), undefined)
})

test("the service forwards the two usage reads with the sign-in and gives the page no token", async (t) => {
  const dir = await configDir(t, { aigo: { type: "oauth", access: "aigo-access", refresh: "aigo-refresh" } })
  const calls = []
  let answer = () => Response.json({ providers: [], capacity: [], readAt: null })
  const server = await startDashboard({ directory: dir, port: 0, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, method: init.method ?? "GET" })
    return answer()
  } })
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = /aigo-page-token" content="([^"]+)"/.exec(html)?.[1]
  assert.ok(token)
  assert.doesNotMatch(html, /aigo-access|aigo-refresh/)
  const page = { origin: "null", "x-aigo-page-token": token }
  const get = (route, headers = page, method = "GET") => fetch(`${base}${route}`, { method, headers })

  for (const asset of ["/app.js", "/usage.js", "/dashboard-bridge.js", "/messages.js", "/vendor/i18next.min.js", "/style.css", "/icon.svg"]) {
    const res = await get(asset, {})
    assert.equal(res.status, 200, asset)
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'/)
  }
  assert.equal((await get("/dashboard.mjs", {})).status, 404)
  assert.equal((await get("/../index.mjs", {})).status, 404)

  const session = await get("/api/session")
  assert.deepEqual(await session.json(), { signedIn: true })
  assert.equal(session.headers.get("access-control-allow-origin"), "null")
  assert.equal((await get("/api/session", {})).status, 403, "no page token")
  assert.equal((await get("/api/session", { origin: "https://evil.example", "x-aigo-page-token": token })).status, 403)
  const hostile = await new Promise((resolve, reject) => http.get(`${base}/api/session`, { headers: { host: "evil.example", "x-aigo-page-token": token } }, (res) => { res.resume(); resolve(res.statusCode) }).on("error", reject))
  assert.equal(hostile, 403, "another Host")
  assert.equal((await get("/api/session", page, "POST")).status, 405)
  assert.equal((await get("/api/keys")).status, 404)
  assert.equal((await get("/api/quotas/refresh")).status, 404)
  assert.equal(calls.length, 0)

  for (const query of ["", "?groupBy=cwd", "?groupBy=model,session", "?groupBy=source"]) assert.equal((await get(`/api/stats${query}`)).status, 400, query)
  assert.equal(calls.length, 0, "an axis the page does not draw asks AIGO nothing")
  const stats = await get("/api/stats?groupBy=model&bucket=day&tz=Asia%2FSeoul&filter=session%3Ax&exclude=y")
  assert.equal(stats.status, 200)
  assert.equal((await get("/api/remaining-usage?account=x")).status, 200)
  assert.deepEqual(calls.map((call) => call.url), ["https://api.aigo.sh/v1/me/stats?groupBy=model&bucket=day&tz=Asia%2FSeoul", "https://api.aigo.sh/v1/me/remaining-usage"])
  assert.ok(calls.every((call) => call.method === "GET" && call.headers.authorization === "Bearer aigo-access"))
  assert.doesNotMatch(JSON.stringify(await stats.json()), /aigo-access/)

  answer = () => Response.json({ error: "consent_required", message: "accept the notice" }, { status: 403 })
  const refused = await get("/api/remaining-usage")
  assert.equal(refused.status, 403)
  assert.equal((await refused.json()).error, "consent_required")
  answer = () => new Response("<html>unavailable</html>", { status: 502 })
  assert.deepEqual(await (await get("/api/remaining-usage")).json(), { error: "dashboard_unavailable" })

  await writeFile(path.join(dir, "plugin-auth.json"), "{}")
  assert.deepEqual(await (await get("/api/session")).json(), { signedIn: false })
  const before = calls.length
  assert.equal((await get("/api/stats?groupBy=model")).status, 401)
  assert.equal(calls.length, before, "a signed-out page asks AIGO nothing")
})

test("a page whose port the replaced plugin host still holds waits for it", async (t) => {
  const dir = await configDir(t)
  const holder = http.createServer().listen(0, "127.0.0.1")
  await new Promise((resolve) => holder.once("listening", resolve))
  const { port } = holder.address()
  const started = startDashboard({ directory: dir, port })
  await new Promise((resolve) => setTimeout(resolve, 50))
  await new Promise((resolve) => holder.close(resolve))
  const server = await started
  t.after(() => new Promise((resolve) => server.close(resolve)))
  assert.equal(server.address().port, port)
})
