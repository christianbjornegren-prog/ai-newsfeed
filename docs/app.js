// AI Newsfeed — UI layer.
//
// Data comes straight from Firestore's REST API (no SDK: one small fetch,
// and the app shell works offline because nothing is imported cross-origin).
// All feed decisions — grouping, ranking, relevance — live in logic.js.

import * as L from "./logic.js";

const $ = function (id) { return document.getElementById(id); };

const viewEl = $("view");
const chipsEl = $("chips");
const bannerEl = $("banner");
const newPillEl = $("newPill");
const toastEl = $("toast");
const refreshBtn = $("refreshBtn");
const readerBody = $("readerBody");
const settingsBody = $("settingsBody");

// --- Storage ---

const CACHE_KEY = "feedCacheV2";
const READ_KEY = "readUrlsV1";
const SAVED_KEY = "savedV1";
const PREFS_KEY = "prefsV1";
const VISIT_KEY = "visitV2";

const MAX_READ_URLS = 1500;
const POOL_MAX_AGE = 10 * L.DAY;
const POOL_MAX_COUNT = 400;
const FULL_SYNC_LIMIT = 300;
const FULL_SYNC_EVERY = L.DAY;        // self-heal: full refetch once a day
const SYNC_OVERLAP = 6 * L.HOUR;      // re-read recent docs to catch late summaries
const AUTO_REFRESH_AFTER = 10 * 60e3; // refresh when the app is resumed after this
const SESSION_GAP = 30 * 60e3;        // a new "visit" starts after this much absence
const STALE_AFTER = 2 * L.DAY;

const store = {
  get: function (key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  },
  set: function (key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; } // storage full/blocked — everything here is a nice-to-have
  },
  remove: function (key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  },
};

const prefs = Object.assign(
  { theme: "auto", range: "3d", muted: [], followed: [], aiOnly: true },
  store.get(PREFS_KEY, {})
);
if (!L.RANGES[prefs.range]) prefs.range = "3d";
if (!Array.isArray(prefs.muted)) prefs.muted = [];
if (!Array.isArray(prefs.followed)) prefs.followed = [];

function savePrefs() { store.set(PREFS_KEY, prefs); }

let readSet = new Set(store.get(READ_KEY, []));
let saved = store.get(SAVED_KEY, []).map(function (a) {
  return Object.assign(L.normalizeArticle(a), { savedAt: a.savedAt || 0 });
});

// "New since last visit": a visit ends after SESSION_GAP of absence, so the
// markers survive a quick reload instead of vanishing the moment you look.
const visit = (function () {
  let v = store.get(VISIT_KEY, null);
  if (!v || typeof v.last !== "number") {
    let legacy = 0;
    try { legacy = parseInt(localStorage.getItem("lastVisitV1"), 10) || 0; } catch (e) { /* ignore */ }
    v = { since: legacy, last: legacy };
  }
  return v;
})();

function rollVisit() {
  const now = Date.now();
  if (visit.last && now - visit.last > SESSION_GAP) visit.since = visit.last;
}

function touchVisit() {
  visit.last = Date.now();
  store.set(VISIT_KEY, visit);
}

rollVisit();
store.remove("feedCacheV1"); // previous cache format — free the space

// --- State ---

const state = {
  pool: [],             // every presentable article we hold (≈10 days)
  stories: [],          // pool grouped into stories, filtered by prefs
  byId: new Map(),      // article id → article
  storyOf: new Map(),   // article id → story
  hiddenOffTopic: 0,
  view: "overview",
  topic: null,
  query: "",
  latestLimit: 30,
  syncing: false,
  lastSyncAt: 0,
  syncFailed: false,
  hasData: false,
  pendingPool: null,    // fresh data waiting for the user to tap "new articles"
  readerId: null,
  readerContext: [],
  scrollByView: {},
};

function isRead(article) { return readSet.has(article.url); }

function isNewArticle(article) {
  return visit.since > 0 && article.fetched_at > visit.since && !isRead(article);
}

function isNewStory(story) { return story.articles.some(isNewArticle); }

function isSaved(id) {
  return saved.some(function (a) { return a.id === id; });
}

function followedSet() { return new Set(prefs.followed); }

function rankOpts(rangeKey) {
  const r = L.RANGES[rangeKey];
  return { halfLifeH: r.halfLifeH, floor: r.floor, followed: followedSet() };
}

// --- Small DOM helpers ---

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/[&<>"']/g, function (c) { return ESCAPES[c]; });
}

function icon(name, cls) {
  return '<svg class="icon' + (cls ? " " + cls : "") + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
}

function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 2400);
}

// Broken or hotlink-blocked images: drop the media box instead of showing a gap.
document.addEventListener("error", function (e) {
  const img = e.target;
  if (!img || img.tagName !== "IMG") return;
  const box = img.closest("[data-media]");
  if (box) {
    const host = box.parentElement;
    box.remove();
    if (host) host.classList.add("no-media");
  }
}, true);

document.addEventListener("load", function (e) {
  if (e.target && e.target.tagName === "IMG") e.target.classList.add("loaded");
}, true);

// --- Theme ---

const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

function applyTheme() {
  let theme = prefs.theme;
  if (theme === "auto") theme = darkQuery && darkQuery.matches ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "light" ? "#f7f6f2" : "#0d0e12");
}

if (darkQuery && darkQuery.addEventListener) {
  darkQuery.addEventListener("change", function () { if (prefs.theme === "auto") applyTheme(); });
}
applyTheme();

// --- Derived data ---

function rebuild() {
  const muted = new Set(prefs.muted);
  const visible = state.pool.filter(function (a) { return !muted.has(a.source); });
  const all = L.buildStories(visible);
  state.hiddenOffTopic = all.filter(function (s) { return !s.relevant; }).length;
  state.stories = prefs.aiOnly ? all.filter(function (s) { return s.relevant; }) : all;

  state.byId = new Map();
  state.storyOf = new Map();
  saved.forEach(function (a) { state.byId.set(a.id, a); });
  state.pool.forEach(function (a) { state.byId.set(a.id, a); });
  state.stories.forEach(function (s) {
    s.articles.forEach(function (a) { state.storyOf.set(a.id, s); });
  });
}

function windowed() {
  return L.selectWindow(state.stories, Date.now(), prefs.range);
}

function latestFetchedAt() {
  let latest = 0;
  state.pool.forEach(function (a) { if (a.fetched_at > latest) latest = a.fetched_at; });
  return latest;
}

function updatedLabel(ms) {
  const now = Date.now();
  const label = L.dayLabel(ms, now);
  if (label === "I dag") return L.clockTime(ms);
  if (label === "I går") return "i går " + L.clockTime(ms);
  return label.toLowerCase() + " " + L.clockTime(ms);
}

