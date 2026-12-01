// Unit tests for the pure feed logic. Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as L from "../docs/logic.js";

const NOW = Date.parse("2026-12-01T07:10:00Z");
const fixture = JSON.parse(readFileSync(new URL("./fixtures/articles.json", import.meta.url), "utf8"));
const pool = fixture.map((r) => L.fromFirestore(r.document)).filter(L.isPresentable);

let seq = 0;
function article(overrides) {
  seq++;
  return L.normalizeArticle(Object.assign({
    id: "id" + seq,
    title: "Unrelated headline number " + seq,
    url: "https://example.com/" + seq,
    source: "The Verge AI",
    topic: "AI Models",
    teaser: "Teaser",
    summary: "Summary text.",
    published_at: NOW - L.HOUR,
    fetched_at: NOW - L.HOUR,
  }, overrides));
}

test("decodeEntities handles numeric, named and double-encoded entities", () => {
  assert.equal(L.decodeEntities("she&#8217;s"), "she’s");
  assert.equal(L.decodeEntities("she&amp;#8217;s"), "she’s");
  assert.equal(L.decodeEntities("AT&amp;T &lt;b&gt;"), "AT&T <b>");
  assert.equal(L.decodeEntities("&#x1F600;"), "😀");
  assert.equal(L.decodeEntities("R&D &unknown; &#99999999;"), "R&D &unknown; &#99999999;");
  assert.equal(L.decodeEntities(""), "");
  assert.equal(L.decodeEntities(undefined), "");
});

test("normalizeArticle rejects unsafe URLs and clamps bad data", () => {
  const a = L.normalizeArticle({
    id: "x", title: "  Hello   world ", url: "javascript:alert(1)", image_url: "data:text/html,x",
    source: "S", topic: "AI", summary: "s", importance: 9,
    published_at: "2026-12-05T00:00:00Z", fetched_at: "2026-12-01T00:00:00Z",
  });
  assert.equal(a.url, "");
  assert.equal(a.image_url, "");
  assert.equal(a.title, "Hello world");
  assert.equal(a.topic, "Övrigt");
  assert.equal(a.importance, 0);
  // A publish date in the future is clamped to when we fetched it.
  assert.equal(a.published_at, a.fetched_at);
  assert.equal(L.isPresentable(a), false);
});

test("cached Hacker News metadata is re-validated", () => {
  const a = L.normalizeArticle({ id: "h", title: "T", url: "https://e.com", summary: "s",
    hn: { points: 200, comments: "x", url: "javascript:alert(1)" } });
  assert.deepEqual(a.hn, { points: 200, comments: 0, url: "" });
  assert.equal(L.normalizeArticle({ id: "h", hn: { points: "200" } }).hn, null);
});

test("normalizeArticle round-trips through JSON (cache format)", () => {
  const a = pool[0];
  assert.deepEqual(L.normalizeArticle(JSON.parse(JSON.stringify(a))), a);
});

test("fromFirestore reads strings, timestamps, numbers and the doc id", () => {
  const a = L.fromFirestore({
    name: "projects/p/databases/(default)/documents/articles/abc123",
    fields: {
      title: { stringValue: "T" }, url: { stringValue: "https://e.com/a" },
      source: { stringValue: "Hacker News AI" }, topic: { stringValue: "Amazon AI" },
      summary: { stringValue: "S" }, why: { stringValue: "W" },
      importance: { integerValue: "4" }, image_url: { nullValue: null },
      published_at: { timestampValue: "2026-11-30T10:00:00Z" },
      fetched_at: { timestampValue: "2026-11-30T12:00:00Z" },
      rss_description: { stringValue: "Article URL: x Comments URL: https://news.ycombinator.com/item?id=42 Points: 342 # Comments: 130" },
    },
  });
  assert.equal(a.id, "abc123");
  assert.equal(a.topic, "Amazon");
  assert.equal(a.importance, 4);
  assert.equal(a.why, "W");
  assert.equal(a.image_url, "");
  assert.equal(a.published_at, Date.parse("2026-11-30T10:00:00Z"));
  assert.deepEqual(a.hn, { points: 342, comments: 130, url: "https://news.ycombinator.com/item?id=42" });
});

test("topics are canonicalized and labelled in Swedish", () => {
  assert.equal(L.canonicalTopic("IBM Research"), "IBM");
  assert.equal(L.canonicalTopic("Nvidia"), "Nvidia");
  assert.equal(L.topicLabel("AI Policy"), "Policy & juridik");
  assert.equal(L.topicLabel("Google AI"), "Google");
  assert.equal(L.topicLabel("AI Robotics"), "Robotik");
  assert.equal(L.topicLabel("AI Something New"), "Something New");
  assert.equal(L.topicLabel("xAI"), "xAI");
  assert.equal(L.sourceLabel("The Verge AI"), "The Verge");
  assert.equal(L.sourceLabel("OpenAI Blog"), "OpenAI Blog");
});

