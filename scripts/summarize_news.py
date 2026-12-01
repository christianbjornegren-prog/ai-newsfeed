#!/usr/bin/env python3
"""
Summarize articles stored in Firestore using Claude API.
"""

import json
import logging
import os
import sys

import anthropic
import requests
from bs4 import BeautifulSoup

import firebase_admin
from firebase_admin import credentials, firestore

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%SZ",
)
logger = logging.getLogger(__name__)

MAX_ARTICLES = 30
SYSTEM_PROMPT = (
    "You are the editor of an AI-industry news feed read by technology leaders "
    "(CTOs, architects, strategists). They skim: every field must earn its place.\n"
    "Given an article title and its description or text, respond with ONLY a valid "
    "JSON object — no markdown, no explanation, no extra text:\n"
    "{\n"
    '  "teaser": "<one sentence, max 22 words: the single most important concrete '
    "detail the title does NOT already state — a number, a name, a date, a "
    'consequence. Never restate or paraphrase the title.>",\n'
    '  "summary": "<2-3 sentences. Lead with what happened and who is involved, '
    "using the specifics in the input (names, figures, dates). Then the concrete "
    "consequence. No generic closing lines such as 'This highlights...' or "
    "'This underscores...'. Only state what the input supports.>\",\n"
    '  "why": "<one sentence, max 30 words: why this matters to someone responsible '
    "for technology strategy — the practical implication for adoption, cost, risk, "
    "regulation or competition. Specific to this story, not a platitude. Empty "
    'string if there is no real implication.>",\n'
    '  "importance": <integer 1-5. 5 = industry-shaping: major model release, '
    "landmark regulation or ruling, very large deal. 4 = significant news from a "
    "major player. 3 = solid, relevant AI news. 2 = minor, niche or routine: small "
    "funding round, version bump, tutorial, opinion piece. 1 = not really about AI.>,\n"
    '  "topic": "<Choose the MOST SPECIFIC topic that applies. '
    "Use company names when the article is primarily about that company: "
    "OpenAI, Anthropic, Google AI, Meta AI, Microsoft AI, Mistral, "
    "Apple AI, xAI, Nvidia, Hugging Face. "
    "Use these topic names for broader themes ONLY when no specific "
    "company is the focus: "
    "AI Safety, AI Policy, AI Health, AI Education, AI Coding, "
    "AI Agents, AI Models, AI Investment, AI Hardware. "
    "NEVER use just 'AI' as a topic — always be more specific. "
    "If truly no other topic fits, use the most prominent noun in "
    'the title.>"\n'
    "}\n"
    "Write teaser, summary and why in the same language as the input.\n"
    "If only a title is available, base all fields on the title and do not invent "
    "details, people or motives it does not state — a short summary is fine, and "
    "why may be an empty string.\n"
    "Never say 'I cannot summarize' or ask for more information.\n"
    "Never use markdown formatting in your response."
)

# hnrss.org descriptions are link boilerplate ("Article URL: … Comments URL: …
# Points: 342"), not article text. Summarizing them means summarizing the title
# alone, which is how invented details crept into Hacker News summaries.
PLACEHOLDER_DESCRIPTION_MARKERS = ("Article URL:", "Comments URL:")


def is_placeholder_description(text: str) -> bool:
    """True when an RSS description carries no article content to summarize."""
    stripped = (text or "").strip()
    if not stripped:
        return True
    return all(marker in stripped for marker in PLACEHOLDER_DESCRIPTION_MARKERS)


def strip_markdown(text: str) -> str:
    return text.replace("**", "").replace("*", "").replace("#", "")


def init_firestore():
    service_account_json = os.environ.get("FIREBASE_SERVICE_ACCOUNT")
    if not service_account_json:
        logger.error("FIREBASE_SERVICE_ACCOUNT is not set.")
        sys.exit(1)
    try:
        service_account_info = json.loads(service_account_json)
    except json.JSONDecodeError as exc:
        logger.error("Failed to parse FIREBASE_SERVICE_ACCOUNT: %s", exc)
        sys.exit(1)
    cred = credentials.Certificate(service_account_info)
    if not firebase_admin._apps:
        firebase_admin.initialize_app(cred)
    return firestore.client()


def fetch_article_text(url: str):
    try:
        resp = requests.get(url, timeout=15, headers={
            "User-Agent": "Mozilla/5.0 (compatible; AI-Newsfeed-Bot/1.0)"
        })
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        for tag in soup(["script", "style", "nav", "header", "footer"]):
            tag.decompose()
        text = soup.get_text(separator=" ", strip=True)
        return text[:5000] if text else None
    except Exception as exc:
        logger.warning("Could not fetch article text from %s: %s", url, exc)
        return None


def parse_importance(value) -> int | None:
    """Coerce the model's importance score to an int in 1-5, else None."""
    try:
        score = int(round(float(value)))
    except (TypeError, ValueError):
        return None
    return score if 1 <= score <= 5 else None


