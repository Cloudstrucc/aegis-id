const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  EXCLUDED_PREFIXES,
  attachGuide,
  buildGuide,
  conditionHolds,
  loadPages,
  matchesPath,
  text
} = require('../src/services/guide-service');

// The in-product guide.
//
// What the guide says is a configuration file, which is the point of it — an
// operator who buys this product changes the wording without a release. The
// cost of that is the usual one for configuration: nothing in the type system
// is checking it, and a mistake shows up as a panel that silently says less
// than it should.
//
// So this file is in two halves. The first exercises the matcher, the locale
// fallback and the condition operators directly, because those are the three
// places a wrong answer would be confidently wrong rather than absent. The
// second loads the real files in config/guide and holds them to the rules the
// administrator documentation states — most importantly that a suggestion
// naming an action carries the control that performs it, and that the control
// points somewhere this application actually serves.
//
// What no test here can check is whether the wording is any good. What it can
// check is that the mechanism behind it still works after somebody rewrites it.

const ROOT = path.join(__dirname, '..');
const GUIDE_DIR = path.join(ROOT, 'config', 'guide');

/* ====================================================================== *
 * The matcher
 * ====================================================================== */

test('a literal pattern matches only its own path', () => {
  assert.equal(matchesPath('/admin/wallets', '/admin/wallets'), true);
  assert.equal(matchesPath('/admin/wallets', '/admin/wallets/extra'), false);
  assert.equal(matchesPath('/admin/wallets', '/admin'), false);
});

test('a single star matches one segment and no more', () => {
  assert.equal(matchesPath('/orgs/*/settings', '/orgs/cloudstrucc-a7f3/settings'), true);
  // The wildcard is a segment, not a prefix: a deeper path is a different page
  // and usually has an entry of its own.
  assert.equal(matchesPath('/orgs/*/settings', '/orgs/a/settings/wallets'), false);
  assert.equal(matchesPath('/orgs/*/settings', '/orgs/settings'), false);
});

test('a double star matches the rest of the path', () => {
  assert.equal(matchesPath('/orgs/**', '/orgs/a/settings/wallets/anything'), true);
  assert.equal(matchesPath('/orgs/**', '/orgs/a'), true);
  assert.equal(matchesPath('/orgs/**', '/organizations/a'), false);
});

test('an empty pattern matches nothing', () => {
  assert.equal(matchesPath('', '/admin'), false);
  assert.equal(matchesPath(undefined, '/admin'), false);
});

test('the most specific entry wins, longer path before fewer wildcards', () => {
  const pages = loadPages();
  const order = pages.map((page) => page.match);

  const settings = order.indexOf('/orgs/*/settings');
  const wallets = order.indexOf('/orgs/*/settings/wallets');
  assert.ok(wallets >= 0 && settings >= 0, 'both entries exist');
  assert.ok(
    wallets < settings,
    '/orgs/*/settings/wallets must be considered before /orgs/*/settings'
  );

  // And the lookup agrees with the ordering, which is the thing that actually
  // matters — the sort is only how it gets there.
  const guide = buildGuide({
    currentPath: '/orgs/cloudstrucc-a7f3/settings/wallets',
    locals: { isAuthenticated: true, wallets: [], revokedCount: 0 }
  });
  assert.equal(guide.page, '/orgs/*/settings/wallets');
});

/* ====================================================================== *
 * Localization
 * ====================================================================== */

test('a plain string is used whatever the locale', () => {
  assert.equal(text('Root wallets', 'fr-CA'), 'Root wallets');
});

test('a locale map resolves exactly when it can', () => {
  const value = { 'en-CA': 'Dashboard', 'fr-CA': 'Tableau de bord' };
  assert.equal(text(value, 'fr-CA'), 'Tableau de bord');
  assert.equal(text(value, 'en-CA'), 'Dashboard');
});

test('an unsupported locale falls back to the default rather than blank', () => {
  // The failure that matters: a missing translation must degrade to English,
  // not to an empty panel.
  const value = { 'en-CA': 'Dashboard' };
  assert.equal(text(value, 'de-DE'), 'Dashboard');
  assert.equal(text(value, 'fr-CA'), 'Dashboard');
});

test('a region miss still finds the same language', () => {
  const value = { 'en-CA': 'Dashboard', 'fr-CA': 'Tableau de bord' };
  assert.equal(text(value, 'fr-FR'), 'Tableau de bord');
  assert.equal(text(value, 'fr'), 'Tableau de bord');
});