test("isAiRelevant filters general-interest sources but trusts AI sources", () => {
  assert.equal(L.isAiRelevant(article({ source: "EU-Startups", title: "Bcomp secures €20 million to scale flax fibre", teaser: "" })), false);
  assert.equal(L.isAiRelevant(article({ source: "EU-Startups", title: "Archer raises €9.1 million to deploy AI recruiting agents", teaser: "" })), true);
  assert.equal(L.isAiRelevant(article({ source: "The Verge AI", title: "Nine gadgets worth gifting" })), true);
  // The summarizer's importance score wins when present.
  assert.equal(L.isAiRelevant(article({ source: "The Verge AI", title: "Nine gadgets", importance: 1 })), false);
  assert.equal(L.isAiRelevant(article({ source: "EU-Startups", title: "Bcomp flax fibre", importance: 3 })), true);
});

test("isRedundantTeaser spots teasers that restate the headline", () => {
  assert.equal(L.isRedundantTeaser(
    "Amazon launches AI office apps to challenge Microsoft and Google",
    "Amazon launches AI office apps to rival Microsoft, Google"), true);
  assert.equal(L.isRedundantTeaser(
    "Anthropic says its AI hasn’t broken current encryption standards",
    "Anthropic forms cryptography review group amid encryption concerns"), false);
  assert.equal(L.isRedundantTeaser("Anything", ""), true);
});

test("buildStories groups the same news across sources", () => {
  const stories = L.buildStories([
    article({ title: "Anthropic launches Claude Ship, letting AI agents review, fix, and approve code changes", source: "TechCrunch AI" }),
    article({ title: "Anthropic's Claude Ship lets AI agents review, fix, and approve pull requests on their own", source: "The Decoder" }),
    article({ title: "Anthropic Launches Claude Ship for GitHub Pull Request Review and Fixes", source: "MarkTechPost AI" }),
    article({ title: "Nvidia tightens chip controls with new hires", source: "TechCrunch AI" }),
    article({ title: "Anthropic’s CEO is still calling for someone to put the brakes on AI", source: "The Verge AI" }),
  ]);
  assert.equal(stories.length, 3);
  const ship = stories.find((s) => s.articles.length === 3);
  assert.ok(ship, "the three Claude Ship articles form one story");
  assert.deepEqual(ship.sources.slice().sort(), ["MarkTechPost AI", "TechCrunch AI", "The Decoder"]);
  // The lead comes from the strongest source, not the weakest.
  assert.equal(ship.lead.source, "TechCrunch AI");
});

test("buildStories does not merge on a single shared company name", () => {
  const stories = L.buildStories([
    article({ title: "OpenAI countersues Apple for allegedly stealing trade secrets" }),
    article({ title: "OpenAI echoes Anthropic’s call to pace AI, minus the details" }),
  ]);
  assert.equal(stories.length, 2);
});

test("buildStories keeps stories apart when they are days apart", () => {
  const stories = L.buildStories([
    article({ title: "Tidal will start banning AI-generated music next month", published_at: NOW - 9 * L.DAY, fetched_at: NOW - 9 * L.DAY }),
    article({ title: "Tidal bans AI-generated music next month", source: "TechCrunch AI" }),
  ]);
  assert.equal(stories.length, 2);
});

test("a same-source series collapses into one story led by the newest post", () => {
  const stories = L.buildStories([
    article({ title: "datasette-charts 0.4a0", source: "Simon Willison", published_at: NOW - 5 * L.HOUR }),
    article({ title: "datasette-charts 0.5a0", source: "Simon Willison", published_at: NOW - 2 * L.HOUR }),
  ]);
  assert.equal(stories.length, 1);
  assert.equal(stories[0].lead.title, "datasette-charts 0.5a0");
  assert.equal(stories[0].sources.length, 1);
});

test("ranking: coverage beats recency, off-topic and version bumps sink", () => {
  const opts = L.RANGES["3d"];
  const multi = L.buildStories([
    article({ title: "Tidal will start banning AI-generated music next month", published_at: NOW - 20 * L.HOUR }),
    article({ title: "Tidal to ban AI-generated music tracks next month", source: "TechCrunch AI", published_at: NOW - 20 * L.HOUR }),
    article({ title: "Tidal bans AI-generated music", source: "Ars Technica AI", published_at: NOW - 20 * L.HOUR }),
  ])[0];
  const fresh = L.buildStories([article({ title: "A single fresh story", published_at: NOW - L.HOUR })])[0];
  const offTopic = L.buildStories([article({ title: "Bcomp flax fibre round", source: "EU-Startups", teaser: "", published_at: NOW - L.HOUR })])[0];
  const bump = L.buildStories([article({ title: "sqlite-utils 4.2.2", source: "Simon Willison", published_at: NOW - L.HOUR })])[0];

  assert.equal(multi.sources.length, 3);
  const ranked = L.rankStories([bump, offTopic, fresh, multi], NOW, opts);
  assert.deepEqual(ranked.map((s) => s.id), [multi.id, fresh.id, bump.id, offTopic.id]);
});

