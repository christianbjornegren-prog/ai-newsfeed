# AI Newsfeed

Ett personligt, automatiserat AI-nyhetsflöde. Hämtar nyheter från 20 ledande
AI-källor fyra gånger om dagen, låter Claude (Haiku) sammanfatta och värdera
varje artikel, och visar resultatet rankat och grupperat i en mobilfirst PWA.

**Filosofi:** Robust kodbas framför quick fixes. Långsiktig arkitektur framför
kortsiktiga lösningar. Produkten ska fungera på riktigt — inte imponera på pappret.

## Vad appen gör för läsaren

- **Översikt** – ”Viktigast just nu”: de fem tyngsta nyheterna i vald period
  (24 h / 3 dygn / vecka), därefter ämnesblock. Rankningen väger samman hur
  många oberoende källor som rapporterar, källans tyngd, Claudes viktighetsbetyg
  och hur färsk nyheten är.
- **Samma nyhet, en post** – artiklar från olika källor om samma händelse slås
  ihop (”4 källor”) i stället för att fylla flödet med dubbletter.
- **Senaste** – allt i tidsordning med dagrubriker och en markering för vad som
  är nytt sedan ditt förra besök.
- **Sparat** – läslista som ligger kvar även när artikeln lämnat flödet.
- **Sök** – i rubriker, sammanfattningar, källor och ämnen (senaste tio dagarna).
- **Läsvy** – sammanfattning, ”Varför det spelar roll”, övriga källor om samma
  nyhet, relaterat i ämnet och ”Nästa” för att läsa sig igenom listan.
- **Personligt** – följ ämnen (väger tyngre), stäng av källor, ljust/mörkt
  tema. Allt lagras lokalt på enheten; ingen inloggning, ingen spårning.

## Arkitektur

```
RSS-källor (20 st)
      │  GitHub Actions: 03:00, 09:00, 13:00, 18:00 (UTC-schema i fetch-news.yml)
      ▼
scripts/fetch_news.py      – parallell hämtning, timeout per feed,
      │                      URL-normalisering (spårningsparametrar bort), dedup
      ▼
Google Firestore (articles)
      │
scripts/summarize_news.py  – Claude Haiku per artikel: teaser, summary,
      │                      why (varför det spelar roll), importance (1–5), topic
      ▼
docs/ (GitHub Pages)       – statisk PWA: läser Firestore via REST, grupperar
                             till nyheter, rankar, renderar
```

### Kataloger

| Fil/katalog | Roll |
|---|---|
| `scripts/feeds.py` | **Single source of truth** för alla RSS-källor. Importeras av både `fetch_news.py` och `verify_sources.py` så listorna aldrig glider isär. |
| `scripts/fetch_news.py` | Hämtar alla feeds parallellt (8 workers, 20 s timeout per feed), normaliserar URL:er, dedupar mot Firestore, hämtar OG-bilder. |
| `scripts/summarize_news.py` | Sammanfattar osammanfattade artiklar med Claude Haiku (max 30/körning). Hacker News-poster saknar brödtext i RSS, så där hämtas själva artikeln i stället för att modellen gissar utifrån rubriken. |
| `scripts/verify_sources.py` | Diagnostik: testar produktionskällorna och rapporterar kvalitet. Körs manuellt via workflow `verify-sources.yml`. |
| `scripts/retopic_articles.py` | Engångsscript: omklassificerar topic för befintliga artiklar. |
| `docs/` | Hela frontenden. Ingen byggpipeline — vanilla HTML/CSS/JS som deployas direkt via GitHub Pages. |
| `docs/logic.js` | All flödeslogik utan DOM: normalisering, gruppering till nyheter, rankning, relevansfilter, datumformat. Enhetstestad. |
| `docs/app.js` | UI-lagret: vyer, läsvy, inställningar, synk mot Firestore, lokal lagring. |
| `docs/sw.js` | Service worker: network-first med 3 s timeout och cache-fallback för app-skalet, cache-first för typsnitt. |
| `tests/` | Enhetstester (Node + Python) och webbläsartester (Playwright). |

### Frontendens dataflöde

1. **Direktrendering:** flödet cachas i `localStorage` och renderas omedelbart
   vid start, medan färsk data hämtas i bakgrunden.
2. **Firestore via REST:** ett `runQuery`-anrop med fältmask — ingen SDK att
   ladda ner, och app-skalet fungerar offline eftersom inget importeras från
   annan domän. Synken är **inkrementell**: bara artiklar nyare än den senaste
   vi redan har hämtas (med 6 h överlapp för sent inkomna sammanfattningar). En
   full omhämtning (300 senaste) görs en gång per dygn och vid manuell uppdatering.
   Appen uppdaterar sig själv när den öppnas igen efter mer än tio minuter.
