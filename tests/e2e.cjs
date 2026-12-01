// End-to-end tests: drive the real app in headless Chromium.
//
//   npm i -D playwright && npx playwright install chromium   (once)
//   node tests/e2e.cjs
//
// Firestore is mocked with tests/fixtures/articles.json (a snapshot of real
// articles) and the clock is pinned, so the run is deterministic and offline.

const http = require("http");
const fs = require("fs");
const path = require("path");
const assert = require("assert/strict");
const { chromium } = require("playwright");

const DOCS = path.join(__dirname, "..", "docs");
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "articles.json"), "utf8"));
const NOW = Date.parse("2026-12-01T07:10:00Z");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
               ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };

const XSS_TITLE = '<img src=x onerror="window.__xss=1"> pwned &amp; "quoted"';

function fixtureRows() {
  const rows = JSON.parse(JSON.stringify(FIXTURE));
  rows.unshift({ document: {
    name: "projects/p/databases/(default)/documents/articles/xss-doc",
    fields: {
      title: { stringValue: XSS_TITLE },
      url: { stringValue: "https://example.com/xss" },
      source: { stringValue: "The Verge AI" },
      topic: { stringValue: '<b onmouseover="window.__xss=1">AI Models</b>' },
      teaser: { stringValue: "<script>window.__xss=1</script>" },
      summary: { stringValue: "<script>window.__xss=1</script> A harmless summary about an AI model." },
      image_url: { stringValue: "javascript:window.__xss=1" },
      published_at: { timestampValue: "2026-12-01T06:00:00Z" },
      fetched_at: { timestampValue: "2026-12-01T06:30:00Z" },
    },
  } });
  // An article in the new pipeline format: importance score + "why it matters".
  rows.push({ document: {
    name: "projects/p/databases/(default)/documents/articles/why-doc",
    fields: {
      title: { stringValue: "Regulators publish final guidance for foundation model audits" },
      url: { stringValue: "https://example.com/audits" },
      source: { stringValue: "MIT Technology Review AI" },
      topic: { stringValue: "AI Policy" },
      teaser: { stringValue: "Audits become mandatory for models above a compute threshold from March." },
      summary: { stringValue: "Regulators published final audit guidance. Providers must file by March." },
      why: { stringValue: "Procurement of AI services will need audit evidence in contracts." },
      importance: { integerValue: "3" },
      image_url: { nullValue: null },
      published_at: { timestampValue: "2026-11-30T09:00:00Z" },
      fetched_at: { timestampValue: "2026-11-30T09:30:00Z" },
    },
  } });
  return rows;
}

function serve() {
  const server = http.createServer(function (req, res) {
    const rel = decodeURIComponent(req.url.split("?")[0]);
    const file = path.join(DOCS, rel === "/" ? "index.html" : rel);
    if (!file.startsWith(DOCS) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end("not found"); return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
                         "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(function (resolve) {
    server.listen(0, "127.0.0.1", function () { resolve(server); });
  });
}

const PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#556"/></svg>';

async function openApp(browser, base, opts) {
  opts = opts || {};
  const ctx = opts.context || await browser.newContext({
    viewport: opts.viewport || { width: 390, height: 844 },
    hasTouch: true, colorScheme: opts.colorScheme || "dark",
    timezoneId: "Europe/Stockholm", locale: "sv-SE", serviceWorkers: "block",
  });
  const page = await ctx.newPage();
  await page.clock.install({ time: opts.now || NOW });
  const log = { errors: [], queries: [], offline: Boolean(opts.offline), brokenImages: Boolean(opts.brokenImages) };
  page.on("pageerror", function (e) { log.errors.push("pageerror: " + e.message); });
  page.on("console", function (m) {
    if (m.type() === "error" && !/Failed to load resource|Failed to load articles/.test(m.text())) log.errors.push(m.text());
  });

  await page.route(function (url) { return url.hostname !== "127.0.0.1"; }, async function (route) {
    const url = new URL(route.request().url());
    if (url.hostname === "firestore.googleapis.com") {
      if (log.offline) return route.abort();
      const body = JSON.parse(route.request().postData() || "{}");
      log.queries.push(body);
      const where = body.structuredQuery && body.structuredQuery.where;
      let rows = (opts.rows || fixtureRows)();
      if (where) {
        const since = Date.parse(where.fieldFilter.value.timestampValue);
        rows = rows.filter(function (r) { return Date.parse(r.document.fields.fetched_at.timestampValue) > since; });
      }
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(rows) });
    }
    if (route.request().resourceType() === "image") {
      if (log.brokenImages) return route.abort();
      return route.fulfill({ contentType: "image/svg+xml", body: PLACEHOLDER });
    }
    return route.abort(); // fonts etc. — the app must not depend on them
  });

  if (opts.storage) {
    await ctx.addInitScript(function (items) {
      Object.keys(items).forEach(function (k) {
        if (localStorage.getItem(k) === null) localStorage.setItem(k, items[k]);
      });
    }, opts.storage);
  }
  await page.goto(base + (opts.path || "/"));
  if (opts.wait !== false) await page.waitForSelector(opts.wait || ".hero");
  return { ctx: ctx, page: page, log: log };
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

