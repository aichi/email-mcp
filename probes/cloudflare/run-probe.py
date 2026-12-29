"""Bounded synthetic cloud probe. Keeps the temporary key in memory, no mail auth."""
import json
import os
import secrets
import sys
import subprocess
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

origin = os.environ.get("PROBE_ORIGIN", "")
url = urlsplit(origin)
if url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None or origin != "https://" + url.netloc:
    sys.exit("Set PROBE_ORIGIN to your own probe Worker's HTTPS origin (without a path or trailing slash).")
paths = sys.argv[1:] or ["/network?stage=imap-tls", "/network?stage=smtp-tls", "/network"] + [f"/mime?kib={kib}" for kib in [0, 64, 1024, 5120] for _ in range(3)]
if any(not path.startswith("/") or path.startswith("//") for path in paths):
    sys.exit("Probe arguments must be paths on PROBE_ORIGIN.")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward the probe key to a redirected destination.

opener = urllib.request.build_opener(NoRedirect())

command = ["npm", "exec", "--yes", "--package=wrangler@4.45.0", "--", "wrangler"]
config = ["--config", "probes/cloudflare/wrangler.jsonc"]
key = secrets.token_urlsafe(32)
subprocess.run(command + ["secret", "put", "PROBE_KEY"] + config, input=key, text=True, check=True)
tail = subprocess.Popen(command + ["tail", "--format=json"] + config,
                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
events = []
def collect():
    buffer = ""
    for line in tail.stdout:
        buffer += line
        try:
            event = json.loads(buffer)
        except json.JSONDecodeError:
            if len(buffer) > 100000:
                buffer = ""
            continue
        buffer = ""
        # Never print request headers (which contain the temporary key).
        events.append({k: event[k] for k in ["outcome", "cpuTime", "wallTime", "exceptions"] if k in event})
threading.Thread(target=collect, daemon=True).start()
try:
    time.sleep(8)
    for path in paths:
        request = urllib.request.Request(
            origin + path,
            headers={"Authorization": "Bearer " + key, "User-Agent": "Mozilla/5.0"})
        try:
            with opener.open(request, timeout=40) as response:
                print(json.dumps({"path": path, "status": response.status, "body": response.read().decode()}), flush=True)
        except urllib.error.HTTPError as error:
            print(json.dumps({"path": path, "status": error.code, "body": error.read().decode()[:1000]}), flush=True)
        time.sleep(1)
    time.sleep(5)
finally:
    tail.terminate()
    try:
        tail.wait(timeout=5)
    except subprocess.TimeoutExpired:
        tail.kill()
    print(json.dumps({"tailEvents": events}))
