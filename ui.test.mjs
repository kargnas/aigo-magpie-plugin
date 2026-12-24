import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { AigoPlugin } from "./index.mjs"

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8")
const pkg = JSON.parse(read("./package.json"))
const translations = Object.fromEntries(readdirSync(new URL("./locales/", import.meta.url)).map((file) => [file.slice(0, -5), JSON.parse(read(`./locales/${file}`))]))

test("shipped icon, translations and i18next match their source", () => {
  assert.equal(pkg.magpie.icon, `data:image/svg+xml;base64,${Buffer.from(read("./ui/icon.svg")).toString("base64")}`)
  const context = {}
  runInNewContext(read("./ui/messages.js"), context)
  assert.deepEqual(JSON.parse(JSON.stringify(context.aigoMessages)), Object.fromEntries(Object.entries(translations).map(([lang, translation]) => [lang, { translation }])))
  assert.equal(read("./ui/vendor/i18next.min.js"), read("./node_modules/i18next/dist/umd/i18next.min.js"))
  assert.ok(read("./ui/banner.svg").includes(read("./ui/icon.svg").trim().slice("<svg ".length)), "the banner draws the current icon")
  assert.equal(read("./ui/vendor/i18next.LICENSE"), read("./node_modules/i18next/LICENSE"))
  assert.deepEqual(pkg.magpie.page, { title: "AIGO", file: "ui/index.html", icon: "ui/icon.svg", service: { port: context.aigoPagePort, option: "port" } })
  assert.deepEqual(pkg.magpie.options, { port: context.aigoPagePort })
})

test("every locale covers the UI, native labels and manifest limits", async () => {
  const { auth } = await AigoPlugin()
  const keys = Object.keys(translations.en).sort()
  for (const [lang, strings] of Object.entries(translations)) {
    assert.deepEqual(Object.keys(strings).sort(), keys, lang)
    assert.ok(Object.values(strings).every((value) => typeof value === "string" && value.trim()), lang)
    assert.equal(pkg.magpie.summary[lang], strings.summary)
    assert.ok(Buffer.byteLength(strings.summary) <= 300, lang)
    assert.equal(auth.methods[0].labels[lang], strings.signInLabel)
    // magpie cuts an option's label at 60 characters and its description at 300.
    for (const option of auth.options) {
      assert.equal(option.labels[lang], strings.keepEffortLabel)
      assert.equal(option.descriptions[lang], strings.keepEffortDescription)
      assert.ok([...option.labels[lang]].length <= 60 && [...option.descriptions[lang]].length <= 300, lang)
    }
    // magpie cuts a card action's label at 40 characters.
    for (const key of ["consoleAction", "reloadAction"]) assert.ok([...strings[key]].length <= 40, `${lang} ${key}`)
    for (const panel of pkg.magpie.panels) assert.equal(panel.titles[lang], strings.panelTitle)
    for (const action of pkg.magpie.actions) assert.equal(action.titles[lang], strings.menuTitle)
  }
  const screens = read("./ui/app.js") + read("./ui/usage.js")
  for (const [, attribute, call] of screens.matchAll(/data-i18n="([^"]+)"|\bt\("([^"]+)"/g)) assert.ok((attribute ?? call) in translations.en, attribute ?? call)
  const native = ["summary", "signInLabel", "panelTitle", "menuTitle", "keepEffortLabel", "keepEffortDescription", "consoleAction", "reloadAction"]
  assert.deepEqual(keys.filter((key) => !screens.includes(`"${key}"`) && !native.includes(key)), [], "every string is shown somewhere")
})

test("window entry points and their assets ship together inside the page sandbox", () => {
  // The service page is the plugin's own document, with its own bridge to the window.
  for (const entry of [pkg.magpie.page, ...pkg.magpie.panels, { file: "ui/dashboard.html" }]) {
    const html = read(`./${entry.file}`)
    assert.match(html, entry.file === "ui/dashboard.html" ? /dashboard-bridge\.js/ : /_magpie\/bridge\.js/)
    for (const [, file] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (file === "_magpie/bridge.js") continue
      assert.ok(!file.includes("..") && !file.includes(":"), file)
      assert.ok(read(`./ui/${file}`).length, file)
    }
  }
  // An action opens the plugin's page, so magpie keeps none for a plugin without one.
  assert.equal(pkg.magpie.actions.length, 2)
  assert.ok(pkg.files.includes("ui") && pkg.files.includes("locales") && pkg.files.includes("dashboard.mjs"))
  assert.equal(pkg.magpie.permissions, undefined)
})
