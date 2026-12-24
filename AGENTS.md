# AGENTS.md

`aigo-magpie-plugin` is a [magpie](https://usemagpie.ai) provider plugin for AIGO. `README.md` owns what the
plugin does and how to install it. This file holds the rules for changing it.

## Release

- magpie installs `github:kargnas/aigo-magpie-plugin` from the head of `main` and offers an update when that
  commit changes. There are no tags, no GitHub releases and no npm package: a commit on `main` is a release.
- magpie's Discover listing finds the repository by its GitHub topic `magpie-plugin` and loads the committed
  `main` entry of `package.json`. Keep the topic, keep the repository public, and never make the entry a build
  output.
- Raise `version` in `package.json` and `package-lock.json` in every change that users receive.

## Generated files

- `locales/*.json` is the source of every string, and `ui/icon.svg` is the source of the icon.
- `npm run build:ui` writes the `magpie` block of `package.json` (icon, summaries, page with its service port,
  panel and menu titles), `ui/banner.svg`, `ui/messages.js` and `ui/vendor/`. Never edit those by hand. Commit them with their source, because
  magpie runs no build when it installs.
- To change the icon, replace `ui/icon.svg` and run `npm run build:ui`.

## Checks

- Run `npm test` and `npm run test:ui` before every commit. Both use fake servers and fake accounts.
- Never send a sign-in, a model request or a test request to the real AIGO from a test or a script.
- Test the plugin's behavior at its hooks (`auth`, `provider.models`, the `fetch` of `auth.loader`), not its
  private functions.

## Boundaries

- The access token goes only to `https://api.aigo.sh/v1/`. The browser goes only to
  `https://aigo.sh/console/cli-auth` for a sign-in. Keep both checks when either address changes.
- magpie's `x-magpie-*` headers never leave the plugin.
- The plugin adds to a request only what the README's **What AIGO receives** lists. Change that list in the
  commit that changes what a request carries.
- A read by magpie or by the page never has AIGO ask a provider. The plugin reads only the figures AIGO stored
  (`GET /v1/me/remaining-usage`) and keeps a good read for 5 minutes. Never call a route that starts a reading.
- The page's service gives the page no token, binds `127.0.0.1` only, and forwards only the reads in `READS`
  of `dashboard.mjs`.
- Add a feature only when AIGO has an API for it that a device sign-in can call. Do not copy a ZGAP feature
  whose API AIGO lacks.
- This repository is public. Keep secrets, tokens, real email addresses, internal hostnames, private
  repository names and local paths out of code, tests, commits and pull requests.
- Public text says in short what a user can do with the plugin. It never describes AIGO's internals. Public
  text is the `description` and `magpie` block of `package.json`, the strings in `locales/`, `README.md`, the
  repository description and topics, code comments, test names, commit messages and pull requests. What the
  plugin itself sends from the user's computer stays in the README's **What AIGO receives** and in the page's
  privacy text.

## Commits

- Write commit messages in Korean as Conventional Commits, with the reasons and the checks that ran in the
  body.
