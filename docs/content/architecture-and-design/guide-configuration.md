---
title: Configuring the in-product guide
summary: The Guide button on every page is a configuration file, not code. This is how to change what it says, page by page, and how to translate it.
order: 40
---

# Configuring the in-product guide

Every authenticated page carries a **Guide** button, pinned bottom right. It
opens two things:

- **What is on this screen** — a short walk through the page, pointing at the
  real controls rather than describing them
- **Suggested next step** — one action, chosen from the state of the page the
  reader is actually looking at

Both come from files in `config/guide/`. **There is no code behind any
individual page's guide**, which means you can change every word of it, add a
page, remove a page, or translate the lot, without a release and without a
developer.

If a page has no entry, it has no Guide button. That is deliberate: a button
that opens onto an empty panel is worse than no button, because people press
it twice before believing it.

---

## Where the files live

| Directory | What it is |
|---|---|
| `config/guide/` | The text shipped with the release. Replaced on every deploy. |
| `$GUIDE_CONFIG_DIR` | **Yours.** Read after the shipped files and wins over them. |

On a hosted environment, `wwwroot` is replaced by every deployment, so an
operator who edited the shipped files in place would lose their wording at the
next release. Point `GUIDE_CONFIG_DIR` at a directory on the persistent mount
instead — on Azure App Service that is `/home`:

```
GUIDE_CONFIG_DIR=/home/data/aegis-id/prod/guide
```

Files in both directories are read in filename order, and an entry in your
directory that claims the same route as a shipped one replaces it. So
overriding one page means a small file with one page in it, not a copy of
everything.

Locally the directory is re-read on every request, so editing a file and
refreshing the browser is enough. On `dev`, `qa` and `prod` it is read once at
startup, so a change there needs a restart — setting an app setting restarts
the app anyway.

**A file that fails to parse is skipped with a warning in the log, and the rest
still load.** A typo in a help text must never be the reason somebody cannot
sign in.

---

## YAML or JSON, whichever suits you

Both are read, from the same directory, into the same list. Use YAML when a
person maintains the file — it takes comments, and the long bodies read better.
Use JSON when something else generates it. `config/guide/90-example.json` is a
working example of the JSON form.

The shape is identical. Everything below is shown in YAML.

---

## One page entry

```yaml
pages:
  - match: /admin/notifications
    title: Notification delivery
    summary: >-
      Every sign-in code, reset link and recovery code leaves through here.

    tour:
      - selector: .field-group
        title: One transport, chosen per deployment
        body: >-
          Microsoft 365 goes through Graph app-only, because the sender is an
          unlicensed shared mailbox.

    next:
      - when:
          falsy: notificationSettings.email.enabled
        title: Email is off, so this deployment is fail-closed
        body: >-
          Until a transport is configured, nothing can be delivered.
        label: Configure a transport
        target: "#emailPreset"

      - when: always
        title: Delivery is configured
        body: >-
          The log below is the record of what left.
```

### `match` — which page this is for

A path pattern, where `*` matches one path segment and `**` matches the rest:

| Pattern | Matches |
|---|---|
| `/admin/wallets` | exactly that page |
| `/orgs/*/settings` | `/orgs/cloudstrucc-a7f3/settings` |
| `/dashboard/*/orgs/*` | one organization's dashboard |
| `/orgs/**` | that page and everything under it |

**The most specific pattern wins.** `/orgs/*/settings/wallets` is chosen over
`/orgs/*/settings` even though both match, because it names more segments. Among
patterns of equal length, the one with fewer wildcards wins, and after that your
directory beats the shipped one.

These are not regular expressions, and a pattern cannot be one — a pattern
somebody writes in a text file should not be able to make the server slow.

### `tour` — what is on this screen

A list of steps, in the order a reader should meet them.

- `selector` — a CSS selector for the control the step is about
- `title`, `body` — the step's text

**A step whose selector matches nothing on the rendered page is skipped,
silently.** Selectors drift: a class gets renamed and nobody thinks of the
guide. A tour that stops dead on a missing element is worse than one with a step
fewer, so the walkthrough is filtered against the live page each time it runs,
and the "Show me around" button hides itself when nothing is left to point at.

The steps always also appear as a written list inside the panel, which is what
somebody reads with scripting off.

### `next` — the suggested next step

An ordered list of candidates. **The first one whose condition holds is the one
shown**, so order in the file is priority order — and that is something you can
reason about without reading any code. End with `when: always` so there is
always an answer.