test('the dashboard entry is translated in full, as the worked example', () => {
  const en = buildGuide({
    currentPath: '/dashboard/s1/orgs/w1',
    locale: 'en-CA',
    locals: { isAuthenticated: true, hasIssuerOrganizations: false }
  });
  const fr = buildGuide({
    currentPath: '/dashboard/s1/orgs/w1',
    locale: 'fr-CA',
    locals: { isAuthenticated: true, hasIssuerOrganizations: false }
  });

  assert.equal(en.steps.length, fr.steps.length);
  assert.notEqual(en.title, fr.title, 'the page title is translated');
  assert.notEqual(en.next.title, fr.next.title, 'the suggestion is translated');
  en.steps.forEach((step, index) => {
    assert.notEqual(step.title, fr.steps[index].title, `step ${index + 1} is translated`);
    assert.ok(fr.steps[index].body.length > 0, `step ${index + 1} has French body text`);
  });
  // The target is a selector, not prose, so it must be identical in both.
  assert.equal(en.next.target, fr.next.target);
});

/* ====================================================================== *
 * Conditions
 * ====================================================================== */

test('always and a bare true hold; an unknown operator does not', () => {
  assert.equal(conditionHolds('always', {}), true);
  assert.equal(conditionHolds(true, {}), true);
  assert.equal(conditionHolds(undefined, {}), true);
  // The important one. A misspelled operator must hide a suggestion, never
  // show one that does not apply.
  assert.equal(conditionHolds({ truthyy: 'a' }, { a: 1 }), false);
  assert.equal(conditionHolds('sometimes', { a: 1 }), false);
});

test('truthy and falsy read a dotted path', () => {
  const locals = { notificationSettings: { email: { enabled: true } } };
  assert.equal(conditionHolds({ truthy: 'notificationSettings.email.enabled' }, locals), true);
  assert.equal(conditionHolds({ falsy: 'notificationSettings.email.enabled' }, locals), false);
  assert.equal(conditionHolds({ falsy: 'notificationSettings.sms.enabled' }, locals), true);
  // A path through nothing is nothing, not a crash.
  assert.equal(conditionHolds({ truthy: 'a.b.c.d' }, {}), false);
});

test('empty and notEmpty cover lists, objects, strings and absence', () => {
  assert.equal(conditionHolds({ empty: 'codes' }, { codes: [] }), true);
  assert.equal(conditionHolds({ empty: 'codes' }, { codes: [1] }), false);
  assert.equal(conditionHolds({ empty: 'codes' }, {}), true);
  assert.equal(conditionHolds({ empty: 'identity' }, { identity: {} }), true);
  assert.equal(conditionHolds({ notEmpty: 'name' }, { name: 'x' }), true);
  assert.equal(conditionHolds({ notEmpty: 'name' }, { name: '' }), false);
});

test('equals compares as text, so 3 and "3" agree', () => {
  assert.equal(conditionHolds({ equals: { path: 'n', value: 3 } }, { n: 3 }), true);
  assert.equal(conditionHolds({ equals: { path: 'n', value: '3' } }, { n: 3 }), true);
  assert.equal(conditionHolds({ equals: { path: 'n', value: 4 } }, { n: 3 }), false);
});

test('atLeast and lessThan count a number or a length', () => {
  assert.equal(conditionHolds({ atLeast: { path: 'n', value: 2 } }, { n: 2 }), true);
  assert.equal(conditionHolds({ atLeast: { path: 'n', value: 2 } }, { n: 1 }), false);
  assert.equal(conditionHolds({ atLeast: { path: 'xs', value: 2 } }, { xs: [1, 2] }), true);
  assert.equal(conditionHolds({ lessThan: { path: 'n', value: 3 } }, { n: 2 }), true);
  assert.equal(conditionHolds({ lessThan: { path: 'n', value: 3 } }, { n: 3 }), false);
  // Absent reads as zero, which is what makes `lessThan: 1` the natural way to
  // say "none confirmed".
  assert.equal(conditionHolds({ lessThan: { path: 'confirmedCount', value: 1 } }, {}), true);
});

