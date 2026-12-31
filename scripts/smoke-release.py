"""Exercise the actual production entry point and the assets needed to hydrate login."""
import re
import sys
import time
from urllib.error import URLError
from urllib.request import urlopen


def fetch(path, mime):
    with urlopen(origin + path, timeout=5) as response:
        body = response.read()
        if response.status != 200 or not body or response.headers.get_content_type() not in mime:
            raise RuntimeError(f"Bad asset {path} ({response.status}, {response.headers.get_content_type()})")
        return body


origin, version = sys.argv[1:]
for attempt in range(30):
    try:
        fetch("/api/health", {"application/json"})
        break
    # Docker can accept the connection before Bun listens and reset it
    # while urllib reads the response, outside urllib's URLError wrapper.
    except (URLError, ConnectionError, TimeoutError):
        if attempt == 29:
            raise
        time.sleep(1)

html = fetch("/login", {"text/html"}).decode()
javascript = {"text/javascript", "application/javascript"}
for entry in ("start", "app"):
    path = re.search(r"_app/immutable/entry/" + entry + r"\.[\w-]+\.js", html)
    if not path:
        raise RuntimeError(f"No {entry} script on login")
    fetch("/" + path[0], javascript)
css = re.search(r"_app/immutable/assets/[\w.-]+\.css", html)
if not css:
    raise RuntimeError("Login has no stylesheet")
fetch("/" + css[0], {"text/css"})
for asset in ("loader.js", "editor/editor.main.js"):
    fetch(f"/monaco-editor/{version}/min/vs/{asset}", javascript)
print("Health, login, hydration scripts, stylesheet and Monaco passed")
