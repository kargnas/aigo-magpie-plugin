import { test, expect } from "@playwright/test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { startDashboard } from "../dashboard.mjs"

const win = (name, usedPercent, aside = false) => ({ name, usedPercent, aside, recharges: [] })
const remaining = () => ({
  readAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
  providers: [
    { provider: "p-one", windows: [win("5 hours", 42), win("7 days", 71), win("7 days · Big", 12), win("Usage credits", 100, true), win("30 days", null)] },
    { provider: "p-two", windows: [win("7 days", 5)] },
  ],
  capacity: [{ model: "p-one/m-part", windows: [win("7 days", 88)] }],
})

// What AIGO's stats answer for a member: one group for each bucket and value of the axis.
function stats(params) {
  const [axis, bucket] = [params.get("groupBy"), params.get("bucket")]
  const step = bucket === "hour" ? 3600e3 : 86400e3
  const to = Date.parse(params.get("to"))
  const starts = []
  for (let at = Math.floor(Date.parse(params.get("from")) / step) * step; at < to; at += step) starts.push(new Date(at).toISOString())
  const groups = starts.flatMap((start, i) => [`${axis}-big`, `${axis}-small`, ""].map((key, k) => ({
    start, keys: { [axis]: key }, calls: (i % 7) + 3 - k, rows: 1, in: 1200 * (i + 1), out: 300 * (k + 1), cacheRead: 90000, cacheWrite: 4000,
    cacheWrite1h: 0, reasoning: 0, cost: key || i % 5 ? 0.0125 * (i + 1) : null, unpricedRows: key || i % 5 ? 0 : 1,
  })))
  const sum = (field) => groups.reduce((n, group) => n + group[field], 0)
  return { from: params.get("from"), to: params.get("to"), bucket, timeZone: params.get("tz"), groupBy: [axis], starts, groups, cacheNotes: [],
    total: { calls: sum("calls"), rows: groups.length, in: sum("in"), out: sum("out"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"), cacheWrite1h: 0, reasoning: 0, cost: null, unpricedRows: starts.length } }
}

test("the page shows AIGO's remaining usage and the member's stats in magpie's opaque frame, and nothing of a signed-out member", async ({ page }, info) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aigo-page-"))
  const credentials = path.join(dir, "plugin-auth.json")
  const calls = [], errors = [], browserRequests = []
  let deny = false
  const service = await startDashboard({ directory: dir, port: 0, fetchImpl: async (url, init) => {
    expect(init.headers.authorization).toBe("Bearer fixture-access")
    calls.push(url)
    if (deny) return Response.json({ error: "invalid_api_key", message: "Unauthorized" }, { status: 401 })
    return Response.json(url.pathname === "/v1/me/remaining-usage" ? remaining() : stats(url.searchParams))
  } })
  const local = `http://127.0.0.1:${service.address().port}`
  const parent = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html")
    res.end(`<!doctype html><style>body{margin:0}iframe{display:block;width:100%;height:1400px;border:0}</style><script>
      addEventListener('message',e=>{if(e.data.method==='hello')e.source.postMessage({magpie:1,id:e.data.id,result:{dark:false,lang:'en',visible:true}},'*')})</script>
      <iframe title="AIGO" sandbox="allow-scripts" src="${local}/"></iframe>`)
  })
  await new Promise((resolve) => parent.listen(0, "127.0.0.1", resolve))
  const message = (event, data) => page.evaluate(([event, data]) => document.querySelector("iframe").contentWindow.postMessage({ magpie: 1, event, data }, "*"), [event, data])
  const shownAgain = async () => { await message("visibility", { visible: false }); await message("visibility", { visible: true }) }
  const asked = (test) => calls.filter((url) => url.pathname === "/v1/me/stats" && test(url.searchParams)).length
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => browserRequests.push([request.url(), request.headers()]))
  try {
    await page.goto(`http://127.0.0.1:${parent.address().port}`)
    const f = page.frameLocator("iframe")
    await expect(f.locator("#setup-title")).toBeVisible()
    await expect(f.locator("#tabs")).toBeHidden()
    expect(calls).toEqual([])

    await writeFile(credentials, JSON.stringify({ aigo: { type: "oauth", access: "fixture-access", refresh: "fixture-refresh" } }))
    await shownAgain()
    const usage = f.getByRole("button", { name: "Usage", exact: true }), guide = f.getByRole("button", { name: "Connection guide" })
    await expect(usage).toHaveAttribute("aria-pressed", "true")
    await expect(f.locator("#guide")).toBeHidden()
    const stored = f.getByRole("region", { name: "Remaining usage" })
    await expect(stored.locator("tbody tr")).toHaveCount(7)
    await expect(stored.locator("tbody tr").nth(0)).toContainText("p-one")
    await expect(stored.locator("tbody tr").nth(0)).toContainText("42%")
    await expect(stored.getByRole("meter", { name: "p-one 5 hours" })).toHaveAttribute("aria-valuenow", "42")
    await expect(stored.locator("tbody tr").nth(3)).toContainText("Does not stop requests")
    await expect(stored.locator("tbody tr").nth(4)).toContainText("Not measured")
    await expect(stored.locator("tbody tr").nth(6)).toContainText("p-one/m-part")
    await expect(stored).toContainText("AIGO read this at")
    await expect(stored.getByRole("link", { name: "Open the AIGO console" })).toHaveAttribute("href", "https://aigo.sh/console/me/limits")

    const report = f.getByRole("region", { name: "Usage stats" })
    await expect(report.locator("tbody tr")).toHaveCount(3)
    await expect(report.locator("tbody")).toContainText("model-big")
    await expect(report.locator("tbody")).toContainText("Not reported")
    await expect(report.locator("tfoot")).toContainText("Not priced")
    await expect(report.locator(".bar").first()).toHaveAttribute("data-tip", /: \d/)
    expect(asked((p) => p.get("bucket") === "hour" && p.get("groupBy") === "model" && p.get("tz"))).toBe(1)
    await page.screenshot({ path: info.outputPath("usage-light.png"), fullPage: true })

    // A keyboard press keeps its control focused through the reload; a click focuses no button in WebKit.
    await report.getByRole("button", { name: "30d" }).focus()
    await page.keyboard.press("Enter")
    await expect.poll(() => asked((p) => p.get("bucket") === "day")).toBe(1)
    await expect(report.locator(".bar")).toHaveCount(31)
    await expect(report.getByRole("button", { name: "30d" })).toBeFocused()
    const before = calls.length
    await report.getByRole("group", { name: "Chart metric" }).getByRole("button", { name: "Cost" }).click()
    await expect(report.locator("figcaption")).toContainText("$")
    await report.getByLabel("Break down by").selectOption("project")
    await expect(report.locator("tbody")).toContainText("project-big")
    expect(calls.length).toBe(before + 1)

    await message("theme", { dark: true, lang: "ko" })
    await expect(f.locator("html")).toHaveAttribute("data-theme", "dark")
    await expect(f.getByRole("button", { name: "사용량", exact: true })).toBeVisible()
    await expect(f.getByRole("region", { name: "남은 사용량" })).toContainText("요청을 막지 않음")
    await page.screenshot({ path: info.outputPath("usage-dark-ko.png"), fullPage: true })
    await page.setViewportSize({ width: 375, height: 900 })
    await expect.poll(() => f.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath("usage-narrow-ko.png"), fullPage: true })
    await page.setViewportSize({ width: 1100, height: 1100 })
    await message("theme", { dark: false, lang: "en" })

    await message("action", { id: "agent-setup", agent: { name: "Test agent" } })
    await expect(f.locator("#agent")).toBeFocused()
    await expect(guide).toHaveAttribute("aria-pressed", "true")
    await usage.click()

    deny = true
    await stored.getByRole("button", { name: "Reload" }).click()
    await expect(stored.getByRole("alert")).toContainText("did not accept this computer’s sign-in")
    await expect(stored.locator("tbody")).toHaveCount(0)
    deny = false
    await stored.getByRole("button", { name: "Try again" }).click()
    await expect(stored.locator("tbody tr")).toHaveCount(7)

    // A sign-out while the page shows is found at its next read, and clears the page.
    await writeFile(credentials, "{}")
    await stored.getByRole("button", { name: "Reload" }).click()
    await expect(f.locator("#tabs")).toBeHidden()
    await expect(f.locator("#setup-title")).toBeVisible()
    await expect(f.locator("#usage")).toBeEmpty()
    expect(browserRequests.every(([url, headers]) => !url.includes("fixture-") && !headers.authorization)).toBe(true)
    expect(errors).toEqual([])
  } finally {
    await page.goto("about:blank")
    parent.closeAllConnections(); service.closeAllConnections()
    await Promise.all([new Promise((r) => parent.close(r)), new Promise((r) => service.close(r))])
    await rm(dir, { recursive: true, force: true })
  }
})