test('allOf, anyOf and not compose without an expression language', () => {
  const locals = { a: true, b: false };
  assert.equal(conditionHolds({ allOf: [{ truthy: 'a' }, { falsy: 'b' }] }, locals), true);
  assert.equal(conditionHolds({ allOf: [{ truthy: 'a' }, { truthy: 'b' }] }, locals), false);
  assert.equal(conditionHolds({ anyOf: [{ truthy: 'b' }, { truthy: 'a' }] }, locals), true);
  assert.equal(conditionHolds({ anyOf: [{ truthy: 'b' }] }, locals), false);
  assert.equal(conditionHolds({ not: { truthy: 'b' } }, locals), true);
});

test('a dotted path cannot walk the prototype chain', () => {
  // These files are operator-supplied. `__proto__.foo` resolving to anything
  // would be a way to read where the author of a help text has no business
  // reading.
  assert.equal(conditionHolds({ truthy: '__proto__.constructor' }, {}), false);
  assert.equal(conditionHolds({ truthy: 'constructor.name' }, {}), false);
  assert.equal(conditionHolds({ notEmpty: 'a.__proto__' }, { a: { b: 1 } }), false);
});

/* ====================================================================== *
 * Building one guide
 * ====================================================================== */

test('an anonymous reader is never given a guide', () => {
  assert.equal(buildGuide({ currentPath: '/admin', locals: { isAuthenticated: false } }), null);
  assert.equal(buildGuide({ currentPath: '/admin', locals: {} }), null);
});

test('the documentation and the anonymous flows are excluded', () => {
  for (const prefix of EXCLUDED_PREFIXES) {
    assert.equal(
      buildGuide({ currentPath: prefix, locals: { isAuthenticated: true } }),
      null,
      `${prefix} itself`
    );
    assert.equal(
      buildGuide({ currentPath: `${prefix}/anything/deeper`, locals: { isAuthenticated: true } }),
      null,
      `below ${prefix}`
    );
  }
  // The documentation is already an explanation, so a button offering to
  // explain it is noise on top of the thing it would explain.
  assert.ok(EXCLUDED_PREFIXES.includes('/developer/docs'));
});

test('a page with no entry has no guide, so no button renders', () => {
  assert.equal(
    buildGuide({ currentPath: '/some/page/nobody/configured', locals: { isAuthenticated: true } }),
    null
  );
});

test('the first suggestion whose condition holds is the one shown', () => {
  const at = (locals) =>
    buildGuide({ currentPath: '/admin/notifications', locals: { isAuthenticated: true, ...locals } })
      .next.title;

  const offAndSilent = at({ notificationSettings: { email: { enabled: false } }, deliveryLog: [] });
  const onButUntested = at({ notificationSettings: { email: { enabled: true } }, deliveryLog: [] });
  const working = at({ notificationSettings: { email: { enabled: true } }, deliveryLog: [{}] });

  assert.notEqual(offAndSilent, onButUntested);
  assert.notEqual(onButUntested, working);
  assert.match(offAndSilent, /fail-closed/i, 'an unconfigured transport is said plainly');
});

test('a root-wallet count below one, below three, and at rest each read differently', () => {
  const at = (locals) =>
    buildGuide({
      currentPath: '/organizations/s1/w1/root-wallets',
      locals: { isAuthenticated: true, ...locals }
    }).next;

  assert.match(at({ confirmedCount: 0 }).title, /no root wallet/i);
  assert.match(at({ confirmedCount: 2, liveBreakGlass: null }).title, /below/i);
  // One is the bar to operate; three is the bar to be safe. At three with a
  // code behind it there is nothing left to suggest, so it says so.
  assert.match(at({ confirmedCount: 3, liveBreakGlass: { id: 'x' } }).title, /recover itself/i);
});

test('the middleware builds the guide from the page context, not just the shared locals', () => {
  // The reason it wraps res.render at all: middleware runs before the route,
  // so `connectedCount` and the rest only exist at render time.
  let rendered = null;
  const req = { path: '/dashboard/s1/orgs/w1' };
  const res = {
    locals: { isAuthenticated: true, locale: 'en-CA' },
    render(view, options) {
      rendered = options;
    }
  };

  attachGuide(req, res, () => {});
  res.render('pages/dashboard', {
    hasIssuerOrganizations: true,
    connectedCount: 0,
    connectedApps: [],
    hasWalletChallengeLedger: false
  });

  assert.ok(rendered.guide, 'a guide was attached');
  assert.match(rendered.guide.next.title, /no platform is connected/i);
});

