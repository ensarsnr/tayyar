"""Verifies a Tayyar webhook delivery (docs/integrations/WEBHOOKS.md).

    TAYYAR_WEBHOOK_SECRET=... python3 verify.py <X-Tayyar-Timestamp> <X-Tayyar-Signature-256> <body file>

Exit 0: genuine and recent. In a real receiver, use the raw request body as received.
"""
import hashlib
import hmac
import os
import sys
import time
from typing import Optional


def verify_tayyar(secret: str, timestamp: str, signature: str, body: bytes, now: Optional[float] = None) -> bool:
    try:
        t = int(timestamp)
    except ValueError:
        return False
    if abs((now if now is not None else time.time()) - t) > 300:  # older than 5 minutes: a replay
        return False
    mac = hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, f"sha256={mac}")


if __name__ == "__main__":
    timestamp, signature, path = sys.argv[1:4]
    with open(path, "rb") as f:
        sys.exit(0 if verify_tayyar(os.environ.get("TAYYAR_WEBHOOK_SECRET", ""), timestamp, signature, f.read()) else 1)
