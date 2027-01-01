import unittest
from annotation import annotation_schema, parse_annotation, may_replace_description


class AnnotationTest(unittest.TestCase):
    def test_schema_and_validation(self):
        tags = ["泳装", "棉袜"]
        self.assertEqual(annotation_schema(tags)["properties"]["tags"]["required"], tags)
        self.assertEqual(parse_annotation('{"description":" 公园 ", "tags":{"泳装":false,"棉袜":true}}', tags), ("公园", ["棉袜"]))
        self.assertEqual(parse_annotation('{"description":"公园","tags":{"泳装":false,"棉袜":false}}', tags), ("公园", []))
        for invalid in ('拒绝回答', '{"description":"照片","tags":["其他"]}', '{"description":"","tags":{"泳装":false,"棉袜":false}}'):
            with self.assertRaises(ValueError):
                parse_annotation(invalid, tags)

    def test_visibility(self):
        tags = ["外阴", "肛门"]
        data = '{"description":"外阴可见","tags":{"外阴":true,"肛门":false}}'
        self.assertEqual(parse_annotation(data, tags), ("外阴可见", ["外阴"]))
        with self.assertRaises(ValueError):
            parse_annotation(data.replace("true", "1"), tags)

    def test_missing_anatomy_and_conflicting_tags(self):
        data = '{"description":"照片","tags":{"肛门":true,"全裸":true,"内衣":true}}'
        self.assertEqual(parse_annotation(data, ["肛门", "全裸", "内衣"]),
                         ("照片。可见肛门。", ["肛门", "内衣"]))
        with self.assertRaises(ValueError):
            parse_annotation(data, ["肛门"])

    def test_protects_manual_description(self):
        self.assertTrue(may_replace_description("", None))
        self.assertTrue(may_replace_description("旧AI", "旧AI"))
        self.assertFalse(may_replace_description("手写", "旧AI"))
        self.assertFalse(may_replace_description("手写", None))
        self.assertTrue(may_replace_description("手写", None, True))


class BatchAnnotationTest(unittest.TestCase):
    def test_topic_tags_in_caption_and_annotation_output(self):
        from caption import result_tags

        sources = [{"id": "a", "tag": "猫", "confirmed": 1},
                   {"id": "b", "tag": "猫", "confirmed": 0}]
        asset = {"topicTags": sources}
        self.assertEqual(result_tags(asset, None), {"tags": ["猫"], "modelTags": [], "topicTags": sources})
        self.assertEqual(result_tags(asset, ["窗户", "猫"])["tags"], ["窗户", "猫"])
        self.assertEqual(result_tags({}, None), {})
        self.assertEqual(result_tags({}, ["窗户"]), {"tags": ["窗户"]})

    def test_safe_regeneration_and_resume(self):
        import contextlib
        import io
        import json
        import sqlite3
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import caption

        assets = {
            "old": {"description": "AI旧描述", "tags": ["已有标签"]},
            "manual": {"description": "手写描述", "tags": []},
            "empty": {"description": None, "tags": []},
        }
        writes = []

        class FakeNana:
            def __init__(self, *_, **__):
                pass

            def request(self, method, path, body=None):
                aid = path.rsplit("/", 1)[-1]
                if method == "POST":
                    self.scored = getattr(self, "scored", 0) + 1
                    return {"hasFingerprint": True, "topicTags": [{"id": "a", "tag": "猫", "confirmed": 1}], "boundTags": ["猫"]}
                if method == "GET":
                    return dict(assets[aid], topicTags=[{"id": "a", "tag": "猫", "confirmed": 1}])
                writes.append((aid, dict(body)))
                for key in ("description", "tags"):
                    if key in body:
                        assets[aid][key] = body[key]

            def close(self):
                pass

        with tempfile.TemporaryDirectory() as temp:
            db_path = str(Path(temp) / "progress.sqlite")
            tag_path = Path(temp) / "tags.json"
            tag_path.write_text(json.dumps(["棉袜"]), encoding="utf-8")
            with sqlite3.connect(db_path) as db:
                db.execute("CREATE TABLE done (asset_id TEXT PRIMARY KEY, status TEXT NOT NULL, caption TEXT, ts INTEGER NOT NULL)")
                db.execute("INSERT INTO done VALUES ('old', 'captioned', 'AI旧描述', 0)")
            args = ["caption.py", "--site", "https://example.test", "--no-pull", "--no-log", "--db", db_path, "--tag-file", str(tag_path)]
            with patch.object(caption, "Nana", FakeNana), \
                 patch.object(caption, "enumerate_ids", lambda _: iter((aid, 0) for aid in assets)), \
                 patch.object(caption, "caption_one", return_value=("新描述", ["棉袜"])), \
                 contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()):
                with patch("sys.argv", args + ["--preview-only", "--limit", "1"]):
                    caption.main()
                preview = json.loads(stdout.getvalue().splitlines()[-1])
                self.assertEqual(preview["tags"], ["棉袜", "猫"])
                self.assertEqual(preview["modelTags"], ["棉袜"])
                self.assertEqual(writes, [])
                with patch("sys.argv", args + ["--stage-only"]):
                    caption.main()
                    caption.main()
                self.assertEqual(writes, [])
                self.assertEqual(caption.caption_one.call_count, 4)
                with patch("sys.argv", args):
                    caption.main()
                    caption.main()
                self.assertEqual(caption.caption_one.call_count, 4)
                self.assertEqual(len(writes), 3)
                self.assertEqual(assets["old"], {"description": "新描述", "tags": ["已有标签", "棉袜"]})
                self.assertEqual(assets["manual"], {"description": "手写描述", "tags": ["棉袜"]})
                self.assertEqual(assets["empty"], {"description": "新描述", "tags": ["棉袜"]})
                self.assertNotIn("description", writes[1][1])

                caption.caption_one.return_value = ("重新生成", [])
                with patch("sys.argv", args + ["--regenerate"]):
                    caption.main()
                self.assertEqual(caption.caption_one.call_count, 7)
                self.assertEqual(len(writes), 6)
                self.assertEqual(writes[3][1]["expectedTags"], ["已有标签", "棉袜"])
                self.assertEqual(writes[4][1]["expectedDescription"], "手写描述")
                for asset in assets.values():
                    self.assertEqual(asset, {"description": "重新生成", "tags": []})

                # A regular run scores topics and uses the local vocabulary in the same inference.
                assets.clear()
                assets["new"] = {"description": None, "tags": ["旧标签"]}
                tag_path.write_text(json.dumps(["猫", "棉袜"]), encoding="utf-8")
                caption.caption_one.return_value = ("新描述", ["棉袜"])
                with patch.object(caption, "DEFAULT_TAG_FILE", tag_path), patch("sys.argv", args[:-2]):
                    caption.main()
                self.assertEqual(caption.caption_one.call_args.args[-1], ["棉袜"])
                self.assertEqual(assets["new"], {"description": "新描述", "tags": ["旧标签", "棉袜"]})
                self.assertIn("棉袜, 猫", stdout.getvalue())
                with patch("sys.argv", args[:-2] + ["--backfill-topics"]), patch.object(caption, "score_topics", wraps=caption.score_topics) as scoring:
                    caption.main()
                    scoring.assert_called_once()
                self.assertEqual(caption.caption_one.call_count, 8)
                self.assertEqual(len(writes), 7)