// --- Card templates ---

function mediaImg(url) {
  return '<img src="' + esc(url) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">';
}

function kickerHtml(story, now, withSave) {
  const lead = story.lead;
  let html = '<div class="kicker">';
  if (isNewStory(story)) html += '<span class="new-dot" title="Ny sedan ditt senaste besök"></span>';
  html += '<span class="kicker-src">' + esc(L.sourceLabel(lead.source)) + "</span>";
  if (story.sources.length > 1) html += '<span class="kicker-more">+' + (story.sources.length - 1) + "</span>";
  html += '<span class="kicker-time">' + esc(L.relativeTime(story.time, now)) + "</span>";
  if (withSave) html += '<span class="meta-spacer"></span>' + saveBtnHtml(lead);
  return html + "</div>";
}

function coverageHtml(story) {
  if (story.sources.length > 1) {
    return '<span class="badge badge-coverage" title="' + esc(story.sources.map(L.sourceLabel).join(", ")) + '">' +
           icon("layers") + plural(story.sources.length, "källa", "källor") + "</span>";
  }
  if (story.articles.length > 1) {
    return '<span class="badge">' + plural(story.articles.length, "inlägg", "inlägg") + "</span>";
  }
  return "";
}

function hnHtml(article) {
  if (!article.hn) return "";
  return '<span class="badge" title="Poäng på Hacker News">▲ ' + article.hn.points + "</span>";
}

function saveBtnHtml(article) {
  const on = isSaved(article.id);
  return '<button class="save-btn' + (on ? " is-on" : "") + '" data-save="' + esc(article.id) +
         '" aria-pressed="' + on + '" aria-label="' + (on ? "Ta bort från sparat" : "Spara artikeln") + '">' +
         icon("bookmark") + "</button>";
}

// Topic tag + signals (coverage, HN points). Rendered only when there is
// something to say, so cards never carry an empty row.
function metaHtml(story, opts) {
  let html = "";
  if (!opts.hideTopic && story.topic !== "Övrigt") {
    html += '<button class="tag" data-topic="' + esc(story.topic) + '">' + esc(L.topicLabel(story.topic)) + "</button>";
  }
  html += coverageHtml(story) + hnHtml(story.lead);
  return html ? '<div class="story-meta">' + html + "</div>" : "";
}

function titleLink(article, cls) {
  return '<a class="story-link' + (cls ? " " + cls : "") + '" href="#a=' + encodeURIComponent(article.id) + '">' +
         esc(article.title) + "</a>";
}

function storyHtml(story, opts) {
  opts = opts || {};
  const now = opts.now || Date.now();
  const lead = story.lead;
  const cls = "story" + (isRead(lead) ? " is-read" : "") + (opts.compact ? " story-compact" : "");
  let html = '<article class="' + cls + '" data-id="' + esc(lead.id) + '"><div class="story-text">' +
             kickerHtml(story, now, !opts.compact) +
             '<h3 class="story-title">' + titleLink(lead) + "</h3>";
  if (!opts.compact) {
    html += '<p class="story-blurb">' + esc(L.cardBlurb(lead)) + "</p>" + metaHtml(story, opts);
  }
  html += "</div>";
  if (story.image_url && !opts.compact) {
    html += '<div class="story-thumb" data-media>' + mediaImg(story.image_url) + "</div>";
  }
  return html + "</article>";
}

function heroHtml(story, now) {
  const lead = story.lead;
  let html = '<article class="hero' + (isRead(lead) ? " is-read" : "") + '" data-id="' + esc(lead.id) + '">';
  if (story.image_url) html += '<div class="hero-media" data-media>' + mediaImg(story.image_url) + "</div>";
  html += '<div class="hero-body">' + kickerHtml(story, now, true) +
          '<h3 class="hero-title">' + titleLink(lead) + "</h3>" +
          '<p class="hero-blurb">' + esc(L.cardBlurb(lead)) + "</p>" +
          metaHtml(story, {}) + "</div></article>";
  return html;
}

function rankHtml(story, rank, now) {
  const lead = story.lead;
  return '<article class="rank' + (isRead(lead) ? " is-read" : "") + '" data-id="' + esc(lead.id) + '">' +
           '<span class="rank-num" aria-hidden="true">' + rank + "</span>" +
           '<div class="story-text">' + kickerHtml(story, now, true) +
             '<h3 class="story-title">' + titleLink(lead) + "</h3>" +
             '<p class="story-blurb">' + esc(L.cardBlurb(lead)) + "</p>" +
             metaHtml(story, {}) +
           "</div></article>";
}

function emptyHtml(title, text, actionHtml) {
  return '<div class="empty"><h2>' + esc(title) + "</h2><p>" + esc(text) + "</p>" + (actionHtml || "") + "</div>";
}

function rangeControlHtml() {
  let html = '<div class="segmented" role="radiogroup" aria-label="Tidsperiod">';
  Object.keys(L.RANGES).forEach(function (key) {
    const on = prefs.range === key;
    html += '<button role="radio" aria-checked="' + on + '" class="' + (on ? "is-on" : "") +
            '" data-range="' + key + '">' + L.RANGES[key].label + "</button>";
  });
  return html + "</div>";
}

function followBtnHtml(topic) {
  const on = prefs.followed.indexOf(topic) !== -1;
  return '<button class="follow-btn' + (on ? " is-on" : "") + '" data-follow="' + esc(topic) +
         '" aria-pressed="' + on + '">' + icon(on ? "check" : "star") + (on ? "Följer" : "Följ") + "</button>";
}

// --- Views ---

