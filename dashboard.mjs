// The loopback service behind the plugin's sidebar page. magpie's page sandbox may fetch nothing, so the
// page moves to this service, which draws AIGO's stored remaining usage and the member's usage statistics.
import http from "node:http"
import { readFile } from "node:fs/promises"
import { randomBytes, timingSafeEqual } from "node:crypto"
import path from "node:path"

const ORIGIN = "https://api.aigo.sh"
const ASSETS = new Map([
  ["/app.js", "text/javascript"], ["/usage.js", "text/javascript"], ["/dashboard-bridge.js", "text/javascript"],
  ["/messages.js", "text/javascript"], ["/vendor/i18next.min.js", "text/javascript"],
  ["/style.css", "text/css"], ["/icon.svg", "image/svg+xml"],
])
const READS = new Map([["/api/remaining-usage", "/v1/me/remaining-usage"], ["/api/stats", "/v1/me/stats"]])
const TOKEN_HEADER = "x-aigo-page-token"
// What the page asks of the statistics. AIGO would answer more of the member's request log (working
// directories, sessions), which whoever reaches this port must not get through it.
const STATS_QUERY = ["from", "to", "groupBy", "bucket", "tz"]
const STATS_AXES = new Set(["model", "project", "tool", "hostname"])

// The host supplies its actual config directory, including portable and isolated installations.
// Only AIGO's entry is read; magpie alone writes, renews and removes it.
export async function readAccess(directory) {
  try {
    if (JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8")).noAccountDiscovery === true) return undefined
  } catch (error) { if (error.code !== "ENOENT") throw error }
  let text
  try { text = await readFile(path.join(directory, "plugin-auth.json"), "utf8") }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error }
  const auth = JSON.parse(text)?.aigo
  return auth?.type === "oauth" && typeof auth.access === "string" && auth.access ? auth.access : undefined
}

export async function startDashboard({ directory, port, fetchImpl = fetch }) {
  if (!path.isAbsolute(directory) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid dashboard configuration")
  const token = randomBytes(32).toString("hex")
  const server = http.createServer(async (request, response) => {
    const address = `127.0.0.1:${server.address().port}`
    const origin = request.headers.origin
    const localOrigin = `http://${address}`
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" }
    const send = (status, body) => {
      response.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" })
      response.end(JSON.stringify(body))
    }
    try {
      if (request.headers.host !== address || (origin && origin !== "null" && origin !== localOrigin)) return send(403, { error: "forbidden" })
      const url = new URL(request.url, localOrigin)
      if (url.pathname.startsWith("/api/")) {
        // A sandboxed page has an opaque origin. A random per-process token prevents other
        // opaque-origin pages from using this allowance to read the member's usage.
        if (origin === "null") Object.assign(headers, { "access-control-allow-origin": "null", vary: "Origin" })
        if (request.method === "OPTIONS") {
          response.writeHead(204, { ...headers, "access-control-allow-methods": "GET", "access-control-allow-headers": TOKEN_HEADER })
          response.end()
          return
        }
        const supplied = Buffer.from(String(request.headers[TOKEN_HEADER] ?? ""))
        const expected = Buffer.from(token)
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(403, { error: "forbidden" })
        if (request.method !== "GET") return send(405, { error: "method_not_allowed" })
        const access = await readAccess(directory)
        if (url.pathname === "/api/session") return send(200, { signedIn: access !== undefined })
        if (!READS.has(url.pathname)) return send(404, { error: "not_found" })
        if (!access) return send(401, { error: "not_signed_in" })
        const upstream = new URL(READS.get(url.pathname), ORIGIN)
        if (url.pathname === "/api/stats") {
          if (!STATS_AXES.has(url.searchParams.get("groupBy"))) return send(400, { error: "invalid" })
          for (const name of STATS_QUERY) if (url.searchParams.has(name)) upstream.searchParams.set(name, url.searchParams.get(name))
        }
        const result = await fetchImpl(upstream, {
          headers: { accept: "application/json", authorization: `Bearer ${access}` },
          redirect: "error", signal: AbortSignal.timeout(15000),
        })
        return send(result.status, await result.json())
      }
      if (request.method !== "GET") return send(405, { error: "method_not_allowed" })
      const file = url.pathname === "/" ? "dashboard.html" : ASSETS.has(url.pathname) ? url.pathname.slice(1) : null
      if (!file) return send(404, { error: "not_found" })
      const content = await readFile(new URL(`./ui/${file}`, import.meta.url))
      response.writeHead(200, {
        ...headers,
        "content-type": url.pathname === "/" ? "text/html; charset=utf-8" : ASSETS.get(url.pathname),
        "content-security-policy": `default-src 'none'; script-src 'self' ${localOrigin}; style-src 'self' ${localOrigin} 'unsafe-inline'; img-src 'self' ${localOrigin} data:; connect-src 'self' ${localOrigin}; base-uri 'none'; form-action 'none'; frame-src 'none'`,
      })
      response.end(url.pathname === "/" ? content.toString("utf8").replace("<!--SESSION-->", `<meta name="aigo-page-token" content="${token}">`) : content)
    } catch (error) {
      // Upstream bodies and credentials never go into local errors or logs.
      if (response.destroyed || response.headersSent) return response.destroy()
      send(502, { error: "dashboard_unavailable" })
      console.error("AIGO page request failed:", error.name)
    }
  })
  // magpie keeps the plugin host it replaces (a Bun update, a plugin installed, updated or set) until
  // that host's replies end, up to 10 minutes, and the old host holds this port until then. Waiting
  // for it brings the page back without another restart.
  const listen = () => new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error) }
    const onListening = () => { server.off("error", onError); resolve() }
    server.once("error", onError).once("listening", onListening).listen(port, "127.0.0.1")
  })
  for (let waited = false; ; waited = true) {
    try {
      await listen()
      if (waited) console.error(`AIGO page: port ${port} is free again`)
      break
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error
      if (!waited) console.error(`AIGO page: port ${port} is in use, likely by the magpie plugin host being replaced; waiting for it`)
      await new Promise((resolve) => setTimeout(resolve, 1000).unref())
    }
  }
  server.unref()
  return server
}
