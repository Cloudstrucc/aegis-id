// The in-product guide: "show me around", and what to do next.
//
// Two things, on every authenticated page:
//
//   * **a tour** — a short walk through what is on this screen, pointing at
//     the real controls rather than describing them
//   * **a suggested next step** — one action, chosen from the state of the
//     page the reader is actually looking at
//
// Both are **configuration, not code**. An operator who buys this product off
// the shelf changes what the guide says by editing a file, and needs no
// release to do it. That is the whole reason this is a loader and a matcher
// rather than a set of per-page components.
//
// ## Why conditions are declarative
//
// "What should I do next" is only useful if it reads the page. A dashboard
// with no root wallet should say so; the same dashboard an hour later should
// say something else. The obvious implementation — a predicate per page in
// JavaScript — puts the interesting half of the feature back in the code the
// operator cannot edit.
//
// So a condition names a value the page already publishes and an operator from
// a fixed list. Nothing is evaluated: there is no expression language here and
// no `eval`, because this file reads operator-supplied content and a
// configuration format that can run code is a configuration format that can be
// made to run somebody else's.
//
// ## Why both YAML and JSON
//
// YAML for people and JSON for whatever generates it. They parse to the same
// shape and are merged by the same loader, so an operator can keep a
// hand-written file beside one their own tooling writes.

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const config = require('../config');
const { DEFAULT_LOCALE, SUPPORTED_LOCALES } = require('./i18n-service');

// Shipped text first, then the operator's own. See `paths.guideOverlay`: the
// overlay is a separate directory because the shipped one is replaced by every
// deploy, and an operator's wording must outlive a release.
function guideDirs() {
  return [config.paths.guide, config.paths.guideOverlay].filter(Boolean);
}

// Paths the guide stays off.
//
// The documentation is already an explanation; a floating button offering to
// explain it is noise on top of the thing it would explain. Anonymous pages
// have no reader to guide — they have a sign-in form.
const EXCLUDED_PREFIXES = ['/developer/docs', '/developer/api', '/docs', '/auth'];

let cache = null;

/* ------------------------------------------------------------------ *
 * Loading
 * ------------------------------------------------------------------ */

function readConfigFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  if (/\.ya?ml$/i.test(file)) {
    // `load`, never `loadAll` with custom types: the default schema has no
    // constructors that build arbitrary objects.
    return yaml.load(raw, { filename: file }) || {};
  }
  return JSON.parse(raw);
}

/**
 * Every page entry from every file in `config/guide`, in one list.
 *
 * Files are read in name order so two files claiming the same route resolve
 * predictably, and a file that fails to parse is skipped with a warning rather
 * than taking the deployment down — a typo in a help text must not stop people
 * signing in.
 */