test('the middleware leaves the callback form of render alone', () => {
  let sawCallback = false;
  const res = {
    locals: { isAuthenticated: true },
    render(view, options) {
      sawCallback = typeof options === 'function';
    }
  };
  attachGuide({ path: '/admin' }, res, () => {});
  res.render('pages/x', () => {});
  assert.equal(sawCallback, true);
});

/* ====================================================================== *
 * The shipped configuration
 * ====================================================================== */

const files = fs
  .readdirSync(GUIDE_DIR)
  .filter((name) => /\.(ya?ml|json)$/i.test(name))
  .sort();

const KNOWN_OPERATORS = [
  'truthy',
  'falsy',
  'empty',
  'notEmpty',
  'equals',
  'atLeast',
  'lessThan',
  'allOf',
  'anyOf',
  'not'
];

test('both configuration formats are shipped and both load', () => {
  // The format is documented as "YAML or JSON, whichever suits you". That is
  // only true while both are actually exercised.
  assert.ok(files.some((name) => /\.ya?ml$/i.test(name)), 'at least one YAML file');
  assert.ok(files.some((name) => /\.json$/i.test(name)), 'at least one JSON file');

  const pages = loadPages();
  const sources = new Set(pages.map((page) => page.source));
  for (const name of files) {
    assert.ok(sources.has(name), `${name} contributed at least one page`);
  }
});

test('every file parses, so none is being silently skipped', () => {
  // loadPages warns and carries on rather than throwing, which is right at
  // runtime and useless as a check. Here the files are parsed strictly.
  const yaml = require('js-yaml');
  for (const name of files) {
    const raw = fs.readFileSync(path.join(GUIDE_DIR, name), 'utf8');
    const parsed = /\.ya?ml$/i.test(name) ? yaml.load(raw, { filename: name }) : JSON.parse(raw);
    assert.ok(Array.isArray(parsed.pages), `${name} has a pages list`);
    assert.ok(parsed.pages.length > 0, `${name} is not empty`);
  }
});

test('no two entries claim the same route', () => {
  // Two entries for one page means one of them is dead and nobody knows which.
  // An override belongs in GUIDE_CONFIG_DIR, not beside the file it replaces.
  const seen = new Map();
  for (const page of loadPages()) {
    const previous = seen.get(page.match);
    assert.equal(
      previous,
      undefined,
      `${page.match} is claimed by both ${previous} and ${page.source}`
    );
    seen.set(page.match, page.source);
  }
});

test('every entry has a match, a title and something to say', () => {
  for (const page of loadPages()) {
    assert.ok(page.match, `${page.source}: an entry has no match`);
    assert.ok(page.title, `${page.match}: no title`);
    const steps = page.tour || [];
    const next = page.next || [];
    assert.ok(
      steps.length > 0 || next.length > 0,
      `${page.match}: neither a tour nor a suggestion, so it would render nothing`
    );
  }
});

test('every tour step names a selector and has text', () => {
  for (const page of loadPages()) {
    for (const [index, step] of (page.tour || []).entries()) {
      const where = `${page.match} step ${index + 1}`;
      assert.ok(step.selector, `${where}: no selector, so it can point at nothing`);
      assert.ok(text(step.title, 'en-CA'), `${where}: no title`);
      assert.ok(text(step.body, 'en-CA'), `${where}: no body`);
    }
  }
});

test('every suggestion that names an action carries exactly one control', () => {
  // The same rule as every empty state in this product: a sentence naming an
  // action and no way to perform it leaves the reader exactly where they were.
  // Both at once is worse — the partial renders the href and drops the target
  // silently, so the in-page one would never fire.
  for (const page of loadPages()) {
    for (const [index, entry] of (page.next || []).entries()) {
      const where = `${page.match} suggestion ${index + 1}`;
      assert.ok(text(entry.title, 'en-CA'), `${where}: no title`);

      const label = text(entry.label, 'en-CA');
      const controls = [entry.href, entry.target].filter(Boolean);
      if (label) {
        assert.equal(
          controls.length,
          1,
          `${where}: labelled "${label}" but has ${controls.length} controls`
        );
      } else {
        assert.equal(
          controls.length,
          0,
          `${where}: has a control but no label on it, so nothing is pressable`
        );
      }
    }
  }
});

test('every suggestion ends in one that always holds', () => {
  // Otherwise a reader in an unanticipated state opens the panel and the
  // "suggested next step" section is simply missing.
  for (const page of loadPages()) {
    const next = page.next || [];
    if (next.length === 0) {
      continue;
    }
    const last = next[next.length - 1];
    assert.ok(
      conditionHolds(last.when, {}),
      `${page.match}: the last suggestion is conditional, so some readers get none`
    );
  }
});

