// AI Newsfeed — pure feed logic.
//
// Everything in here is DOM-free on purpose: it turns raw Firestore documents
// into ranked "stories" and is unit-tested in Node (tests/logic.test.mjs).
// The UI layer (app.js) only renders what this module decides.

export const HOUR = 3600e3;
export const DAY = 24 * HOUR;

// --- Text helpers ---

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
};

// Some RSS feeds double-encode entities ("she&amp;#8217;s"), so decode twice.
// Pure string work — never touches the DOM, so it cannot execute markup.
export function decodeEntities(str) {
  if (!str || str.indexOf("&") === -1) return str || "";
  let out = str;
  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (match, body) {
      if (body[0] === "#") {
        const code = body[1] === "x" || body[1] === "X"
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        if (!code || code > 0x10ffff) return match;
        try { return String.fromCodePoint(code); } catch (e) { return match; }
      }
      const named = NAMED_ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    });
  }
  return out;
}

export function cleanText(str) {
  if (typeof str !== "string") return "";
  return decodeEntities(str).replace(/\s+/g, " ").trim();
}

export function isSafeUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

// --- Topics ---

// The summarizer occasionally drifts ("Amazon" vs "Amazon AI"). Fold the
// variants into one canonical topic so they cluster and filter together.
const TOPIC_ALIASES = {
  "amazon ai": "Amazon",
  "aws": "Amazon",
  "ibm research": "IBM",
  "google": "Google AI",
  "google deepmind": "Google AI",
  "deepmind": "Google AI",
  "meta": "Meta AI",
  "microsoft": "Microsoft AI",
  "apple": "Apple AI",
  "ai infrastructure": "AI Hardware",
  "ai speech recognition": "AI Models",
  "ai": "Övrigt",
  "": "Övrigt",
};

export function canonicalTopic(topic) {
  const t = cleanText(topic);
  const alias = TOPIC_ALIASES[t.toLowerCase()];
  return alias === undefined ? t : alias;
}

// Display labels: the app chrome is Swedish, so theme topics get Swedish
// names; company topics just lose the redundant " AI" suffix.
const TOPIC_LABELS = {
  "AI Safety": "Säkerhet",
  "AI Policy": "Policy & juridik",
  "AI Health": "Hälsa",
  "AI Education": "Utbildning",
  "AI Coding": "Kodning",
  "AI Agents": "Agenter",
  "AI Models": "Modeller",
  "AI Investment": "Investeringar",
  "AI Hardware": "Hårdvara & infrastruktur",
  "AI Robotics": "Robotik",
  "AI Science": "Forskning",
  "AI Music": "Musik",
  "Google AI": "Google",
  "Meta AI": "Meta",
  "Microsoft AI": "Microsoft",
  "Apple AI": "Apple",
};

export function topicLabel(topic) {
  if (TOPIC_LABELS[topic]) return TOPIC_LABELS[topic];
  return topic.replace(/^AI\s+(?=\S)/, "");
}

// --- Sources ---

// Editorial weight per source: how much a single article from this source
// should count when ranking. Coverage by several sources is added on top.
const SOURCE_WEIGHTS = {
  "Anthropic News": 1.2,
  "OpenAI Blog": 1.15,
  "Google DeepMind": 1.1,
  "MIT Technology Review AI": 1.1,
  "The Verge AI": 1.0,
  "TechCrunch AI": 1.0,
  "Ars Technica AI": 1.0,
  "Anthropic Engineering": 1.0,
  "The Decoder": 0.95,
  "IEEE Spectrum AI": 0.95,
  "Google AI Blog": 0.95,
  "Google Research Blog": 0.9,
  "VentureBeat AI": 0.9,
  "Hugging Face Blog": 0.8,
  "Simon Willison": 0.8,
  "Hacker News AI": 0.7,
  "Microsoft Official Blog": 0.7,
  "TechCrunch Europe": 0.7,
  "MarkTechPost AI": 0.6,
  "EU-Startups": 0.45,
};

export function sourceWeight(source) {
  const w = SOURCE_WEIGHTS[source];
  return w === undefined ? 0.8 : w;
}

// "The Verge AI" → "The Verge": the feed is all AI, the suffix is noise.
export function sourceLabel(source) {
  return source.replace(/\s+AI$/, "");
}

// Sources that are not AI-specific — their articles are checked for AI
// relevance before they are allowed to compete in the feed.
const GENERAL_SOURCES = new Set([
  "EU-Startups", "TechCrunch Europe", "Microsoft Official Blog",
]);