function renderOverview() {
  const now = Date.now();
  const win = windowed();
  const opts = rankOpts(win.range);
  const ranked = L.rankStories(win.stories, now, opts);

  if (ranked.length === 0) {
    return emptyHtml("Inga nyheter att visa",
      prefs.muted.length ? "Alla källor med nyheter är avstängda. Slå på fler under Inställningar."
                         : "Flödet är tomt just nu. Prova att uppdatera om en stund.",
      '<button class="btn" data-action="refresh">Uppdatera</button>');
  }

  const sourceCount = new Set();
  win.stories.forEach(function (s) { s.sources.forEach(function (x) { sourceCount.add(x); }); });
  const newCount = state.stories.filter(isNewStory).length;

  let html = '<section class="intro">' +
    '<p class="intro-date">' + esc(L.longDate(now)) + "</p>" +
    '<h1 class="intro-title">' +
      (newCount > 0 ? plural(newCount, "ny nyhet", "nya nyheter") + " sedan sist" : "Läget i AI just nu") +
    "</h1>" +
    '<p class="intro-sub">' + plural(ranked.length, "nyhet", "nyheter") + " från " +
      plural(sourceCount.size, "källa", "källor") + " " + L.RANGES[win.range].long;
  const latest = latestFetchedAt();
  if (latest) html += " · uppdaterad " + esc(updatedLabel(latest));
  html += "</p>";
  if (win.widened) {
    html += '<p class="intro-note">Få nyheter i vald period – visar ' + L.RANGES[win.range].long + ".</p>";
  }
  html += '<div class="intro-controls">' + rangeControlHtml();
  if (newCount > 0) html += '<button class="link-btn" data-view="latest">Visa nya ' + icon("arrow") + "</button>";
  html += "</div></section>";

  // Top stories
  const top = ranked.slice(0, 5);
  html += '<section class="block"><h2 class="block-title">Viktigast just nu</h2>' + heroHtml(top[0], now);
  if (top.length > 1) {
    html += '<div class="rank-list">';
    for (let i = 1; i < top.length; i++) html += rankHtml(top[i], i + 1, now);
    html += "</div>";
  }
  html += "</section>";

  // Topic sections (followed topics first, then by weight)
  const rest = ranked.slice(top.length);
  const grouped = L.buildTopicSections(rest, now, opts);
  const followed = followedSet();
  grouped.sections.sort(function (a, b) {
    return (followed.has(b.topic) ? 1 : 0) - (followed.has(a.topic) ? 1 : 0) || b.weight - a.weight;
  });

  grouped.sections.forEach(function (section) {
    html += '<section class="block topic-block">' +
      '<div class="block-head">' +
        '<h2 class="block-title"><button class="block-title-btn" data-topic="' + esc(section.topic) + '">' +
          esc(L.topicLabel(section.topic)) + "</button></h2>" +
        '<span class="block-count">' + section.stories.length + "</span>" +
        followBtnHtml(section.topic) +
      "</div>";
    section.stories.slice(0, 3).forEach(function (story, i) {
      html += storyHtml(story, { hideTopic: true, compact: i > 0, now: now });
    });
    if (section.stories.length > 3) {
      html += '<button class="more-btn" data-topic="' + esc(section.topic) + '">Alla ' +
              section.stories.length + " om " + esc(L.topicLabel(section.topic)) + icon("arrow") + "</button>";
    }
    html += "</section>";
  });

  if (grouped.rest.length) {
    html += '<section class="block"><h2 class="block-title">Fler nyheter</h2>';
    grouped.rest.slice(0, 12).forEach(function (story) { html += storyHtml(story, { now: now }); });
    html += "</section>";
  }

  html += '<div class="feed-end">' + icon("check") +
          "<p>Du är ikapp med " + L.RANGES[win.range].long + ".</p>" +
          '<div class="feed-end-actions">' +
          (win.range !== "7d" ? '<button class="btn" data-range="7d">Visa hela veckan</button>' : "") +
          '<button class="btn btn-quiet" data-action="mark-all-read">Markera allt som läst</button>' +
          "</div></div>";
  return html;
}

// Chronological list with day headings and a "new since last visit" marker.
function chronoHtml(stories, limit, opts) {
  const now = Date.now();
  let html = "";
  let lastDay = null;
  let newOpen = false;
  const shown = stories.slice(0, limit);
  const anyNew = shown.some(isNewStory);

  shown.forEach(function (story, i) {
    const fresh = isNewStory(story);
    if (anyNew && i === 0 && fresh) {
      html += '<div class="divider divider-new"><span>Nytt sedan sist</span></div>';
      newOpen = true;
    } else if (newOpen && !fresh) {
      html += '<div class="divider"><span>Tidigare</span></div>';
      newOpen = false;
      lastDay = null;
    }
    const day = L.dayKey(story.time);
    if (!newOpen && day !== lastDay) {
      html += '<h2 class="day-head">' + esc(L.dayLabel(story.time, now)) + "</h2>";
      lastDay = day;
    }
    html += storyHtml(story, Object.assign({ now: now }, opts || {}));
  });

  if (stories.length > limit) {
    html += '<button class="more-btn more-btn-block" data-action="more" id="moreSentinel">Visa fler</button>';
  }
  return html;
}

// Newest first, but keep everything new-since-last-visit on top as one group.
function latestOrder(stories) {
  const fresh = [], seen = [];
  stories.forEach(function (s) { (isNewStory(s) ? fresh : seen).push(s); });
  return fresh.concat(seen);
}

function renderLatest() {
  if (state.stories.length === 0) {
    return emptyHtml("Inga nyheter att visa", "Flödet är tomt just nu.",
      '<button class="btn" data-action="refresh">Uppdatera</button>');
  }
  const stories = latestOrder(state.stories);
  return '<section class="intro intro-compact"><h1 class="intro-title">Senaste</h1>' +
         '<p class="intro-sub">' + plural(stories.length, "nyhet", "nyheter") + " i tidsordning, senaste tio dagarna</p></section>" +
         '<section class="block">' + chronoHtml(stories, state.latestLimit) + "</section>";
}

function renderTopic() {
  const topic = state.topic;
  const stories = state.stories.filter(function (s) { return s.topic === topic; });
  let html = '<section class="intro intro-compact">' +
    '<button class="link-btn link-btn-back" data-topic="">' + icon("back") + "Alla ämnen</button>" +
    '<div class="intro-row"><h1 class="intro-title">' + esc(L.topicLabel(topic)) + "</h1>" + followBtnHtml(topic) + "</div>" +
    '<p class="intro-sub">' + plural(stories.length, "nyhet", "nyheter") + " senaste tio dagarna</p></section>";
  if (stories.length === 0) {
    return html + emptyHtml("Inget här just nu", "Det finns inga aktuella nyheter i det här ämnet.",
      '<button class="btn" data-topic="">Visa alla ämnen</button>');
  }
  return html + '<section class="block">' +
         chronoHtml(latestOrder(stories), state.latestLimit, { hideTopic: true }) + "</section>";
}

function savedAsStory(article) {
  return state.storyOf.get(article.id) && state.storyOf.get(article.id).lead.id === article.id
    ? state.storyOf.get(article.id)
    : { id: article.id, lead: article, articles: [article], sources: [article.source],
        topic: article.topic, time: L.articleTime(article), image_url: article.image_url, relevant: true };
}

function renderSaved() {
  let html = '<section class="intro intro-compact"><h1 class="intro-title">Sparat</h1>' +
             '<p class="intro-sub">' + (saved.length ? plural(saved.length, "artikel", "artiklar") + " sparade på den här enheten"
                                                    : "Din läslista") + "</p></section>";
  if (saved.length === 0) {
    return html + emptyHtml("Inget sparat än",
      "Tryck på bokmärket vid en nyhet för att lägga den här. Sparade artiklar ligger kvar även när de försvunnit ur flödet.",
      '<button class="btn" data-view="overview">Till översikten</button>');
  }
  html += '<section class="block">';
  saved.slice().sort(function (a, b) { return b.savedAt - a.savedAt; }).forEach(function (article) {
    html += storyHtml(savedAsStory(article), {});
  });
  return html + "</section>";
}