test('every condition uses a documented operator', () => {
  const check = (when, where) => {
    if (when === undefined || when === null || when === true || when === 'always') {
      return;
    }
    assert.equal(typeof when, 'object', `${where}: a condition must be a map or "always"`);
    const keys = Object.keys(when);
    assert.equal(keys.length, 1, `${where}: one operator per condition, found ${keys.join(', ')}`);
    assert.ok(
      KNOWN_OPERATORS.includes(keys[0]),
      `${where}: "${keys[0]}" is not an operator — it would silently never hold`
    );
    if (keys[0] === 'allOf' || keys[0] === 'anyOf') {
      when[keys[0]].forEach((part, index) => check(part, `${where} part ${index + 1}`));
    }
    if (keys[0] === 'not') {
      check(when.not, `${where} (negated)`);
    }
    if (keys[0] === 'equals' || keys[0] === 'atLeast' || keys[0] === 'lessThan') {
      assert.ok(when[keys[0]].path, `${where}: ${keys[0]} needs a path`);
      assert.notEqual(when[keys[0]].value, undefined, `${where}: ${keys[0]} needs a value`);
    }
  };

  for (const page of loadPages()) {
    (page.tour || []).forEach((step, index) =>
      check(step.when, `${page.match} step ${index + 1}`)
    );
    (page.next || []).forEach((entry, index) =>
      check(entry.when, `${page.match} suggestion ${index + 1}`)
    );
  }
});

test('no entry is written for a path the guide refuses to show', () => {
  for (const page of loadPages()) {
    for (const prefix of EXCLUDED_PREFIXES) {
      assert.ok(
        !String(page.match).startsWith(prefix),
        `${page.match} is under ${prefix}, which is excluded — the entry would never render`
      );
    }
  }
});