const count = function (page, sel) { return page.locator(sel).count(); };
const text = function (page, sel) { return page.locator(sel).first().innerText(); };
const nav = function (page, view) { return page.click('.tabbar .nav-btn[data-view="' + view + '"]'); };

// ---------------------------------------------------------------------------

test("overview renders ranked top stories, topic sections and no errors", async function (t) {
  const { page, log } = await openApp(t.browser, t.base);
  assert.equal(await count(page, ".hero"), 1);
  assert.equal(await count(page, ".rank"), 4);
  assert.ok(await count(page, ".topic-block") >= 5);
  assert.match(await text(page, ".intro-sub"), /nyheter från \d+ källor senaste 3 dygnen · uppdaterad 07:30/);
  assert.equal(await text(page, ".intro-title"), "Läget i AI just nu"); // first visit: nothing is "new"
  assert.equal(await page.locator('.tabbar .nav-btn[aria-current="page"]').innerText(), "Översikt");
  // Off-topic stories from general sources are hidden by default.
  assert.equal(await page.getByText("Nine European gadgets worth gifting").count(), 0);
  assert.deepEqual(log.errors, []);
});

test("no horizontal overflow on a small phone", async function (t) {
  const { page } = await openApp(t.browser, t.base, { viewport: { width: 320, height: 640 } });
  for (const view of ["overview", "latest", "search", "saved"]) {
    if (view !== "overview") await nav(page, view);
    const over = await page.evaluate(function () {
      return document.scrollingElement.scrollWidth - window.innerWidth;
    });
    const culprits = over <= 0 ? [] : await page.evaluate(function () {
      return Array.from(document.querySelectorAll("#main *")).filter(function (el) {
        return el.getBoundingClientRect().right > window.innerWidth + 1;
      }).map(function (el) { return el.tagName + "." + el.className; }).slice(0, 6);
    });
    assert.ok(over <= 0, view + " overflows horizontally by " + over + "px: " + culprits.join(", "));
  }
});

test("untrusted article text is rendered as text, never as markup", async function (t) {
  const { page, log } = await openApp(t.browser, t.base);
  await nav(page, "latest");
  const card = page.locator('[data-id="xss-doc"]');
  assert.equal(await card.locator(".story-title").innerText(), '<img src=x onerror="window.__xss=1"> pwned & "quoted"');
  assert.equal(await card.locator("img").count(), 0, "javascript: image URL is dropped");
  await card.locator(".story-title").click();
  await page.waitForSelector("#readerOverlay.is-open");
  assert.match(await text(page, ".reader-summary"), /^<script>/);
  assert.equal(await page.evaluate(function () { return window.__xss; }), undefined);
  assert.deepEqual(log.errors, []);
});