3. **Nyheter, inte artiklar:** rubriker jämförs med IDF-viktad cosinuslikhet;
   artiklar om samma händelse inom 72 h blir en post med flera källor.
4. **Relevans:** breda källor (EU-Startups, TechCrunch Europe, Microsoft)
   filtreras på AI-relevans — via Claudes `importance` när det finns, annars
   nyckelord. Går att stänga av under Inställningar.
5. **Rankning:** källtäckning + källvikt + `importance` + HN-poäng + följda
   ämnen, med tidsavklingning anpassad efter vald period (se `scoreStory`).
6. **Personligt lager (helt lokalt):** lässtatus, sparat, följda ämnen, avstängda
   källor, tema och ”nytt sedan sist” (ett besök avslutas efter 30 min frånvaro).

### Datamodell (`articles`)

| Fält | Sätts av | Kommentar |
|---|---|---|
| `title`, `url`, `source`, `published_at`, `fetched_at`, `rss_description`, `image_url` | `fetch_news.py` | |
| `teaser`, `summary`, `topic` | `summarize_news.py` | |
| `why`, `importance` | `summarize_news.py` | Nya fält. Äldre artiklar saknar dem; frontenden klarar båda. |

## Källor

Tre spår, definierade i `scripts/feeds.py`:

- **Officiella bolagsbloggar** – OpenAI, Anthropic, Google (AI/Research/DeepMind),
  Microsoft, Hugging Face
- **Oberoende journalistik** – MIT Technology Review, The Decoder, TechCrunch
  (AI + Europe), Ars Technica, IEEE Spectrum, MarkTechPost, The Verge,
  VentureBeat, EU-Startups
- **Användarpulsen** – Simon Willison, Hacker News AI (endast ≥150 poäng)

Ny källa? Lägg till i `feeds.py` och kör workflowen **Verify RSS Sources**
för att bekräfta att feeden svarar och har vettiga descriptions.

## GitHub Actions

| Workflow | Trigger | Gör |
|---|---|---|
| `fetch-news.yml` | Schema 4×/dag + manuell | Hämta + sammanfatta. Concurrency-skyddad, 20 min timeout. |
| `verify-sources.yml` | Manuell | Testrapport för alla produktionskällor. |
| `retopic.yml` | Manuell | Omklassificera topics. |
| `fix-summaries.yml` | Manuell | Reparera trasiga sammanfattningar. |
| `tests.yml` | Push + PR | Enhetstester och webbläsartester. |

**Secrets som krävs:** `FIREBASE_SERVICE_ACCOUNT` (service account-JSON),
`CLAUDE_API_KEY`.

## Lokal utveckling

```bash
# Frontend — servera docs/ och öppna localhost:8123
cd docs && python3 -m http.server 8123

# Backend-scripten kräver secrets:
FIREBASE_SERVICE_ACCOUNT='{"...": "..."}' python scripts/fetch_news.py
```

Frontenden är avsiktligt byggstegs-fri: en HTML-fil, en CSS-fil, två JS-moduler.
Firestore-läsning sker direkt från klienten (publik läsbehörighet på
`articles` via security rules; skrivning kräver service account).

## Tester

```bash
node --test tests/*.test.mjs                          # flödeslogik (Node ≥ 22)
python -m unittest discover -s tests -p "test_*.py"   # summarizer (kräver requirements.txt)

npm i --no-save playwright && npx playwright install chromium
node tests/e2e.cjs                                    # hela appen i headless Chromium
```

Webbläsartesterna kör den riktiga appen mot en ögonblicksbild av riktiga
artiklar (`tests/fixtures/articles.json`) med låst klocka, och täcker bland
annat rankning, läsvy och bakåtknapp, sparat, sök, inställningar, offline,
inkrementell synk, service worker och att artikeltext aldrig tolkas som HTML.
Allt körs automatiskt i GitHub Actions (`tests.yml`) vid push och pull request.

## PWA

Appen är installerbar (manifest + ikoner + service worker). Lägg till på
hemskärmen från webbläsaren så beter den sig som en native app, inklusive
offline-läge: senaste flödet visas från cache och uppdateras när nätet
kommer tillbaka. Genvägar på hemskärmsikonen (Android) öppnar Senaste, Sparat
eller Sök direkt.
