const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const helmet = require('helmet');
const hbs = require('hbs');
const morgan = require('morgan');
const passport = require('passport');
const rateLimit = require('express-rate-limit');
const session = require('express-session');

const config = require('./config');
const authRoutes = require('./routes/auth');
const accountRoutes = require('./routes/account');
const pageRoutes = require('./routes/pages');
const subscriptionRoutes = require('./routes/subscriptions');
const planRoutes = require('./routes/plans');
const organizationIdentityRoutes = require('./routes/organization-identity');
const billingWebhookRoutes = require('./routes/billing-webhook');
const organizationRoutes = require('./routes/organizations');
const dashboardRoutes = require('./routes/dashboard');
const orgAdminRoutes = require('./routes/org-admin');
const oidcProviderRoutes = require('./routes/oidc-provider');
const apiRoutes = require('./routes/api');
const oidcWalletDemoRoutes = require('./routes/oidc-wallet-demo');
const issuerOrganizationRoutes = require('./routes/issuer-organizations');
const connectedAppRoutes = require('./routes/connected-apps');
const connectedOAuthRoutes = require('./routes/connected-oauth');
const developerDocsRoutes = require('./routes/developer-docs');
const didWebRoutes = require('./routes/did-web');
const authAdapterRoutes = require('./routes/auth-adapters');
const tenantAdminRoutes = require('./routes/tenant-admin');
const { attachAuthLocals } = require('./middleware/auth');
const { attachLocalTestMode } = require('./middleware/local-test-mode');
const { attachSiteContext } = require('./middleware/site-context');
const { attachAppShell } = require('./middleware/app-shell');
const { attachGuide } = require('./services/guide-service');
const { organizationHostRouting } = require('./middleware/organization-host');
const { configurePassport } = require('./services/passport-service');
const { iconSvg } = require('./lib/app-icons');
const { BLADE_ICONS } = require('./services/app-shell-service');
const { localeForRequest, SUPPORTED_LOCALES } = require('./services/i18n-service');

// The language names are written in their own language, which is the one
// convention every language picker agrees on: somebody who cannot read the
// current one still has to be able to find theirs.
const LOCALE_LABELS = { 'en-CA': 'English', 'fr-CA': 'Français' };
const LOCALE_CHOICES = SUPPORTED_LOCALES.map((id) => ({ id, label: LOCALE_LABELS[id] || id }));

function registerHandlebars() {
  const partialsDir = path.join(config.paths.views, 'partials');
  for (const fileName of fs.readdirSync(partialsDir)) {
    if (path.extname(fileName) === '.hbs') {
      hbs.registerPartial(path.basename(fileName, '.hbs'), fs.readFileSync(path.join(partialsDir, fileName), 'utf8'));
    }
  }
  hbs.registerHelper('eq', (left, right) => left === right);
  hbs.registerHelper('or', (...args) => args.slice(0, -1).some(Boolean));
  hbs.registerHelper('json', (value) => new hbs.handlebars.SafeString(safeJson(value, 2)));
  hbs.registerHelper('jsonScript', (value) => new hbs.handlebars.SafeString(safeJson(value)));
  hbs.registerHelper('year', () => new Date().getFullYear());
  // Inline SVG for the navigation glyphs. The paths are fixed in app-icons and
  // carry nothing from the caller, so marking the result trusted does not let
  // page data reach the markup.
  // Not `icon`: a helper shadows a context property of the same name, and
  // several templates render an `icon` field of their own data.
  hbs.registerHelper('agIcon', (name, size) => new hbs.handlebars.SafeString(
    iconSvg(String(name || ''), typeof size === 'number' ? size : 16)
  ));
  // The same key the sidebar uses, so a blade's tile and its sidebar row
  // cannot end up with two different icons. The tiles carried a three-letter
  // acronym — USR, VID, RLS — which is a label for a thing that already has
  // one underneath it.
  hbs.registerHelper('bladeIcon', (key, size) => new hbs.handlebars.SafeString(
    iconSvg(BLADE_ICONS[String(key || '')] || 'grid', typeof size === 'number' ? size : 20)
  ));
}