function loadPages() {
  const pages = [];

  guideDirs().forEach((dir, dirIndex) => {
    if (!fs.existsSync(dir)) {
      return;
    }
    const files = fs
      .readdirSync(dir)
      .filter((name) => /\.(ya?ml|json)$/i.test(name))
      .sort();

    for (const name of files) {
      const file = path.join(dir, name);
      try {
        const parsed = readConfigFile(file);
        for (const page of parsed.pages || []) {
          // `rank` is only a tie-break for two entries claiming the same
          // route: the overlay's copy wins, which is what makes overriding one
          // page's wording possible without copying the whole file.
          pages.push({ ...page, source: name, rank: dirIndex });
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(`[guide] ignoring ${name}: ${error.message}`);
      }
    }
  });

  // Most specific first, so `/orgs/*/settings/wallets` wins over `/orgs/**`.
  // Segment count before wildcard count: a longer path is more specific than a
  // shorter one whatever the wildcards do.
  return pages.sort((left, right) => {
    const l = String(left.match || '');
    const r = String(right.match || '');
    const segments = r.split('/').filter(Boolean).length - l.split('/').filter(Boolean).length;
    if (segments !== 0) {
      return segments;
    }
    const wildcards = (l.match(/\*/g) || []).length - (r.match(/\*/g) || []).length;
    if (wildcards !== 0) {
      return wildcards;
    }
    return right.rank - left.rank;
  });
}

function pages() {
  // Re-read every time on localhost, so editing a guide file is a browser
  // refresh rather than a restart. Cached everywhere else: these files do not
  // change between deployments.
  if (config.app.env !== 'production') {
    return loadPages();
  }
  if (!cache) {
    cache = loadPages();
  }
  return cache;
}

function clearGuideCache() {
  cache = null;
}

/* ------------------------------------------------------------------ *
 * Matching
 * ------------------------------------------------------------------ */

/**
 * `*` matches one path segment, `**` matches the rest.
 *
 * Deliberately not a regular expression from the file: a pattern an operator
 * writes should not be able to take the server down with a slow one.
 */
function matchesPath(pattern, currentPath) {
  if (!pattern) {
    return false;
  }
  const patternParts = String(pattern).split('/').filter(Boolean);
  const pathParts = String(currentPath).split('/').filter(Boolean);

  for (let index = 0; index < patternParts.length; index += 1) {
    const part = patternParts[index];
    if (part === '**') {
      return true;
    }
    if (index >= pathParts.length) {
      return false;
    }
    if (part !== '*' && part !== pathParts[index]) {
      return false;
    }
  }
  return patternParts.length === pathParts.length;
}

/* ------------------------------------------------------------------ *
 * Localization
 * ------------------------------------------------------------------ */

/**
 * A text field is either a string or a map of locale to string.
 *
 * A plain string is the common case and stays readable in the file; a map is
 * what a translated deployment uses. An unknown locale falls back to the
 * default rather than rendering blank, because a missing translation should
 * degrade to English, not to nothing.
 */
function text(value, locale) {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (value[locale]) {
    return String(value[locale]);
  }
  // Same language, different region, before giving up on the language.
  const language = String(locale || '').split('-')[0];
  const sameLanguage = SUPPORTED_LOCALES.find(
    (candidate) => candidate.split('-')[0] === language && value[candidate]
  );
  if (sameLanguage) {
    return String(value[sameLanguage]);
  }
  return String(value[DEFAULT_LOCALE] || '');
}

/* ------------------------------------------------------------------ *
 * Conditions
 * ------------------------------------------------------------------ */

/**
 * Read a dotted path out of the page's own locals.
 *
 * Refuses prototype keys: a configuration file is operator-supplied, and
 * `__proto__.foo` resolving to something is a way to read where the author of
 * a help text should not be reading.
 */
function readPath(source, dotted) {
  const parts = String(dotted || '').split('.').filter(Boolean);
  let current = source;
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
      return undefined;
    }
    if (current === null || current === undefined) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function isEmpty(value) {
  if (value === null || value === undefined || value === false || value === '') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length === 0;
  }
  return false;
}

/** How many things a value stands for: a count, a list length, or 0/1. */
function sizeOf(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  if (typeof value === 'string') {
    return value.length;
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).length;
  }
  return value ? 1 : 0;
}

/**
 * The fixed list of operators. Anything else is false, so a typo hides a
 * suggestion rather than showing the wrong one — the failure mode of a
 * misspelled condition should be silence, not a confident wrong answer.
 */