test("time range: week view surfaces the widely covered story", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await page.click('.intro [data-range="7d"]');
  assert.match(await text(page, ".intro-sub"), /senaste veckan/);
  assert.match(await text(page, ".hero-title"), /Claude Ship/);
  assert.match(await text(page, ".hero .badge-coverage"), /4 källor/);
  await page.reload();
  await page.waitForSelector(".hero");
  assert.equal(await page.locator('.intro [data-range="7d"]').getAttribute("aria-checked"), "true", "range is remembered");
});

test("reader: opens, marks read, shows other sources, back button closes", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await page.click('.intro [data-range="7d"]');
  const title = await text(page, ".hero-title");
  await page.click(".hero-title");
  await page.waitForSelector("#readerOverlay.is-open");
  assert.equal(await text(page, "#readerTitle"), title);
  assert.match(page.url(), /#a=/);
  assert.match(await text(page, ".reader-list h3"), /SAMMA NYHET FRÅN FLER KÄLLOR/i);
  assert.equal(await count(page, ".reader-list:first-of-type .rel"), 3);
  assert.match(await page.locator(".reader-actions .btn-primary").getAttribute("href"), /^https:\/\//);
  assert.equal(await page.locator(".reader-actions .btn-primary").getAttribute("rel"), "noopener noreferrer");
  assert.ok(await page.evaluate(function () { return document.getElementById("main").inert; }));

  // Jump to another source for the same story: still one "back" to the feed.
  await page.click(".reader-list .rel");
  assert.notEqual(await text(page, "#readerTitle"), title);
  await page.goBack();
  await page.waitForSelector("#readerOverlay:not(.is-open)");
  assert.doesNotMatch(page.url(), /#a=/);
  assert.equal(await count(page, ".hero.is-read"), 1);
  assert.ok(!(await page.evaluate(function () { return document.getElementById("main").inert; })));

  await page.click(".rank .story-title");
  await page.waitForSelector("#readerOverlay.is-open");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#readerOverlay:not(.is-open)");

  await page.reload();
  await page.waitForSelector(".hero");
  assert.equal(await count(page, ".hero.is-read"), 1, "read state survives a reload");
});

test("reader: 'next' walks the list in the order it is shown", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  const second = await text(page, ".rank .story-title");
  await page.click(".hero-title");
  await page.waitForSelector("#readerOverlay.is-open");
  assert.equal(await text(page, ".reader-next-title"), second);
  await page.click(".reader-next");
  assert.equal(await text(page, "#readerTitle"), second);
  await page.keyboard.press("ArrowLeft");
  assert.notEqual(await text(page, "#readerTitle"), second);
});

test("deep link opens the article; back returns to the feed", async function (t) {
  const id = FIXTURE[3].document.name.split("/").pop();
  const { page } = await openApp(t.browser, t.base, { path: "/#a=" + id, wait: "#readerOverlay.is-open" });
  assert.equal(await text(page, "#readerTitle"), FIXTURE[3].document.fields.title.stringValue);
  await page.click("#readerOverlay [data-close]");
  await page.waitForSelector("#readerOverlay:not(.is-open)");
  assert.equal(await count(page, ".hero"), 1);
});

test("reader shows the lede and 'why it matters' from the new pipeline format", async function (t) {
  const { page } = await openApp(t.browser, t.base, { path: "/#a=why-doc", wait: "#readerOverlay.is-open" });
  assert.match(await text(page, ".reader-lede"), /Audits become mandatory/);
  assert.match(await text(page, ".reader-why h3"), /VARFÖR DET SPELAR ROLL/i);
  assert.match(await text(page, ".reader-why p"), /Procurement of AI services/);
  assert.equal(await count(page, ".reader-media"), 0);
});

test("save: from card and reader, persists, shows in Sparat, can be removed", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  const title = await text(page, ".rank .story-title");
  await page.click(".rank .save-btn");
  assert.equal(await page.locator(".rank .save-btn").first().getAttribute("aria-pressed"), "true");
  assert.equal(await text(page, "#toast"), "Sparad i din läslista");

  await page.click(".hero-title");
  await page.waitForSelector("#readerOverlay.is-open");
  await page.click("#readerSave");
  assert.equal(await page.locator("#readerSave").getAttribute("aria-pressed"), "true");
  await page.goBack();
  assert.equal(await page.locator(".hero .save-btn").getAttribute("aria-pressed"), "true");

  await page.reload();
  await page.waitForSelector(".hero");
  await nav(page, "saved");
  assert.equal(await count(page, ".story"), 2);
  assert.ok((await page.locator(".story-title").allInnerTexts()).includes(title));
  await page.click(".story .save-btn");
  assert.equal(await count(page, ".story"), 1);
  await page.click(".story .save-btn");
  assert.match(await text(page, ".empty h2"), /Inget sparat än/);
});

