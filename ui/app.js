/* The sandbox supplies theme and menu context. Sign-in stays in magpie's native account UI. */
async function start() {
  const theme = await magpie.ready
  await i18next.init({
    lng: theme.lang, fallbackLng: "en", resources: globalThis.aigoMessages,
    interpolation: { escapeValue: false },
  })
  const app = document.getElementById("app")
  app.innerHTML = `
    <header class="masthead">
      <div class="brand"><img src="icon.svg" width="36" height="36" alt=""><strong>AIGO</strong><span class="edition">for magpie</span></div>
      <div id="tabs" class="segmented" role="group" hidden>
        <button type="button" data-tab="usage" data-i18n="usageTab"></button>
        <button type="button" data-tab="guide" data-i18n="guideTab"></button>
      </div>
    </header>
    <div id="usage" hidden></div>
    <div id="guide">
      <section id="setup" class="setup" aria-labelledby="setup-title">
        <div class="section-heading"><div><h2 id="setup-title" data-i18n="setupTitle"></h2></div><span class="pill" data-i18n="noTerminal"></span></div>
        <p id="context" class="context" hidden></p>
        <ol class="steps">
          <li id="sign-in" tabindex="-1"><span class="step-number">01</span><div><h3 data-i18n="signInTitle"></h3><p class="path">Plugins <span>›</span> Installed <span>›</span> AIGO <span>›</span> Sign in</p><p data-i18n="signInBody"></p></div></li>
          <li><span class="step-number">02</span><div><h3 data-i18n="approveTitle"></h3><p class="path" data-i18n="approvePath"></p><p data-i18n="approveBody"></p></div></li>
          <li id="agent" tabindex="-1"><span class="step-number">03</span><div><h3 data-i18n="agentTitle"></h3><p class="path">Agents <span>›</span> <span data-i18n="yourAgent"></span> <span>›</span> <span data-i18n="aigoModel"></span></p><p data-i18n="agentBody"></p></div></li>
          <li><span class="step-number">04</span><div><h3 data-i18n="menuBarTitle"></h3><p class="path">Settings <span>›</span> Allowances <span>›</span> Allowances in the menu bar <span>›</span> AIGO</p><p data-i18n="menuBarBody"></p></div></li>
        </ol>
      </section>
      <p class="console"><span data-i18n="consoleBody"></span> <a href="https://aigo.sh/console/" target="_blank" rel="noreferrer" data-i18n="consoleLink"></a></p>
      <details class="privacy"><summary data-i18n="privacyTitle"></summary><p data-i18n="privacyBody"></p><p data-i18n="revokeBody"></p></details>
    </div>
`

  const tabs = document.getElementById("tabs")
  function select(tab) {
    for (const button of tabs.children) button.setAttribute("aria-pressed", String(button.dataset.tab === tab))
    for (const id of ["usage", "guide"]) document.getElementById(id).hidden = id !== tab
  }
  tabs.addEventListener("click", (event) => event.target.dataset.tab && select(event.target.dataset.tab))
  // Only the service page draws usage. It opens on the usage of a signed-in member, and on the guide otherwise.
  const usage = globalThis.aigoUsage?.(document.getElementById("usage"), (signedIn) => {
    if (tabs.hidden === signedIn) select(signedIn ? "usage" : "guide")
    tabs.hidden = !signedIn
  })

  let action
  function translate() {
    for (const el of app.querySelectorAll("[data-i18n]")) el.textContent = i18next.t(el.dataset.i18n)
    const context = document.getElementById("context")
    const name = action?.agent?.name || action?.provider?.name
    context.hidden = !name
    // A menu's row name is user-controlled; it is always text, never markup.
    context.textContent = name ? i18next.t("context", { name }) : ""
    usage?.render()
  }
  translate()
  magpie.onTheme(async ({ lang }) => { await i18next.changeLanguage(lang); translate() })
  document.getElementById("initializing").remove()
  app.hidden = false
  magpie.onAction((value) => {
    action = value
    select("guide")
    translate()
    const target = document.getElementById(value.id === "agent-setup" ? "agent" : "sign-in")
    target.scrollIntoView({ block: "center" })
    target.focus({ preventScroll: true })
  })
}

start()
