import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import broant_ctl
import pack_context


class TestPackContext(unittest.TestCase):
    def test_pack_file_boundaries_exclusions_and_dynamic_fence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            out_dir = Path(tmp) / "out"
            root.mkdir()

            # 5 text files ~2200 bytes each (1 includes triple backticks)
            for i in range(5):
                fence_sample = "```python\nprint(1)\n```\n" if i == 0 else ""
                body = f"# file {i}\n" + fence_sample + ("line_" + str(i) + " " * 50 + "\n") * 38
                (root / f"mod_{i}.py").write_text(body, encoding="utf-8")

            # Secrets, lockfiles, binaries, and allowed .env.example
            (root / ".env").write_text("SECRET=123\n", encoding="utf-8")
            (root / ".env.local").write_text("SECRET=456\n", encoding="utf-8")
            (root / ".env.example").write_text("EXAMPLE=ok\n", encoding="utf-8")
            (root / "bridge.token").write_text("tok\n", encoding="utf-8")
            (root / "pnpm-lock.yaml").write_text("lock\n", encoding="utf-8")
            (root / "data.sqlite").write_bytes(b"sqlite")
            (root / "bin.dat").write_bytes(b"abc\x00def")

            manifest = pack_context.pack_repository(root, out_dir, max_bytes=6000, use_git=False)
            self.assertGreaterEqual(manifest["total_shards"], 2)

            combined = ""
            for s in manifest["shards"]:
                p = Path(s["path"])
                raw = p.read_bytes()
                self.assertLessEqual(len(raw), 6000)
                text = raw.decode("utf-8")
                combined += text
                last_line = text.strip().splitlines()[-1]
                self.assertTrue(last_line.startswith("<!-- EOF: part "))
                self.assertIn(s["eof_marker"], last_line)

            self.assertIn("````python", combined)
            self.assertIn(".env.example", combined)
            self.assertNotIn("SECRET=123", combined)
            self.assertNotIn("SECRET=456", combined)
            self.assertNotIn("pnpm-lock.yaml", combined)
            self.assertNotIn("bin.dat", combined)
            self.assertTrue((out_dir / "manifest.json").is_file())

    def test_pack_oversized_single_file_with_overlap(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            out_dir = Path(tmp) / "out"
            root.mkdir()
            big = "".join(f"row_{i:04d} " + ("x" * 60) + "\n" for i in range(180))
            (root / "big.txt").write_text(big, encoding="utf-8")

            manifest = pack_context.pack_repository(
                root, out_dir, max_bytes=4500, overlap_lines=5, use_git=False
            )
            self.assertGreaterEqual(manifest["total_shards"], 2)
            for s in manifest["shards"]:
                text = Path(s["path"]).read_text(encoding="utf-8")
                self.assertLessEqual(len(text.encode("utf-8")), 4500)
                self.assertIn("chunk ", text)

    def test_repo_map_python_and_ts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            (root / "app.py").write_text(
                "import os\n\nclass Worker(Base):\n    pass\n\nasync def run(x, y):\n    return x\n",
                encoding="utf-8",
            )
            (root / "lib.ts").write_text(
                "export interface Config { ok: boolean }\nexport async function helper() {}\n",
                encoding="utf-8",
            )
            out = pack_context.build_repo_map(root, use_git=False)
            self.assertIn("class Worker(Base)", out)
            self.assertIn("async def run(x, y)", out)
            self.assertIn("export interface Config", out)
            self.assertIn("export function helper", out)
            self.assertIn("<!-- EOF: repo-map,", out.strip().splitlines()[-1])


class TestBroantCtlAttachments(unittest.TestCase):
    def test_auto_attach_and_disabled_option(self):
        payload = (
            "protocol: broant-relay/v1\n"
            "task_id: \"t-1\"\n"
            "repo: \"broant\"\n\n"
            + ("body line\n" * 1100)
        )
        prepared, did_auto, orig = broant_ctl.prepare_call_args(
            "run_shortcut",
            {"payload": payload},
            auto_attach_bytes=8192,
        )
        self.assertTrue(did_auto)
        self.assertEqual(orig, payload)
        self.assertIn("protocol: broant-relay/v1", prepared["payload"])
        self.assertIn("Attached: relay_payload.md", prepared["payload"])
        self.assertEqual(len(prepared["attachments"]), 1)
        decoded = base64.b64decode(prepared["attachments"][0]["base64"]).decode("utf-8")
        self.assertEqual(decoded, payload)

        no_auto, did_auto2, orig2 = broant_ctl.prepare_call_args(
            "run_shortcut",
            {"payload": payload},
            auto_attach_bytes=0,
        )
        self.assertFalse(did_auto2)
        self.assertIsNone(orig2)
        self.assertEqual(no_auto["payload"], payload)

    def test_explicit_attach_and_size_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            small = Path(tmp) / "note.md"
            small.write_text("# hi\n", encoding="utf-8")
            prepared, did_auto, _ = broant_ctl.prepare_call_args(
                "run_shortcut",
                {"payload": "cue"},
                attach_paths=[str(small)],
            )
            self.assertFalse(did_auto)
            self.assertEqual(prepared["attachments"][0]["name"], "note.md")
            self.assertEqual(prepared["attachments"][0]["mimeType"], "text/markdown")

            huge = Path(tmp) / "huge.bin"
            huge.write_bytes(b"a" * (8 * 1024 * 1024 + 1))
            with self.assertRaises(ValueError):
                broant_ctl.prepare_call_args("browser_upload", {}, attach_paths=[str(huge)])


if __name__ == "__main__":
    unittest.main()