function searchResultsHtml() {
  const q = state.query.trim();
  if (!q) {
    const topics = L.topicCounts(state.stories).filter(function (t) { return t.topic !== "Övrigt"; }).slice(0, 18);
    let html = '<p class="search-hint">Sök bland rubriker, sammanfattningar, källor och ämnen från de senaste tio dagarna.</p>';
    if (topics.length) {
      html += '<h2 class="day-head">Ämnen just nu</h2><div class="chip-cloud">';
      topics.forEach(function (t) {
        html += '<button class="chip" data-topic="' + esc(t.topic) + '">' + esc(L.topicLabel(t.topic)) +
                '<span class="chip-count">' + t.count + "</span></button>";
      });
      html += "</div>";
    }
    return html;
  }
  const hits = state.stories.filter(function (s) {
    return s.articles.some(function (a) { return L.matchesQuery(a, q); });
  });
  if (hits.length === 0) {
    return emptyHtml("Inga träffar", "Inget i flödet matchar ”" + q + "”. Prova ett bolag, en produkt eller ett ämne.");
  }
  let html = '<p class="search-hint">' + plural(hits.length, "träff", "träffar") + "</p>";
  hits.slice(0, 60).forEach(function (story) { html += storyHtml(story, {}); });
  return html;
}

function renderSearch() {
  return '<section class="intro intro-compact"><h1 class="intro-title">Sök</h1>' +
         '<div class="search-box">' + icon("search") +
           '<input type="search" id="searchInput" placeholder="Sök i flödet…" autocomplete="off" ' +
           'enterkeyhint="search" aria-label="Sök i flödet" value="' + esc(state.query) + '">' +
         "</div></section>" +
         '<section class="block" id="searchResults">' + searchResultsHtml() + "</section>";
}

// --- Chips (topic filter) ---

function renderChips() {
  const show = (state.view === "overview" || state.view === "latest") && state.stories.length > 0;
  chipsEl.hidden = !show;
  if (!show) { chipsEl.innerHTML = ""; return; }

  const scope = state.view === "overview" ? windowed().stories : state.stories;
  const followed = followedSet();
  let topics = L.topicCounts(scope).filter(function (t) { return t.topic !== "Övrigt"; });
  topics.sort(function (a, b) {
    return (followed.has(b.topic) ? 1 : 0) - (followed.has(a.topic) ? 1 : 0) || b.count - a.count;
  });
  topics = topics.slice(0, 16);
  if (state.topic && !topics.some(function (t) { return t.topic === state.topic; })) {
    topics.unshift({ topic: state.topic, count: 0 });
  }

  let html = '<button class="chip' + (state.topic === null ? " is-on" : "") + '" data-topic="" aria-pressed="' +
             (state.topic === null) + '">Alla</button>';
  topics.forEach(function (t) {
    const on = state.topic === t.topic;
    html += '<button class="chip' + (on ? " is-on" : "") + (followed.has(t.topic) ? " is-followed" : "") +
            '" data-topic="' + esc(t.topic) + '" aria-pressed="' + on + '">' +
            (followed.has(t.topic) ? icon("star") : "") + esc(L.topicLabel(t.topic)) +
            (t.count ? '<span class="chip-count">' + t.count + "</span>" : "") + "</button>";
  });
  chipsEl.innerHTML = html;

  const active = chipsEl.querySelector(".chip.is-on");
  if (active && active.scrollIntoView && state.topic) {
    active.scrollIntoView({ block: "nearest", inline: "center" });
  }
}

// --- Render ---

let moreObserver = null;

function render() {
  document.querySelectorAll(".nav-btn").forEach(function (btn) {
    const on = btn.getAttribute("data-view") === state.view;
    btn.classList.toggle("is-on", on);
    if (on) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current");
  });
  const savedTab = document.querySelector('.tabbar .nav-btn[data-view="saved"]');
  if (savedTab) savedTab.classList.toggle("has-items", saved.length > 0);

  renderChips();
  renderBanner();

  if (!state.hasData) return; // keep the skeleton until there is something to show

  let html;
  if (state.view === "saved") html = renderSaved();
  else if (state.view === "search") html = renderSearch();
  else if (state.topic) html = renderTopic();
  else if (state.view === "latest") html = renderLatest();
  else html = renderOverview();

  viewEl.innerHTML = html;
  viewEl.className = "view view-" + state.view;

  if (moreObserver) { moreObserver.disconnect(); moreObserver = null; }
  const sentinel = $("moreSentinel");
  if (sentinel && "IntersectionObserver" in window) {
    moreObserver = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) showMore();
    }, { rootMargin: "600px" });
    moreObserver.observe(sentinel);
  }
}

function showMore() {
  state.latestLimit += 30;
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
}

function renderBanner() {
  let text = "";
  let warn = false;
  const latest = latestFetchedAt();
  if (state.syncFailed && state.hasData) {
    text = navigator.onLine === false
      ? "Du är offline – visar senast hämtade flödet."
      : "Kunde inte uppdatera – visar senast hämtade flödet.";
  } else if (state.hasData && latest && Date.now() - latest > STALE_AFTER) {
    // The pipeline runs 4×/day; nothing new for two days means it has stalled.
    text = "Flödet har inte fått nya artiklar sedan " + updatedLabel(latest) + ". Hämtningen kan ha stannat.";
    warn = true;
  }
  bannerEl.hidden = !text;
  bannerEl.classList.toggle("banner-warn", warn);
  if (text) {
    bannerEl.innerHTML = "<span>" + esc(text) + "</span>" +
      '<button class="link-btn" data-action="refresh">Försök igen</button>';
  }
}