test("topics: chip filter, follow, and back to all", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await page.click('.chip[data-topic="Anthropic"]');
  assert.equal(await text(page, ".intro-title"), "Anthropic");
  assert.equal(await page.locator('.chip[data-topic="Anthropic"]').getAttribute("aria-pressed"), "true");
  const n = await count(page, ".story");
  assert.ok(n >= 5);
  assert.equal(await count(page, ".story .tag"), 0, "topic tag is not repeated inside a topic page");

  await page.click(".intro .follow-btn");
  assert.equal(await page.locator(".intro .follow-btn").getAttribute("aria-pressed"), "true");
  assert.ok(await count(page, '.chip.is-followed[data-topic="Anthropic"]') === 1);

  await page.click(".link-btn-back");
  assert.equal(await count(page, ".hero"), 1);
  // Followed topic is listed first among chips and sections.
  assert.equal(await page.locator(".chips .chip").nth(1).getAttribute("data-topic"), "Anthropic");
  assert.match(await text(page, ".topic-block .block-title"), /ANTHROPIC/i);

  // A tag on a card filters too.
  await page.click(".rank .tag");
  assert.equal(await count(page, ".link-btn-back"), 1);
});

test("latest: chronological with day headings and lazy 'more'", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await nav(page, "latest");
  assert.equal(await text(page, ".intro-title"), "Senaste");
  assert.equal(await text(page, ".day-head"), "I DAG");
  assert.equal(await count(page, ".story"), 30);
  await page.evaluate(function () { window.scrollTo(0, document.body.scrollHeight); });
  await page.waitForFunction(function () { return document.querySelectorAll(".story").length > 30; });
  assert.equal(await count(page, ".divider-new"), 0, "nothing is flagged as new on a first visit");
});

test("returning visitor: new-since-last-visit is counted and grouped", async function (t) {
  const since = Date.parse("2026-12-01T00:00:00Z");
  const { page } = await openApp(t.browser, t.base, {
    storage: { visitV2: JSON.stringify({ since: since, last: since }) },
  });
  assert.match(await text(page, ".intro-title"), /^\d+ nya nyheter sedan sist$/);
  assert.ok(await count(page, ".new-dot") > 0);
  await page.click('.intro [data-view="latest"]');
  assert.equal(await text(page, ".divider-new"), "NYTT SEDAN SIST");
  assert.equal(await count(page, ".divider:not(.divider-new)"), 1);
});

test("search: finds, narrows, and explains an empty result", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await nav(page, "search");
  assert.ok(await page.evaluate(function () { return document.activeElement.id === "searchInput"; }));
  assert.ok(await count(page, ".chip-cloud .chip") > 5);
  await page.fill("#searchInput", "nvidia");
  await page.waitForSelector("#searchResults .story");
  const wide = await count(page, "#searchResults .story");
  await page.fill("#searchInput", "nvidia export");
  await page.waitForFunction(function (n) {
    return document.querySelectorAll("#searchResults .story").length < n;
  }, wide);
  assert.ok(await count(page, "#searchResults .story") >= 1);
  assert.ok(await page.evaluate(function () { return document.activeElement.id === "searchInput"; }), "typing keeps focus");
  await page.fill("#searchInput", "zzzqqq");
  await page.waitForSelector("#searchResults .empty");
  assert.match(await text(page, "#searchResults .empty h2"), /Inga träffar/);
});

