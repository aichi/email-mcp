"""Run a synthetic IMAP server and local workerd, without real mail or credentials."""
import os
import signal
import socketserver
import subprocess
import threading
import time
import urllib.request
import urllib.error

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.wfile.write(b"* OK synthetic IMAP ready\r\n")
        for line in self.rfile:
            words = line.decode().strip().split(" ", 2)
            if len(words) < 2:
                break
            tag, command = words[:2]
            print("Synthetic command:", command, flush=True)
            prefix = ""
            if command == "CAPABILITY":
                prefix = "* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n"
            elif command in ("LIST", "LSUB"):
                prefix = '* ' + command + ' (\\HasNoChildren) "/" "INBOX"\r\n'
            elif command == "EXAMINE":
                prefix = "* FLAGS (\\Seen)\r\n* 3 EXISTS\r\n* OK [UIDVALIDITY 1] valid\r\n* OK [UIDNEXT 4] next\r\n"
            self.wfile.write((prefix + tag + " OK done\r\n").encode())

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

server = Server(("127.0.0.1", 11430), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
process = subprocess.Popen(["npm", "exec", "--yes", "--package=wrangler@4.45.0", "--", "wrangler", "dev", "--local",
                            "--config", "probes/cloudflare/imap-local.jsonc", "--port", "8799"],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
threading.Thread(target=lambda: [print(line.rstrip(), flush=True) for line in process.stdout], daemon=True).start()
try:
    time.sleep(8)
    for _ in range(3):
        try:
            with urllib.request.urlopen("http://localhost:8799", timeout=15) as response:
                print(response.status, response.read().decode(), flush=True)
        except urllib.error.HTTPError as error:
            print(error.code, error.read().decode(), flush=True)
finally:
    os.killpg(process.pid, signal.SIGTERM)
    process.wait(timeout=5)
    server.shutdown()
    server.server_close()
