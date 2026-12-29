"""Single-URL Chrome TLS impersonation fetcher for Next.js scraper fallback.
Validates DNS and IP safety before the initial request AND on every redirect hop.
"""
import ipaddress
import json
import socket
import sys
from urllib.parse import urljoin, urlparse

try:
    from curl_cffi import requests as cffi_requests
except ImportError:
    print(json.dumps({"ok": False, "error": "curl_cffi not installed"}))
    sys.exit(0)

MAX_REDIRECTS = 5


def is_safe_public_url(target_url: str) -> tuple[bool, str]:
    parsed = urlparse(target_url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False, "invalid url or scheme"
    host = parsed.hostname.lower().rstrip(".")
    if host in ("localhost", "localhost.localdomain", "metadata.google.internal", "metadata"):
        return False, "blocked local hostname"
    try:
        infos = socket.getaddrinfo(host, None)
        if not infos:
            return False, "dns not found"
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
                return False, "blocked private ip"
    except Exception as exc:
        return False, str(exc)[:120]
    return True, ""


if len(sys.argv) < 2:
    print(json.dumps({"ok": False, "error": "missing url"}))
    sys.exit(0)

current_url = sys.argv[1]
timeout = float(sys.argv[2]) if len(sys.argv) >= 3 else 10.0

try:
    for hop in range(MAX_REDIRECTS + 1):
        safe, reason = is_safe_public_url(current_url)
        if not safe:
            print(json.dumps({"ok": False, "error": reason}))
            sys.exit(0)

        r = cffi_requests.get(current_url, impersonate="chrome", timeout=timeout, allow_redirects=False)
        if 300 <= r.status_code < 400:
            loc = r.headers.get("location")
            if not loc:
                print(json.dumps({"ok": True, "status": r.status_code, "finalUrl": current_url, "html": ""}))
                sys.exit(0)
            if hop == MAX_REDIRECTS:
                print(json.dumps({"ok": False, "error": "too many redirects"}))
                sys.exit(0)
            current_url = urljoin(current_url, loc)
            continue

        print(
            json.dumps(
                {
                    "ok": True,
                    "status": r.status_code,
                    "finalUrl": current_url,
                    "html": (r.text or "")[:350000],
                }
            )
        )
        sys.exit(0)

    print(json.dumps({"ok": False, "error": "too many redirects"}))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:180]}))