test("settings: theme, source muting and the AI-only filter", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  const html = page.locator("html");
  assert.equal(await html.getAttribute("data-theme"), "dark");
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsOverlay.is-open");
  await page.click('[data-theme-choice="light"]');
  assert.equal(await html.getAttribute("data-theme"), "light");
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute("content"), "#f7f6f2");

  await page.click('[data-source="The Verge AI"]');
  assert.equal(await page.locator('[data-source="The Verge AI"]').getAttribute("aria-checked"), "false");
  await page.click('[data-pref="aiOnly"]');
  await page.goBack();
  await page.waitForSelector("#settingsOverlay:not(.is-open)");

  await nav(page, "latest");
  await page.evaluate(function () { window.scrollTo(0, document.body.scrollHeight); });
  const sources = await page.locator(".story .kicker-src").allInnerTexts();
  assert.ok(sources.length > 0 && !sources.includes("The Verge"), "muted source is gone");
  await nav(page, "search");
  await page.fill("#searchInput", "gadgets worth gifting");
  await page.waitForSelector("#searchResults .story"); // off-topic story is back with the filter off

  await page.reload();
  await page.waitForSelector(".hero");
  assert.equal(await html.getAttribute("data-theme"), "light", "theme survives a reload without flashing dark");

  await page.click("#settingsBtn");
  await page.click('[data-action="about"]');
  await page.waitForSelector("#aboutOverlay.is-open");
  await page.goBack();
  await page.waitForSelector("#settingsOverlay.is-open");
});

test("theme follows the system when set to automatic", async function (t) {
  const { page } = await openApp(t.browser, t.base, { colorScheme: "light" });
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(function () { return document.documentElement.getAttribute("data-theme") === "dark"; });
});

test("mark all as read dims the whole period", async function (t) {
  const { page } = await openApp(t.browser, t.base);
  await page.click('.feed-end [data-action="mark-all-read"]');
  assert.equal(await count(page, ".hero.is-read"), 1);
  assert.equal(await count(page, ".rank:not(.is-read)"), 0);
  assert.equal(await count(page, ".story:not(.is-read)"), 0);
});

test("second launch: instant from cache, incremental query, offline fallback", async function (t) {
  const first = await openApp(t.browser, t.base);
  assert.equal(first.log.queries.length, 1);
  assert.equal(first.log.queries[0].structuredQuery.where, undefined, "first sync is a full fetch");
  assert.equal(first.log.queries[0].structuredQuery.limit, 300);

  // Launch again an hour later with the same storage: only asks for what is new.
  const second = await openApp(t.browser, t.base, { context: first.ctx, now: NOW + 3600e3 });
  assert.equal(second.log.queries.length, 1);
  const where = second.log.queries[0].structuredQuery.where;
  assert.equal(where.fieldFilter.op, "GREATER_THAN");
  assert.ok(Date.parse(where.fieldFilter.value.timestampValue) > NOW - 3 * 24 * 3600e3);
  assert.equal(await count(second.page, ".hero"), 1);

  // And once more with the network down: the cached feed still renders.
  const third = await openApp(t.browser, t.base, { context: first.ctx, now: NOW + 2 * 3600e3, offline: true });
  assert.equal(await count(third.page, ".hero"), 1);
  await third.page.waitForSelector("#banner:not([hidden])");
  assert.match(await text(third.page, "#banner"), /visar senast hämtade flödet/);
  assert.deepEqual(third.log.errors, []);

  // Network back: the retry link refreshes and clears the banner.
  third.log.offline = false;
  await third.page.click('#banner [data-action="refresh"]');
  await third.page.waitForSelector("#banner", { state: "hidden" });
});

