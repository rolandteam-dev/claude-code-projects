"""Upload report files to a Google Drive folder. No-ops with a reason when unset."""

from __future__ import annotations

import json
import time
from pathlib import Path

import httpx

from ledger.config import Settings


def _b64(data: bytes) -> str:
    import base64

    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def service_account_token(info: dict, http: httpx.Client) -> str:
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding

    now = int(time.time())
    header = _b64(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claim = _b64(
        json.dumps(
            {
                "iss": info["client_email"],
                "scope": "https://www.googleapis.com/auth/drive",
                "aud": "https://oauth2.googleapis.com/token",
                "iat": now,
                "exp": now + 3600,
            }
        ).encode()
    )
    signing_input = f"{header}.{claim}".encode()
    key = serialization.load_pem_private_key(info["private_key"].encode(), password=None)
    signature = key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    assertion = signing_input + b"." + _b64(signature).encode()
    response = http.post(
        "https://oauth2.googleapis.com/token",
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion.decode(),
        },
    )
    response.raise_for_status()
    return response.json()["access_token"]


def upload_files(settings: Settings, paths: list[Path], *, http: httpx.Client | None = None) -> dict:
    if not settings.service_account_json or not settings.drive_folder_id:
        return {
            "uploaded": False,
            "reason": "GOOGLE_SERVICE_ACCOUNT_JSON or DRIVE_REPORTS_FOLDER_ID is unset",
            "files": [],
        }
    info = json.loads(settings.service_account_json)
    client = http or httpx.Client(timeout=60.0)
    close = http is None
    uploaded = []
    try:
        token = service_account_token(info, client)
        for path in paths:
            boundary = "books_report_boundary"
            metadata = json.dumps({"name": path.name, "parents": [settings.drive_folder_id]})
            body = (
                f"--{boundary}\r\n"
                "Content-Type: application/json; charset=UTF-8\r\n\r\n"
                f"{metadata}\r\n"
                f"--{boundary}\r\n"
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode() + path.read_bytes() + f"\r\n--{boundary}--".encode()
            response = client.post(
                "https://www.googleapis.com/upload/drive/v3/files",
                params={"uploadType": "multipart", "supportsAllDrives": "true"},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": f"multipart/related; boundary={boundary}",
                },
                content=body,
            )
            response.raise_for_status()
            payload = response.json()
            uploaded.append({"name": path.name, "id": payload.get("id")})
    finally:
        if close:
            client.close()
    return {"uploaded": True, "files": uploaded}