- `title`, `body` — what to say
- `label` — the text on the control, if there is one
- `href` — navigate somewhere
- `target` — a CSS selector for something already on this page. The guide
  scrolls to it and marks it rather than navigating away. If it is a tab or a
  blade link it is also pressed; a form field is focused and nothing more,
  because filling it in for somebody is not help.

Give a suggestion `label` plus either `href` or `target`, never both. A
suggestion with no label is a notice, which is the right shape when there is
nowhere useful to send anybody.

---

## Conditions

A condition names a value the page already publishes and an operator from a
fixed list. **Nothing is evaluated.** There is no expression language here, on
purpose: these files are operator-supplied, and a configuration format that can
run code is one that can be made to run somebody else's.

| Condition | True when |
|---|---|
| `when: always` | always — use it for the last entry |
| `truthy: a.b` | the value is set and not false |
| `falsy: a.b` | the value is missing, false, empty string or zero |
| `empty: a.b` | an empty list, empty object, blank string, or absent |
| `notEmpty: a.b` | the opposite |
| `equals: { path: a.b, value: x }` | the value reads as `x` |
| `atLeast: { path: a.b, value: 3 }` | a count, or a list length, of 3 or more |
| `lessThan: { path: a.b, value: 3 }` | fewer than 3 |
| `allOf: [ … ]` | every condition in the list holds |
| `anyOf: [ … ]` | at least one does |
| `not: { … }` | the inner condition does not hold |

**An operator you spell wrong is false**, not an error. The failure mode of a
mistyped condition should be a suggestion that does not appear, never a
confident wrong answer on somebody's screen.

### What a condition can read

The values the page passes to its own template, plus the shared ones every page
has. A few useful ones:

| Page | Reads |
|---|---|
| `/dashboard/*/orgs/*` | `connectedCount`, `inProgressCount`, `connectedApps`, `hasIssuerOrganizations`, `hasWalletChallengeLedger`, `workspace` |
| `/organizations/*` | `hasOrganizations`, `canAddWorkspace`, `workspacesUsed`, `workspaceLimit`, `planLabel` |
| `/admin/wallets`, `/orgs/*/settings/wallets` | `wallets`, `revokedCount` |
| `/admin/notifications` | `notificationSettings.email.enabled`, `notificationSettings.email.isGraph`, `deliveryLog` |
| `/admin/registration-codes` | `codes` |
| `/organizations/*/*/root-wallets` | `confirmedCount`, `meetsRecommended`, `liveBreakGlass` |
| `/organizations/*/*/domain` | `identity.isVerified`, `identity.isPending`, `identity.domain` |
| every page | `currentUser`, `isGlobalAdmin`, `currentTenant`, `locale`, `currentPath` |

The quickest way to find out what a page publishes is to look at the `res.render`
call for it in `src/routes/`; the second argument is the list.

Dotted paths are read safely — `__proto__`, `constructor` and `prototype` always
resolve to nothing.

---

## Translation

Any text field — `title`, `summary`, a step's `title` and `body`, a
suggestion's `title`, `body` and `label` — takes either a plain string or a map
of locale to string:

```yaml
    title:
      en-CA: Organization dashboard
      fr-CA: Tableau de bord de l'organisation
```

The locale comes from the reader's own account preference, or from the language
their browser asked for. Supported locales are `en-CA` and `fr-CA`.

Resolution falls back rather than blanking: an exact match first, then any
supported locale in the same language, then `en-CA`. **So a field you have not
translated reads in English instead of reading as nothing**, and a file can be
translated a page at a time.

The dashboard entry in `config/guide/20-subscriber.yml` is translated in full as
a worked example of the shape.

One honest caveat: **the web interface itself is English today** — only
notifications are bilingual. Translating the guide ahead of the pages it
describes would put one French panel on an English screen, so whether to do that
before the rest of the interface follows is your call, not a default.

---

## Which pages are never given a guide

- `/developer/docs/**` and `/developer/api` — the documentation is already an
  explanation; a floating button offering to explain it is noise on top of the
  thing it would explain
- `/auth/**` — and every other anonymous page. There is no reader to guide on a
  sign-in form
- any page with no entry

A page in the excluded list stays excluded even if you add an entry for it.

---

## Checking your work

`tests/guide.test.js` loads every file in `config/guide/` and asserts that it
parses, that no two entries claim the same route, that every suggestion with a
label carries exactly one of `href` or `target`, that every `href` points at a
route this application serves, and that every condition uses an operator from
the list above. Run it after editing:

```
npm test -- guide
```

A file in your `GUIDE_CONFIG_DIR` is not covered by that test, because it is
not in the repository. The same rules apply to it.