const AI_PATTERN = new RegExp(
  "\\b(ai|a\\.i\\.|artificial intelligence|machine learning|deep learning|" +
  "llms?|gpt[\\w.-]*|chatbots?|genai|generative|neural|agentic|ai agents?|" +
  "copilot|openai|anthropic|claude|gemini|mistral|nvidia|gpus?|humanoids?|" +
  "robots?|robotics|language models?|foundation models?|data cent(?:er|re)s?|" +
  "computer vision|autonomous)\\b", "i");

// importance (set by the summarizer, 1–5) wins when present: 1 means "not
// really an AI story". Older articles have no score, so fall back to a
// keyword check on the title and RSS teaser for the general-interest sources.
export function isAiRelevant(article) {
  if (article.importance) return article.importance > 1;
  if (!GENERAL_SOURCES.has(article.source)) return true;
  return AI_PATTERN.test(article.title + " " + (article.teaser || ""));
}

// "datasette-charts 0.5a0" — a bare version bump, not a story.
export function isMinorRelease(title) {
  return /^[\w.@/-]+\s+v?\d+\.\d+[\w.-]*$/.test(title.trim());
}

// --- Hacker News metadata ---

// hnrss.org descriptions look like:
//   "Article URL: … Comments URL: https://news.ycombinator.com/item?id=1 Points: 342 # Comments: 130"
export function parseHn(description) {
  if (!description || description.indexOf("Points:") === -1) return null;
  const points = /Points:\s*(\d+)/.exec(description);
  if (!points) return null;
  const comments = /#\s*Comments:\s*(\d+)/.exec(description);
  const url = /Comments URL:\s*(https:\/\/news\.ycombinator\.com\/item\?id=\d+)/.exec(description);
  return {
    points: parseInt(points[1], 10),
    comments: comments ? parseInt(comments[1], 10) : 0,
    url: url ? url[1] : "",
  };
}

// Re-validate HN metadata coming back from the local cache.
function normalizeHn(hn) {
  if (!hn || typeof hn.points !== "number") return null;
  return {
    points: hn.points,
    comments: typeof hn.comments === "number" ? hn.comments : 0,
    url: /^https:\/\/news\.ycombinator\.com\//.test(hn.url || "") ? hn.url : "",
  };
}

// --- Article normalization ---

function clampImportance(value) {
  const n = Math.round(Number(value));
  return n >= 1 && n <= 5 ? n : 0;
}

function toMs(value) {
  if (!value) return 0;
  if (typeof value === "number") return value;
  const ms = Date.parse(value);
  return isNaN(ms) ? 0 : ms;
}

// Normalize any article-shaped object (parsed Firestore doc or cached JSON)
// into the plain, JSON-safe shape the rest of the app relies on.
export function normalizeArticle(raw) {
  const fetched = toMs(raw.fetched_at);
  let published = toMs(raw.published_at);
  // A feed with a broken clock must not pin an article to the top forever.
  if (fetched && published > fetched) published = fetched;
  const url = isSafeUrl(raw.url) ? raw.url : "";
  return {
    id: String(raw.id || url),
    title: cleanText(raw.title),
    url: url,
    source: cleanText(raw.source),
    topic: canonicalTopic(raw.topic),
    teaser: cleanText(raw.teaser),
    summary: cleanText(raw.summary),
    why: cleanText(raw.why),
    importance: clampImportance(raw.importance),
    image_url: isSafeUrl(raw.image_url) ? raw.image_url : "",
    published_at: published,
    fetched_at: fetched,
    hn: normalizeHn(raw.hn) || parseHn(raw.rss_description),
  };
}

// Convert one entry of a Firestore REST `runQuery` response.
export function fromFirestore(doc) {
  const f = doc.fields || {};
  const str = function (k) {
    return f[k] && typeof f[k].stringValue === "string" ? f[k].stringValue : "";
  };
  const num = function (k) {
    if (!f[k]) return 0;
    if (f[k].integerValue !== undefined) return Number(f[k].integerValue);
    if (f[k].doubleValue !== undefined) return Number(f[k].doubleValue);
    return 0;
  };
  const time = function (k) {
    return f[k] && f[k].timestampValue ? f[k].timestampValue : 0;
  };
  return normalizeArticle({
    id: (doc.name || "").split("/").pop(),
    title: str("title"),
    url: str("url"),
    source: str("source"),
    topic: str("topic"),
    teaser: str("teaser"),
    summary: str("summary"),
    why: str("why"),
    importance: num("importance"),
    image_url: str("image_url"),
    published_at: time("published_at"),
    fetched_at: time("fetched_at"),
    rss_description: str("rss_description"),
  });
}

