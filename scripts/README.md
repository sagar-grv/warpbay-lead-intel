# Warpbay Fast Bulk Scraper (`curl_cffi`)

Process **thousands of URLs per minute** for **$0**, with Chrome TLS fingerprint impersonation to bypass many `403`/bot blocks (`fieo.org`, `4cornersevents.com`, etc.) without heavy headless browsers.

## Install
```powershell
pip install -r scripts/requirements.txt
```

## Run
```powershell
# Scrape all URLs into a ranked CSV matching Warpbay's exact format
python scripts/bulk_scrape.py urls.txt -o results_ranked.csv -c 25

# Export only likely organizers (Score >= 50) to feed into the Web Dashboard + Groq
python scripts/bulk_scrape.py urls.txt -o candidates.csv -c 30 --only-candidates 50
```

## Workflow for 5,000–50,000+ URLs ($0 Cost)
1. Run `bulk_scrape.py` with `--only-candidates 50` to pre-filter thousands of URLs in minutes.
2. Upload the much smaller `candidates.csv` into the Warpbay Web UI (`http://localhost:3000`) to enrich the surviving candidates with **Groq**.
