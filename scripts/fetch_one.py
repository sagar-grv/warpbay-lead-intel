"""Single-URL Chrome TLS impersonation fetcher for Next.js scraper fallback."""
import ipaddress
import json
import socket
import sys
from urllib.parse import urlparse

try:
    from curl_cffi import requests as cffi_requests
except ImportError:
    print(json.dumps({"ok": False, "error": "curl_cffi not installed"}))
    sys.exit(0)

if len(sys.argv) < 2:
    print(json.dumps({"ok": False, "error": "missing url"}))
    sys.exit(0)

url = sys.argv[1]
timeout = float(sys.argv[2]) if len(sys.argv) >= 3 else 10.0

parsed = urlparse(url)
if parsed.scheme not in ("http", "https") or not parsed.hostname:
    print(json.dumps({"ok": False, "error": "invalid url"}))
    sys.exit(0)

try:
    infos = socket.getaddrinfo(parsed.hostname, None)
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            print(json.dumps({"ok": False, "error": "blocked private ip"}))
            sys.exit(0)
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:120]}))
    sys.exit(0)

try:
    r = cffi_requests.get(url, impersonate="chrome", timeout=timeout, allow_redirects=True)
    final_host = urlparse(str(r.url)).hostname
    if final_host:
        for info in socket.getaddrinfo(final_host, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                print(json.dumps({"ok": False, "error": "blocked redirect ip"}))
                sys.exit(0)
    print(
        json.dumps(
            {
                "ok": True,
                "status": r.status_code,
                "finalUrl": str(r.url),
                "html": (r.text or "")[:350000],
            }
        )
    )
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:180]}))