test("first launch without network shows a retry screen, then recovers", async function (t) {
  const { page, log } = await openApp(t.browser, t.base, { offline: true, wait: ".empty" });
  assert.match(await text(page, ".empty h2"), /Kunde inte ladda nyheterna/);
  log.offline = false;
  await page.click('.empty [data-action="refresh"]');
  await page.waitForSelector(".hero");
});

test("a stalled pipeline is called out", async function (t) {
  const { page } = await openApp(t.browser, t.base, { now: NOW + 4 * 24 * 3600e3 });
  await page.waitForSelector("#banner.banner-warn");
  assert.match(await text(page, "#banner"), /Hämtningen kan ha stannat/);
});

test("broken images collapse instead of leaving holes", async function (t) {
  const { page } = await openApp(t.browser, t.base, { brokenImages: true });
  await page.waitForFunction(function () { return !document.querySelector(".hero-media"); });
  await page.evaluate(function () { window.scrollTo(0, 2000); });
  await page.waitForFunction(function () {
    return Array.from(document.querySelectorAll(".story-thumb img")).every(function (img) { return !img.complete; });
  });
  assert.equal(await count(page, ".hero"), 1);
});

test("home-screen shortcut opens the requested view", async function (t) {
  const { page } = await openApp(t.browser, t.base, { path: "/?view=latest", wait: ".day-head" });
  assert.equal(await text(page, ".intro-title"), "Senaste");
});

test("desktop: top navigation replaces the tab bar", async function (t) {
  const { page, log } = await openApp(t.browser, t.base, { viewport: { width: 1280, height: 860 } });
  assert.ok(await page.locator(".nav-top").isVisible());
  assert.ok(!(await page.locator(".tabbar").isVisible()));
  await page.click('.nav-top .nav-btn[data-view="latest"]');
  assert.equal(await text(page, ".intro-title"), "Senaste");
  await page.keyboard.press("/");
  await page.waitForSelector("#searchInput");
  assert.deepEqual(log.errors, []);
});

test("service worker: the installed app opens without any network", async function (t) {
  const ctx = await t.browser.newContext({
    viewport: { width: 390, height: 844 }, timezoneId: "Europe/Stockholm", locale: "sv-SE",
    serviceWorkers: "allow",
  });
  let down = false;
  await ctx.route("https://firestore.googleapis.com/**", function (route) {
    if (down) return route.abort();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(fixtureRows()) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", function (e) { errors.push(e.message); });
  await page.goto(t.base + "/");
  await page.waitForSelector(".hero");
  await page.evaluate(function () { return navigator.serviceWorker.ready; });
  await page.waitForFunction(function () { return navigator.serviceWorker.controller !== null; });
  const cached = await page.evaluate(async function () {
    const cache = await caches.open("ai-newsfeed-shell-v5");
    return (await cache.keys()).map(function (r) { return new URL(r.url).pathname; });
  });
  ["/", "/app.js", "/logic.js", "/styles.css", "/firebase-config.js"].forEach(function (f) {
    assert.ok(cached.includes(f), f + " is precached");
  });

  down = true;
  await ctx.setOffline(true);
  await page.reload();
  await page.waitForSelector(".hero"); // shell from the SW cache, feed from localStorage
  await page.waitForSelector("#banner:not([hidden])");
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------

(async function main() {
  const server = await serve();
  const base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch();
  const only = process.argv[2];
  let failed = 0;

  for (const t of tests) {
    if (only && t.name.indexOf(only) === -1) continue;
    const started = Date.now();
    try {
      await t.fn({ browser: browser, base: base });
      console.log("ok   " + t.name + " (" + (Date.now() - started) + " ms)");
    } catch (err) {
      failed++;
      console.log("FAIL " + t.name + "\n     " + String(err && err.stack || err).split("\n").slice(0, 6).join("\n     "));
    }
    for (const ctx of browser.contexts()) await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(failed ? "\n" + failed + " failed" : "\nall " + tests.length + " passed");
  process.exit(failed ? 1 : 0);
})();
