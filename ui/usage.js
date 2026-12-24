/* The service page's usage view: the remaining usage AIGO stored and the member's own usage statistics. */
globalThis.aigoUsage = (root, onSession) => {
  const token = document.querySelector('meta[name="aigo-page-token"]').content
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const periods = { "24h": [24 * 3600e3, "hour", "period24h"], "7d": [7 * 86400e3, "day", "period7d"], "30d": [30 * 86400e3, "day", "period30d"] }
  const metrics = { calls: "metricRequests", tokens: "metricTokens", cost: "metricCost" }
  const axes = { model: "axisModel", project: "axisProject", tool: "axisTool", hostname: "axisDevice" }
  const state = { period: "24h", metric: "calls", axis: "model", remaining: { loading: true }, stats: { loading: true } }
  let asked = 0, signedIn = false

  const t = (key, values) => i18next.t(key, values)
  const lang = () => document.documentElement.lang || "en"
  const whole = (value) => new Intl.NumberFormat(lang()).format(value)
  const short = (value) => new Intl.NumberFormat(lang(), { notation: "compact", maximumFractionDigits: 1 }).format(value)
  const percent = (value) => new Intl.NumberFormat(lang(), { style: "percent", maximumFractionDigits: 0 }).format(value / 100)
  const money = (value) => value == null ? t("unpriced") : new Intl.NumberFormat(lang(), { style: "currency", currency: "USD", maximumFractionDigits: value < 1 ? 4 : 2 }).format(value)
  const instant = (iso, bucket) => new Intl.DateTimeFormat(lang(), bucket === "hour" ? { month: "short", day: "numeric", hour: "numeric" }
    : bucket === "day" ? { month: "short", day: "numeric" } : { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso))

  // Every value AIGO or the member's agents named is a text node, never markup.
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag)
    for (const [name, value] of Object.entries(props)) {
      if (name === "class") node.className = value
      else if (name === "on") for (const [type, handler] of Object.entries(value)) node.addEventListener(type, handler)
      else if (value !== false && value != null) node.setAttribute(name, value === true ? "" : value)
    }
    node.append(...children.flat().filter((child) => child != null && child !== false))
    return node
  }

  async function read(path) {
    const res = await fetch(`api/${path}`, { headers: { "x-aigo-page-token": token } })
    const body = await res.json().catch(() => null)
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: body?.error, status: res.status })
    return body
  }

  // A new question clears its part of the page at once, and only the answer to the last question is drawn.
  function load(part, path, extra) {
    const mine = ++asked
    state[part] = { loading: true, mine }
    render()
    read(path).then((data) => ({ data, ...extra }), (error) => ({ error })).then((next) => {
      if (state[part].mine !== mine) return
      // magpie signed the member out while the page was open.
      if (next.error?.code === "not_signed_in") return refresh()
      state[part] = next
      render()
    })
  }

  const loadRemaining = () => load("remaining", "remaining-usage")
  function loadStats() {
    const [span, bucket] = periods[state.period]
    const to = new Date()
    load("stats", `stats?${new URLSearchParams({ from: new Date(to - span).toISOString(), to: to.toISOString(), groupBy: state.axis, bucket, tz: zone })}`, { bucket })
  }

  async function refresh() {
    try { signedIn = (await read("session")).signedIn === true } catch { signedIn = false }
    onSession(signedIn)
    // A signed-out page keeps none of the member's figures.
    if (!signedIn) return root.replaceChildren()
    loadRemaining()
    loadStats()
  }

  function waiting(key) {
    return el("p", { class: "state", role: "status" }, el("span", { class: "spinner", "aria-hidden": true }), t(key))
  }

  function failed(error, retry) {
    const key = error.status === 401 ? "signInRefused" : error.code === "consent_required" ? "consentNeeded" : "loadFailed"
    return el("p", { class: "state", role: "alert" }, t(key), el("button", { type: "button", class: "button", on: { click: retry } }, t("retry")))
  }

  function segmented(name, label, options, value, choose) {
    return el("div", { class: "segmented", role: "group", "aria-label": label }, Object.entries(options).map(([id, key]) =>
      el("button", { type: "button", "data-key": `${name}-${id}`, "aria-pressed": String(id === value), on: { click: () => id !== value && choose(id) } }, t(key))))
  }

  function remainingRows({ providers, capacity }) {
    const rows = [...providers.map((row) => [row.provider, row.windows]), ...capacity.map((row) => [row.model, row.windows])]
    return rows.flatMap(([of, windows]) => windows.map((w) => {
      const meter = el("span", { class: "meter", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": w.usedPercent ?? false, "aria-label": `${of} ${w.name}` }, el("i"))
      if (w.usedPercent != null) meter.firstChild.style.width = `${Math.min(100, Math.max(0, w.usedPercent))}%`
      return el("tr", {},
        el("td", {}, el("code", {}, of)),
        el("td", {}, w.name, w.aside && el("span", { class: "tag after" }, t("asideWindow"))),
        el("td", {}, w.usedPercent == null ? el("span", { class: "tag" }, t("notMeasured")) : el("span", { class: "used" }, meter, el("span", { class: "num" }, percent(w.usedPercent)))))
    }))
  }

  function remaining() {
    const { loading, error, data } = state.remaining
    const body = loading ? waiting("loadingUsage") : error ? failed(error, loadRemaining) : (() => {
      const rows = remainingRows(data)
      if (!rows.length) return el("p", { class: "state" }, t("neverRead"))
      return [
        el("div", { class: "scroll" }, el("table", { class: "data" },
          el("thead", {}, el("tr", {}, el("th", {}, t("providerOrModel")), el("th", {}, t("window")), el("th", {}, t("used")))),
          el("tbody", {}, rows))),
        data.readAt && el("p", { class: "foot" }, t("readAt", { time: instant(data.readAt) })),
      ]
    })()
    return el("section", { class: "card", "aria-labelledby": "remaining-title" },
      el("div", { class: "section-heading" }, el("h2", { id: "remaining-title" }, t("remainingTitle")),
        el("button", { type: "button", class: "button", "data-key": "reload", disabled: !!loading, on: { click: loadRemaining } }, t("reload"))),
      el("p", { class: "note" }, t("remainingNote"), " ", el("a", { href: "https://aigo.sh/console/me/limits", target: "_blank", rel: "noreferrer" }, t("consoleLink"))),
      el("div", { id: "remaining-body" }, body))
  }

  const valueOf = (group) => state.metric === "calls" ? group.calls : state.metric === "tokens" ? group.in + group.out + group.cacheRead + group.cacheWrite : group.cost
  const shown = (value) => state.metric === "cost" ? money(value) : state.metric === "tokens" ? short(value) : whole(value)

  function chart({ starts, groups }, bucket) {
    const sums = new Map(starts.map((start) => [Date.parse(start), 0]))
    for (const group of groups) {
      const at = Date.parse(group.start), value = valueOf(group)
      // A bucket with an unpriced row has no cost, and stays so.
      sums.set(at, value == null || sums.get(at) == null ? null : sums.get(at) + value)
    }
    const known = [...sums.values()].filter((value) => value != null)
    // A cost that no bucket can tell is said, not drawn as an empty chart.
    if (!known.length) return el("p", { class: "state" }, t("unpriced"))
    const peak = Math.max(0, ...known)
    const label = (at) => instant(new Date(at).toISOString(), bucket)
    const bars = [...sums].map(([at, value], index) => {
      const tip = `${label(at)}: ${shown(value)}`
      const bar = el("div", { class: `bar${index >= sums.size / 2 ? " late" : ""}`, tabindex: 0, role: "img", "aria-label": tip, "data-tip": tip }, el("i"))
      bar.firstChild.style.height = `${peak > 0 && value ? Math.max(2, value / peak * 100) : 0}%`
      return bar
    })
    const ends = [...sums.keys()]
    return el("figure", { class: "chart", "aria-label": t("chartTitle", { metric: t(metrics[state.metric]) }) },
      el("figcaption", {}, t("peak", { value: shown(peak) })),
      el("div", { class: "bars" }, bars),
      el("div", { class: "axis" }, [ends[0], ends[Math.floor(ends.length / 2)], ends.at(-1)].map((at) => el("span", {}, label(at)))))
  }

  function breakdown({ groups, total }) {
    const fields = ["calls", "in", "out", "cacheRead", "cacheWrite"]
    const rows = new Map()
    for (const group of groups) {
      const key = group.keys?.[state.axis] ?? ""
      const row = rows.get(key) ?? { calls: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
      for (const field of fields) row[field] += group[field]
      row.cost = group.cost == null || row.cost == null ? null : row.cost + group.cost
      rows.set(key, row)
    }
    const cells = (row) => [whole(row.calls), short(row.in), short(row.out), short(row.cacheRead), short(row.cacheWrite), money(row.cost)].map((text) => el("td", { class: "num" }, text))
    const sorted = [...rows].sort(([a, x], [b, y]) => y.calls - x.calls || a.localeCompare(b))
    return el("div", { class: "scroll" }, el("table", { class: "data" },
      el("thead", {}, el("tr", {}, el("th", {}, t(axes[state.axis])), ["metricRequests", "colInput", "colOutput", "colCacheRead", "colCacheWrite", "metricCost"].map((key) => el("th", { class: "num" }, t(key))))),
      el("tbody", {}, sorted.map(([key, row]) => el("tr", {}, el("td", {}, key ? el("code", {}, key) : el("span", { class: "tag" }, t("notReported"))), cells(row)))),
      sorted.length > 1 && el("tfoot", {}, el("tr", {}, el("td", {}, t("total")), cells(total)))))
  }

  function stats() {
    const { loading, error, data, bucket } = state.stats
    const axis = el("select", { "data-key": "axis", on: { change: (event) => { state.axis = event.target.value; loadStats() } } },
      Object.entries(axes).map(([id, key]) => el("option", { value: id, selected: id === state.axis }, t(key))))
    const body = loading ? waiting("loadingUsage") : error ? failed(error, loadStats)
      : data.total.calls === 0 ? el("p", { class: "state" }, t("noUsage"))
        : [chart(data, bucket), breakdown(data), el("p", { class: "foot" }, t("zoneNote", { zone }))]
    return el("section", { class: "card", "aria-labelledby": "stats-title" },
      el("div", { class: "section-heading" }, el("h2", { id: "stats-title" }, t("statsTitle")),
        el("div", { class: "controls" },
          segmented("period", t("period"), Object.fromEntries(Object.entries(periods).map(([id, [, , key]]) => [id, key])), state.period, (id) => { state.period = id; loadStats() }),
          segmented("metric", t("chartMetric"), metrics, state.metric, (id) => { state.metric = id; render() }),
          el("label", { class: "pick" }, t("breakDownBy"), axis))),
      el("div", { id: "stats-body" }, body))
  }

  // A part that is loading keeps the height it had, and the control that asked keeps the focus, so a click
  // or a load moves nothing on the page.
  function render() {
    if (!signedIn) return
    const parts = { remaining: "#remaining-body", stats: "#stats-body" }
    const held = Object.entries(parts).map(([part, id]) => [id, state[part].loading ? root.querySelector(id)?.offsetHeight : 0])
    const focused = document.activeElement?.dataset?.key
    root.replaceChildren(remaining(), stats())
    for (const [id, height] of held) if (height) root.querySelector(id).style.minHeight = `${height}px`
    if (focused) root.querySelector(`[data-key="${focused}"]`)?.focus()
  }

  magpie.onVisibility((visible) => { if (visible) refresh() })
  refresh()
  return { render }
}
