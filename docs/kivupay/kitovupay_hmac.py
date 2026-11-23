#!/usr/bin/env python3
"""
KitovuPay Merchant API — HMAC signing helper (Python 3.8+)

Signs POST requests the same way the Kitovu gateway expects:
  HMAC-SHA256 hex over JSON.stringify({ method, path, body })

Usage:
  export KITOVUPAY_API_KEY="your-api-key"
  export KITOVUPAY_API_SECRET="your-client-secret"
  export KITOVUPAY_GATEWAY_URL="https://gateway.uat.kitovupay.com"   # optional

  # Sign only (prints headers + body)
  python kitovupay_hmac.py collection
  python kitovupay_hmac.py collection_fee
  python kitovupay_hmac.py disbursement
  python kitovupay_hmac.py disbursement_fee
  python kitovupay_hmac.py wallet_transfer

  # Send the request (--send)
  python kitovupay_hmac.py collection --send

All operations use KITOVUPAY_API_SECRET with x-api-signature and x-api-timestamp headers.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Tuple

DEFAULT_GATEWAY = "https://gateway.uat.kitovupay.com"

OPERATIONS: Dict[str, Dict[str, Any]] = {
    "collection": {
        "method": "POST",
        "path": "/merchant-transaction/merchant/collection/mobile_money",
        "auth": "api",
        "body": {
            "amount": 100,
            "payment_rail": "mtn",
            "sender_account_issuer": "mtn",
            "sender_account_name": "John Doe",
            "sender_account_number": "250241234567",
            "description": "Payment for order 12345",
            "callbackUrl": "https://your-domain.com/callback",
            "externalId": "123456",
        },
    },
    "collection_fee": {
        "method": "POST",
        "path": "/merchant-transaction/merchant/transaction_fee",
        "auth": "api",
        "body": {
            "amount": 100,
            "payment_rail": "mtn",
            "sender_account_issuer": "mtn",
            "sender_account_name": "John Doe",
            "sender_account_number": "250241234567",
            "description": "Payment for order 12345",
            "callbackUrl": "https://your-domain.com/callback",
            "externalId": "123456",
        },
    },
    "disbursement": {
        "method": "POST",
        "path": "/merchant-transaction/merchant/disbursement/mobile_money",
        "auth": "api",
        "body": {
            "amount": 50,
            "payment_rail": "mtn",
            "recipient_account_issuer": "mtn",
            "recipient_account_name": "Jane Smith",
            "recipient_account_number": "250501234567",
            "description": "Refund for order 12345",
            "callbackUrl": "https://your-domain.com/callback",
            "externalId": "7654321",
        },
    },
    "disbursement_fee": {
        "method": "POST",
        "path": "/merchant-transaction/merchant/disbursement/transaction_fee",
        "auth": "api",
        "body": {
            "amount": 50,
            "payment_rail": "mtn",
            "recipient_account_issuer": "mtn",
            "recipient_account_name": "Jane Smith",
            "recipient_account_number": "250501234567",
            "description": "Refund for order 12345",
            "callbackUrl": "https://your-domain.com/callback",
            "externalId": "7654321",
        },
    },
    "wallet_transfer": {
        "method": "POST",
        "path": "/wallet-funds-transfer-transaction/merchant/wallet-funds-transfer",
        "auth": "api",
        "body": {
            "from_wallet_id": "your-collection-wallet-id",
            "to_wallet_id": "your-disbursement-wallet-id",
            "amount": 50000,
            "narration": "Transfer from collection to disbursement wallet",
        },
    },
}


def gateway_json(data: Any) -> str:
    """Compact JSON matching JavaScript JSON.stringify (no extra spaces)."""
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)


def sign_request(method: str, path: str, body: Dict[str, Any], secret: str) -> Tuple[str, str]:
    """
    Returns (timestamp_ms, signature_hex).
    Signature = HMAC-SHA256(secret, JSON.stringify({ method, path, body }))
    """
    timestamp = str(int(time.time() * 1000))
    payload = gateway_json(
        {
            "method": method.upper(),
            "path": path,
            "body": body,
        }
    )
    signature = hmac.new(
        secret.encode("utf-8"),
        payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return timestamp, signature


def build_headers(
    operation: Dict[str, Any],
    api_key: str,
    secret: str,
) -> Tuple[Dict[str, str], str]:
    method = operation["method"]
    path = operation["path"]
    body = operation["body"]
    auth = operation["auth"]

    timestamp, signature = sign_request(method, path, body, secret)
    body_text = gateway_json(body)

    headers = {
        "Content-Type": "application/json",
        "x-api-key": api_key,
    }

    if auth == "merchant_hmac":
        headers["x-hmac-timestamp"] = timestamp
        headers["x-hmac-signature"] = signature
    else:
        headers["x-api-timestamp"] = timestamp
        headers["x-api-signature"] = signature

    return headers, body_text


def send_request(gateway: str, path: str, headers: Dict[str, str], body_text: str) -> None:
    url = gateway.rstrip("/") + path
    req = urllib.request.Request(
        url,
        data=body_text.encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            print(f"HTTP {resp.status}")
            print(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        print(f"HTTP {exc.code}")
        print(exc.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="KitovuPay HMAC signing helper")
    parser.add_argument(
        "operation",
        choices=sorted(OPERATIONS.keys()),
        help="API operation to sign",
    )
    parser.add_argument(
        "--send",
        action="store_true",
        help="Send the signed request to the gateway",
    )
    args = parser.parse_args()

    operation = OPERATIONS[args.operation]
    api_key = os.environ.get("KITOVUPAY_API_KEY", "").strip()
    gateway = os.environ.get("KITOVUPAY_GATEWAY_URL", DEFAULT_GATEWAY).strip()

    if operation["auth"] == "merchant_hmac":
        secret = os.environ.get("KITOVUPAY_MERCHANT_HMAC_SECRET", "").strip()
        secret_name = "KITOVUPAY_MERCHANT_HMAC_SECRET"
    else:
        secret = os.environ.get("KITOVUPAY_API_SECRET", "").strip()
        secret_name = "KITOVUPAY_API_SECRET"

    if not api_key:
        print("Error: set KITOVUPAY_API_KEY", file=sys.stderr)
        return 1
    if not secret:
        print(f"Error: set {secret_name}", file=sys.stderr)
        return 1

    headers, body_text = build_headers(operation, api_key, secret)

    print("=== KitovuPay signed request ===")
    print(f"Operation : {args.operation}")
    print(f"Method    : {operation['method']}")
    print(f"Path      : {operation['path']}")
    print(f"URL       : {gateway.rstrip('/')}{operation['path']}")
    print()
    print("Headers:")
    for key, value in headers.items():
        if "signature" in key.lower():
            print(f"  {key}: {value}")
        else:
            print(f"  {key}: {value}")
    print()
    print("Body (send this exact string):")
    print(body_text)
    print()
    print("Signing payload (do not send — for debugging):")
    print(
        gateway_json(
            {
                "method": operation["method"].upper(),
                "path": operation["path"],
                "body": operation["body"],
            }
        )
    )

    if args.send:
        print()
        print("--- Sending request ---")
        send_request(gateway, operation["path"], headers, body_text)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