function setView(view, opts) {
  opts = opts || {};
  if (view === state.view && !opts.force) {
    // Tapping the active tab again: back to the top (and out of a topic filter).
    if (state.topic && (view === "overview" || view === "latest")) { state.topic = null; render(); }
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  state.scrollByView[state.view] = window.scrollY;
  state.view = view;
  state.topic = null;
  state.latestLimit = 30;
  render();
  window.scrollTo(0, opts.keepScroll ? (state.scrollByView[view] || 0) : 0);
  if (view === "search") {
    const input = $("searchInput");
    if (input) input.focus({ preventScroll: true });
  }
}

function setTopic(topic) {
  state.topic = topic || null;
  if (state.view !== "overview" && state.view !== "latest") state.view = "overview";
  state.latestLimit = 30;
  render();
  window.scrollTo(0, 0);
}

function setRange(key) {
  if (!L.RANGES[key] || prefs.range === key) return;
  prefs.range = key;
  savePrefs();
  render();
}

// --- Actions: read / save / follow ---

function persistRead() {
  let arr = Array.from(readSet);
  if (arr.length > MAX_READ_URLS) {
    arr = arr.slice(arr.length - MAX_READ_URLS);
    readSet = new Set(arr);
  }
  store.set(READ_KEY, arr);
}

function markRead(article) {
  if (!article.url || readSet.has(article.url)) return;
  readSet.add(article.url);
  persistRead();
  document.querySelectorAll("[data-id]").forEach(function (el) {
    if (el.getAttribute("data-id") === article.id) el.classList.add("is-read");
  });
}

function markAllRead() {
  const before = readSet.size;
  windowed().stories.forEach(function (s) {
    s.articles.forEach(function (a) { if (a.url) readSet.add(a.url); });
  });
  persistRead();
  render();
  toast(readSet.size > before ? "Allt i perioden markerat som läst" : "Allt var redan läst");
}

function toggleSave(id) {
  const idx = saved.findIndex(function (a) { return a.id === id; });
  if (idx !== -1) {
    saved.splice(idx, 1);
    toast("Borttagen från sparat");
  } else {
    const article = state.byId.get(id);
    if (!article) return;
    saved.push(Object.assign({}, article, { savedAt: Date.now() }));
    toast("Sparad i din läslista");
  }
  store.set(SAVED_KEY, saved);
  syncSaveButtons(id);
  if (state.view === "saved") render();
  const savedTab = document.querySelector('.tabbar .nav-btn[data-view="saved"]');
  if (savedTab) savedTab.classList.toggle("has-items", saved.length > 0);
}

function syncSaveButtons(id) {
  const on = isSaved(id);
  document.querySelectorAll("[data-save]").forEach(function (btn) {
    if (btn.getAttribute("data-save") !== id) return;
    btn.classList.toggle("is-on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? "Ta bort från sparat" : "Spara artikeln");
  });
  if (state.readerId === id) {
    $("readerSave").classList.toggle("is-on", on);
    $("readerSave").setAttribute("aria-pressed", String(on));
  }
}

function toggleFollow(topic) {
  const idx = prefs.followed.indexOf(topic);
  if (idx !== -1) {
    prefs.followed.splice(idx, 1);
    toast("Du följer inte längre " + L.topicLabel(topic));
  } else {
    prefs.followed.push(topic);
    toast("Du följer " + L.topicLabel(topic) + " – väger tyngre i översikten");
  }
  savePrefs();
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
  if (overlays.settings.classList.contains("is-open")) renderSettings();
}

// --- Overlays (reader, settings, about) with browser-history integration ---
// Each open overlay is a history entry, so the Android back button and the
// iOS edge-swipe close it instead of leaving the app.

const overlays = {
  reader: $("readerOverlay"),
  settings: $("settingsOverlay"),
  about: $("aboutOverlay"),
};
const pageRegions = [$("topbar"), $("main"), document.querySelector(".tabbar")];
let focusBeforeOverlay = null;

function cleanUrl() { return location.pathname + location.search; }

function showOverlays(histState) {
  const name = histState && histState.overlay;
  Object.keys(overlays).forEach(function (key) {
    const open = key === name;
    overlays[key].classList.toggle("is-open", open);
    overlays[key].setAttribute("aria-hidden", String(!open));
  });
  document.documentElement.classList.toggle("has-overlay", Boolean(name));
  pageRegions.forEach(function (el) { if (el) el.inert = Boolean(name); });

  if (name === "reader") renderReader(histState.id);
  else state.readerId = null;
  if (name === "settings") renderSettings();

  if (name) {
    const closeBtn = overlays[name].querySelector("[data-close]");
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  } else if (focusBeforeOverlay && document.contains(focusBeforeOverlay)) {
    focusBeforeOverlay.focus({ preventScroll: true });
    focusBeforeOverlay = null;
  }
}

function openOverlay(name, id) {
  if (!history.state || !history.state.overlay) focusBeforeOverlay = document.activeElement;
  const histState = { overlay: name, id: id || null };
  const url = name === "reader" ? cleanUrl() + "#a=" + encodeURIComponent(id) : cleanUrl();
  // Moving between articles inside the reader replaces the entry, so one
  // "back" always returns to the feed.
  if (history.state && history.state.overlay === name) history.replaceState(histState, "", url);
  else history.pushState(histState, "", url);
  showOverlays(histState);
}

function closeOverlay() {
  if (history.state && history.state.overlay) history.back();
  else showOverlays(null);
}

window.addEventListener("popstate", function (e) { showOverlays(e.state); });

Object.keys(overlays).forEach(function (key) {
  overlays[key].addEventListener("click", function (e) {
    if (e.target === overlays[key] || e.target.closest("[data-close]")) closeOverlay();
  });
});

// --- Reader ---

function relatedItemHtml(article, now) {
  return '<a class="rel' + (isRead(article) ? " is-read" : "") + '" href="#a=' + encodeURIComponent(article.id) +
         '" data-open="' + esc(article.id) + '">' +
           '<span class="rel-src">' + esc(L.sourceLabel(article.source)) + " · " +
             esc(L.relativeTime(L.articleTime(article), now)) + "</span>" +
           '<span class="rel-title">' + esc(article.title) + "</span></a>";
}

function openReader(id, context) {
  if (!state.byId.has(id)) return;
  if (context) state.readerContext = context;
  openOverlay("reader", id);
}

function renderReader(id) {
  const article = state.byId.get(id);
  if (!article) { closeOverlay(); return; }
  state.readerId = id;
  markRead(article);

  const now = Date.now();
  const story = state.storyOf.get(id);
  const others = story ? story.articles.filter(function (a) { return a.id !== id; }) : [];
  const related = state.stories.filter(function (s) {
    return s.topic === article.topic && s !== story;
  }).slice(0, 4);

  $("readerSource").textContent = L.sourceLabel(article.source);
  const saveBtn = $("readerSave");
  saveBtn.classList.toggle("is-on", isSaved(id));
  saveBtn.setAttribute("aria-pressed", String(isSaved(id)));

  let html = "";
  if (article.image_url) {
    html += '<div class="reader-media" data-media>' +
            '<img src="' + esc(article.image_url) + '" alt="" decoding="async" referrerpolicy="no-referrer"></div>';
  }
  html += '<div class="reader-content">';
  html += '<div class="reader-kicker">';
  if (article.topic !== "Övrigt") {
    html += '<button class="tag" data-topic="' + esc(article.topic) + '">' + esc(L.topicLabel(article.topic)) + "</button>";
  }
  html += "<span>" + esc(L.fullDate(L.articleTime(article))) + "</span></div>";
  html += '<h2 class="reader-title" id="readerTitle">' + esc(article.title) + "</h2>";

  if (article.teaser && !L.isRedundantTeaser(article.title, article.teaser)) {
    html += '<p class="reader-lede">' + esc(article.teaser) + "</p>";
  }
  if (article.summary) html += '<p class="reader-summary">' + esc(article.summary) + "</p>";
  if (article.why) {
    html += '<div class="reader-why"><h3>Varför det spelar roll</h3><p>' + esc(article.why) + "</p></div>";
  }
  html += '<p class="reader-note">Sammanfattad av Claude utifrån källans text.</p>';

  html += '<div class="reader-actions">';
  if (article.url) {
    html += '<a class="btn btn-primary" href="' + esc(article.url) + '" target="_blank" rel="noopener noreferrer">' +
            "Läs hela hos " + esc(L.sourceLabel(article.source)) + icon("external") + "</a>";
  }
  if (article.hn && article.hn.url) {
    html += '<a class="btn" href="' + esc(article.hn.url) + '" target="_blank" rel="noopener noreferrer">' +
            "Diskussion på Hacker News · " + article.hn.points + " poäng · " +
            plural(article.hn.comments, "kommentar", "kommentarer") + "</a>";
  }
  html += "</div>";

  if (others.length) {
    const sameSource = story.sources.length === 1;
    html += '<section class="reader-list"><h3>' +
            (sameSource ? "Fler inlägg i samma serie" : "Samma nyhet från fler källor") + "</h3>";
    others.forEach(function (a) { html += relatedItemHtml(a, now); });
    html += "</section>";
  }
  if (related.length) {
    html += '<section class="reader-list"><h3>Mer om ' + esc(L.topicLabel(article.topic)) + "</h3>";
    related.forEach(function (s) { html += relatedItemHtml(s.lead, now); });
    html += "</section>";
  }

  const ctx = state.readerContext;
  const storyIds = story ? story.articles.map(function (a) { return a.id; }) : [id];
  let pos = -1;
  for (let i = 0; i < ctx.length; i++) { if (storyIds.indexOf(ctx[i]) !== -1) { pos = i; break; } }
  const nextId = pos !== -1 && pos + 1 < ctx.length ? ctx[pos + 1] : null;
  const next = nextId ? state.byId.get(nextId) : null;
  if (next) {
    html += '<a class="reader-next" href="#a=' + encodeURIComponent(next.id) + '" data-open="' + esc(next.id) + '">' +
            '<span class="reader-next-label">Nästa' + icon("arrow") + "</span>" +
            '<span class="reader-next-title">' + esc(next.title) + "</span></a>";
  }
  html += "</div>";

  readerBody.innerHTML = html;
  readerBody.scrollTop = 0;
}

readerBody.addEventListener("click", function (e) {
  const open = e.target.closest("[data-open]");
  if (open) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    openReader(open.getAttribute("data-open"));
    return;
  }
  const topicBtn = e.target.closest("[data-topic]");
  if (topicBtn) {
    const topic = topicBtn.getAttribute("data-topic");
    closeOverlay();
    // Wait for the history pop before re-rendering the feed underneath.
    setTimeout(function () { setTopic(topic); }, 0);
  }
});

$("readerSave").addEventListener("click", function () {
  if (state.readerId) toggleSave(state.readerId);
});

$("readerShare").addEventListener("click", function () {
  const article = state.byId.get(state.readerId);
  if (!article) return;
  if (navigator.share) {
    navigator.share({ title: article.title, url: article.url }).catch(function () { /* cancelled */ });
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(article.url)
      .then(function () { toast("Länken är kopierad"); })
      .catch(function () { toast("Kunde inte kopiera länken"); });
  }
});

function stepReader(dir) {
  const ctx = state.readerContext;
  const story = state.storyOf.get(state.readerId);
  const ids = story ? story.articles.map(function (a) { return a.id; }) : [state.readerId];
  for (let i = 0; i < ctx.length; i++) {
    if (ids.indexOf(ctx[i]) !== -1) {
      const target = ctx[i + dir];
      if (target && state.byId.has(target)) openReader(target);
      return;
    }
  }
}

// --- Settings ---

function switchHtml(attrs, on, label, sub) {
  return '<button class="switch-row" role="switch" aria-checked="' + on + '" ' + attrs + ">" +
           '<span class="switch-text"><span>' + esc(label) + "</span>" +
             (sub ? '<span class="switch-sub">' + esc(sub) + "</span>" : "") + "</span>" +
           '<span class="switch" aria-hidden="true"></span></button>';
}

function renderSettings() {
  const scroll = settingsBody.scrollTop;
  const themes = [["auto", "Automatiskt"], ["light", "Ljust"], ["dark", "Mörkt"]];
  let html = '<div class="settings">';

  html += '<section><h3>Utseende</h3><div class="segmented segmented-wide" role="radiogroup" aria-label="Tema">';
  themes.forEach(function (t) {
    const on = prefs.theme === t[0];
    html += '<button role="radio" aria-checked="' + on + '" class="' + (on ? "is-on" : "") +
            '" data-theme-choice="' + t[0] + '">' + t[1] + "</button>";
  });
  html += "</div></section>";

  html += "<section><h3>Period i översikten</h3>" + rangeControlHtml().replace('class="segmented"', 'class="segmented segmented-wide"') +
          '<p class="settings-help">Styr vad ”Viktigast just nu” räknar på. Välj Vecka när du varit borta ett tag.</p></section>';

  html += "<section><h3>Innehåll</h3>" +
    switchHtml('data-pref="aiOnly"', prefs.aiOnly, "Bara AI-nyheter",
      state.hiddenOffTopic
        ? (prefs.aiOnly ? "Döljer " : "Visar ") + plural(state.hiddenOffTopic, "nyhet", "nyheter") +
          " från breda källor som inte handlar om AI"
        : "Döljer nyheter från breda källor som inte handlar om AI") +
    "</section>";

  const topics = L.topicCounts(state.stories).filter(function (t) { return t.topic !== "Övrigt"; });
  const followed = followedSet();
  prefs.followed.forEach(function (t) {
    if (!topics.some(function (x) { return x.topic === t; })) topics.push({ topic: t, count: 0 });
  });
  topics.sort(function (a, b) {
    return (followed.has(b.topic) ? 1 : 0) - (followed.has(a.topic) ? 1 : 0) || b.count - a.count;
  });
  html += '<section><h3>Ämnen du följer</h3><p class="settings-help">Följda ämnen väger tyngre i översikten och visas först.</p>' +
          '<div class="chip-cloud">';
  // One-off topics ("SQLite") are noise here — offer the recurring ones.
  topics.filter(function (t) { return t.count >= 2 || followed.has(t.topic); }).slice(0, 30).forEach(function (t) {
    const on = followed.has(t.topic);
    html += '<button class="chip' + (on ? " is-on" : "") + '" data-follow="' + esc(t.topic) + '" aria-pressed="' + on + '">' +
            (on ? icon("check") : "") + esc(L.topicLabel(t.topic)) + "</button>";
  });
  html += "</div></section>";

  const counts = new Map();
  state.pool.forEach(function (a) { counts.set(a.source, (counts.get(a.source) || 0) + 1); });
  prefs.muted.forEach(function (s) { if (!counts.has(s)) counts.set(s, 0); });
  const sources = Array.from(counts.keys()).sort(function (a, b) { return a.localeCompare(b, "sv"); });
  html += '<section><h3>Källor</h3><p class="settings-help">Stäng av källor du inte vill se i flödet.</p><div class="switch-list">';
  sources.forEach(function (source) {
    html += switchHtml('data-source="' + esc(source) + '"', prefs.muted.indexOf(source) === -1,
                       L.sourceLabel(source), plural(counts.get(source), "artikel", "artiklar") + " senaste tio dagarna");
  });
  html += "</div></section>";

  html += '<section><h3>Lässtatus</h3><div class="settings-actions">' +
          '<button class="btn" data-action="mark-all-read">Markera perioden som läst</button>' +
          '<button class="btn btn-quiet" data-action="reset-read">Nollställ lässtatus</button></div></section>';

  html += '<section><button class="btn settings-about" data-action="about">Om AI Newsfeed' + icon("arrow") + "</button></section>";
  html += "</div>";
  settingsBody.innerHTML = html;
  settingsBody.scrollTop = scroll;
}

settingsBody.addEventListener("click", function (e) {
  const themeBtn = e.target.closest("[data-theme-choice]");
  if (themeBtn) {
    prefs.theme = themeBtn.getAttribute("data-theme-choice");
    savePrefs(); applyTheme(); renderSettings();
    return;
  }
  const rangeBtn = e.target.closest("[data-range]");
  if (rangeBtn) { setRange(rangeBtn.getAttribute("data-range")); renderSettings(); return; }

  const prefBtn = e.target.closest("[data-pref]");
  if (prefBtn) {
    const key = prefBtn.getAttribute("data-pref");
    prefs[key] = !prefs[key];
    savePrefs(); rebuild(); render(); renderSettings();
    return;
  }
  const sourceBtn = e.target.closest("[data-source]");
  if (sourceBtn) {
    const source = sourceBtn.getAttribute("data-source");
    const idx = prefs.muted.indexOf(source);
    if (idx === -1) prefs.muted.push(source); else prefs.muted.splice(idx, 1);
    savePrefs(); rebuild(); render(); renderSettings();
    return;
  }
  const followBtn = e.target.closest("[data-follow]");
  if (followBtn) { toggleFollow(followBtn.getAttribute("data-follow")); return; }

  const action = e.target.closest("[data-action]");
  if (!action) return;
  const name = action.getAttribute("data-action");
  if (name === "mark-all-read") markAllRead();
  else if (name === "reset-read") {
    readSet = new Set(); persistRead(); render(); toast("Lässtatus nollställd");
  } else if (name === "about") openOverlay("about");
});

// --- Global interaction ---

document.addEventListener("click", function (e) {
  const navBtn = e.target.closest(".nav-btn");
  if (navBtn) { setView(navBtn.getAttribute("data-view"), { keepScroll: true }); return; }
});

$("brandBtn").addEventListener("click", function () {
  if (state.view !== "overview" || state.topic) { state.view = "overview"; state.topic = null; render(); }
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("settingsBtn").addEventListener("click", function () { openOverlay("settings"); });
refreshBtn.addEventListener("click", function () { sync({ manual: true }); });

chipsEl.addEventListener("click", function (e) {
  const chip = e.target.closest("[data-topic]");
  if (!chip) return;
  const topic = chip.getAttribute("data-topic");
  setTopic(topic && topic === state.topic ? null : topic);
});

bannerEl.addEventListener("click", function (e) {
  if (e.target.closest('[data-action="refresh"]')) sync({ manual: true });
});

newPillEl.addEventListener("click", function () {
  applyPending();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

viewEl.addEventListener("click", function (e) {
  const saveBtn = e.target.closest("[data-save]");
  if (saveBtn) { e.preventDefault(); toggleSave(saveBtn.getAttribute("data-save")); return; }

  const followBtn = e.target.closest("[data-follow]");
  if (followBtn) { toggleFollow(followBtn.getAttribute("data-follow")); return; }

  const rangeBtn = e.target.closest("[data-range]");
  if (rangeBtn) {
    setRange(rangeBtn.getAttribute("data-range"));
    if (!rangeBtn.closest(".segmented")) window.scrollTo(0, 0);
    return;
  }

  const topicBtn = e.target.closest("[data-topic]");
  if (topicBtn) { setTopic(topicBtn.getAttribute("data-topic")); return; }

  const action = e.target.closest("[data-action]");
  if (action) {
    const name = action.getAttribute("data-action");
    if (name === "refresh") sync({ manual: true });
    else if (name === "mark-all-read") markAllRead();
    else if (name === "more") showMore();
    return;
  }

  if (e.target.closest(".nav-btn, [data-view]")) {
    const viewBtn = e.target.closest("[data-view]");
    if (viewBtn && !viewBtn.classList.contains("nav-btn")) setView(viewBtn.getAttribute("data-view"));
    return;
  }

  const card = e.target.closest("[data-id]");
  if (!card) return;
  const link = e.target.closest("a.story-link");
  if (link && (e.metaKey || e.ctrlKey || e.shiftKey)) return; // let "open in new tab" work
  e.preventDefault();
  const context = [];
  viewEl.querySelectorAll("[data-id]").forEach(function (el) {
    const cid = el.getAttribute("data-id");
    if (context.indexOf(cid) === -1) context.push(cid);
  });
  openReader(card.getAttribute("data-id"), context);
});

let searchTimer = null;
viewEl.addEventListener("input", function (e) {
  if (e.target.id !== "searchInput") return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(function () {
    state.query = e.target.value;
    const results = $("searchResults");
    if (results) results.innerHTML = searchResultsHtml();
  }, 140);
});

viewEl.addEventListener("keydown", function (e) {
  if (e.target.id === "searchInput" && e.key === "Enter") e.target.blur();
});

document.addEventListener("keydown", function (e) {
  if (e.key === "Escape" && history.state && history.state.overlay) { closeOverlay(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "");
  if (state.readerId && !typing) {
    if (e.key === "ArrowRight" || e.key === "j") stepReader(1);
    else if (e.key === "ArrowLeft" || e.key === "k") stepReader(-1);
    return;
  }
  if (e.key === "/" && !typing && !(history.state && history.state.overlay)) {
    e.preventDefault();
    setView("search", { force: true });
  }
});

// --- Data loading ---

const FIELDS = ["title", "url", "source", "topic", "teaser", "summary", "why", "importance",
                "image_url", "published_at", "fetched_at", "rss_description"];

function queryBody(sinceMs) {
  const q = {
    from: [{ collectionId: "articles" }],
    select: { fields: FIELDS.map(function (f) { return { fieldPath: f }; }) },
    orderBy: [{ field: { fieldPath: "fetched_at" }, direction: "DESCENDING" }],
    limit: FULL_SYNC_LIMIT,
  };
  if (sinceMs) {
    q.where = { fieldFilter: {
      field: { fieldPath: "fetched_at" }, op: "GREATER_THAN",
      value: { timestampValue: new Date(sinceMs).toISOString() },
    } };
  }
  return JSON.stringify({ structuredQuery: q });
}

async function fetchArticles(sinceMs) {
  const cfg = firebaseConfig; // global from firebase-config.js
  const url = "https://firestore.googleapis.com/v1/projects/" + encodeURIComponent(cfg.projectId) +
              "/databases/(default)/documents:runQuery?key=" + encodeURIComponent(cfg.apiKey);
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, 20000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: queryBody(sinceMs),
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error("Firestore svarade " + resp.status);
    const rows = await resp.json();
    if (!Array.isArray(rows)) throw new Error("Oväntat svar från Firestore");
    return rows.filter(function (r) { return r && r.document; })
               .map(function (r) { return L.fromFirestore(r.document); })
               .filter(L.isPresentable);
  } finally {
    clearTimeout(timer);
  }
}

function setPool(pool) {
  state.pool = pool;
  state.hasData = pool.length > 0 || state.hasData;
  rebuild();
}

function applyPending() {
  if (!state.pendingPool) return;
  setPool(state.pendingPool);
  state.pendingPool = null;
  newPillEl.hidden = true;
  render();
}

async function sync(opts) {
  opts = opts || {};
  if (state.syncing) return;
  state.syncing = true;
  refreshBtn.classList.add("is-spinning");

  const now = Date.now();
  const cache = store.get(CACHE_KEY, null);
  const fullSyncAt = (cache && cache.fullSyncAt) || 0;
  let newest = 0;
  state.pool.forEach(function (a) { if (a.fetched_at > newest) newest = a.fetched_at; });
  // Incremental by default: only ask for what arrived since the newest
  // article we hold. A full refetch runs once a day (and on manual refresh)
  // so deletions and late edits upstream are picked up too.
  const full = opts.manual || !newest || now - fullSyncAt > FULL_SYNC_EVERY || now - newest > POOL_MAX_AGE;

  try {
    const incoming = await fetchArticles(full ? 0 : newest - SYNC_OVERLAP);
    const known = new Set(state.pool.map(function (a) { return a.id; }));
    const added = incoming.filter(function (a) { return !known.has(a.id); }).length;

    let pool;
    if (full && incoming.length > 0) pool = incoming;
    else pool = L.mergeArticles(state.pool, incoming, now, POOL_MAX_AGE, POOL_MAX_COUNT);

    store.set(CACHE_KEY, { savedAt: now, fullSyncAt: full ? now : fullSyncAt, articles: pool });
    state.lastSyncAt = now;
    state.syncFailed = false;

    const firstLoad = !state.hasData;
    const overlayOpen = Boolean(history.state && history.state.overlay);
    if (!firstLoad && !opts.manual && added > 0 && (window.scrollY > 500 || overlayOpen)) {
      // Don't yank the list from under a reader — offer the new items instead.
      state.pendingPool = pool;
      newPillEl.innerHTML = icon("up") + plural(added, "ny artikel", "nya artiklar");
      newPillEl.hidden = false;
    } else {
      state.hasData = true;
      state.pendingPool = null;
      newPillEl.hidden = true;
      setPool(pool);
      render();
    }
    if (opts.manual) toast(added > 0 ? plural(added, "ny artikel", "nya artiklar") : "Flödet är uppdaterat");
    if (firstLoad) openDeepLink();
    touchVisit();
  } catch (err) {
    console.error("Failed to load articles:", err);
    state.syncFailed = true;
    if (state.hasData) {
      renderBanner();
      if (opts.manual) toast("Kunde inte uppdatera");
    } else {
      viewEl.innerHTML = emptyHtml("Kunde inte ladda nyheterna",
        navigator.onLine === false ? "Du verkar vara offline. Försök igen när du har nät."
                                   : "Något gick fel när flödet skulle hämtas.",
        '<button class="btn btn-primary" data-action="refresh">Försök igen</button>');
    }
  } finally {
    state.syncing = false;
    refreshBtn.classList.remove("is-spinning");
  }
}

// A shared link like …/#a=<id> opens that article directly.
let deepLinkId = (function () {
  const m = /^#a=(.+)$/.exec(location.hash);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch (e) { return null; }
})();
// Start from a clean history entry: a reload must not resurrect a stale overlay.
history.replaceState(null, "", cleanUrl());

function openDeepLink() {
  if (!deepLinkId) return;
  const id = deepLinkId;
  if (state.byId.has(id)) { deepLinkId = null; openReader(id, []); }
}

function boot() {
  // Home-screen shortcuts open a specific view: …/?view=latest
  const startView = new URLSearchParams(location.search).get("view");
  if (["latest", "saved", "search"].indexOf(startView) !== -1) state.view = startView;

  const cache = store.get(CACHE_KEY, null);
  if (cache && Array.isArray(cache.articles) && cache.articles.length) {
    // Instant render from cache while the network round-trip is in flight.
    const now = Date.now();
    const pool = L.mergeArticles([], cache.articles.map(L.normalizeArticle).filter(L.isPresentable),
                                 now, POOL_MAX_AGE, POOL_MAX_COUNT);
    if (pool.length) {
      state.hasData = true;
      setPool(pool);
      openDeepLink();
    }
  } else if (saved.length) {
    rebuild();
  }
  render();
  sync();
}

document.addEventListener("visibilitychange", function () {
  if (document.visibilityState === "hidden") { touchVisit(); return; }
  const before = visit.since;
  rollVisit();
  if (Date.now() - state.lastSyncAt > AUTO_REFRESH_AFTER) sync();
  else if (visit.since !== before) render();
});

window.addEventListener("pagehide", touchVisit);
window.addEventListener("online", function () { if (state.syncFailed) sync(); });

boot();

// --- PWA: register service worker ---

if ("serviceWorker" in navigator) {
  window.addEventListener("load", function () {
    navigator.serviceWorker.register("sw.js").catch(function (err) {
      console.warn("Service worker registration failed:", err);
    });
  });
}