export function articleTime(article) {
  return article.published_at || article.fetched_at;
}

// An article is shown once the summarizer has processed it.
export function isPresentable(article) {
  return Boolean(article.title && article.url && (article.summary || article.teaser));
}

// Merge freshly fetched articles into the cached pool (fresh wins), drop
// anything older than maxAgeMs, and cap the pool size.
export function mergeArticles(existing, incoming, now, maxAgeMs, maxCount) {
  const byId = new Map();
  existing.forEach(function (a) { byId.set(a.id, a); });
  incoming.forEach(function (a) { byId.set(a.id, a); });
  const merged = Array.from(byId.values()).filter(function (a) {
    return !maxAgeMs || !a.fetched_at || now - a.fetched_at <= maxAgeMs;
  });
  merged.sort(function (a, b) { return b.fetched_at - a.fetched_at; });
  return maxCount ? merged.slice(0, maxCount) : merged;
}

// --- Card blurb ---

const STOPWORDS = new Set((
  "a an the and or but of to in on for with at by from as is are was were be " +
  "been it its this that these those will would can could should may might has " +
  "have had not no new now says say said after before over into about amid than " +
  "more most how why what when who which you your our their his her they them we " +
  "us up out off just still also via per vs get gets got make makes made use " +
  "uses used using set here there all any some one two first next last year week " +
  "day today report reports reportedly").split(" "));

