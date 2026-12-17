"""The tripwire: these tests fail if the approved publisher identity changes.

Run with: python3 -I -B .github/scripts/test_approved_signer.py
"""
from __future__ import annotations

import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util

SCRIPT = Path(__file__).resolve().parent / "check_approved_signer.py"
spec = importlib.util.spec_from_file_location("check_approved_signer", SCRIPT)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

PIN = Path(__file__).resolve().parent.parent / "release" / "approved-signer.json"

# The approved Freehold publisher, decided by the owner on 2026-12-17.
# Changing either line below must be a reviewed decision, not a quiet edit.
EXPECTED_FINGERPRINT = "425741026692010a029be61e5627fd5c97f1b359ba92b30bae5e18216e6a59b7"
EXPECTED_PUBLIC_HEX = "0a3f57028fccf4142151d80146cee368bf884e156b43ed30f91e64e327a90924"


class ApprovedSignerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def pin_file(self, fingerprint, public_hex):
        path = self.tmp / "approved-signer.json"
        path.write_text(json.dumps({
            "approvedStableSignerSha256": fingerprint,
            "publicKeyRawHex": public_hex,
        }))
        return path

    def s9pk(self, raw_public: bytes, prefix: bytes = b";;\x02"):
        path = self.tmp / "pkg.s9pk"
        path.write_bytes(prefix + raw_public + b"rest of the archive")
        return path

    def test_repo_pin_is_the_approved_publisher(self):
        fingerprint, public_hex = checker.load_pin(PIN)
        self.assertEqual(fingerprint, EXPECTED_FINGERPRINT)
        self.assertEqual(public_hex, EXPECTED_PUBLIC_HEX)

    def test_recorded_key_hashes_to_recorded_fingerprint(self):
        self.assertEqual(
            hashlib.sha256(bytes.fromhex(EXPECTED_PUBLIC_HEX)).hexdigest(),
            EXPECTED_FINGERPRINT,
        )

    def test_pin_that_disagrees_with_itself_is_refused(self):
        other = "0" * 64
        with self.assertRaises(checker.Refused):
            checker.load_pin(self.pin_file(EXPECTED_FINGERPRINT, other))

    def test_malformed_pin_is_refused(self):
        for fingerprint, public_hex in (("abc", EXPECTED_PUBLIC_HEX),
                                        (EXPECTED_FINGERPRINT, "zz" * 32),
                                        (EXPECTED_FINGERPRINT, "ab")):
            with self.assertRaises(checker.Refused):
                checker.load_pin(self.pin_file(fingerprint, public_hex))

    def test_missing_pin_is_refused(self):
        with self.assertRaises(checker.Refused):
            checker.load_pin(self.tmp / "absent.json")

    def test_package_signed_by_the_approved_key_passes(self):
        package = self.s9pk(bytes.fromhex(EXPECTED_PUBLIC_HEX))
        self.assertEqual(checker.signer_of(package), EXPECTED_FINGERPRINT)
        self.assertEqual(checker.main(["--pin", str(PIN), "--s9pk", str(package)]), 0)

    def test_package_signed_by_another_key_is_refused(self):
        package = self.s9pk(bytes(range(32)))
        self.assertNotEqual(checker.signer_of(package), EXPECTED_FINGERPRINT)
        self.assertEqual(checker.main(["--pin", str(PIN), "--s9pk", str(package)]), 1)

    def test_non_s9pk_and_truncated_files_are_refused(self):
        bad = self.s9pk(bytes.fromhex(EXPECTED_PUBLIC_HEX), prefix=b"ZZ\x02")
        with self.assertRaises(checker.Refused):
            checker.signer_of(bad)
        short = self.tmp / "short.s9pk"
        short.write_bytes(b";;\x02" + b"\x00" * 8)
        with self.assertRaises(checker.Refused):
            checker.signer_of(short)


if __name__ == "__main__":
    unittest.main(verbosity=1)