test('every href points at a path this application serves', () => {
  // A suggestion whose link 404s is worse than one with no link, and the
  // wording and the routes drift apart independently.
  const routeSource = fs
    .readdirSync(path.join(ROOT, 'src', 'routes'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(ROOT, 'src', 'routes', name), 'utf8'))
    .join('\n');

  const docsRoot = path.join(ROOT, 'docs', 'content');

  for (const page of loadPages()) {
    for (const entry of page.next || []) {
      if (!entry.href) {
        continue;
      }
      const href = String(entry.href);
      assert.ok(href.startsWith('/'), `${page.match}: "${href}" is not an internal path`);

      const docMatch = href.match(/^\/developer\/docs\/([^/]+)\/([^/#?]+)/);
      if (docMatch) {
        const file = path.join(docsRoot, docMatch[1], `${docMatch[2]}.md`);
        assert.ok(fs.existsSync(file), `${page.match}: no document at ${href}`);
        continue;
      }

      // A literal route declared somewhere in src/routes. Enough to catch a
      // path that was renamed or never existed, which is the failure this is
      // for.
      const bare = href.split(/[?#]/)[0].replace(/\/$/, '');
      assert.ok(
        routeSource.includes(`'${bare}'`),
        `${page.match}: no route declares ${bare}`
      );
    }
  }
});

test('the documentation that explains all of this is in the product', () => {
  // The requirement is that an operator can administer this feature, which
  // means the explanation has to be somewhere they will find it — not only in
  // a comment at the top of the file they are being told to edit.
  const doc = path.join(
    ROOT,
    'docs',
    'content',
    'architecture-and-design',
    'guide-configuration.md'
  );
  assert.ok(fs.existsSync(doc), 'the guide configuration document is published in the docs');

  const body = fs.readFileSync(doc, 'utf8');
  for (const operator of KNOWN_OPERATORS) {
    assert.ok(body.includes(operator), `the documentation lists the ${operator} operator`);
  }
  assert.ok(body.includes('GUIDE_CONFIG_DIR'), 'it says where an operator puts their own files');
  assert.ok(body.includes('fr-CA'), 'it explains translation');
});

test('the partial and the script are wired into the layout', () => {
  const layout = fs.readFileSync(path.join(ROOT, 'views', 'layouts', 'main.hbs'), 'utf8');
  assert.match(layout, /\{\{>\s*guide\}\}/, 'the partial is included');
  // Loaded only where there is a guide, so a page with no entry ships no
  // script for a button that is not there.
  assert.match(layout, /\{\{#if guide\}\}[\s\S]*scripts\/guide\.js/, 'the script is conditional');
});

test('every in-page target in the configuration exists in its page markup', () => {
  // The same check tests/empty-state-actions.test.js makes for empty states,
  // for the same reason: an anchor that misses leaves the page still and says
  // nothing, and the reader concludes the button is broken.
  //
  // Only the id-shaped targets are checked. A target like
  // [data-blade-link="people"] is verified by the attribute sweep below.
  const views = fs
    .readdirSync(path.join(ROOT, 'views', 'pages'))
    .filter((name) => name.endsWith('.hbs'))
    .map((name) => fs.readFileSync(path.join(ROOT, 'views', 'pages', name), 'utf8'))
    .join('\n');
  const partials = fs
    .readdirSync(path.join(ROOT, 'views', 'partials'))
    .filter((name) => name.endsWith('.hbs'))
    .map((name) => fs.readFileSync(path.join(ROOT, 'views', 'partials', name), 'utf8'))
    .join('\n');
  // Routes too: a card's href is often built server-side and reaches the
  // template as `{{this.href}}`, so the path a selector ends in appears in the
  // route and never in the markup.
  const routes = fs
    .readdirSync(path.join(ROOT, 'src', 'routes'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(ROOT, 'src', 'routes', name), 'utf8'))
    .join('\n');
  const markup = `${views}\n${partials}`;
  const anywhere = `${markup}\n${routes}`;

  for (const page of loadPages()) {
    const targets = [
      ...(page.next || []).map((entry) => entry.target),
      ...(page.tour || []).map((step) => step.selector)
    ].filter(Boolean);

    for (const target of targets) {
      const selector = String(target);

      // An id: the strongest form, and the one to prefer for a next step.
      const id = selector.match(/^#([A-Za-z][\w-]*)$/);
      if (id) {
        assert.ok(
          markup.includes(`id="${id[1]}"`),
          `${page.match}: nothing on any page carries id="${id[1]}"`
        );
        continue;
      }

      // An attribute, exact or substring. The substring form is the one that
      // slipped through before: `[href*="/orgs/"]` was written for the
      // dashboard link and silently matched the tenant switcher instead, so
      // it is checked rather than skipped.
      const attribute = selector.match(/\[([a-z-]+)([*^$]?)="([^"]+)"\]/);
      if (attribute) {
        const [, name, operator, value] = attribute;
        if (operator) {
          // A partial match. The attribute has to exist somewhere, and the
          // value has to be a real path or token in the markup or the routes
          // that build it — `[href*="/orgs/"]` was written for the dashboard
          // link and silently matched the tenant switcher instead, which is
          // the drift this is for.
          assert.ok(markup.includes(`${name}=`), `${page.match}: no element has a ${name}`);
          assert.ok(
            anywhere.includes(value),
            `${page.match}: nothing builds a ${name} containing "${value}"`
          );
        } else {
          assert.ok(
            markup.includes(`${name}="${value}"`),
            `${page.match}: nothing carries ${name}="${value}"`
          );
        }
        continue;
      }

      // A class, on its own or qualified by a tag.
      const className = selector.match(/^[a-z]*\.([\w-]+)/);
      if (className) {
        assert.ok(
          markup.includes(className[1]),
          `${page.match}: no page mentions the class ${className[1]}`
        );
        continue;
      }

      // Anything else cannot be checked from the source, and a target nobody
      // checks is how the last one drifted. Write it in a shape this knows.
      assert.fail(
        `${page.match}: "${selector}" is not a shape this test can verify — ` +
          'use an id, an attribute selector, or a class'
      );
    }
  }
});

test('the shipped guide text is packaged for deployment', () => {
  // Without this the feature degrades to nothing on every hosted environment
  // and says so nowhere: no entry matches, so no button renders, and the
  // deployment looks exactly like a deployment where the guide was never
  // written. The same class of mistake as a store path missing from the
  // script — see tests/store-paths-configured.test.js.
  const script = fs.readFileSync(path.join(ROOT, 'scripts/deploy-azure-webapp.sh'), 'utf8');
  assert.ok(
    !/-x\s+["']config\//.test(script),
    'the deploy script excludes config/ from the package'
  );
  assert.ok(
    script.includes('GUIDE_CONFIG_DIR'),
    'GUIDE_CONFIG_DIR is forwarded, so an operator overlay survives a deploy'
  );
});