function safeJson(value, spaces = 0) {
  return JSON.stringify(value, null, spaces)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderDocumentPage(filePath, options = {}) {
  return (req, res, next) => {
    try {
      const documentPage = buildDocumentPage(filePath, options);
      res.render('pages/document-page', {
        title: options.title,
        description: options.description,
        bodyClass: options.bodyClass || 'document-page',
        ...documentPage
      });
    } catch (error) {
      next(error);
    }
  };
}

function buildDocumentPage(filePath, options = {}) {
  const html = fs.readFileSync(filePath, 'utf8');
  let style = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((match) => match[1].trim())
    .join('\n\n');
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || '';
  let content = '';

  if (options.extract === 'main') {
    const topbar = options.removeTopbar
      ? ''
      : body.match(/<header\s+class="topbar"[\s\S]*?<\/header>/i)?.[0] || '';
    content = `${topbar}${body.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] || body}`;
  } else {
    content = body;
  }

  content = stripDocumentChrome(content, options);
  if (options.scopeDocument !== false) {
    ({ content, style } = scopeEmbeddedDocument(content, style));
  }

  return {
    documentStyle: style,
    documentHtml: content.trim(),
    documentScripts: options.scripts || []
  };
}

function stripDocumentChrome(content, options = {}) {
  let output = content
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, '');

  if (options.removeTopbar) {
    output = output.replace(/<header\s+class="topbar"[\s\S]*?<\/header>/i, '');
    output = output.replace(/<div\s+class="topbar"[\s\S]*?<\/div>\s*/i, '');
  }

  // The document's own brand lockup, when its topbar is being kept for the
  // navigation it carries. Embedded in the application the page already has
  // the Aegis lockup in the site header, so the document's Vanguard mark is
  // the same page claiming two brands — and it is a light-background PNG, so
  // in dark mode it sat in a white box of its own. The standalone file keeps
  // it: opened on its own it is the only branding there is.
  if (options.removeDocumentBrand) {
    output = output.replace(/<a\s+class="brand"[\s\S]*?<\/a>\s*/i, '');
  }

  output = output.replace(/href="get-started-guide\.html#/g, 'href="/docs/tutorial/get-started-guide.html#');
  output = output.replace(/href="aegis-verified-id-value-story\.html#/g, 'href="/docs/aegis-verified-id-value-story.html#');
  output = output.replace(/target="_blank"\s+rel="noopener"\s*(?=href="#|href="\/docs)/g, '');
  output = output.replace(/\s+target="_blank"\s+rel="noopener"(?=>)/g, '');

  return output;
}

function scopeEmbeddedDocument(content, style) {
  const prefixedContent = prefixHtmlClasses(content);
  const prefixedStyle = prefixCssClasses(style);
  return {
    content: prefixedContent,
    style: scopeCssSelectors(prefixedStyle, '.embedded-document')
  };
}

function prefixHtmlClasses(html) {
  return html.replace(/\bclass=(["'])([\s\S]*?)\1/g, (match, quote, classValue) => {
    const classes = classValue
      .split(/\s+/)
      .filter(Boolean)
      .map(prefixDocumentClass)
      .join(' ');
    return `class=${quote}${classes}${quote}`;
  });
}

function prefixCssClasses(css) {
  return css.replace(/\.(-?[_a-zA-Z]+[_a-zA-Z0-9-]*)/g, (match, className, offset, source) => {
    const previous = source[offset - 1];
    if (previous && /[a-zA-Z0-9_-]/.test(previous)) {
      return match;
    }
    return `.${prefixDocumentClass(className)}`;
  });
}

function prefixDocumentClass(className) {
  if (className.startsWith('doc-')) {
    return className;
  }
  return `doc-${className}`;
}

function scopeCssSelectors(css, scope) {
  let output = '';
  let cursor = 0;

  while (cursor < css.length) {
    const openIndex = css.indexOf('{', cursor);
    if (openIndex === -1) {
      output += css.slice(cursor);
      break;
    }

    const selector = css.slice(cursor, openIndex).trim();
    const closeIndex = findMatchingBrace(css, openIndex);
    if (closeIndex === -1) {
      output += css.slice(cursor);
      break;
    }

    const body = css.slice(openIndex + 1, closeIndex);
    if (isNestedAtRule(selector)) {
      output += `${selector} {\n${scopeCssSelectors(body, scope)}\n}\n`;
    } else if (isRawAtRule(selector)) {
      output += `${selector} {${body}}\n`;
    } else {
      output += `${scopeSelectorList(selector, scope)} {${body}}\n`;
    }
    cursor = closeIndex + 1;
  }

  return output;
}

function findMatchingBrace(css, openIndex) {
  let depth = 0;
  let quote = null;
  let inComment = false;

  for (let index = openIndex; index < css.length; index += 1) {
    const char = css[index];
    const next = css[index + 1];

    if (inComment) {
      if (char === '*' && next === '/') {
        inComment = false;
        index += 1;
      }
      continue;
    }

    if (quote) {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '/' && next === '*') {
      inComment = true;
      index += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function isNestedAtRule(selector) {
  return /^@(media|supports|container|layer)\b/i.test(selector);
}

function isRawAtRule(selector) {
  return /^@(keyframes|font-face|page|property)\b/i.test(selector);
}

function scopeSelectorList(selectorList, scope) {
  return splitSelectorList(selectorList)
    .map((selector) => scopeSingleSelector(selector.trim(), scope))
    .join(',\n');
}

function splitSelectorList(selectorList) {
  const selectors = [];
  let current = '';
  let depth = 0;
  let quote = null;

  for (let index = 0; index < selectorList.length; index += 1) {
    const char = selectorList[index];
    if (quote) {
      current += char;
      if (char === '\\') {
        index += 1;
        current += selectorList[index] || '';
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[') {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ')' || char === ']') {
      depth -= 1;
      current += char;
      continue;
    }
    if (char === ',' && depth === 0) {
      selectors.push(current);
      current = '';
      continue;
    }
    current += char;
  }

  if (current.trim()) {
    selectors.push(current);
  }
  return selectors;
}

function scopeSingleSelector(selector, scope) {
  if (!selector || selector.startsWith('@') || selector.startsWith(scope)) {
    return selector;
  }
  if (/^(:root|html|body)(?=$|[\s.#:[>+~])/.test(selector)) {
    return selector.replace(/^(:root|html|body)/, scope);
  }
  return `${scope} ${selector}`;
}

function createApp() {
  registerHandlebars();
  configurePassport(passport);

  const app = express();

  app.set('trust proxy', 1);
  app.set('views', config.paths.views);
  app.set('view engine', 'hbs');
  app.set('view options', { layout: 'layouts/main' });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          fontSrc: ["'self'", 'data:'],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          imgSrc: ["'self'", 'data:', 'https://img.shields.io'],
          objectSrc: ["'none'"],
          scriptSrc: ["'self'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          // Helmet adds upgrade-insecure-requests by default, which is right
          // for dev, qa and prod — they are https and it costs nothing there.
          // On localhost it is served over http, and the directive rewrites
          // every same-origin fetch and XHR to https, where nothing is
          // listening: they fail with ERR_SSL_PROTOCOL_ERROR while links and
          // form posts keep working, because a top-level navigation is not
          // upgraded. That is a long afternoon for whoever meets it, and it
          // protects nothing on a plaintext origin that is already loaded.
          // `local` is the only environment where NODE_ENV is not production,
          // so this is a localhost-only exception by construction.
          ...(config.app.env === 'production' ? {} : { upgradeInsecureRequests: null })
        }
      }
    })
  );
  app.use(morgan(config.app.env === 'production' ? 'combined' : 'dev'));
  // First, so every route — including the DID document and the well-known
  // files mounted before the session — knows which site it is answering for.
  app.use(attachSiteContext);
  // Before the body parsers on purpose: the Stripe signature is computed over
  // the exact bytes sent, and a parsed-then-restringified body will not match.
  app.use('/', billingWebhookRoutes);
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use('/', didWebRoutes);
  app.get('/.well-known/apple-app-site-association', (req, res) => {
    const appIds = config.mobileApps.iosBundleIds.map(
      (bundleId) => `${config.mobileApps.iosTeamId}.${bundleId}`
    );
    res.type('application/json').send({
      webcredentials: {
        apps: appIds
      },
      applinks: {
        apps: [],
        details: [
          {
            appIDs: appIds,
            components: [
              {
                '/': '/wallet/*',
                comment: 'Vanguard Aegis ID mobile wallet handoff links.'
              }
            ]
          }
        ]
      }
    });
  });
  app.get('/.well-known/assetlinks.json', (req, res) => {
    res.type('application/json').send(
      config.mobileApps.androidSha256CertFingerprints.map((fingerprint) => ({
        relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
        target: {
          namespace: 'android_app',
          package_name: config.mobileApps.androidPackageName,
          sha256_cert_fingerprints: [fingerprint]
        }
      }))
    );
  });
  app.use('/images', (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    next();
  });
  app.use(
    session({
      name: 'aegis.sid',
      secret: config.auth.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.app.env === 'production'
      }
    })
  );
  app.use(passport.initialize());
  app.use(passport.session());

  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false
    })
  );

  // Static assets are cached for a day in production, which is right for
  // the browser and wrong for a deploy: a customer kept the previous
  // stylesheet for up to 24 hours after every release, and a template that
  // needed the new one rendered broken. The layout appends this to the
  // stylesheet and script URLs, so a changed file is a new URL.
  const assetVersion = computeAssetVersion();

  app.use((req, res, next) => {
    res.locals.assetVersion = assetVersion;
    // The site's own name, so a page on an organization host is titled for
    // that organization. The platform host still resolves to config.app.name.
    res.locals.appName = req.site?.branding?.appName || config.app.name;
    res.locals.currentPath = req.path;
    // The language control in the profile modal, and the lang attribute on
    // <html>. Resolved per request so a visitor with no account still gets
    // the page in the language their browser asked for.
    res.locals.locale = localeForRequest(req);
    res.locals.localeChoices = LOCALE_CHOICES;
    res.locals.verifiedIdMode = config.verifiedId.mode;
    res.locals.testFixturesEnabled = config.app.testFixturesEnabled;
    next();
  });
  app.use(attachLocalTestMode);
  app.use(attachAuthLocals);
  // After the auth locals, because the shell is built from them — and after
  // nothing else, because it only wraps res.render.
  app.use(attachAppShell);
  // The in-product guide, which wraps res.render for the same reason the shell
  // does: half of it is "what should I do next", and that is only answerable
  // from the page's own data. Mounted after the shell so it reads the locale
  // and the signed-in user, and so its own key survives the shell's spread.
  app.use(attachGuide);

  app.get(
    '/docs/tutorial/get-started-guide.html',
    renderDocumentPage(path.join(config.paths.root, 'docs', 'tutorial', 'get-started-guide.html'), {
      title: 'Get Started Guide',
      description: 'Vanguard Aegis ID onboarding and assurance setup guide.',
      extract: 'main',
      // The topbar stays: it carries the guide's own section navigation,
      // which the application chrome has no equivalent of. Only the lockup
      // inside it goes.
      removeTopbar: false,
      removeDocumentBrand: true,
      scripts: [{ src: '/docs/tutorial/assets/get-started-guide.js' }]
    })
  );
  app.get(
    '/docs/aegis-verified-id-value-story.html',
    renderDocumentPage(path.join(config.paths.public, 'docs', 'aegis-verified-id-value-story.html'), {
      title: 'Product Brief',
      description: 'Vanguard Aegis ID product brief and value story.',
      removeTopbar: true
    })
  );
  app.use(express.static(config.paths.public, { maxAge: config.app.env === 'production' ? '1d' : 0 }));
  app.use(
    '/docs/tutorial',
    express.static(path.join(config.paths.root, 'docs', 'tutorial'), {
      maxAge: config.app.env === 'production' ? '1d' : 0
    })
  );
  app.use(
    '/vendor/mediapipe/face_detection',
    express.static(path.join(config.paths.root, 'node_modules', '@mediapipe', 'face_detection'), {
      maxAge: config.app.env === 'production' ? '7d' : 0
    })
  );
  app.use(
    '/vendor/d3',
    express.static(path.join(config.paths.root, 'node_modules', 'd3', 'dist'), {
      maxAge: config.app.env === 'production' ? '7d' : 0
    })
  );
  app.use(
    '/vendor/d3-flextree',
    express.static(path.join(config.paths.root, 'node_modules', 'd3-flextree', 'build'), {
      maxAge: config.app.env === 'production' ? '7d' : 0
    })
  );
  app.use(
    '/vendor/d3-org-chart',
    express.static(path.join(config.paths.root, 'node_modules', 'd3-org-chart', 'build'), {
      maxAge: config.app.env === 'production' ? '7d' : 0
    })
  );
  app.use(
    '/vendor/mermaid',
    express.static(path.join(config.paths.root, 'node_modules', 'mermaid', 'dist'), {
      maxAge: config.app.env === 'production' ? '7d' : 0
    })
  );

  app.use(organizationHostRouting);
  app.use('/', authRoutes);
  app.use('/', accountRoutes);
  app.use('/', pageRoutes);
  app.use('/', authAdapterRoutes);
  // Mounted ahead of the public `/orgs/:handle` profile page so the
  // organization-scoped settings paths resolve first.
  app.use('/', tenantAdminRoutes);
  app.use('/', planRoutes);
  app.use('/', organizationIdentityRoutes);
  app.use('/', subscriptionRoutes);
  app.use('/', organizationRoutes);
  app.use('/', dashboardRoutes);
  app.use('/', orgAdminRoutes);
  app.use('/', oidcProviderRoutes);
  app.use('/', issuerOrganizationRoutes);
  app.use('/', oidcWalletDemoRoutes);
  app.use('/', connectedAppRoutes);
  app.use('/', connectedOAuthRoutes);
  app.use('/', developerDocsRoutes);
  app.use('/api', apiRoutes);

  app.use((req, res) => {
    res.status(404).render('pages/not-found', {
      title: 'Not found',
      description: 'The requested page does not exist.'
    });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    const status = error.status || 500;
    const shouldExpose = error.expose || status < 500;
    const payload = {
      message: shouldExpose ? error.message : 'Something went wrong.',
      details: shouldExpose
        ? error.details
        : config.app.env === 'production'
          ? undefined
          : error.details || error.stack
    };

    if (req.path.startsWith('/api')) {
      return res.status(status).json({ error: payload });
    }

    return res.status(status).render('pages/error', {
      title: 'Service issue',
      description: payload.message,
      error: payload
    });
  });

  return app;
}

// A short digest of the two files the layout links, taken once at startup.
// Content-based rather than a build number, so an unchanged asset keeps its
// cached URL across deploys that did not touch it.
function computeAssetVersion() {
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const hash = crypto.createHash('sha1');
  // Every stylesheet and script the layout links, or a deploy that only
  // changed one of them leaves customers on the cached old copy for a day.
  for (const relative of [
    'styles/fonts.css',
    'styles/main.css',
    'styles/brand-layer.css',
    'scripts/theme-boot.js',
    'scripts/main.js'
  ]) {
    try {
      hash.update(fs.readFileSync(path.join(config.paths.public, relative)));
    } catch (error) {
      hash.update(String(Date.now()));
    }
  }
  return hash.digest('hex').slice(0, 10);
}

module.exports = { createApp };
