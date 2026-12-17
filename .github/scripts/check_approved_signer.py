#!/usr/bin/env python3
"""Refuse any publisher key that is not the approved Freehold publisher.

Two jobs, both fail closed:

1. With no arguments it checks the pin file against itself. The file carries the
   approved raw public key and the SHA-256 of that key. Editing either one alone
   makes them disagree, so a quiet change to the approved identity fails here.
2. With `--s9pk FILE` it reads the publisher key out of the signed package and
   requires its fingerprint to equal the pin. An S9PK v2 file starts with the
   three magic/version bytes `;;\\x02` followed by the 32 raw public key bytes.

Standard library only, no network, and it never reads a private key.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

PIN_PATH = Path(__file__).resolve().parent.parent / "release" / "approved-signer.json"
S9PK_V2_PREFIX = b";;\x02"
KEY_OFFSET = len(S9PK_V2_PREFIX)
KEY_LENGTH = 32


class Refused(Exception):
    pass


def load_pin(path: Path) -> tuple[str, str]:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        raise Refused(f"the pin file is missing: {path}")
    except json.JSONDecodeError as exc:
        raise Refused(f"the pin file is not valid JSON: {exc}")
    fingerprint = data.get("approvedStableSignerSha256")
    public_hex = data.get("publicKeyRawHex")
    if not isinstance(fingerprint, str) or len(fingerprint) != 64:
        raise Refused("approvedStableSignerSha256 must be 64 hex characters")
    if not isinstance(public_hex, str) or len(public_hex) != 64:
        raise Refused("publicKeyRawHex must be 64 hex characters (32 raw bytes)")
    try:
        raw = bytes.fromhex(public_hex)
    except ValueError:
        raise Refused("publicKeyRawHex is not hexadecimal")
    derived = hashlib.sha256(raw).hexdigest()
    if derived != fingerprint.lower():
        raise Refused(
            "the pin file disagrees with itself: the recorded public key hashes to "
            f"{derived}, but the recorded fingerprint is {fingerprint.lower()}"
        )
    return fingerprint.lower(), public_hex.lower()


def signer_of(package: Path) -> str:
    with package.open("rb") as handle:
        head = handle.read(KEY_OFFSET + KEY_LENGTH)
    if len(head) < KEY_OFFSET + KEY_LENGTH:
        raise Refused(f"{package} is too short to be an s9pk")
    if head[:KEY_OFFSET] != S9PK_V2_PREFIX:
        raise Refused(f"{package} is not an S9PK v2 file")
    return hashlib.sha256(head[KEY_OFFSET:KEY_OFFSET + KEY_LENGTH]).hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin", type=Path, default=PIN_PATH, help="path to approved-signer.json")
    parser.add_argument("--s9pk", type=Path, action="append", default=[],
                        help="also require this signed package to carry the approved key")
    args = parser.parse_args(argv)
    try:
        fingerprint, _ = load_pin(args.pin)
        print(f"pin is self-consistent: {fingerprint}")
        for package in args.s9pk:
            actual = signer_of(package)
            if actual != fingerprint:
                raise Refused(
                    f"{package} is signed by {actual}, which is not the approved publisher"
                )
            print(f"{package.name}: signed by the approved publisher")
    except Refused as exc:
        print(f"REFUSED: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
