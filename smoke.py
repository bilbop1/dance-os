"""Probe an already running local server."""
import re
import sys
import httpx

url = sys.argv[1].rstrip("/")
if not re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", url):
    raise SystemExit("Use the URL printed at startup")
with httpx.Client(base_url=url, trust_env=False) as client:
    for path in ("/", "/api/health", "/static/js/app.js"):
        response = client.get(path)
        print(path, response.status_code)
        if response.status_code != 200 or not response.content:
            raise SystemExit("Probe failed")
        mime = response.headers.get("content-type", "").split(";")[0]
        if path == "/api/health":
            info = response.json()
            if info.get("service") != "DanceOS" or info.get("ok") is not True:
                raise SystemExit("Studio is not ready")
            if info.get("models_ready") is not True:
                raise SystemExit("Run python models.py before starting")
        elif path == "/":
            if mime != "text/html" or 'id="refVideo"' not in response.text or 'src="/static/js/app.js"' not in response.text:
                raise SystemExit("Unexpected studio page")
        elif mime not in ("text/javascript", "application/javascript") or "loadDances" not in response.text:
            raise SystemExit("Unexpected studio script")