function conditionHolds(when, locals) {
  if (when === undefined || when === null || when === 'always' || when === true) {
    return true;
  }
  if (typeof when !== 'object') {
    return false;
  }

  // Composition, so a suggestion can depend on two facts without needing an
  // expression language to say so.
  if (Array.isArray(when.allOf)) {
    return when.allOf.every((part) => conditionHolds(part, locals));
  }
  if (Array.isArray(when.anyOf)) {
    return when.anyOf.some((part) => conditionHolds(part, locals));
  }
  if (when.not !== undefined) {
    return !conditionHolds(when.not, locals);
  }

  if (when.truthy !== undefined) {
    return Boolean(readPath(locals, when.truthy));
  }
  if (when.falsy !== undefined) {
    return !readPath(locals, when.falsy);
  }
  if (when.empty !== undefined) {
    return isEmpty(readPath(locals, when.empty));
  }
  if (when.notEmpty !== undefined) {
    return !isEmpty(readPath(locals, when.notEmpty));
  }
  if (when.equals !== undefined) {
    return String(readPath(locals, when.equals.path)) === String(when.equals.value);
  }
  if (when.atLeast !== undefined) {
    return sizeOf(readPath(locals, when.atLeast.path)) >= Number(when.atLeast.value || 0);
  }
  if (when.lessThan !== undefined) {
    return sizeOf(readPath(locals, when.lessThan.path)) < Number(when.lessThan.value || 0);
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Building the guide for one request
 * ------------------------------------------------------------------ */

function isExcluded(currentPath) {
  return EXCLUDED_PREFIXES.some(
    (prefix) => currentPath === prefix || currentPath.startsWith(`${prefix}/`)
  );
}

/**
 * The guide for this page, or null when there is nothing to say.
 *
 * Null rather than an empty panel: a button that opens onto "no content" is
 * worse than no button, because somebody presses it twice before believing it.
 */
function buildGuide({ currentPath, locale, locals = {} } = {}) {
  const guidePath = String(currentPath || '');

  if (!locals.isAuthenticated || isExcluded(guidePath)) {
    return null;
  }

  const page = pages().find((candidate) => matchesPath(candidate.match, guidePath));
  if (!page) {
    return null;
  }

  const resolvedLocale = locale || DEFAULT_LOCALE;
  const t = (value) => text(value, resolvedLocale);

  const steps = (page.tour || [])
    .filter((step) => conditionHolds(step.when, locals))
    .map((step) => ({
      selector: String(step.selector || ''),
      title: t(step.title),
      body: t(step.body)
    }))
    .filter((step) => step.title || step.body);

  // The first suggestion whose condition holds. Order in the file is the
  // priority order, which is the thing an operator can reason about without
  // reading any code.
  const candidate = (page.next || []).find((entry) => conditionHolds(entry.when, locals));
  const next = candidate
    ? {
        title: t(candidate.title),
        body: t(candidate.body),
        href: candidate.href ? String(candidate.href) : '',
        label: t(candidate.label) || '',
        // An in-page anchor or a modal target rather than a navigation, for a
        // next step that is already on this screen.
        target: candidate.target ? String(candidate.target) : ''
      }
    : null;

  if (steps.length === 0 && !next) {
    return null;
  }

  return {
    page: String(page.match || ''),
    title: t(page.title) || 'Guide',
    summary: t(page.summary),
    steps,
    hasSteps: steps.length > 0,
    next,
    source: page.source
  };
}

/**
 * Express middleware. Builds the guide at render time, from the context the
 * page is actually rendering with.
 *
 * It wraps `res.render` rather than writing to `res.locals` on the way in,
 * because middleware runs *before* the route handler and would therefore see
 * only the shared locals — the signed-in user and the current tenant, and
 * nothing about the screen. Half of this feature is "what should I do next",
 * which is only answerable from the page's own data: how many adapters are
 * configured, whether a domain is proven, whether a wallet has ever connected.
 * Those arrive as the second argument to `render`, so that is where to read
 * them.
 *
 * The merge is page-over-shared, matching what Express itself does when it
 * builds the template context, so a condition reads exactly the value the
 * template renders.
 */
function attachGuide(req, res, next) {
  const render = res.render.bind(res);

  res.render = function renderWithGuide(view, options, callback) {
    // `res.render(view, callback)` is a legal call; there is no context to
    // read in it, so leave it alone.
    if (options && typeof options === 'object') {
      try {
        options.guide = buildGuide({
          currentPath: req.path,
          locale: res.locals.locale,
          locals: { ...res.locals, ...options }
        });
      } catch (error) {
        // A broken guide file must never be the reason a page does not render.
        // eslint-disable-next-line no-console
        console.warn(`[guide] skipped for ${req.path}: ${error.message}`);
        options.guide = null;
      }
    }
    return render(view, options, callback);
  };

  next();
}

module.exports = {
  EXCLUDED_PREFIXES,
  attachGuide,
  buildGuide,
  clearGuideCache,
  conditionHolds,
  loadPages,
  matchesPath,
  text
};