test("ranking: importance and followed topics lift a story", () => {
  const opts = L.RANGES["3d"];
  const plain = L.buildStories([article({ title: "Plain story alpha" })])[0];
  const important = L.buildStories([article({ title: "Important story beta", importance: 5 })])[0];
  assert.ok(L.scoreStory(important, NOW, opts) > L.scoreStory(plain, NOW, opts));

  const followed = Object.assign({}, opts, { followed: new Set([plain.topic]) });
  assert.ok(L.scoreStory(plain, NOW, followed) > L.scoreStory(plain, NOW, opts));
});

test("selectWindow widens an almost empty range instead of showing nothing", () => {
  const stories = L.buildStories([
    article({ title: "Alpha one", published_at: NOW - 2 * L.HOUR }),
    article({ title: "Beta two", published_at: NOW - 30 * L.HOUR }),
    article({ title: "Gamma three", published_at: NOW - 40 * L.HOUR }),
    article({ title: "Delta four", published_at: NOW - 50 * L.HOUR }),
    article({ title: "Epsilon five", published_at: NOW - 60 * L.HOUR }),
    article({ title: "Zeta six", published_at: NOW - 70 * L.HOUR }),
  ]);
  const win = L.selectWindow(stories, NOW, "1d");
  assert.equal(win.range, "3d");
  assert.equal(win.widened, true);
  assert.equal(win.stories.length, 6);

  const all = L.selectWindow(stories, NOW, "7d");
  assert.equal(all.widened, false);
  assert.equal(L.selectWindow([], NOW, "3d").stories.length, 0);
});

test("mergeArticles lets fresh data win, prunes old articles and caps the pool", () => {
  const old = article({ id: "a", title: "Old version" });
  const updated = article({ id: "a", title: "New version" });
  const ancient = article({ id: "b", fetched_at: NOW - 30 * L.DAY, published_at: NOW - 30 * L.DAY });
  const merged = L.mergeArticles([old, ancient], [updated, article({ id: "c" })], NOW, 10 * L.DAY, 400);
  assert.deepEqual(merged.map((a) => a.id).sort(), ["a", "c"]);
  assert.equal(merged.find((a) => a.id === "a").title, "New version");
  assert.equal(L.mergeArticles([old], [article({}), article({})], NOW, 0, 2).length, 2);
});

test("matchesQuery requires every word and searches Swedish topic labels", () => {
  const a = article({ title: "Nvidia tightens export controls", topic: "AI Policy" });
  assert.equal(L.matchesQuery(a, "nvidia export"), true);
  assert.equal(L.matchesQuery(a, "nvidia banana"), false);
  assert.equal(L.matchesQuery(a, "juridik"), true);
});

test("dates are formatted in Swedish", () => {
  const now = new Date(2026, 11, 1, 9, 0).getTime();
  assert.equal(L.relativeTime(now - 30e3, now), "nu");
  assert.equal(L.relativeTime(now - 12 * 60e3, now), "12 min");
  assert.equal(L.relativeTime(now - 3 * L.HOUR, now), "3 h");
  assert.equal(L.relativeTime(new Date(2026, 11, 1, 1, 5).getTime(), now), "01:05");
  assert.equal(L.relativeTime(new Date(2026, 10, 30, 14, 5).getTime(), now), "i går 14:05");
  assert.equal(L.relativeTime(new Date(2026, 10, 27, 14, 5).getTime(), now), "27 nov");
  assert.equal(L.dayLabel(now, now), "I dag");
  assert.equal(L.dayLabel(now - L.DAY, now), "I går");
  assert.equal(L.dayLabel(new Date(2026, 10, 28, 12).getTime(), now), "Lördag 28 november");
  assert.equal(L.fullDate(new Date(2026, 10, 30, 23, 6).getTime()), "30 november 2026, 23:06");
});

test("live fixture: sane stories, ranking and sections", () => {
  assert.ok(pool.length > 100);
  const stories = L.buildStories(pool);
  assert.ok(stories.length < pool.length, "some articles were grouped");

  const ship = stories.find((s) => /Claude Ship/.test(s.lead.title));
  assert.ok(ship && ship.sources.length >= 3, "Claude Ship is covered by several sources");

  const relevant = stories.filter((s) => s.relevant);
  assert.ok(relevant.length < stories.length, "off-topic stories are identified");
  assert.ok(!relevant.some((s) => /gadgets worth gifting/.test(s.lead.title)));

  const week = L.selectWindow(relevant, NOW, "7d");
  const ranked = L.rankStories(week.stories, NOW, L.RANGES["7d"]);
  assert.ok(ranked.slice(0, 5).some((s) => s.sources.length >= 3), "a widely covered story is in the weekly top five");

  const grouped = L.buildTopicSections(ranked.slice(5), NOW, L.RANGES["7d"]);
  assert.ok(grouped.sections.length >= 5);
  grouped.sections.forEach((sec) => assert.ok(sec.stories.length >= 2));
  for (let i = 1; i < grouped.sections.length; i++) {
    assert.ok(grouped.sections[i - 1].weight >= grouped.sections[i].weight);
  }
  const total = grouped.sections.reduce((n, sec) => n + sec.stories.length, 0) + grouped.rest.length;
  assert.equal(total, ranked.length - 5, "every story lands in exactly one place");
});
