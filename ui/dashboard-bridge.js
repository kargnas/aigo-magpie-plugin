// The service page speaks the documented handshake of magpie's static page bridge with the window.
(() => {
  const themes = [], pendingActions = [], visibility = []
  let onAction
  let resolve
  const api = { ready: new Promise(done => { resolve = done }), visible: true,
    onTheme: fn => themes.push(fn), onAction: fn => { onAction = fn; for (const value of pendingActions.splice(0)) fn(value) }, onVisibility: fn => visibility.push(fn) }
  function paint(theme) {
    document.documentElement.dataset.theme = theme.dark ? "dark" : "light"
    document.documentElement.lang = theme.lang || "en"
    document.documentElement.style.colorScheme = theme.dark ? "dark" : "light"
    for (const [key, value] of Object.entries(theme.tokens ?? {})) document.documentElement.style.setProperty(`--magpie-${key}`, value)
  }
  addEventListener("message", event => {
    if (event.source !== parent || event.data?.magpie !== 1) return
    const message = event.data
    if (message.id === "aigo-page" && message.result) {
      paint(message.result); api.visible = message.result.visible !== false; resolve(message.result)
    }
    if (message.event === "theme") { paint(message.data); for (const fn of themes) fn(message.data) }
    if (message.event === "action") { if (onAction) onAction(message.data); else pendingActions.push(message.data) }
    if (message.event === "visibility") { api.visible = message.data.visible; for (const fn of visibility) fn(api.visible) }
  })
  // The sandbox drops a link that asks for a new window, so the window opens it in the browser.
  document.addEventListener("click", event => {
    const link = event.target?.closest?.('a[target="_blank"][href^="https://"]')
    if (!link || event.defaultPrevented || event.button !== 0) return
    event.preventDefault()
    parent.postMessage({ magpie: 1, id: "aigo-open", method: "url.open", params: { url: link.href } }, "*")
  })
  window.magpie = api
  parent.postMessage({ magpie: 1, id: "aigo-page", method: "hello" }, "*")
})()