def parse_summary_response(raw: str) -> dict:
    """Turn the model's reply into the fields stored on the article.

    Tolerant by design: code fences and stray prose around the JSON object are
    ignored, and optional fields (why, importance) may be missing. On a reply
    that cannot be parsed, teaser and summary come back empty so the article
    stays in the queue and is retried on the next run.
    """
    clean = (raw or "").strip()
    first, last = clean.find("{"), clean.rfind("}")
    if first != -1 and last > first:
        clean = clean[first:last + 1]

    try:
        data = json.loads(clean)
        if not isinstance(data, dict):
            raise ValueError("response is not a JSON object")
    except (json.JSONDecodeError, ValueError) as exc:
        logger.error("  -> JSON parse failed: %s", exc)
        logger.error("  -> Raw was: %s", raw)
        return {"teaser": "", "summary": "", "topic": "AI"}

    def text(key: str) -> str:
        value = data.get(key)
        return strip_markdown(value).strip() if isinstance(value, str) else ""

    result = {
        "teaser": text("teaser"),
        "summary": text("summary"),
        "topic": text("topic") or "AI",
        "why": text("why"),
    }
    importance = parse_importance(data.get("importance"))
    if importance is not None:
        result["importance"] = importance
    return result


def summarize_with_claude(client, title: str, description: str) -> dict:
    if description:
        user_content = f"Title: {title}\nDescription: {description}"
    else:
        user_content = (
            f"Title: {title}\n"
            "Description: (not available)\n\n"
            "Based on the title only, write the fields. "
            "Do not say you cannot summarize, and do not invent details."
        )

    message = client.messages.create(
        model="claude-haiku-4-5-20251001",
        max_tokens=600,
        system=SYSTEM_PROMPT,
        messages=[{"role": "user", "content": user_content}],
    )
    raw = "".join(
        block.text for block in message.content if getattr(block, "type", "") == "text"
    )
    logger.info("  -> Raw Claude response: %s", raw)

    result = parse_summary_response(raw)
    logger.info("  -> Parsed teaser: %s", result["teaser"])
    logger.info("  -> Parsed summary: %s", result["summary"])
    logger.info("  -> Parsed topic: %s", result["topic"])
    logger.info("  -> Parsed importance: %s", result.get("importance"))
    return result


def choose_description(article: dict) -> tuple[str, str]:
    """Pick the best text to summarize: RSS description, else the page itself.

    Returns (description, origin) where origin is for logging.
    """
    rss_description = article.get("rss_description", "") or ""
    if not is_placeholder_description(rss_description):
        return rss_description, "RSS description"
    scraped = fetch_article_text(article.get("url", ""))
    if scraped:
        return scraped, "scraped text"
    return "", "title only"


def build_update(result: dict) -> dict:
    """Firestore fields to write for a summarized article."""
    update = {
        "teaser": result["teaser"],
        "summary": result["summary"],
        "topic": result.get("topic", "AI"),
        "why": result.get("why", ""),
    }
    if "importance" in result:
        update["importance"] = result["importance"]
    return update


def main():
    api_key = os.environ.get("CLAUDE_API_KEY")
    if not api_key:
        logger.error("CLAUDE_API_KEY is not set.")
        sys.exit(1)

    db = init_firestore()
    client = anthropic.Anthropic(api_key=api_key)

    logger.info("Querying Firestore for articles without summary...")

    docs_null = list(
        db.collection("articles")
        .where("summary", "==", None)
        .order_by("fetched_at", direction=firestore.Query.DESCENDING)
        .limit(MAX_ARTICLES)
        .stream()
    )

    docs_empty = list(
        db.collection("articles")
        .where("summary", "==", "")
        .order_by("fetched_at", direction=firestore.Query.DESCENDING)
        .limit(MAX_ARTICLES)
        .stream()
    )

    seen = set()
    articles = []
    for doc in docs_null + docs_empty:
        if doc.id not in seen:
            seen.add(doc.id)
            articles.append((doc.id, doc.to_dict()))
    articles = articles[:MAX_ARTICLES]

    logger.info("Found %d articles to summarize.", len(articles))

    summarized = 0
    errors = 0

    for doc_id, article in articles:
        title = article.get("title", "")
        logger.info("Processing: %s", title)

        try:
            description, origin = choose_description(article)
            logger.info("  -> Using %s", origin)

            result = summarize_with_claude(client, title, description)
            db.collection("articles").document(doc_id).update(build_update(result))
            logger.info("  -> Firestore updated: %s", doc_id)
            summarized += 1
        except Exception as exc:
            logger.error("  -> Error: %s", exc)
            errors += 1

    logger.info("--- Summary ---")
    logger.info("  Summarized: %d", summarized)
    logger.info("  Errors: %d", errors)
    logger.info("---------------")


if __name__ == "__main__":
    main()
