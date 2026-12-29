"""
Warpbay Fast Bulk Scraper (curl_cffi + asyncio)
------------------------------------------------
High-speed, 100% free open-source bulk website scraper with Chrome TLS
fingerprint impersonation to recover many 403/bot-blocked sites without
the RAM cost of headless browsers.

Usage:
    python scripts/bulk_scrape.py urls.txt -o results_ranked.csv -c 25
    python scripts/bulk_scrape.py urls.csv -o results_ranked.csv -c 30 --only-candidates 50
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import re
import sys
import time
from pathlib import Path
from typing import Dict, List, Set, Tuple
from urllib.parse import unquote, urlparse

try:
    from curl_cffi.requests import AsyncSession
except ImportError:
    print("Missing dependency: curl_cffi. Install with: pip install -r scripts/requirements.txt")
    sys.exit(1)

try:
    from bs4 import BeautifulSoup
except ImportError:
    print("Missing dependency: beautifulsoup4. Install with: pip install -r scripts/requirements.txt")
    sys.exit(1)


FREE_EMAIL_DOMAINS: Set[str] = {
    "gmail.com", "yahoo.com", "yahoo.co.in", "hotmail.com", "outlook.com",
    "live.com", "icloud.com", "rediffmail.com", "ymail.com", "proton.me",
    "protonmail.com", "zoho.com",
}

NOISE_EMAIL_SUBSTRINGS = (
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", "sentry", "wixpress",
    "example.com", "example.org", "domain.com", "yourdomain", "email.com",
    "address.com", "company.com", "noreply", "no-reply", "wordpress",
    "cloudflare", "schema.org", "w3.org", "bootstrap", "jquery",
)

KNOWN_TLDS = (
    "co.in", "co.uk", "com.au", "com.my", "com.sg", "org.in", "net.in",
    "com", "org", "net", "in", "io", "ai", "co", "de", "fr", "uk", "us",
    "ae", "sa", "id", "sg", "my", "group", "events", "agency", "media",
    "online", "global", "info", "biz", "me", "tv", "cc",
)

POSITIVE_SIGNALS: List[Tuple[str, int]] = [
    ("book your stall", 22), ("book a stall", 22), ("stall booking", 22),
    ("book a booth", 22), ("booth booking", 22), ("exhibit with us", 20),
    ("why exhibit", 18), ("exhibitor list", 18), ("exhibitor registration", 18),
    ("floor plan", 16), ("visitor registration", 16), ("delegate registration", 18),
    ("register as exhibitor", 20), ("sponsorship opportunities", 14),
    ("post show report", 18), ("organised by", 14), ("organized by", 14),
    ("trade show", 14), ("trade fair", 14), ("b2b expo", 18), ("b2b summit", 18),
    ("b2b conference", 16), ("confex", 16), ("upcoming exhibitions", 18),
    ("expo", 8), ("summit", 8), ("conference", 6), ("exhibition", 8),
    ("2026", 4), ("2027", 8), ("2028", 8),
]

STRONG_ORG_TERMS = {
    "book a stall", "book your stall", "stall booking", "book a booth",
    "booth booking", "exhibit with us", "why exhibit", "exhibitor list",
    "exhibitor registration", "visitor registration", "delegate registration",
    "floor plan", "organised by", "organized by", "upcoming exhibitions",
    "trade show", "trade fair", "b2b expo",
}

NEGATIVE_CATEGORIES: Dict[str, List[str]] = {
    "Event agency": ["event management company", "event planner", "activation agency", "btl agency", "experiential marketing"],
    "Wedding/social planner": ["wedding", "destination wedding", "bride", "groom", "mehndi", "sangeet", "birthday party"],
    "Stall fabrication": ["stand builder", "stall fabrication", "booth builder", "booth design", "stand design", "exhibition contractor", "modular stands"],
    "AV/event-tech supplier": ["audio visual", "sound system", "led wall", "stage lighting", "projector rental", "event ticketing platform"],
    "Venue/hospitality": ["hotel", "resort", "banquet hall", "book a room", "room rates", "spa", "restaurant"],
    "DMC / travel agency": ["travel agency", "tour packages", "visa services", "destination management", "mice travel", "tour operator"],
    "Marketing/PR agency": ["digital marketing", "seo services", "social media management", "branding agency", "advertising agency", "pr agency", "influencer marketing", "video production"],
    "Training/education": ["university", "college", "admissions", "courses", "curriculum", "certification", "bootcamp"],
    "NGO/govt": ["ngo", "donate", "charity", "volunteer", "ministry", "tender", "government of"],
}

FOR_SALE_RE = re.compile(r"domain\s+(is\s+)?for\s+sale|buy\s+this\s+domain|godaddy\.com.*domain|sedo\.com|afternic\.com|dan\.com|namesilo", re.I)
PARKED_RE = re.compile(r"parked\s+free|domain\s+parked|account\s+suspended|domain\s+expired|coming\s+soon.*domain", re.I)
PLACEHOLDER_RE = re.compile(r"shared\s+ip|default\s+web\s+site\s+page|welcome\s+to\s+nginx|apache2\s+ubuntu|under\s+construction", re.I)
EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,14}")
PHONE_RE = re.compile(r"(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{3,5}(?:[\s.-]?\d{2,4})?")

COUNTRY_HINTS = [
    ("india", "India"), ("new delhi", "India"), ("mumbai", "India"), ("bengaluru", "India"),
    ("bangalore", "India"), ("hyderabad", "India"), ("noida", "India"), ("ahmedabad", "India"),
    ("pune", "India"), ("kolkata", "India"), ("gurugram", "India"), ("chennai", "India"),
    ("dubai", "UAE"), ("abu dhabi", "UAE"), ("united arab emirates", "UAE"),
    ("riyadh", "Saudi Arabia"), ("jeddah", "Saudi Arabia"), ("saudi arabia", "Saudi Arabia"),
    ("london", "UK"), ("united kingdom", "UK"), ("new york", "USA"), ("united states", "USA"),
    ("singapore", "Singapore"), ("malaysia", "Malaysia"), ("bangkok", "Thailand"),
    ("jakarta", "Indonesia"), ("hong kong", "Hong Kong"), ("ghana", "Ghana"),
]


def normalize_url(raw: str) -> str | None:
    s = raw.strip().strip('"\',;')
    if not s or s.lower() in {"website", "url", "domain", "link"}:
        return None
    if not re.match(r"^https?://", s, re.I):
        if "." not in s or " " in s:
            return None
        s = "https://" + s
    try:
        p = urlparse(s)
        if p.scheme not in {"http", "https"} or "." not in p.netloc:
            return None
        path = "" if p.path == "/" else p.path
        return f"{p.scheme}://{p.netloc.lower()}{path}"
    except Exception:
        return None


def root_domain(host_or_email: str) -> str:
    h = host_or_email.strip().lower()
    if "@" in h:
        h = h.split("@")[-1]
    elif "://" in h:
        h = urlparse(h).netloc.lower()
    h = h.removeprefix("www.").rstrip(".")
    parts = [p for p in h.split(".") if p]
    if len(parts) <= 2:
        return h
    if parts[-2] in {"co", "com", "org", "net", "gov", "ac", "edu"} and len(parts) >= 3:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def clean_email(raw: str) -> str | None:
    s = unquote(raw).strip().lower()
    s = re.sub(r"^mailto:", "", s, flags=re.I).split("?")[0]
    s = re.sub(r"^[\s/\\:,;|]+", "", s).rstrip(".,;:")
    if "@" not in s or len(s) < 6 or len(s) > 80:
        return None
    local, domain = s.split("@", 1)
    if not local or "." not in domain or domain.endswith("."):
        return None

    # Strip doubled/glued prefixes
    for pat, rep in [
        (r"^(?:general\s*)?inquiries(hello|info|contact|sales)$", r"\1"),
        (r"^information(info|contact|hello)$", r"\1"),
        (r"^email(info|hello|contact|success|sales|support)$", r"\1"),
        (r"^(partnerships|press|info|contact|hello|sales)\1$", r"\1"),
    ]:
        local = re.sub(pat, rep, local)

    if "." in domain:
        base, tld = domain.rsplit(".", 1)
        if tld not in KNOWN_TLDS:
            for k in KNOWN_TLDS:
                if "." not in k and tld.startswith(k) and len(tld) > len(k):
                    domain = f"{base}.{k}"
                    break

    email = f"{local}@{domain}"
    if any(n in email for n in NOISE_EMAIL_SUBSTRINGS):
        return None
    return email


def clean_phone(raw: str) -> str | None:
    s = re.sub(r"^tel:", "", raw.strip(), flags=re.I)
    s = re.sub(r"(\+\d{1,3})\s+\1\b", r"\1", s)
    s = re.sub(r"\s+", " ", s).strip(" ,.-")
    if not s or s.startswith(("-", "–")) or re.search(r"[a-zA-Z]", s):
        return None
    digits = re.sub(r"\D", "", s)
    if len(digits) < 10 or len(digits) > 15:
        return None
    if re.match(r"^(19|20)\d{2}\s+\d{4}\s*[-–]\s*\d{4}$", s):
        return None
    if not s.startswith("+") and not re.search(r"[\s()-]", s) and len(digits) >= 13:
        return None
    if re.match(r"^1[678]\d{11}$", digits):
        return None
    return s


def guess_name(domain: str) -> str:
    return root_domain(domain).split(".")[0].replace("-", " ").replace("_", " ").title()


async def scrape_one(
    session: AsyncSession,
    sem: asyncio.Semaphore,
    url: str,
    timeout: float,
) -> dict:
    site_root = root_domain(url)
    row = {
        "Website": url,
        "Company/Event Name": guess_name(url),
        "Type": "Dead/blocked",
        "Event Type": "",
        "Score": 5,
        "Organizer Name": "",
        "Emails": "",
        "Phones": "",
        "City": "",
        "State": "",
        "Country": "",
        "Notes": "",
    }

    async with sem:
        resp = None
        last_err = ""
        attempts = [url]
        if url.startswith("https://"):
            attempts.append("http://" + url[len("https://"):])

        for target in attempts:
            try:
                resp = await session.get(target, timeout=timeout, allow_redirects=True)
                break
            except Exception as e:
                last_err = str(e)[:100]

        if resp is None:
            row["Notes"] = f"Unreachable ({last_err})"
            return row

        status = resp.status_code
        if status in (401, 403, 429):
            row["Type"] = "Not checked"
            row["Score"] = 10
            row["Notes"] = f"Blocks automated access (HTTP {status}); check by hand"
            return row
        if status in (404, 410) or status >= 500:
            row["Score"] = 5
            row["Notes"] = f"HTTP {status}; dead or unreachable"
            return row

        html = resp.text or ""
        soup = BeautifulSoup(html, "html.parser")
        for tag in soup(["script", "style", "noscript", "svg", "iframe", "template"]):
            tag.decompose()

        title = (soup.title.string or "").strip() if soup.title and soup.title.string else ""
        if not title or title.lower() in {"home", "welcome", "index", "untitled"}:
            h1 = soup.find("h1")
            if h1:
                title = h1.get_text(" ", strip=True)[:70]
        if title:
            row["Company/Event Name"] = re.split(r"\s*[|–—•:]\s*", title)[0].strip()[:60] or row["Company/Event Name"]

        body_text = soup.get_text(" ", strip=True)
        sample = f"{title} {body_text[:1800]}"

        if FOR_SALE_RE.search(sample):
            row["Type"] = "Domain for sale"
            row["Score"] = 0
            row["Notes"] = "Domain for sale / landing page"
            return row
        if PARKED_RE.search(sample):
            row["Type"] = "Site parked"
            row["Score"] = 5
            row["Notes"] = "Site parked, expired, or suspended"
            return row
        if len(body_text) < 300 and PLACEHOLDER_RE.search(sample):
            row["Type"] = "Placeholder"
            row["Score"] = 5
            row["Notes"] = "Hosting placeholder / under construction"
            return row

        # Emails & phones
        emails: List[str] = []
        seen_emails: Set[str] = set()
        for a in soup.select('a[href^="mailto:"]'):
            ce = clean_email(a.get("href", ""))
            if ce and ce not in seen_emails:
                seen_emails.add(ce)
                emails.append(ce)
        for m in EMAIL_RE.findall(body_text):
            ce = clean_email(m)
            if ce and ce not in seen_emails:
                seen_emails.add(ce)
                emails.append(ce)

        phones: List[str] = []
        seen_digits: Set[str] = set()
        for a in soup.select('a[href^="tel:"]'):
            cp = clean_phone(a.get("href", ""))
            if cp:
                d = re.sub(r"\D", "", cp)
                if d not in seen_digits:
                    seen_digits.add(d)
                    phones.append(cp)
        for m in PHONE_RE.findall(body_text):
            cp = clean_phone(m)
            if cp:
                d = re.sub(r"\D", "", cp)
                if d not in seen_digits:
                    seen_digits.add(d)
                    phones.append(cp)

        # Domain mismatch check
        mismatched = []
        for em in emails:
            ed = root_domain(em)
            if ed and ed not in FREE_EMAIL_DOMAINS and ed != site_root and ed not in mismatched:
                mismatched.append(ed)

        # Country hint
        lower = body_text.lower()
        for needle, country in COUNTRY_HINTS:
            if re.search(rf"\b{re.escape(needle)}\b", lower):
                row["Country"] = country
                break

        # Signals & scoring
        pos_hits = []
        pos_w = 0
        for phrase, w in POSITIVE_SIGNALS:
            if phrase in lower:
                pos_hits.append(phrase)
                pos_w += w
        pos_w = min(pos_w, 95)

        neg_cat_best = ("", 0)
        neg_penalty = 0
        for cat, kws in NEGATIVE_CATEGORIES.items():
            matched = [k for k in kws if re.search(rf"\b{re.escape(k)}\b", lower)]
            if matched:
                if len(matched) > neg_cat_best[1]:
                    neg_cat_best = (cat, len(matched))
                neg_penalty += min(len(matched) * 8 + 8, 30)
        neg_penalty = min(neg_penalty, 75)

        # If title explicitly says stall/booth/stand fabrication or event agency, NEVER dampen penalty
        title_lower = title.lower()
        title_is_supplier = bool(
            re.search(
                r"\b(stall\s+design|stall\s+fabrication|booth\s+design|booth\s+builder|stand\s+builder|stand\s+design|exhibition\s+contractor|wedding\s+planner|digital\s+marketing|advertising\s+agency|pr\s+agency)\b",
                title_lower,
            )
        )

        strong_hits = sum(1 for p in pos_hits if p in STRONG_ORG_TERMS)
        if title_is_supplier:
            eff_penalty = neg_penalty + 25
        elif strong_hits >= 2:
            eff_penalty = int(neg_penalty * 0.25)
        elif strong_hits == 1:
            eff_penalty = int(neg_penalty * 0.6)
        else:
            eff_penalty = neg_penalty
        score = max(
            5,
            min(
                95,
                round(30 + pos_w - eff_penalty + (18 if (strong_hits >= 2 and not title_is_supplier) else 0)),
            ),
        )
        if title_is_supplier:
            score = min(score, 25)

        if score >= 70:
            row["Type"] = "Organizer"
            row["Event Type"] = "trade shows" if "trade show" in pos_hits else ("B2B expo" if "expo" in pos_hits else "B2B conferences")
        elif score >= 50:
            row["Type"] = "Hybrid / Verify"
            row["Event Type"] = "events/summits"
        elif neg_cat_best[0]:
            row["Type"] = neg_cat_best[0]
        else:
            row["Type"] = "Unclear (low signals)"

        row["Score"] = score
        row["Organizer Name"] = guess_name(mismatched[0]) if mismatched else guess_name(url)
        row["Emails"] = ", ".join(emails[:8])
        row["Phones"] = ", ".join(phones[:6])

        notes = []
        if mismatched:
            notes.append(f"Email domain differs ({', '.join(mismatched[:2])})")
        if pos_hits:
            notes.append(f"Signals: {', '.join(pos_hits[:3])}")
        if neg_cat_best[0] and score < 70:
            notes.append(f"Neg: {neg_cat_best[0]}")
        row["Notes"] = "; ".join(notes)[:200]
        return row


def load_urls(path: Path) -> Tuple[List[str], int]:
    raw = path.read_text(encoding="utf-8", errors="ignore")
    tokens = re.split(r"[\r\n,;\t]+", raw)
    seen: Set[str] = set()
    urls: List[str] = []
    dupes = 0
    for tok in tokens:
        norm = normalize_url(tok)
        if not norm:
            continue
        key = re.sub(r"^https?://(www\.)?", "", norm).rstrip("/").lower()
        if key in seen:
            dupes += 1
            continue
        seen.add(key)
        urls.append(norm)
    return urls, dupes


async def run_bulk(urls: List[str], concurrency: int, timeout: float) -> List[dict]:
    sem = asyncio.Semaphore(concurrency)
    results: List[dict] = []
    t0 = time.perf_counter()
    async with AsyncSession(impersonate="chrome") as session:
        tasks = [scrape_one(session, sem, u, timeout) for u in urls]
        for done, coro in enumerate(asyncio.as_completed(tasks), 1):
            row = await coro
            results.append(row)
            if done % 25 == 0 or done == len(urls):
                elapsed = max(time.perf_counter() - t0, 0.01)
                print(f"[{done}/{len(urls)}] {done / elapsed:.1f} sites/s ({elapsed:.1f}s elapsed)")
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Warpbay fast bulk scraper (curl_cffi)")
    parser.add_argument("input", help="Path to .txt or .csv file containing URLs")
    parser.add_argument("-o", "--output", default="results_ranked.csv", help="Output CSV path")
    parser.add_argument("-c", "--concurrency", type=int, default=25, help="Parallel requests (default: 25)")
    parser.add_argument("-t", "--timeout", type=float, default=7.5, help="Per-site timeout seconds (default: 7.5)")
    parser.add_argument("--only-candidates", type=int, default=0, help="Only write rows with Score >= N")
    args = parser.parse_args()

    in_path = Path(args.input)
    if not in_path.exists():
        print(f"File not found: {in_path}")
        sys.exit(1)

    urls, dupes = load_urls(in_path)
    print(f"Loaded {len(urls)} unique URLs ({dupes} duplicates removed). Starting with concurrency={args.concurrency}...")

    rows = asyncio.run(run_bulk(urls, args.concurrency, args.timeout))
    rows.sort(key=lambda r: (-int(r["Score"]), r["Company/Event Name"].lower()))

    if args.only_candidates > 0:
        rows = [r for r in rows if int(r["Score"]) >= args.only_candidates]

    fieldnames = [
        "Rank", "Website", "Company/Event Name", "Type", "Event Type", "Score",
        "Organizer Name", "Emails", "Phones", "City", "State", "Country", "Notes",
    ]
    out_path = Path(args.output)
    with out_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for idx, r in enumerate(rows, 1):
            writer.writerow({"Rank": idx, **r})

    orgs = sum(1 for r in rows if int(r["Score"]) >= 70)
    print(f"Done! Wrote {len(rows)} ranked rows ({orgs} organizers 70+) -> {out_path}")


if __name__ == "__main__":
    main()
