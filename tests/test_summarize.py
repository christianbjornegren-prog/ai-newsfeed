"""Unit tests for the summarizer's pure logic. No network, no Firestore.

Run: python -m unittest discover -s tests -p "test_*.py"
"""

import json
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import summarize_news as sn  # noqa: E402


def fake_client(reply: str):
    """A stand-in for anthropic.Anthropic() that returns one text block."""
    block = types.SimpleNamespace(type="text", text=reply)
    client = mock.Mock()
    client.messages.create.return_value = types.SimpleNamespace(content=[block])
    return client


GOOD = {
    "teaser": "Quick Docs, Sheets and Slides ship in December.",
    "summary": "AWS announced three office apps. They target Microsoft 365.",
    "why": "A third credible office suite changes licence negotiations.",
    "importance": 4,
    "topic": "Amazon",
}


class ParseSummaryResponse(unittest.TestCase):
    def test_plain_json(self):
        result = sn.parse_summary_response(json.dumps(GOOD))
        self.assertEqual(result, GOOD)

    def test_code_fence_and_surrounding_prose(self):
        raw = "Here you go:\n```json\n" + json.dumps(GOOD) + "\n```\nHope that helps."
        self.assertEqual(sn.parse_summary_response(raw), GOOD)

    def test_markdown_is_stripped(self):
        raw = json.dumps(dict(GOOD, summary="**Bold** claim", teaser="# Heading"))
        result = sn.parse_summary_response(raw)
        self.assertEqual(result["summary"], "Bold claim")
        self.assertEqual(result["teaser"], "Heading")

    def test_old_three_field_reply_still_works(self):
        raw = json.dumps({"teaser": "t", "summary": "s", "topic": "OpenAI"})
        result = sn.parse_summary_response(raw)
        self.assertEqual(result, {"teaser": "t", "summary": "s", "topic": "OpenAI", "why": ""})
        self.assertNotIn("importance", result)

    def test_importance_is_validated(self):
        for value, expected in [(5, 5), ("3", 3), (2.0, 2), (0, None), (9, None), ("high", None), (None, None)]:
            with self.subTest(value=value):
                self.assertEqual(sn.parse_importance(value), expected)
        result = sn.parse_summary_response(json.dumps(dict(GOOD, importance="urgent")))
        self.assertNotIn("importance", result)

    def test_wrong_types_do_not_crash(self):
        raw = json.dumps({"teaser": None, "summary": ["a"], "topic": 7, "why": {"x": 1}})
        result = sn.parse_summary_response(raw)
        self.assertEqual(result, {"teaser": "", "summary": "", "topic": "AI", "why": ""})

    def test_unparseable_reply_leaves_article_in_the_retry_queue(self):
        for raw in ["I cannot summarize this.", "", "[1, 2]", '{"teaser": "cut off', None]:
            with self.subTest(raw=raw):
                result = sn.parse_summary_response(raw)
                # Empty summary keeps the doc matching the `summary == ""` query.
                self.assertEqual(result, {"teaser": "", "summary": "", "topic": "AI"})


class Descriptions(unittest.TestCase):
    HN = ("Article URL: https://example.com/post Comments URL: "
          "https://news.ycombinator.com/item?id=1 Points: 342 # Comments: 130")

    def test_hacker_news_boilerplate_is_not_content(self):
        self.assertTrue(sn.is_placeholder_description(self.HN))
        self.assertTrue(sn.is_placeholder_description(""))
        self.assertTrue(sn.is_placeholder_description(None))
        self.assertFalse(sn.is_placeholder_description("Amazon has introduced a new suite of office apps."))
        # A real description that merely mentions one marker is still content.
        self.assertFalse(sn.is_placeholder_description("Article URL: see below. The company said..."))

    def test_real_description_is_used_without_scraping(self):
        with mock.patch.object(sn, "fetch_article_text") as fetch:
            text, origin = sn.choose_description({"rss_description": "Real text here.", "url": "https://e.com"})
        self.assertEqual((text, origin), ("Real text here.", "RSS description"))
        fetch.assert_not_called()

    def test_hacker_news_item_is_scraped(self):
        with mock.patch.object(sn, "fetch_article_text", return_value="Full article body") as fetch:
            text, origin = sn.choose_description({"rss_description": self.HN, "url": "https://e.com/a"})
        self.assertEqual((text, origin), ("Full article body", "scraped text"))
        fetch.assert_called_once_with("https://e.com/a")

    def test_falls_back_to_title_only(self):
        with mock.patch.object(sn, "fetch_article_text", return_value=None):
            self.assertEqual(sn.choose_description({"rss_description": "", "url": "https://e.com"}),
                             ("", "title only"))


class SummarizeWithClaude(unittest.TestCase):
    def test_request_shape_and_result(self):
        client = fake_client(json.dumps(GOOD))
        result = sn.summarize_with_claude(client, "Amazon launches AI office apps", "AWS announced…")
        self.assertEqual(result, GOOD)

        kwargs = client.messages.create.call_args.kwargs
        self.assertEqual(kwargs["system"], sn.SYSTEM_PROMPT)
        self.assertGreaterEqual(kwargs["max_tokens"], 500)
        self.assertEqual(kwargs["messages"][0]["role"], "user")
        self.assertIn("Title: Amazon launches AI office apps", kwargs["messages"][0]["content"])
        self.assertIn("Description: AWS announced…", kwargs["messages"][0]["content"])

    def test_title_only_prompt_forbids_invention(self):
        client = fake_client(json.dumps(GOOD))
        sn.summarize_with_claude(client, "AI is now smarter than me", "")
        content = client.messages.create.call_args.kwargs["messages"][0]["content"]
        self.assertIn("(not available)", content)
        self.assertIn("do not invent details", content)

    def test_non_text_blocks_are_ignored(self):
        client = mock.Mock()
        client.messages.create.return_value = types.SimpleNamespace(content=[
            types.SimpleNamespace(type="thinking", thinking="…"),
            types.SimpleNamespace(type="text", text=json.dumps(GOOD)),
        ])
        self.assertEqual(sn.summarize_with_claude(client, "T", "D"), GOOD)


class BuildUpdate(unittest.TestCase):
    def test_full_result(self):
        self.assertEqual(sn.build_update(GOOD), GOOD)

    def test_importance_is_omitted_when_missing(self):
        update = sn.build_update({"teaser": "t", "summary": "s", "topic": "AI"})
        self.assertEqual(update, {"teaser": "t", "summary": "s", "topic": "AI", "why": ""})

    def test_prompt_documents_every_field_the_frontend_reads(self):
        for field in ('"teaser"', '"summary"', '"why"', '"importance"', '"topic"'):
            self.assertIn(field, sn.SYSTEM_PROMPT)


if __name__ == "__main__":
    unittest.main()