export function tokenize(text) {
  const seen = new Set();
  (text || "").toLowerCase()
    .replace(/[’']s\b/g, "")
    .replace(/[^a-z0-9åäöéü.\- ]+/g, " ")
    .split(/[\s-]+/)
    .forEach(function (raw) {
      let t = raw.replace(/^\.+|\.+$/g, "");
      if (t.length < 2 || STOPWORDS.has(t)) return;
      if (t.length > 4) t = t.replace(/(ing|ed|es|s)$/, "");
      seen.add(t);
    });
  return Array.from(seen);
}

// Many teasers just restate the headline ("X launches Y" under a title saying
// "X launches Y"). Detect that so the UI can skip the repetition.
export function isRedundantTeaser(title, teaser) {
  const teaserTokens = tokenize(teaser);
  if (teaserTokens.length === 0) return true;
  const titleTokens = new Set(tokenize(title));
  let shared = 0;
  teaserTokens.forEach(function (t) { if (titleTokens.has(t)) shared++; });
  return shared / teaserTokens.length >= 0.45;
}

// Second line on a card. The summary opens with the actual news and carries
// the detail; the short teaser is only a fallback (the reader view uses it as
// a lede when it adds something beyond the headline).
export function cardBlurb(article) {
  return article.summary || article.teaser || "";
}

// --- Stories: the same news from several sources ---

const STORY_THRESHOLD = 0.32;   // tuned on live data: precise, decent recall
const STORY_WINDOW_MS = 72 * HOUR;

function buildIdf(docs) {
  const df = new Map();
  docs.forEach(function (d) {
    d.tokens.forEach(function (t) { df.set(t, (df.get(t) || 0) + 1); });
  });
  const n = docs.length;
  return function (token) { return Math.log(1 + n / (df.get(token) || 1)); };
}

// IDF-weighted cosine similarity on headline tokens. Requires two shared
// tokens so a single shared company name never links two unrelated stories.
function similarity(a, b, idf) {
  let shared = 0, dot = 0, na = 0, nb = 0;
  a.tokens.forEach(function (t) {
    const w = idf(t);
    na += w * w;
    if (b.tokenSet.has(t)) { dot += w * w; shared++; }
  });
  if (shared < 2) return 0;
  b.tokens.forEach(function (t) { const w = idf(t); nb += w * w; });
  return dot / Math.sqrt(na * nb);
}

function pickLead(articles) {
  // Best source wins; an image is worth a little; newest breaks ties.
  let best = articles[0], bestScore = -1;
  articles.forEach(function (a) {
    const s = sourceWeight(a.source) + (a.image_url ? 0.3 : 0) + (a.summary ? 0.2 : 0);
    if (s > bestScore || (s === bestScore && articleTime(a) > articleTime(best))) {
      best = a; bestScore = s;
    }
  });
  return best;
}

function makeStory(articles) {
  const sorted = articles.slice().sort(function (a, b) { return articleTime(b) - articleTime(a); });
  const sources = [];
  sorted.forEach(function (a) { if (sources.indexOf(a.source) === -1) sources.push(a.source); });
  // One source posting a series ("tool 0.1", "tool 0.2", …): newest is the story.
  const lead = sources.length === 1 ? sorted[0] : pickLead(sorted);
  return {
    id: lead.id,
    lead: lead,
    articles: sorted,
    sources: sources,
    topic: lead.topic,
    time: articleTime(sorted[0]),
    fetched_at: Math.max.apply(null, sorted.map(function (a) { return a.fetched_at; })),
    image_url: lead.image_url || (sorted.find(function (a) { return a.image_url; }) || {}).image_url || "",
    relevant: sorted.some(isAiRelevant),
  };
}

// Group articles that cover the same news into stories. Leader clustering in
// chronological order: an article joins the most similar story that is still
// "open" (last update within 72 h), otherwise it starts a new one.
export function buildStories(articles) {
  const docs = articles.map(function (a) {
    const tokens = tokenize(a.title);
    return { article: a, tokens: tokens, tokenSet: new Set(tokens), time: articleTime(a) };
  }).sort(function (a, b) { return a.time - b.time; });

  const idf = buildIdf(docs);
  const clusters = [];

  docs.forEach(function (doc) {
    let best = null, bestSim = 0;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (doc.time - c.last > STORY_WINDOW_MS) continue;
      for (let j = 0; j < c.members.length; j++) {
        const s = similarity(doc, c.members[j], idf);
        if (s > bestSim) { bestSim = s; best = c; }
      }
    }
    if (best && bestSim >= STORY_THRESHOLD) {
      best.members.push(doc);
      best.last = doc.time;
    } else {
      clusters.push({ members: [doc], last: doc.time });
    }
  });

  return clusters.map(function (c) {
    return makeStory(c.members.map(function (m) { return m.article; }));
  }).sort(function (a, b) { return b.time - a.time; });
}

// --- Ranking ---

export const RANGES = {
  "1d": { ms: DAY, halfLifeH: 14, floor: 0.1, label: "24 h", long: "senaste dygnet" },
  "3d": { ms: 3 * DAY, halfLifeH: 28, floor: 0.25, label: "3 dygn", long: "senaste 3 dygnen" },
  "7d": { ms: 7 * DAY, halfLifeH: 60, floor: 0.4, label: "Vecka", long: "senaste veckan" },
};

// How much a story deserves attention right now.
//   coverage  – several independent sources reporting it is the strongest signal
//   source    – editorial weight of the best source
//   importance– the summarizer's 1–5 judgement, when available
//   hn        – Hacker News points for community items
//   recency   – exponential decay, half-life depends on the chosen time range;
//               a floor keeps the big stories visible when catching up on a
//               longer period instead of letting anything fresh outrank them
export function scoreStory(story, now, opts) {
  opts = opts || {};
  let base = 0;
  let importance = 0;
  story.articles.forEach(function (a) {
    base = Math.max(base, sourceWeight(a.source));
    importance = Math.max(importance, a.importance || 0);
  });

  base += Math.min(story.sources.length - 1, 3) * 0.9;
  // Follow-up articles from an already counted source: the story is developing.
  base += Math.min(story.articles.length - story.sources.length, 3) * 0.2;
  if (importance) base += (importance - 3) * 0.7;

  const hn = story.lead.hn;
  if (hn && hn.points > 150) base += Math.min(0.6, Math.log10(hn.points / 150) * 0.8);

  if (opts.followed && opts.followed.has(story.topic)) base += 0.5;
  if (story.lead.image_url) base += 0.1;
  if (isMinorRelease(story.lead.title)) base *= 0.4;
  if (!story.relevant) base *= 0.3;

  const ageH = Math.max(0, (now - story.time) / HOUR);
  const decay = Math.pow(0.5, ageH / (opts.halfLifeH || 28));
  const floor = opts.floor === undefined ? 0.25 : opts.floor;
  return Math.max(base, 0.05) * (floor + (1 - floor) * decay);
}

export function rankStories(stories, now, opts) {
  return stories
    .map(function (s) { return { story: s, score: scoreStory(s, now, opts) }; })
    .sort(function (a, b) { return b.score - a.score || b.story.time - a.story.time; })
    .map(function (x) { return x.story; });
}

// Stories inside the chosen time range. If the range is nearly empty (quiet
// weekend, stalled pipeline) widen it so the app never opens to a blank page.
export function selectWindow(stories, now, rangeKey) {
  const order = ["1d", "3d", "7d"];
  let idx = Math.max(0, order.indexOf(rangeKey));
  for (; idx < order.length; idx++) {
    const ms = RANGES[order[idx]].ms;
    const hit = stories.filter(function (s) { return now - s.time <= ms; });
    if (hit.length >= 6 || idx === order.length - 1) {
      return { stories: hit.length ? hit : stories, range: order[idx], widened: order[idx] !== rangeKey };
    }
  }
  return { stories: stories, range: rangeKey, widened: false };
}

// Topic sections for the overview: topics with at least two stories, ordered
// by the combined score of their three best stories.
export function buildTopicSections(rankedStories, now, opts) {
  const groups = new Map();
  rankedStories.forEach(function (s) {
    if (!groups.has(s.topic)) groups.set(s.topic, []);
    groups.get(s.topic).push(s);
  });
  const sections = [];
  const rest = [];
  groups.forEach(function (list, topic) {
    if (list.length < 2 || topic === "Övrigt") { rest.push.apply(rest, list); return; }
    let weight = 0;
    list.slice(0, 3).forEach(function (s) { weight += scoreStory(s, now, opts); });
    sections.push({ topic: topic, stories: list, weight: weight });
  });
  sections.sort(function (a, b) { return b.weight - a.weight; });
  rest.sort(function (a, b) { return b.time - a.time; });
  return { sections: sections, rest: rest };
}

export function topicCounts(stories) {
  const counts = new Map();
  stories.forEach(function (s) { counts.set(s.topic, (counts.get(s.topic) || 0) + 1); });
  return Array.from(counts.entries())
    .map(function (e) { return { topic: e[0], count: e[1] }; })
    .sort(function (a, b) { return b.count - a.count || a.topic.localeCompare(b.topic); });
}

export function matchesQuery(article, query) {
  const haystack = (article.title + " " + article.teaser + " " + article.summary + " " +
                    article.source + " " + article.topic + " " + topicLabel(article.topic)).toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(function (word) {
    return haystack.indexOf(word) !== -1;
  });
}

// --- Dates (Swedish) ---

const SV_MONTHS = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
const SV_MONTHS_LONG = ["januari", "februari", "mars", "april", "maj", "juni", "juli",
                        "augusti", "september", "oktober", "november", "december"];
const SV_DAYS = ["söndag", "måndag", "tisdag", "onsdag", "torsdag", "fredag", "lördag"];

function pad(n) { return n < 10 ? "0" + n : "" + n; }

function startOfDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function clockTime(ms) {
  const d = new Date(ms);
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// Compact relative time for cards: "nu", "12 min", "3 h", "i går 14:05", "28 nov".
export function relativeTime(ms, now) {
  if (!ms) return "";
  const diffMin = Math.floor((now - ms) / 60000);
  if (diffMin < 1) return "nu";
  if (diffMin < 60) return diffMin + " min";
  if (diffMin < 6 * 60) return Math.floor(diffMin / 60) + " h";
  const today = startOfDay(now);
  if (ms >= today) return clockTime(ms);
  if (ms >= today - DAY) return "i går " + clockTime(ms);
  const d = new Date(ms);
  return d.getDate() + " " + SV_MONTHS[d.getMonth()];
}

export function fullDate(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.getDate() + " " + SV_MONTHS_LONG[d.getMonth()] + " " + d.getFullYear() + ", " + clockTime(ms);
}

// Day heading for the chronological view: "I dag", "I går", "Lördag 28 november".
export function dayLabel(ms, now) {
  const today = startOfDay(now);
  const day = startOfDay(ms);
  if (day === today) return "I dag";
  if (day === today - DAY) return "I går";
  const d = new Date(ms);
  const name = SV_DAYS[d.getDay()];
  return name.charAt(0).toUpperCase() + name.slice(1) + " " + d.getDate() + " " + SV_MONTHS_LONG[d.getMonth()];
}

export function dayKey(ms) {
  return startOfDay(ms);
}

export function longDate(ms) {
  const d = new Date(ms);
  const name = SV_DAYS[d.getDay()];
  return name.charAt(0).toUpperCase() + name.slice(1) + " " + d.getDate() + " " + SV_MONTHS_LONG[d.getMonth()];
}
