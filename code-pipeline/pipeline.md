# Python Code Runner (Flask + Pyker): setup from laptop to AWS CI/CD, Vercel and DigitalOcean Kubernetes

React (Vite) frontend → Flask API → a new Python process for each run. This is the Flask edition of the Express guide: the same phases, with **Waitress** serving Flask and **Pyker** running it in the background.

| Phase | Frontend | Backend | Deploys with |
|---|---|---|---|
| 1 | Caddy on EC2 | Caddy → Pyker → Flask (Waitress) on EC2 | GitHub → CodePipeline → CodeBuild → CodeDeploy |
| 2 | Vercel | EC2 | Vercel Git integration and CodePipeline |
| 3 | Vercel | Single-node DigitalOcean Kubernetes (DOKS) with Traefik Ingress, image on **public Docker Hub** | Docker, Helm and `kubectl` |

For phase 3, choose **one** certificate method:

| | Section 14 | Section 15: **Kubernetes made easy** |
|---|---|---|
| Traefik chart | Configured with `traefik-values.yaml` | Chart defaults, no values file |
| Certificates | Traefik's built-in Let's Encrypt resolver | cert-manager with a Let's Encrypt `ClusterIssuer` |
| HTTP → HTTPS | Values file | `Middleware` YAML |

**For the easy path, go from section 13 straight to section 15.** It is complete from cluster creation to HTTPS. Pyker is used on EC2 only. Kubernetes restarts failed containers by itself.

```text
Phase 1
git push → GitHub → CodePipeline → CodeBuild (test, build, zip) → S3 → CodeDeploy → EC2

Browser ──HTTPS──> Caddy ──┬── /api/*  → Flask via Waitress :3001 (started by Pyker, user "runner") → python child
                           └── /*      → React static files
```

## Contents

0. Read this first: security
1. Prerequisites
2. Create the project
3. Backend
4. Frontend
5. Run and test locally
6. Deployment files
7. Push to GitHub
8. AWS: IAM roles and EC2
9. Prepare the server (one time)
10. CodeDeploy
11. CodeBuild and CodePipeline
12. Verify, operate, roll back
13. Move the frontend to Vercel
14. Move the backend to DigitalOcean Kubernetes (Traefik with a values file)
15. Deployment on Kubernetes made easy (ClusterIssuer and default Traefik chart)
16. Troubleshooting
17. Cleanup

---

## 0. Read this first: security

**This app runs whatever code it receives.** Without protection, anyone who can call `/api/run` could read your secrets, use your server to attack others, or get the EC2 instance's AWS credentials. This setup uses several layers:

| Layer | What it limits |
|---|---|
| Access token (the server stores only its hash) and rate limit | Who can run code, and how often |
| 5 s wall-clock and CPU timeout, 64 KB output, 256 MB memory, file-size, open-file and process limits, 2 concurrent runs | Runaway programs |
| Empty environment, `python -I -S`, a new temporary folder per run | Leaking environment variables, importing the app's libraries |
| Unprivileged `runner` user and root-owned code | Changing the system or the app |
| Firewall rule (EC2) or NetworkPolicy (Kubernetes) | Outbound network, including cloud metadata |

> **This is not a full sandbox, and it is weaker than the Node.js edition. Use it for yourself or people you trust.** Python has no equivalent of Node's `--permission` flag, so the submitted program can **read every file the `runner` user can read** (the app source, `/etc/coderunner.env`, Pyker's state and logs), **write wherever `runner` can write** (including `/home/runner/.pyker`), and **signal or kill the API and Pyker's watcher**, which run as the same user. The limits above make accidents and simple attacks fail, but a determined person who has the token can disrupt the service. For an app open to the public, run each job in a disposable, isolated environment such as a gVisor container or a Firecracker microVM, on a host that holds no secrets.

**Why the server stores only a hash of the token.** Because the program can read the API's files and `/proc` entries, a plain token stored there could be stolen. The server keeps `RUN_TOKEN_SHA256`, the SHA-256 hash of the token. It hashes the token that each request sends and compares the two. Someone who reads the hash cannot use it as a password, and you cannot recover the token from it, so **save the token itself in a password manager**.

**About Pyker.** Pyker is a small open-source process manager for Python scripts, written by one maintainer and installed from GitHub rather than PyPI. This guide pins one reviewed commit. It is much simpler than PM2 or systemd, and testing found these behaviours, which later sections handle:

- Its commands always exit with code 0, even when they fail. Check results with `pyker list`, not with the exit code.
- It records its state in `~/.pyker`. After a reboot that state is stale, so the systemd unit in section 6 deletes it before starting.
- Its own start-on-boot feature uses a *user* systemd service that needs a login session. A system user like `runner` has none, so this guide starts Pyker from a normal systemd service instead.
- `pyker stop` can print a Python traceback when it stops a process that Pyker's watcher restarted earlier. The process does stop.
- It rotates logs only when a process starts, so section 12 adds `logrotate`.

---

## 1. Prerequisites

- **Python 3.12** with `venv`, plus Git. Ubuntu 24.04 (used on EC2) ships Python 3.12, so this guide uses 3.12 everywhere: laptop, CodeBuild, EC2, Docker and GitHub Actions. Run the code locally on **Linux, macOS or WSL**.
- **Node.js 24 LTS** and npm, for the React frontend only. The server needs no Node.js.
- A GitHub account and an AWS account. Use one AWS Region for everything. The examples use `ap-south-1` (Mumbai).
- A domain whose DNS is managed by **Cloudflare**. HTTPS is necessary because the access token travels with every request.
- Later: Vercel, DigitalOcean and **Docker Hub** accounts, plus Docker, `kubectl`, `doctl`, and Helm.
- AWS and DigitalOcean resources can cost money. Set a billing alert before you start.

Replace these placeholders as you go:

| Placeholder | Meaning |
|---|---|
| `coderunner.example.com` | EC2 domain |
| `api.example.com` | Kubernetes API domain |
| `YOUR_GITHUB_USER` | GitHub username |
| `YOUR-PROJECT.vercel.app` | Vercel production domain |
| `ARTIFACT_BUCKET` | S3 bucket used by CodePipeline |
| `DOCKERHUB_USER` | Docker Hub username (lowercase) |
| `you@example.com` | Email for your Let's Encrypt account |

---

## 2. Create the project

```text
code-runner/
├── .gitignore
├── appspec.yml
├── buildspec.yml
├── client/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js
│   └── src/            App.jsx, main.jsx, styles.css
├── server/
│   ├── requirements.txt
│   ├── app.py          routes, token check, request limits
│   ├── runner.py       starts the Python child process
│   ├── serve.py        entry point that Pyker runs (Waitress)
│   ├── make_token.py   creates a token and its hash
│   ├── test_runner.py, test_app.py
│   ├── Dockerfile
│   └── .dockerignore
├── deploy/             Caddyfile, systemd units for Pyker and the firewall, firewall script
├── scripts/            CodeDeploy hooks
├── k8s/                api.yaml, ingress.yaml, traefik-values.yaml
│   └── easy/           cluster-issuer.yaml, ingress.yaml, redirect.yaml
└── .github/workflows/  deploy-api.yml (section 15.14)
```

```bash
python3 --version   # Python 3.12.x
node -v             # v24.x
mkdir -p code-runner/{server,client/src,deploy,scripts,k8s/easy,.github/workflows}
cd code-runner
```

`.gitignore`

```text
node_modules/
dist/
.venv/
__pycache__/
server/wheels/
.env
.env.*
*.log
```

---

## 3. Backend

`server/requirements.txt` (versions that were current when this guide was written; update them on purpose, not by accident)

```text
Flask==3.1.3
Flask-Limiter==4.1.1
Flask-Cors==6.0.5
waitress==3.0.2
```

```bash
python3 -m venv server/.venv
source server/.venv/bin/activate        # on Windows, use WSL instead
pip install -r server/requirements.txt
```

| Package | Job |
|---|---|
| Flask | The web framework |
| Waitress | The production web server. Flask's built-in server is for development only |
| Flask-Limiter | The rate limit, kept in memory |
| Flask-Cors | Allows your Vercel origin to call the API |

### `server/runner.py`: starts the Python process

The code goes to the child through **stdin**, so there are no temp files for the program and no shell. `Popen` receives an argument list, which prevents shell injection.

#### Where is the code sent to the child process?

**`Popen()` does not receive the code.** It only starts an empty Python process. The `-` argument tells that process to read its program from standard input. The code is sent afterwards, in the middle of the function:

```python
child.stdin.write(code.encode("utf-8"))
child.stdin.close()
```

`stdin=PIPE, stdout=PIPE, stderr=PIPE` creates three pipes between the API process and the child. `write()` puts the program into the first pipe, and `close()` ends it. This is the programmatic form of:

```bash
echo 'print(6 * 7)' | python3 -        # prints 42
```

The full path of one run:

| Step | Where | What happens |
|---|---|---|
| 1 | `App.jsx` | `body: JSON.stringify({ code })` sends the textarea text to `POST /api/run` |
| 2 | `app.py` | `request.get_json()` parses it, and `data.get("code")` reads it |
| 3 | `app.py` | `runner(code)` passes the string to `run_code` |
| 4 | `runner.py` | `subprocess.Popen([sys.executable, "-I", "-S", "-B", "-u", "-"], ...)` starts Python, which waits for input |
| 5 | `runner.py` | `resource.prlimit()` applies the memory, CPU, file and process limits to the waiting child |
| 6 | `runner.py` | **`child.stdin.write(code)` sends the code** and `close()` ends the input |
| 7 | child process | Reads until the pipe closes, then runs the program |
| 8 | `runner.py` | Two reader threads collect stdout and stderr, and stop at 64 KB |
| 9 | `runner.py` → `app.py` → browser | After the child exits, `run_code` returns a dict and `jsonify` sends it |

The limits in step 5 are applied **after the child starts but before it receives any code**. The child is blocked on stdin, so no user code has run yet. This avoids `preexec_fn`, which Python documents as unsafe in programs that use threads, like this one.

The options in step 4:

| Option | Effect |
|---|---|
| `-I` | Isolated mode: ignores `PYTHON*` variables and the user site directory |
| `-S` | Does not load `site-packages`, so the program cannot `import flask` or the other libraries of the API |
| `-B` | Writes no `.pyc` files |
| `-u` | Unbuffered output, so text printed before a timeout is not lost |
| `env={}` | The API's environment variables are not passed on |

The program can still use the whole standard library, such as `os`, `socket` and `subprocess`. Section 0 explains what that means.

```python
"""Runs one submitted Python program in a separate, limited process."""

import os
import signal
import subprocess
import sys
import tempfile
import threading
import time

try:
    import resource  # Linux and macOS only
except ImportError:  # pragma: no cover
    resource = None

TIMEOUT_SECONDS = 5
MAX_OUTPUT_BYTES = 64 * 1024

# Limits for the child process. Only some platforms support them: see HAS_LIMITS.
LIMITS = {
    "RLIMIT_AS": 256 * 1024 * 1024,  # address space (memory)
    "RLIMIT_CPU": TIMEOUT_SECONDS,   # CPU seconds
    "RLIMIT_FSIZE": 1024 * 1024,     # largest file it may write
    "RLIMIT_NOFILE": 64,             # open files
    "RLIMIT_NPROC": 64,              # processes of this user, so fork bombs stop early
    "RLIMIT_CORE": 0,                # no core dumps
}

# resource.prlimit exists on Linux only
HAS_LIMITS = resource is not None and hasattr(resource, "prlimit")


def _apply_limits(pid):
    for name, value in LIMITS.items():
        resource.prlimit(pid, getattr(resource, name), (value, value))


def run_code(code):
    """Run `code` as a Python program and return the result as a dict."""
    started = time.monotonic()
    state = {"bytes": 0, "truncated": False, "timed_out": False}
    chunks = {"stdout": [], "stderr": []}
    lock = threading.Lock()

    with tempfile.TemporaryDirectory(prefix="run-") as workdir:
        try:
            child = subprocess.Popen(
                # -I isolated mode: ignore PYTHON* variables and the user's site directory
                # -S do not load site-packages: the code cannot import this app's libraries
                # -B no .pyc files   -u unbuffered output   "-" read the program from stdin
                [sys.executable, "-I", "-S", "-B", "-u", "-"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=workdir,
                env={},                  # never pass the API's environment to user code
                bufsize=0,
                close_fds=True,
                start_new_session=True,  # own process group, so we can kill all of it
            )
        except OSError as err:
            return _result("", f"Could not start the runner: {err}", None, None, state, started)

        def kill_group():
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass  # already gone

        # The child is waiting for its program on stdin, so no user code has run yet.
        # Apply the limits now, before sending the code.
        if HAS_LIMITS:
            try:
                _apply_limits(child.pid)
            except OSError as err:
                kill_group()
                child.wait()
                return _result("", f"Could not apply limits: {err}", None, None, state, started)

        def pump(stream, name):
            while True:
                data = stream.read(8192)
                if not data:
                    return
                with lock:
                    room = MAX_OUTPUT_BYTES - state["bytes"]
                    if len(data) > room:
                        state["truncated"] = True
                        kill_group()
                    part = data[: max(room, 0)]
                    state["bytes"] += len(part)
                    chunks[name].append(part)

        readers = [
            threading.Thread(target=pump, args=(child.stdout, "stdout"), daemon=True),
            threading.Thread(target=pump, args=(child.stderr, "stderr"), daemon=True),
        ]
        for reader in readers:
            reader.start()

        def on_timeout():
            state["timed_out"] = True
            kill_group()

        timer = threading.Timer(TIMEOUT_SECONDS, on_timeout)
        timer.start()
        try:
            # THE CODE IS SENT HERE: write it to the child's stdin, then close the pipe.
            # Closing it (EOF) tells Python the program is complete, so it starts running.
            try:
                child.stdin.write(code.encode("utf-8"))
                child.stdin.close()
            except (BrokenPipeError, OSError):
                pass  # the child exited before reading everything

            child.wait()
        finally:
            timer.cancel()
            kill_group()  # anything the program left behind in its process group
            for reader in readers:
                reader.join(timeout=1)
            for stream in (child.stdout, child.stderr):
                try:
                    stream.close()
                except OSError:
                    pass

        signal_name = None
        exit_code = child.returncode
        if exit_code is not None and exit_code < 0:
            signal_name = signal.Signals(-exit_code).name
            exit_code = None

        join = lambda name: b"".join(chunks[name]).decode("utf-8", errors="replace")
        return _result(join("stdout"), join("stderr"), exit_code, signal_name, state, started)


def _result(stdout, stderr, exit_code, signal_name, state, started):
    return {
        "stdout": stdout,
        "stderr": stderr,
        "exitCode": exit_code,
        "signal": signal_name,
        "timedOut": state["timed_out"],
        "truncated": state["truncated"],
        "durationMs": round((time.monotonic() - started) * 1000),
    }
```

### `server/app.py`: routes and request limits

```python
"""Flask routes, access token check, request limits."""

import hashlib
import hmac
import re
import threading

from flask import Flask, jsonify, request
from flask_cors import CORS
from flask_limiter import Limiter
from flask_limiter.errors import RateLimitExceeded
from flask_limiter.util import get_remote_address
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix

from runner import run_code

MAX_CONCURRENT = 2
HEX64 = re.compile(r"[0-9a-f]{64}")


def create_app(run_token_sha256="", allowed_origins=(), runner=run_code):
    """run_token_sha256: SHA-256 (hex) of the access token. Empty = no token (local development only)."""
    run_token_sha256 = run_token_sha256.strip().lower()
    if run_token_sha256 and not HEX64.fullmatch(run_token_sha256):
        raise ValueError("RUN_TOKEN_SHA256 must be 64 hex characters")

    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = 20 * 1024
    app.json.sort_keys = False
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1)  # exactly one proxy (Caddy or Traefik) in front of us

    if allowed_origins:
        CORS(app, origins=list(allowed_origins), methods=["GET", "POST"],
             allow_headers=["Authorization", "Content-Type"], max_age=600)

    limiter = Limiter(get_remote_address, app=app, storage_uri="memory://", headers_enabled=True)
    slots = threading.BoundedSemaphore(MAX_CONCURRENT)

    def token_ok():
        if not run_token_sha256:
            return True  # local development only
        header = request.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        given = hashlib.sha256(header[7:].encode("utf-8")).hexdigest()
        return hmac.compare_digest(given, run_token_sha256)

    @app.get("/api/health")
    def health():
        return jsonify(ok=True)

    @app.post("/api/run")
    @limiter.limit("20 per minute")  # counts every request, including rejected ones
    def run():
        if not token_ok():
            return jsonify(error="Invalid or missing access token"), 401
        data = request.get_json(silent=True)
        code = data.get("code") if isinstance(data, dict) else None
        if not isinstance(code, str) or not code.strip():
            return jsonify(error='"code" must be a non-empty string'), 400
        if not slots.acquire(blocking=False):
            return jsonify(error="Runner is busy. Try again shortly."), 429
        try:
            return jsonify(runner(code))
        finally:
            slots.release()

    @app.errorhandler(RateLimitExceeded)
    def too_many(_err):
        return jsonify(error="Too many requests. Wait a minute."), 429

    @app.errorhandler(HTTPException)
    def http_error(err):
        return jsonify(error=err.name), err.code

    @app.errorhandler(Exception)
    def unexpected(err):
        app.logger.exception("Unhandled error", exc_info=err)
        return jsonify(error="Internal error"), 500

    return app
```

Why `ProxyFix(x_for=1)`: exactly one proxy (Caddy or Traefik) sits in front of Flask. It adds the visitor's address at the **end** of `X-Forwarded-For`, and `ProxyFix` reads that last entry, so a visitor cannot fake an address by sending their own header. The rate limit uses this address.

### `server/serve.py`: startup

Pyker runs a **script**, not a command like `gunicorn app:app`. So this file starts Waitress itself. It also reads `/etc/coderunner.env` on its own, because the environment of the process that starts it is not a reliable place for settings: CodeDeploy, systemd and Pyker's watcher each start it with a different environment.

```python
"""Starts the API with Waitress. Pyker runs a Python script, so this file is the entry point."""

import logging
import os
import signal
import sys

from waitress import serve

import runner
from app import HEX64, create_app


def load_env_file(path):
    """Read KEY=VALUE lines. Real environment variables win over the file."""
    if not path or not os.path.isfile(path):
        return
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                os.environ.setdefault(key.strip(), value.strip())


def main():
    # Pyker passes on only the environment of whoever started it, so read the file ourselves.
    load_env_file(os.environ.get("ENV_FILE", "/etc/coderunner.env"))

    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "3001"))
    token_hash = os.environ.get("RUN_TOKEN_SHA256", "").strip().lower()
    origins = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
    production = os.environ.get("APP_ENV") == "production"

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    log = logging.getLogger("coderunner")

    if production and not HEX64.fullmatch(token_hash):
        sys.exit("RUN_TOKEN_SHA256 (64 hex characters) is required in production")
    if not runner.HAS_LIMITS:
        if production:
            sys.exit("Production needs Linux: memory, CPU and process limits are unavailable here")
        log.warning("Resource limits are unavailable on this OS. Run only your own code.")

    app = create_app(run_token_sha256=token_hash, allowed_origins=origins)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # Waitress shuts down on SystemExit

    log.info("API listening on http://%s:%s", host, port)
    serve(
        app,
        host=host,
        port=port,
        threads=4,
        ident="api",
        max_request_body_size=64 * 1024,  # Waitress buffers whole bodies, so cap them early
        channel_timeout=30,
    )


if __name__ == "__main__":
    main()
```

Waitress keeps the whole request body in memory (or in a temporary file) before Flask sees it, so `max_request_body_size` rejects large bodies early. In production the server refuses to start without a valid token hash, or on a system without Linux resource limits.

### `server/make_token.py`: create a token and its hash

```python
"""Prints a new access token and the SHA-256 hash the server needs."""

import hashlib
import secrets

token = secrets.token_hex(32)
print(f"TOKEN={token}")
print(f"RUN_TOKEN_SHA256={hashlib.sha256(token.encode()).hexdigest()}")
```

```bash
python3 server/make_token.py
```

`TOKEN` is what you type into the web page. `RUN_TOKEN_SHA256` is what the server and Kubernetes get.

### Tests

CodeBuild runs these tests, and a failing test stops the release.

`server/test_runner.py`

```python
import os
import sys
import unittest

import runner
from runner import MAX_OUTPUT_BYTES, run_code


class RunnerTests(unittest.TestCase):
    def test_runs_code_and_captures_stdout(self):
        r = run_code("print(6 * 7)")
        self.assertEqual(r["stdout"], "42\n")
        self.assertEqual(r["exitCode"], 0)
        self.assertIsNone(r["signal"])

    def test_reports_errors(self):
        r = run_code("raise ValueError('boom')")
        self.assertEqual(r["exitCode"], 1)
        self.assertIn("ValueError: boom", r["stderr"])

    def test_reports_syntax_errors(self):
        r = run_code("print(")
        self.assertEqual(r["exitCode"], 1)
        self.assertIn("SyntaxError", r["stderr"])

    def test_unicode_output(self):
        self.assertEqual(run_code("print('héllo ✓')")["stdout"], "héllo ✓\n")

    def test_kills_infinite_loops(self):
        r = run_code("while True: pass")
        self.assertTrue(r["timedOut"])

    def test_keeps_output_written_before_the_timeout(self):
        r = run_code("print('before', flush=True)\nwhile True: pass")
        self.assertTrue(r["timedOut"])
        self.assertEqual(r["stdout"], "before\n")

    def test_caps_output(self):
        r = run_code("while True: print('x' * 1000)")
        self.assertTrue(r["truncated"])
        self.assertLessEqual(len(r["stdout"].encode()), MAX_OUTPUT_BYTES)

    def test_empty_environment(self):
        os.environ["RUN_TOKEN_SHA256"] = "secret-value"
        r = run_code("import os; print(sorted(os.environ))")
        # Python itself may add LC_CTYPE when it switches the C locale to UTF-8
        self.assertIn(r["stdout"], ("[]\n", "['LC_CTYPE']\n"))

    def test_cannot_import_the_apps_libraries(self):
        r = run_code("import flask")
        self.assertIn("ModuleNotFoundError", r["stderr"])

    def test_runs_in_a_temporary_directory_that_is_removed(self):
        r = run_code("import os; open('f.txt', 'w').write('x'); print(os.getcwd())")
        self.assertFalse(os.path.exists(r["stdout"].strip()))

    def test_survives_a_program_that_closes_stdin(self):
        r = run_code("import sys; sys.stdin.close(); print('ok')")
        self.assertEqual(r["stdout"], "ok\n")


@unittest.skipUnless(runner.HAS_LIMITS, "resource limits need Linux")
class LimitTests(unittest.TestCase):
    def test_memory_limit(self):
        r = run_code("x = bytearray(600 * 1024 * 1024); print('allocated')")
        self.assertIn("MemoryError", r["stderr"])

    def test_file_size_limit(self):
        r = run_code("open('big', 'wb').write(b'x' * (5 * 1024 * 1024))")
        self.assertNotEqual(r["exitCode"], 0)

    @unittest.skipIf(os.geteuid() == 0, "root is not subject to the process limit")
    def test_process_limit_stops_fork_bombs(self):
        code = (
            "import os, time\n"
            "n = 0\n"
            "for _ in range(300):\n"
            "    try:\n"
            "        if os.fork() == 0:\n"
            "            time.sleep(30); os._exit(0)\n"
            "        n += 1\n"
            "    except OSError:\n"
            "        break\n"
            "print(n)\n"
        )
        r = run_code(code)
        self.assertLess(int(r["stdout"].strip()), 300)


if __name__ == "__main__":
    unittest.main()
```

`server/test_app.py`

```python
import hashlib
import threading
import unittest

from app import create_app

TOKEN = "t" * 40
HASH = hashlib.sha256(TOKEN.encode()).hexdigest()
FAKE = {"stdout": "42\n", "stderr": "", "exitCode": 0, "signal": None,
        "timedOut": False, "truncated": False, "durationMs": 1}
ORIGIN = "https://app.example.com"


def make(**kw):
    kw.setdefault("run_token_sha256", HASH)
    kw.setdefault("runner", lambda code: FAKE)
    return create_app(**kw).test_client()


def post(client, body=None, token=TOKEN, **kw):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    headers.update(kw.pop("headers", {}))
    return client.post("/api/run", json=body if body is not None else {"code": "print(1)"},
                       headers=headers, **kw)


class AppTests(unittest.TestCase):
    def test_health(self):
        self.assertEqual(make().get("/api/health").get_json(), {"ok": True})

    def test_runs_code_with_a_valid_token(self):
        r = post(make())
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["stdout"], "42\n")

    def test_rejects_missing_and_wrong_tokens(self):
        c = make()
        self.assertEqual(post(c, token=None).status_code, 401)
        self.assertEqual(post(c, token="wrong").status_code, 401)

    def test_the_hash_is_not_a_valid_token(self):
        self.assertEqual(post(make(), token=HASH).status_code, 401)

    def test_no_token_needed_when_none_is_configured(self):
        self.assertEqual(post(make(run_token_sha256=""), token=None).status_code, 200)

    def test_rejects_a_bad_hash_setting(self):
        with self.assertRaises(ValueError):
            create_app(run_token_sha256="not-a-hash")

    def test_rejects_bad_bodies(self):
        c = make()
        for body in ({}, {"code": ""}, {"code": "  "}, {"code": 5}, [1]):
            self.assertEqual(post(c, body=body).status_code, 400, body)
        r = c.post("/api/run", data="{oops", content_type="application/json",
                   headers={"Authorization": f"Bearer {TOKEN}"})
        self.assertEqual(r.status_code, 400)

    def test_rejects_large_bodies(self):
        r = post(make(), body={"code": "x" * 30_000})
        self.assertEqual(r.status_code, 413)

    def test_limits_concurrent_runs(self):
        entered, release = threading.Semaphore(0), threading.Event()

        def slow(code):
            entered.release()
            release.wait(5)
            return FAKE

        c = make(runner=slow)
        threads = [threading.Thread(target=post, args=(c,)) for _ in range(2)]
        for t in threads:
            t.start()
        for _ in threads:
            self.assertTrue(entered.acquire(timeout=5))  # both slots are now taken
        busy = post(c)
        release.set()
        for t in threads:
            t.join()
        self.assertEqual(busy.status_code, 429)
        self.assertIn("busy", busy.get_json()["error"])

    def test_rate_limit_counts_all_requests_and_sends_headers(self):
        c = make()
        first = post(c, token="wrong")
        self.assertEqual(first.status_code, 401)
        self.assertIn("X-RateLimit-Remaining", first.headers)
        for _ in range(19):
            post(c, token="wrong")
        r = post(c)
        self.assertEqual(r.status_code, 429)
        self.assertEqual(r.get_json()["error"], "Too many requests. Wait a minute.")

    def test_rate_limit_is_per_client_address(self):
        c = make()
        for _ in range(20):
            post(c, headers={"X-Forwarded-For": "1.1.1.1"})
        self.assertEqual(post(c, headers={"X-Forwarded-For": "1.1.1.1"}).status_code, 429)
        self.assertEqual(post(c, headers={"X-Forwarded-For": "2.2.2.2"}).status_code, 200)

    def test_visitors_cannot_fake_their_address(self):
        c = make()  # the proxy appends the real address LAST; earlier entries are ignored
        for i in range(20):
            post(c, headers={"X-Forwarded-For": f"9.9.9.{i}, 1.1.1.1"})
        r = post(c, headers={"X-Forwarded-For": "9.9.9.99, 1.1.1.1"})
        self.assertEqual(r.status_code, 429)

    def test_cors_allows_only_listed_origins(self):
        c = make(allowed_origins=[ORIGIN])
        ok = c.get("/api/health", headers={"Origin": ORIGIN})
        self.assertEqual(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN)
        bad = c.get("/api/health", headers={"Origin": "https://evil.example"})
        self.assertNotIn("Access-Control-Allow-Origin", bad.headers)

    def test_cors_is_off_without_origins(self):
        r = make().get("/api/health", headers={"Origin": ORIGIN})
        self.assertNotIn("Access-Control-Allow-Origin", r.headers)

    def test_preflight(self):
        c = make(allowed_origins=[ORIGIN])
        r = c.options("/api/run", headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                                           "Access-Control-Request-Headers": "authorization,content-type"})
        self.assertEqual(r.headers.get("Access-Control-Allow-Origin"), ORIGIN)
        self.assertIn("authorization", r.headers.get("Access-Control-Allow-Headers", "").lower())

    def test_unknown_paths_and_methods_return_json(self):
        c = make()
        self.assertEqual(c.get("/").get_json(), {"error": "Not Found"})
        self.assertEqual(c.get("/api/run").status_code, 405)

    def test_runner_crash_returns_a_generic_error(self):
        def boom(code):
            raise RuntimeError("secret detail")
        c = create_app(run_token_sha256=HASH, runner=boom)
        c.testing = False
        r = post(c.test_client())
        self.assertEqual(r.status_code, 500)
        self.assertEqual(r.get_json(), {"error": "Internal error"})


if __name__ == "__main__":
    unittest.main()
```

### API contract

`POST /api/run` with `Authorization: Bearer <token>` and the body `{ "code": "print(1)" }` returns:

```json
{ "stdout": "1\n", "stderr": "", "exitCode": 0, "signal": null, "timedOut": false, "truncated": false, "durationMs": 40 }
```

`GET /api/health` returns `{ "ok": true }`. Programs are ordinary Python scripts that can use the standard library, subject to the restrictions above. The response has the same fields as in the Express edition, so the frontend needs no change.

---

## 4. Frontend

`client/package.json` (npm adds the dependencies)

```json
{
  "name": "code-runner-client",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview"
  }
}
```

```bash
cd client
npm install react react-dom
npm install -D vite @vitejs/plugin-react
cd ..
```

`client/index.html`

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Code Runner</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
```

`client/vite.config.js`

```js
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:3001' } },
});
```

`client/src/main.jsx`

```jsx
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
```

`client/src/App.jsx`

The user types the token into the page. **Never put it in a `VITE_` variable**: those are compiled into the public JavaScript.

```jsx
import { useState } from 'react';

// Empty = same origin (Vite proxy locally, Caddy on EC2). Set on Vercel.
const API_URL = import.meta.env.VITE_API_URL ?? '';

export default function App() {
  const [code, setCode] = useState("print('Hello from Python', 6 * 7)");
  const [token, setToken] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);

  async function run() {
    setRunning(true);
    setError('');
    setResult(null);
    try {
      const res = await fetch(`${API_URL}/api/run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
      setResult(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <main>
      <h1>Python Code Runner</h1>

      <label htmlFor="token">Access token (not needed locally)</label>
      <input id="token" type="password" value={token} onChange={(e) => setToken(e.target.value)} />

      <label htmlFor="code">Code</label>
      <textarea
        id="code"
        rows={14}
        spellCheck={false}
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />

      <button onClick={run} disabled={running || !code.trim()}>
        {running ? 'Running…' : 'Run'}
      </button>

      {error && <p className="error" role="alert">{error}</p>}

      {result && (
        <section aria-live="polite">
          <p>
            Exit code: {result.exitCode ?? 'none'} · {result.durationMs} ms
            {result.timedOut && ' · timed out'}
            {result.truncated && ' · output truncated'}
          </p>
          <pre>{result.stdout || '(no stdout)'}</pre>
          {result.stderr && <pre className="error">{result.stderr}</pre>}
        </section>
      )}
    </main>
  );
}
```

`client/src/styles.css`

```css
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 24px 16px; }
label { display: block; margin: 12px 0 4px; }
input, textarea { box-sizing: border-box; width: 100%; padding: 8px; }
textarea, pre { font-family: ui-monospace, monospace; font-size: 14px; }
button { margin-top: 12px; padding: 8px 24px; }
pre { padding: 12px; border: 1px solid #8886; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
.error { color: #d33; }
```

---

## 5. Run and test locally

```bash
# Terminal 1 (stop with Ctrl+C)
cd server && source .venv/bin/activate && python serve.py

# Terminal 2
cd client && npm run dev
```

Open <http://localhost:5173> and click **Run**. Locally, no token is needed and the API listens only on `127.0.0.1`. The EC2 firewall does not exist on your laptop, so user code **can use your network** and read your files. Run only your own code. On macOS the memory, CPU and process limits are not available and the server prints a warning.

```bash
curl -s http://127.0.0.1:3001/api/run \
  -H 'Content-Type: application/json' \
  -d '{"code":"import sys; print(sys.version)"}'

cd server && python -m unittest -v     # 31 tests; takes about 10 s
cd .. && npm run build --prefix client
```

On Linux as a normal user all tests run. As `root` (as in CodeBuild), the fork-bomb test is skipped because root is not subject to the process limit. On macOS the resource-limit tests are skipped.

---

## 6. Deployment files

Create all of these before the first push.

### `buildspec.yml` (CodeBuild, repository root)

```yaml
version: 0.2

phases:
  install:
    runtime-versions:
      python: 3.12
      nodejs: 24
  pre_build:
    commands:
      - python --version
      - node -v
      - python -m venv /tmp/venv
      - /tmp/venv/bin/pip install -r server/requirements.txt
      - npm ci --prefix client
  build:
    commands:
      - /tmp/venv/bin/python -m unittest discover -v -s server
      - npm run build --prefix client
  post_build:
    commands:
      # post_build also runs after a failed build, so stop here if it failed
      - test "$CODEBUILD_BUILD_SUCCEEDING" = "1"
      # The server installs these exact wheels, so deployment needs no internet access
      - /tmp/venv/bin/pip download --only-binary=:all: -r server/requirements.txt -d server/wheels

artifacts:
  files:
    - appspec.yml
    - scripts/**/*
    - deploy/**/*
    - server/app.py
    - server/runner.py
    - server/serve.py
    - server/requirements.txt
    - server/wheels/**/*
    - client/dist/**/*

cache:
  paths:
    - /root/.cache/pip/**/*
    - /root/.npm/**/*
```

CodeBuild installs the libraries, runs the tests, builds the frontend, and then **downloads the exact wheel files** (`pip download`) into the artifact. EC2 installs from those files without internet access. All four libraries and their dependencies have ready-made wheels for Linux x86_64 and Python 3.12, which CodeBuild and the EC2 instance both use. If you change the CPU type or Python version on one side, change it on the other.

### `appspec.yml` (CodeDeploy, repository root)

```yaml
version: 0.0
os: linux
files:
  - source: /
    destination: /opt/coderunner
file_exists_behavior: OVERWRITE
hooks:
  ApplicationStop:
    - location: scripts/stop.sh
      timeout: 60
      runas: root
  AfterInstall:
    - location: scripts/after_install.sh
      timeout: 120
      runas: root
  ApplicationStart:
    - location: scripts/start.sh
      timeout: 120
      runas: root
  ValidateService:
    - location: scripts/validate.sh
      timeout: 120
      runas: root
```

### CodeDeploy hooks

`scripts/stop.sh`

```bash
#!/bin/bash
set -euo pipefail
cd /
# Succeed even if the service is not installed or not running yet
systemctl stop coderunner || true
```

`scripts/after_install.sh`

```bash
#!/bin/bash
set -euo pipefail
cd /opt/coderunner
# Rebuild the virtual environment from the wheels that CodeBuild downloaded (no internet needed)
python3 -m venv --clear venv
venv/bin/pip install --no-index --find-links server/wheels -r server/requirements.txt
# Code is owned by root: the "runner" user can read it but never modify it
chown -R root:root /opt/coderunner
chmod -R u=rwX,go=rX /opt/coderunner
```

`scripts/start.sh`

```bash
#!/bin/bash
set -euo pipefail
# Apply the network lock-down first. If this fails, the deployment fails.
/usr/local/sbin/coderunner-firewall
# systemd runs Pyker, so the API belongs to the service and not to the CodeDeploy agent
systemctl restart coderunner
```

`scripts/validate.sh`

```bash
#!/bin/bash
set -euo pipefail
cd /

# 1. The "runner" user must NOT be able to reach EC2 instance metadata.
#    curl exits 0 on any HTTP reply (even 401), which would mean it is reachable.
if sudo -u runner curl -s --max-time 3 -o /dev/null http://169.254.169.254/; then
  echo "SECURITY: runner can reach instance metadata" >&2
  exit 1
fi

# 2. Show Pyker's view in the deployment log (informational only: Pyker always exits 0).
sudo -u runner -H pyker list

# 3. The API must answer.
for _ in $(seq 1 20); do
  if curl -fsS --max-time 3 http://127.0.0.1:3001/api/health; then
    exit 0
  fi
  sleep 2
done
echo "API health check failed" >&2
exit 1
```

```bash
chmod +x scripts/*.sh
```

### `deploy/coderunner.service` (systemd starts Pyker)

```ini
[Unit]
Description=Code runner API (Flask, run in the background by Pyker)
Requires=coderunner-firewall.service
After=network.target coderunner-firewall.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=runner
Group=runner
WorkingDirectory=/opt/coderunner/server
# Pyker keeps its state in ~/.pyker. After a reboot that state is stale, so start clean.
ExecStartPre=-/usr/bin/rm -f /home/runner/.pyker/processes.json /home/runner/.pyker/watcher.pid
ExecStart=/usr/local/bin/pyker start coderunner-api /opt/coderunner/server/serve.py --venv /opt/coderunner/venv --auto-restart
# "-" ignores errors: Pyker can print a traceback when it stops a process that its watcher restarted
ExecStop=-/usr/local/bin/pyker stop coderunner-api
TimeoutStopSec=20

NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=/home/runner

[Install]
WantedBy=multi-user.target
```

How the pieces fit:

| Piece | Job |
|---|---|
| systemd (`coderunner.service`) | Starts the app at boot, after the firewall. Stopping the service also ends Pyker's watcher |
| Pyker | Runs `serve.py` in the background with the virtual environment's Python, writes the log, and its watcher restarts the API within a few seconds if it crashes |
| `serve.py` | Reads the settings and starts Waitress |

The service uses `Type=oneshot` with `RemainAfterExit=yes`, because `pyker start` returns right away and leaves the API running. systemd keeps those leftover processes in the service and ends them on `stop`. CodeDeploy then starts everything with `systemctl restart coderunner`, so the app does not belong to the CodeDeploy agent.

Pyker commands you will use (run them as `runner`, from section 12):

| Command | What it does |
|---|---|
| `pyker list` | Shows whether the API is running |
| `pyker info coderunner-api` | PID, memory, log file, virtual environment, auto-restart |
| `pyker logs coderunner-api -n 100` | Last 100 log lines. Add `-f` to follow |
| `pyker stop coderunner-api` | Stops it, and the watcher does not bring it back |

Use `systemctl restart coderunner` to restart. It clears Pyker's state first.
### `deploy/coderunner-firewall.sh`

The child process has the same user ID as the API, so one rule covers both. The API needs no outbound connections. **If you later add a database or an external API, move code execution into a separate service and user** instead of removing this rule.

```bash
#!/bin/bash
# Block every NEW outbound connection made by the "runner" user (the API and the
# code it runs): internet, localhost (Caddy admin API) and EC2 metadata.
# Replies to incoming requests from Caddy are still allowed.
set -euo pipefail
for ipt in iptables ip6tables; do
  rule=(OUTPUT -m owner --uid-owner runner -m conntrack --ctstate NEW -j REJECT)
  "$ipt" -C "${rule[@]}" 2>/dev/null || "$ipt" -I "${rule[@]}"
done
```

### `deploy/coderunner-firewall.service`

```ini
[Unit]
Description=Block outbound network access for the code runner user
After=network-pre.target
Before=coderunner.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/coderunner-firewall
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
```

### `deploy/Caddyfile`

Change the domain. Caddy gets and renews the TLS certificate automatically.

```text
coderunner.example.com {
	encode zstd gzip

	handle /api/* {
		reverse_proxy 127.0.0.1:3001
	}

	handle {
		root * /opt/coderunner/client/dist
		try_files {path} /index.html
		file_server
	}
}
```

The files for `server/Dockerfile` and `k8s/` are in sections 14 and 15. The Caddyfile above is for EC2 only. On Kubernetes, Traefik takes over the reverse proxy role.

---

## 7. Push to GitHub

Create an empty repository named `code-runner` on GitHub (no README), then run:

```bash
git init -b main
git add .
git update-index --chmod=+x scripts/*.sh deploy/coderunner-firewall.sh
git status        # check: no .env files, .venv, wheels or dist
git commit -m "Code runner with AWS deployment"
git remote add origin https://github.com/YOUR_GITHUB_USER/code-runner.git
git push -u origin main
```

Commit `client/package-lock.json`, because `npm ci` requires it. On Windows, add a `.gitattributes` file containing `*.sh text eol=lf` before `git add`. CRLF line endings break the hook scripts.

---

## 8. AWS: IAM roles and EC2

### 8.1 EC2 instance role

IAM → Roles → Create role → trusted service **EC2**.

- Name: `coderunner-ec2-role`
- Attach `AmazonSSMManagedInstanceCore`. It lets you connect with Session Manager.
- In section 11 you will add read access to the artifact bucket.

Give this role nothing else.

### 8.2 CodeDeploy service role

IAM → Roles → Create role → **CodeDeploy** (the EC2/On-Premises use case).

- Name: `coderunner-codedeploy-role`
- Policy: `AWSCodeDeployRole`

### 8.3 Launch the instance

| Setting | Value |
|---|---|
| Name | `coderunner` |
| AMI | Ubuntu Server **24.04 LTS**, 64-bit x86 |
| Type | `t3.small` (suggested starting size) |
| IAM instance profile | `coderunner-ec2-role` |
| Storage | 20 GB gp3 |
| Metadata (Advanced details) | Enabled, **IMDSv2 required**, hop limit **1** |
| Tag | `Name` = `coderunner` (CodeDeploy finds the instance by this) |

Security group inbound rules:

| Port | Source | Purpose |
|---|---|---|
| 80 TCP | Anywhere | Certificate checks and HTTPS redirect |
| 443 TCP | Anywhere | HTTPS |
| 22 TCP | **My IP** only | SSH. Leave it out if you use Session Manager |

Do **not** open port 3001.

### 8.4 Static IP and DNS

1. EC2 → Elastic IPs → Allocate, then associate it with the instance.
2. In Cloudflare, select your domain → **DNS** → **Records** → **Add record**:

   | Type | Name | IPv4 address | Proxy status |
   |---|---|---|---|
   | A | `coderunner` | the Elastic IP | **DNS only** (grey cloud) |

3. Check it with `dig +short coderunner.example.com`. It must print the Elastic IP.

Keep it **DNS only** for this guide. With the proxy on (orange cloud), the rate limit sees Cloudflare's addresses instead of your visitors'.

---

## 9. Prepare the server (one time)

Connect with Session Manager (then run `sudo -iu ubuntu`) or SSH:

```bash
ssh -i your-key.pem ubuntu@YOUR_ELASTIC_IP
```

### 9.1 System packages and Python 3.12

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl wget ca-certificates gnupg python3-venv
python3 --version       # Python 3.12.x
```

The server needs no Node.js. CodeBuild builds the frontend.

### 9.2 Pyker

Pyker is installed once, in its own virtual environment, by an administrator. The `runner` user cannot change it, and the firewall stops `runner` from downloading anything. The commit below is the version this guide was tested with (Pyker 1.2.0 plus a packaging fix). Read the code before you update it.

```bash
sudo python3 -m venv /opt/pyker
sudo /opt/pyker/bin/pip install \
  "git+https://github.com/mrvi0/pyker.git@b0c43cc9efb72caf9ae9cb1e61944b76ff3e2c77"
sudo ln -s /opt/pyker/bin/pyker /usr/local/bin/pyker
pyker --help
```

### 9.3 Caddy

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

### 9.4 Runtime user and secrets

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin runner

# Creates the token and its SHA-256 hash
read -r TOKEN HASH < <(python3 -c \
  "import hashlib, secrets; t = secrets.token_hex(32); print(t, hashlib.sha256(t.encode()).hexdigest())")

sudo tee /etc/coderunner.env >/dev/null <<ENV
APP_ENV=production
HOST=127.0.0.1
PORT=3001
RUN_TOKEN_SHA256=$HASH
ALLOWED_ORIGINS=
ENV
sudo chown root:runner /etc/coderunner.env
sudo chmod 640 /etc/coderunner.env
echo "Save this token in your password manager: $TOKEN"
unset TOKEN HASH
```

The file holds only the hash. The server cannot show you the token again, so if you lose it, repeat this step with a new one and restart the service.

Never add `runner` to the `sudo` or `docker` groups.

### 9.5 Firewall, the app service and Caddy configuration

Clone the repository temporarily to get the config files. For a private repository, copy the files over another way, for example by pasting them with `nano`.

```bash
git clone https://github.com/YOUR_GITHUB_USER/code-runner.git ~/code-runner-setup
cd ~/code-runner-setup

# Firewall
sudo install -m 755 deploy/coderunner-firewall.sh /usr/local/sbin/coderunner-firewall
sudo install -m 644 deploy/coderunner-firewall.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now coderunner-firewall

# Must print BLOCKED
sudo -u runner curl -s --max-time 3 http://169.254.169.254/ && echo REACHABLE || echo BLOCKED

# App service: enable it for boot, but do not start it. The first deployment starts it
sudo install -m 644 deploy/coderunner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable coderunner

# Caddy (edit the domain first)
nano deploy/Caddyfile
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

The site shows no app until the first deployment. The pipeline does **not** update the firewall files, the service file or the Caddyfile in `/etc` or `/usr/local/sbin`. When you change them, copy them again by hand and run `sudo systemctl daemon-reload`. This keeps a repository push from changing the root-level protections through these files. CodeDeploy hooks still run as root, so **protect the `main` branch** and limit who can push.

### 9.6 CodeDeploy agent (2.x)

The 2.x agent is a native binary and does not need Ruby. Many older tutorials install Ruby and use the `latest/` path; 2.x uses `latestv2/`.

```bash
REGION=ap-south-1
cd /home/ubuntu
wget https://aws-codedeploy-$REGION.s3.$REGION.amazonaws.com/latestv2/install
chmod +x ./install
sudo ./install auto
sudo systemctl enable --now codedeploy-agent
systemctl status codedeploy-agent --no-pager
```

AWS listed 2.1.x as the minimum supported version when this guide was written (November 2026). Check the installed version with `dpkg -s codedeploy-agent | grep Version`.

---

## 10. CodeDeploy

CodeDeploy → Applications → **Create application**

- Name: `coderunner`
- Compute platform: **EC2/On-premises**

Inside the application, choose **Create deployment group**:

| Setting | Value |
|---|---|
| Name | `coderunner-prod` |
| Service role | `coderunner-codedeploy-role` |
| Deployment type | In-place |
| Environment | Amazon EC2 instances, tag `Name` = `coderunner` |
| Agent installation (Systems Manager) | **Never**, because you installed it in 9.6 |
| Configuration | `CodeDeployDefault.AllAtOnce` |
| Load balancer | Disabled |
| Rollback | Roll back when a deployment fails |

Check that exactly one instance matches. With one instance, expect a short interruption during each deployment.

Hook order: `ApplicationStop` → `DownloadBundle` → `BeforeInstall` → `Install` → `AfterInstall` → `ApplicationStart` → `ValidateService`. `ApplicationStop` uses the script from the **previous** successful revision, so it is skipped on the first deployment.

---

## 11. CodeBuild and CodePipeline

### 11.1 Create the pipeline

CodePipeline → **Create pipeline** → **Build custom pipeline**. Console labels can change slightly.

**Settings**

- Name: `coderunner-pipeline`
- Type: **V2**
- Execution mode: **Queued**
- Service role: New service role

**Source stage**

1. Provider: **GitHub (via GitHub App)**.
2. Choose **Connect to GitHub**, name the connection `github-coderunner`, and install the AWS Connector for GitHub app. Grant access to **only** `code-runner`.
3. Check that the connection status is **Available**. A connection created through the CLI stays **Pending** until you finish it in the console.
4. Repository: `YOUR_GITHUB_USER/code-runner`. Branch: `main`.
5. Enable the trigger on pushes to `main`.

**Build stage:** choose **AWS CodeBuild** → **Create project**

| Setting | Value |
|---|---|
| Project name | `coderunner-build` |
| Environment | Managed image, EC2 compute, container running mode |
| OS / runtime / image | Ubuntu / Standard / `aws/codebuild/standard:8.0` |
| Compute | Small, x86_64 |
| Privileged mode | Off |
| Service role | New service role |
| Buildspec | Use a buildspec file (`buildspec.yml`) |
| Logs | CloudWatch Logs enabled |

Output artifact: `BuildArtifact`. If the wizard offers a separate **Test** stage, skip it, because the tests run in the build.

**Deploy stage**

- Provider: **AWS CodeDeploy**
- Input artifact: `BuildArtifact`
- Application: `coderunner`
- Deployment group: `coderunner-prod`

Create the pipeline. The first run starts immediately.

### 11.2 Let EC2 read the artifacts

Open the pipeline settings and find the **artifact store** bucket. Then go to IAM → `coderunner-ec2-role` → Add inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:GetObjectVersion"],
      "Resource": "arn:aws:s3:::ARTIFACT_BUCKET/*"
    }
  ]
}
```

If the artifact store uses a customer-managed KMS key, also allow `kms:Decrypt` on that key. If the first Deploy stage failed before you added this policy, choose **Retry stage**.

The console creates the CodeBuild and CodePipeline roles. If the source stage reports a permissions error, check that the pipeline role allows `codeconnections:UseConnection` (older setups use `codestar-connections:UseConnection`) on your connection ARN.

---

## 12. Verify, operate, roll back

```bash
# From your laptop
curl https://coderunner.example.com/api/health

read -rs TOKEN    # paste the token
curl https://coderunner.example.com/api/run \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"import urllib.request\ntry:\n    urllib.request.urlopen(\"http://169.254.169.254/\", timeout=2)\n    print(\"BAD\")\nexcept Exception:\n    print(\"network blocked\")"}'
# stdout should be "network blocked\n"
```

Open `https://coderunner.example.com`, enter the token, and run some code. Then change the heading in `App.jsx`, push, and watch all three stages pass.

Reboot once with `sudo reboot`, then check that the site returns and that `sudo -u runner -H pyker list` shows `coderunner-api` as running.

| Task | Command (on EC2) |
|---|---|
| App status | `cd / && sudo -u runner -H pyker list` and `systemctl status coderunner --no-pager` |
| Details (PID, memory, log file) | `cd / && sudo -u runner -H pyker info coderunner-api` |
| App logs | `cd / && sudo -u runner -H pyker logs coderunner-api -n 100` (add `-f` to follow) |
| Restart (after editing `/etc/coderunner.env`) | `sudo systemctl restart coderunner` |
| Stop the app | `sudo systemctl stop coderunner` |
| Caddy logs | `sudo journalctl -u caddy -f` |
| CodeDeploy agent log | `sudo tail -f /var/log/aws/codedeploy-agent/codedeploy-agent.log` |
| Hook script log | `sudo tail -f /opt/codedeploy-agent/deployment-root/deployment-logs/codedeploy-agent-deployments.log` |

Restart and stop through `systemctl`, not with `pyker restart` or `pyker stop` alone: systemd also ends Pyker's watcher and clears its stale state. If the API crashes, the watcher restarts it within a few seconds, and the reason appears in the log.

Set up log rotation once. Pyker rotates a log only when the process starts, so a long-running API needs the system `logrotate`:

```bash
sudo tee /etc/logrotate.d/coderunner >/dev/null <<'ROTATE'
/home/runner/.pyker/logs/*.log {
  su runner runner
  weekly
  rotate 4
  compress
  missingok
  notifempty
  copytruncate
}
ROTATE
```

**Rollback:** the deployment group rolls back automatically when a hook fails. For a bug that passes the checks, run `git revert <commit>` and push.

---

## 13. Move the frontend to Vercel

1. Vercel → **Add New → Project** → import `code-runner`.
2. Set **Root Directory** to `client` and the framework preset to **Vite** (build `npm run build`, output `dist`).
3. In the project settings, select Node.js **24.x**.
4. Add the environment variable `VITE_API_URL` = `https://coderunner.example.com` (no trailing slash) for Production.
5. Deploy and note the production domain.
6. On EC2, allow that exact origin (no path or trailing slash):

```bash
sudo sed -i 's|^ALLOWED_ORIGINS=.*|ALLOWED_ORIGINS=https://YOUR-PROJECT.vercel.app|' /etc/coderunner.env
sudo systemctl restart coderunner
```

Vite reads `VITE_` variables at **build time**, so redeploy after changing one. Preview deployments have different origins. CORS blocks them unless you add them, and it is safer not to point previews at production.

CORS only controls which browser pages can read responses. It is not authentication, which is why the token is still required.

Every push to `main` now triggers both Vercel and CodePipeline. The EC2 copy of the frontend can stay as a fallback.

---

## 14. Move the backend to DigitalOcean Kubernetes (Traefik with a values file)

> This is the values-file path. For cert-manager and the default Traefik chart, skip to **section 15**. Do not run both installations.

```text
Browser → Vercel (frontend)

Browser ──HTTPS──> DigitalOcean network load balancer
                     → Traefik pod            (namespace traefik, TLS ends here)
                     → api Flask pod :3001    (namespace coderunner, Waitress) → python child
```

Traefik finds the pod addresses through the `api` Service.

| Piece | Job |
|---|---|
| Traefik (official Helm chart) | Watches `Ingress` objects, redirects HTTP to HTTPS, gets TLS certificates and proxies requests |
| `Ingress` | Routing rule: host `api.example.com`, path `/api` → Service `api`, port 3001 |
| `IngressClass` `traefik` | Created by the chart. The Ingress selects it |
| Certificate resolver `letsencrypt` | Traefik's built-in ACME client. It stores certificates in `/data/acme.json` on a volume |
| Deployment | Replaces Pyker by restarting failed containers, so the API image runs `python serve.py` (Waitress) directly |

**Caddy remains the reverse proxy on EC2.** Only the Kubernetes setup uses Traefik.

**Versions:** this section pins Helm chart **43.0.0**, which installs **Traefik v3.8.0**, and needs Kubernetes 1.30 or newer. Traefik published security fixes on 24 November 2026 that are included in 3.8.0. Check for newer releases before you install, and read the chart's upgrade notes before changing its version.

**One replica only:** the built-in ACME file cannot be shared between Traefik replicas. For two or more replicas, use cert-manager for certificates. This setup has a short interruption while Traefik is replaced.

**Cost:** you pay for the worker node, the network load balancer (listed at $15/month per node) and block storage. A single node is **not highly available**.

### 14.1 Files

`server/Dockerfile`

```dockerfile
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 APP_ENV=production HOST=0.0.0.0 PORT=3001
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py runner.py serve.py ./
USER 1000
EXPOSE 3001
CMD ["python", "serve.py"]
```

`server/.dockerignore`

```text
.venv
__pycache__
wheels
.env*
test_*.py
```

`k8s/api.yaml` (set your Vercel origin; leave `IMAGE_TAG` as it is)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: coderunner
spec:
  replicas: 1
  selector:
    matchLabels: { app: api }
  template:
    metadata:
      labels: { app: api }
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: api
          image: docker.io/DOCKERHUB_USER/coderunner-api:IMAGE_TAG
          ports:
            - containerPort: 3001
          env:
            - name: RUN_TOKEN_SHA256 # a hash, not the token itself (see section 0)
              valueFrom:
                secretKeyRef: { name: api-secrets, key: RUN_TOKEN_SHA256 }
            - name: ALLOWED_ORIGINS
              value: https://YOUR-PROJECT.vercel.app
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: { drop: [ALL] }
          volumeMounts:
            - { name: tmp, mountPath: /tmp } # a scratch folder for each run
          resources:
            requests: { cpu: 100m, memory: 192Mi }
            limits: { cpu: 500m, memory: 512Mi }
          readinessProbe:
            httpGet: { path: /api/health, port: 3001 }
          livenessProbe:
            httpGet: { path: /api/health, port: 3001 }
            initialDelaySeconds: 10
      volumes:
        - name: tmp
          emptyDir: { medium: Memory, sizeLimit: 16Mi }
---
apiVersion: v1
kind: Service
metadata:
  name: api
  namespace: coderunner
spec:
  selector: { app: api }
  ports:
    - port: 3001
      targetPort: 3001
---
# Only the Traefik pods may call the API. The API pod (and user code) cannot connect anywhere.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: api-lockdown
  namespace: coderunner
spec:
  podSelector:
    matchLabels: { app: api }
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        # Both selectors are in ONE list item, so a caller must match both
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: traefik }
          podSelector:
            matchLabels:
              app.kubernetes.io/name: traefik
              app.kubernetes.io/instance: traefik-traefik # <release>-<namespace>
      ports:
        - { protocol: TCP, port: 3001 }
  egress: []
```

The chart labels its pods `app.kubernetes.io/instance: <release>-<namespace>`. With release `traefik` in namespace `traefik`, that is `traefik-traefik`. If you change either name, change the NetworkPolicy too.

`k8s/ingress.yaml` (set your API domain)

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api
  namespace: coderunner # same namespace as the api Service
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: websecure
    traefik.ingress.kubernetes.io/router.tls: "true"
    traefik.ingress.kubernetes.io/router.tls.certresolver: letsencrypt
spec:
  # The Traefik Helm chart creates this IngressClass
  ingressClassName: traefik
  # No "tls:" block: the certificate resolver above gets the certificate.
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  number: 3001
```

`k8s/traefik-values.yaml` (set your email)

```yaml
# Values for the official Traefik Helm chart, version 43.0.0
deployment:
  replicas: 1 # keep 1: Traefik's built-in ACME storage cannot be shared
  initContainers:
    # acme.json must stay mode 600, or Traefik refuses to use it
    - name: acme-permissions
      image: busybox:1.37
      command: [sh, -c, "if [ -f /data/acme.json ]; then chmod 600 /data/acme.json; fi"]
      volumeMounts:
        - { name: data, mountPath: /data }
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: { drop: [ALL] }

# The volume attaches to one pod at a time, so stop the old pod first
updateStrategy:
  type: Recreate
  rollingUpdate: null

podSecurityContext:
  fsGroup: 65532
  fsGroupChangePolicy: OnRootMismatch

# Keeps certificates across pod restarts
persistence:
  enabled: true
  storageClass: do-block-storage
  size: 128Mi
  path: /data

certificatesResolvers:
  letsencrypt:
    acme:
      email: you@example.com
      storage: /data/acme.json
      httpChallenge:
        entryPoint: web

ingressClass:
  enabled: true
  isDefaultClass: false
  name: traefik

providers:
  kubernetesCRD:
    enabled: false # this setup only uses the standard Ingress resource
  kubernetesIngress:
    enabled: true
    ingressClass: traefik
    strictPrefixMatching: true # /api matches /api/run, but not /apixyz

api:
  dashboard: false

ports:
  web:
    http:
      redirections:
        entryPoint:
          to: websecure
          scheme: https
          permanent: true

service:
  annotations:
    service.beta.kubernetes.io/do-loadbalancer-type: "REGIONAL_NETWORK"
  spec:
    type: LoadBalancer
    externalTrafficPolicy: Local # keep the visitor's real IP address

resources:
  requests: { cpu: 50m, memory: 128Mi }
  limits: { memory: 256Mi }
```

About the load balancer settings: the **network** load balancer passes TCP connections to Traefik and keeps the client IP address. DigitalOcean's documentation described this type as public preview, without IPv6 support, when this guide was written. Check its status, and create only an `A` record in Cloudflare. Keep the type annotation explicit, because the default differs between DOKS versions.

### 14.2 Create the cluster

Follow **15.2** (tools) and **15.3** (create and connect to the cluster).

### 14.3 Build and push the image to public Docker Hub

Follow **15.4**. It sets `$DOCKERHUB_USER`, `$TAG` and `$IMAGE`, which the commands below use. Keep using the same terminal.

### 14.4 Install Traefik

**Only if you followed an earlier Caddy version of this section**, remove it first. This deletes the old load balancer, so the public IP changes and the API is down until DNS points to the new one. Run only the lines for what you installed:

```bash
# Caddy Ingress controller version
helm -n caddy-system uninstall caddy-ingress
kubectl delete ingressclass caddy
kubectl delete namespace caddy-system

# Plain Caddy Deployment version
kubectl -n coderunner delete deployment/caddy service/caddy configmap/caddy-config pvc/caddy-data
```

Install Traefik:

```bash
helm repo add traefik https://traefik.github.io/charts
helm repo update

helm upgrade --install traefik traefik/traefik \
  --version 43.0.0 \
  --namespace traefik --create-namespace \
  -f k8s/traefik-values.yaml

kubectl -n traefik rollout status deployment/traefik
kubectl -n traefik get pods,pvc
kubectl -n traefik get service traefik --watch   # wait for EXTERNAL-IP
```

Press `Ctrl+C` once the IP appears. Add it to Cloudflare as shown in **15.6** and **15.7**. Do this **before** applying the Ingress, so the certificate request can succeed.

The dashboard is disabled. Do not expose it or ports 8080 and 9100. The chart's cluster role lets Traefik **read Secrets across the cluster**, so treat it as a privileged component.

### 14.5 Deploy the API and the Ingress

```bash
kubectl create namespace coderunner      # skip if it exists

# Skip if api-secrets already exists. If it came from the Express edition,
# first run: kubectl -n coderunner delete secret api-secrets
eval "$(python3 server/make_token.py)"     # sets TOKEN and RUN_TOKEN_SHA256
echo "Save this token in your password manager: $TOKEN"
kubectl -n coderunner create secret generic api-secrets \
  --from-literal=RUN_TOKEN_SHA256="$RUN_TOKEN_SHA256"
unset TOKEN RUN_TOKEN_SHA256

sed "s/IMAGE_TAG/$TAG/; s/DOCKERHUB_USER/$DOCKERHUB_USER/" k8s/api.yaml | kubectl apply -f -
kubectl -n coderunner rollout status deployment/api

kubectl apply -f k8s/ingress.yaml
kubectl -n coderunner get pods,service,ingress,networkpolicy
kubectl -n traefik logs deployment/traefik -f    # watch for ACME errors
```

Once the certificate is issued:

```bash
curl https://api.example.com/api/health      # {"ok":true}
curl -I http://api.example.com/api/health    # 301 redirect to HTTPS
```

**Test with staging certificates first** if you expect to experiment, to avoid Let's Encrypt production rate limits. In `traefik-values.yaml`, add these under `certificatesResolvers.letsencrypt.acme`, indented like `email`:

```yaml
caServer: https://acme-staging-v02.api.letsencrypt.org/directory
storage: /data/acme-staging.json   # replaces the existing storage line
```

Browsers and `curl` do not trust staging certificates (use `curl -k` for this test only). Then remove `caServer`, restore `storage: /data/acme.json`, and run the Helm command again.

### 14.6 Verify security and client IPs

**Network lock-down:**

```bash
kubectl -n coderunner exec deployment/api -- python -c \
  "import socket,sys; s=socket.socket(); s.settimeout(5); print('BAD: reachable' if s.connect_ex((sys.argv[1], int(sys.argv[2]))) == 0 else 'blocked')" \
  1.1.1.1 443
```

It must print `blocked`. Repeat it with `169.254.169.254 80` in place of `1.1.1.1 443`. Do not expose the app if either one is reachable.

**Rate limit per visitor:** run this a few times from your laptop, then once from a different network, such as a phone hotspot:

```bash
curl -si -X POST https://api.example.com/api/run | grep -i '^x-ratelimit'
```

`X-Ratelimit-Remaining` should fall on the first network and have its own count on the second. A `401` response is expected because no token is sent. If both networks share one count, Flask is not seeing real client IPs. Check that the load balancer type is `REGIONAL_NETWORK` and the Service has `externalTrafficPolicy: Local`.

Leave `forwardedHeaders.insecure` off. By default Traefik does not trust `X-Forwarded-For` sent by visitors, so they cannot fake a new address to get around the limit.

### 14.7 Cut over

1. In Vercel, change `VITE_API_URL` to `https://api.example.com` and redeploy.
2. Enter the new token in the UI and test.
3. Keep EC2 for a few days as a fallback. To switch back, restore the old URL, redeploy, and use the old token.
4. Disable the pipeline's source-to-build transition, or delete the pipeline, when you retire EC2.

### 14.8 Releasing updates

CodePipeline does not deploy to DOKS in this setup. You can use the GitHub Actions workflow in **15.14**, which applies only `k8s/api.yaml` and so works with this path too. To release manually, commit it, repeat the build and push commands in 15.4, then:

```bash
kubectl -n coderunner set image deployment/api api=$IMAGE
kubectl -n coderunner rollout status deployment/api
# To undo:
kubectl -n coderunner rollout undo deployment/api
```

| Change | What to run |
|---|---|
| Routes or domain | `kubectl apply -f k8s/ingress.yaml` |
| Traefik settings or version | The `helm upgrade --install` command in 14.4, with the intended `--version` |
| Roll back Traefik | `helm -n traefik history traefik`, then `helm -n traefik rollback traefik REVISION` |
| API token | Update the Secret, then `kubectl -n coderunner rollout restart deployment/api` |

Helm does not upgrade CRDs automatically. Follow the chart's upgrade instructions when you move to a newer chart version. If you reapply `api.yaml`, use the `sed` command with the current tag.

---

## 15. Deployment on Kubernetes made easy

cert-manager gets the certificates through a Let's Encrypt `ClusterIssuer`, and **Traefik uses its default Helm chart**. No `traefik-values.yaml` is needed here.

```text
Push image:   laptop ──docker push──> Docker Hub (public) ──pull──> DOKS node

Traffic:      Browser → Cloudflare DNS (lookup only)
              Browser ──HTTPS──> DigitalOcean load balancer → Traefik → api pod → python child

Certificates: Ingress → cert-manager → ClusterIssuer → Let's Encrypt → TLS Secret → Traefik
```

**Order:** tools → cluster → image → Traefik → load balancer IP → Cloudflare → cert-manager → issuer → app → HTTPS test.

### 15.1 What the chart defaults mean

| Behaviour | With chart defaults | How this section handles it |
|---|---|---|
| IngressClass | Creates `traefik` and makes it the default | Used as is |
| HTTP → HTTPS | No redirect | `k8s/easy/redirect.yaml` |
| Certificates | No resolver configured | cert-manager |
| Load balancer | Created for the `LoadBalancer` Service. The type follows the DOKS default, which is the network type from DOKS 1.33.1 | Used as is |
| Visitor IP | `externalTrafficPolicy` is not set, so Kubernetes uses `Cluster` and may hide it | Check in 15.12, with a one-flag fix |
| Resource limits, strict path matching | Not set; `/api` also matches paths such as `/apixyz` | Accepted. Flask returns 404 for unknown paths |
| Dashboard | Feature on, but the chart creates no public route to it | Do not add one |

### 15.2 Install the tools (laptop)

You need Docker, `kubectl`, `doctl` and Helm. On macOS with Homebrew:

```bash
brew install kubectl doctl helm
brew install --cask docker      # then open Docker Desktop
```

On Linux or Windows, follow the official instructions for [Docker](https://docs.docker.com/engine/install/), [kubectl](https://kubernetes.io/docs/tasks/tools/), [doctl](https://docs.digitalocean.com/reference/doctl/how-to/install/) and [Helm](https://helm.sh/docs/intro/install/). Check:

```bash
docker version && kubectl version --client && doctl version && helm version
```

Connect `doctl` to your account: DigitalOcean control panel → **API** → **Generate New Token**. Give it the access needed to manage Kubernetes, then:

```bash
doctl auth init        # paste the token
doctl account get
```

### 15.3 Create the Kubernetes cluster

Use **DOKS 1.36**. It is within DigitalOcean's support period (to 28 June 2027 when checked) and within the Kubernetes versions that cert-manager 1.21 supports (1.33 to 1.36). Check both pages in the references before you create it.

**Option A: command line**

```bash
doctl kubernetes options versions     # copy the slug that starts with 1.36
doctl kubernetes options regions
doctl kubernetes options sizes

doctl kubernetes cluster create coderunner \
  --region blr1 \
  --version VERSION_SLUG \
  --node-pool "name=default;size=s-2vcpu-4gb;count=1"
```

**Option B: control panel**

1. **Create** → **Kubernetes**.
2. Region: **Bangalore (BLR1)**. Version: **1.36**.
3. One node pool named `default`: a Basic node with 2 vCPU and 4 GB RAM, fixed size, **1 node**.
4. Leave the high-availability control plane off for this learning setup.
5. Name the cluster `coderunner` and create it. Wait until it is running.

**Connect `kubectl`** (needed after option B, and on any other computer):

```bash
doctl kubernetes cluster kubeconfig save coderunner
kubectl config current-context        # should name the coderunner cluster
kubectl get nodes                     # one node, STATUS Ready
```

A single node is **not highly available**. You pay for the node, the load balancer (network type listed at $15/month per node) and any volumes. Check current pricing.

### 15.4 Push the image to a public Docker Hub repository

**One time, on [hub.docker.com](https://hub.docker.com):**

1. Create an account. Your username replaces `DOCKERHUB_USER`.
2. **Create repository** → name `coderunner-api` → visibility **Public**.
3. Account settings → **Personal access tokens** → generate one with **Read & Write** access.

> **Public means anyone can download the image and read your server code.** Never put tokens, passwords or `.env` files in it. The run token is passed to the pod from a Kubernetes Secret. The Dockerfile copies only `requirements.txt` and the three Python files, not the tests.

`server/Dockerfile` and `server/.dockerignore` are shown in 14.1. Both paths use the same files.

**Log in, build and push**, from the `code-runner` root after committing your changes:

```bash
export DOCKERHUB_USER=your-dockerhub-username
docker login -u $DOCKERHUB_USER       # paste the access token as the password

export TAG=$(git rev-parse --short HEAD)
export IMAGE=docker.io/$DOCKERHUB_USER/coderunner-api:$TAG

# linux/amd64 matches the cluster nodes, also when you build on an Apple Silicon Mac
docker build --platform linux/amd64 -t $IMAGE server
docker push $IMAGE
```

Confirm on Docker Hub that the repository is **Public** and the tag is listed. Because it is public, the cluster needs **no `imagePullSecrets`**. Docker Hub limits pulls: when checked, 100 per 6 hours per IPv4 address (or IPv6 /64) without login. If a pod reports `429 Too Many Requests`, wait or configure an authenticated pull.

Push the first image with the commands above. After the first deployment works, GitHub Actions can do it for you (15.14). CodePipeline does not build or push this image.

### 15.5 Install Traefik with the default chart

If you already installed Traefik using section 14, see **15.15** first.

```bash
helm repo add traefik https://traefik.github.io/charts
helm repo update

helm upgrade --install traefik traefik/traefik \
  --version 43.0.0 \
  --namespace traefik --create-namespace

kubectl -n traefik rollout status deployment/traefik
kubectl get ingressclass              # traefik
```

Chart 43.0.0 installs Traefik v3.8.0. Keep the release and namespace both named `traefik`: the API's NetworkPolicy depends on the resulting pod labels.

### 15.6 How you get the load balancer and its IP

You do **not** create the load balancer by hand. The chart creates a Service of type `LoadBalancer`. DigitalOcean's cloud controller sees it, creates a load balancer, and writes its public IP back to the Service.

```text
helm install → Service type: LoadBalancer → DigitalOcean creates it → EXTERNAL-IP appears
```

```bash
kubectl -n traefik get service traefik --watch
# EXTERNAL-IP shows <pending> for a few minutes, then a public IP. Press Ctrl+C.

export LB_IP=$(kubectl -n traefik get service traefik \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
echo $LB_IP
```

You can also see it with `doctl compute load-balancer list`, or in the control panel under **Networking** → **Load Balancers**. Manage it through Kubernetes: manual changes in the panel can be overwritten. Deleting the Traefik Service or uninstalling Traefik deletes the load balancer. A new one can have a **different IP**, and you must then update Cloudflare.

If it stays `<pending>`, run `kubectl -n traefik describe service traefik` and read the events. Also check your account's load balancer limit and billing.

### 15.7 Put the IP in Cloudflare DNS

1. Cloudflare dashboard → select your domain → **DNS** → **Records** → **Add record**.
2. Enter these values and **Save**:

   | Field | Value |
   |---|---|
   | Type | `A` |
   | Name | `api` (gives `api.example.com`) |
   | IPv4 address | the value of `$LB_IP` |
   | Proxy status | **DNS only** (grey cloud) |
   | TTL | Auto |

3. Delete any other `A`, `AAAA` or `CNAME` record for `api`. The network load balancer has no IPv6.
4. Verify before continuing:

```bash
dig +short api.example.com            # must print only the load balancer IP
```

If your domain has `CAA` records, they must allow `letsencrypt.org`.

**Why DNS only?** Visitors connect straight to your load balancer, which keeps certificate checks and troubleshooting simple. It also means the load balancer IP is public.

**If you turn the proxy on (orange cloud) later:**

- First get the production certificate, then set **SSL/TLS** → encryption mode to **Full (strict)**.
- Never use **Flexible** here. Cloudflare would call your server over HTTP, your server would redirect to HTTPS, and the browser would report too many redirects.
- Traefik will see Cloudflare's addresses, so visitors can share rate limit counts. Correct per-visitor limits then need extra trusted-proxy configuration, which this guide does not cover.
- Check that certificate renewal still succeeds.

### 15.8 Install cert-manager

```bash
helm upgrade --install cert-manager oci://quay.io/jetstack/charts/cert-manager \
  --version v1.21.3 \
  --namespace cert-manager --create-namespace \
  --set crds.enabled=true

kubectl -n cert-manager get pods      # all Running and Ready
```

### 15.9 The three files

`k8s/easy/cluster-issuer.yaml` (change **both** email lines)

```yaml
# Staging: for testing. Browsers do not trust its certificates.
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging
spec:
  acme:
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef:
      name: letsencrypt-staging-account-key
    solvers:
      - http01:
          ingress:
            ingressClassName: traefik
---
# Production: real, trusted certificates
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef:
      name: letsencrypt-prod-account-key
    solvers:
      - http01:
          ingress:
            ingressClassName: traefik
```

`k8s/easy/ingress.yaml` (change the domain in **both** places)

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api
  namespace: coderunner
  annotations:
    # Start with staging. Change to letsencrypt-prod after the test succeeds.
    cert-manager.io/cluster-issuer: letsencrypt-staging
    traefik.ingress.kubernetes.io/router.entrypoints: websecure
    traefik.ingress.kubernetes.io/router.tls: "true"
spec:
  ingressClassName: traefik
  tls:
    - hosts:
        - api.example.com
      secretName: api-example-com-tls # cert-manager creates and renews this
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  number: 3001
```

`k8s/easy/redirect.yaml` (change the domain)

```yaml
# Redirects http://api.example.com/api... to HTTPS without any Helm values.
# It matches only /api, so Let's Encrypt's /.well-known/ checks are not affected.
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: redirect-https
  namespace: coderunner
spec:
  redirectScheme:
    scheme: https
    permanent: true
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api-http-redirect
  namespace: coderunner
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: web
    # format: <namespace>-<middleware name>@kubernetescrd
    traefik.ingress.kubernetes.io/router.middlewares: coderunner-redirect-https@kubernetescrd
spec:
  ingressClassName: traefik
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  number: 3001
```

The default chart enables Traefik's `Middleware` resource, so the redirect works without a values file.

The fourth file is **`k8s/api.yaml` from 14.1** (Deployment, Service and NetworkPolicy). Set your Vercel origin in `ALLOWED_ORIGINS`. Leave `DOCKERHUB_USER` and `IMAGE_TAG` for the `sed` command to replace.

**Do not apply `k8s/ingress.yaml`** on this path. It belongs to section 14. Both Ingresses are named `api`.

### 15.10 Deploy with a staging certificate

Create the issuers and check that both become `READY=True`:

```bash
kubectl apply -f k8s/easy/cluster-issuer.yaml
kubectl get clusterissuer
```

Deploy the app:

```bash
kubectl create namespace coderunner      # skip if it exists

# Skip if api-secrets already exists
eval "$(python3 server/make_token.py)"     # sets TOKEN and RUN_TOKEN_SHA256
echo "Save this token in your password manager: $TOKEN"
kubectl -n coderunner create secret generic api-secrets \
  --from-literal=RUN_TOKEN_SHA256="$RUN_TOKEN_SHA256"
unset TOKEN RUN_TOKEN_SHA256

sed "s/IMAGE_TAG/$TAG/; s/DOCKERHUB_USER/$DOCKERHUB_USER/" k8s/api.yaml | kubectl apply -f -
kubectl -n coderunner rollout status deployment/api

kubectl apply -f k8s/easy/redirect.yaml
kubectl apply -f k8s/easy/ingress.yaml
```

Traefik may log one `middleware ... does not exist` error while it is still loading. If it keeps appearing, check the Middleware name and namespace.

Watch the certificate:

```bash
kubectl -n coderunner get certificate --watch     # wait for READY=True, then Ctrl+C
curl -k https://api.example.com/api/health        # -k only because this is staging
```

If it does not become ready, follow the chain:

```bash
kubectl -n coderunner describe certificate api-example-com-tls
kubectl -n coderunner get certificaterequest,order,challenge
kubectl -n coderunner describe challenge
kubectl -n cert-manager logs deployment/cert-manager --tail=100
```

### 15.11 Switch to the real certificate

In `k8s/easy/ingress.yaml`, change the annotation to:

```yaml
cert-manager.io/cluster-issuer: letsencrypt-prod
```

```bash
kubectl apply -f k8s/easy/ingress.yaml
kubectl -n coderunner get certificate --watch
```

`READY` can still show the staging result for a moment. Confirm with a request **without** `-k`; it succeeds once Traefik serves the trusted certificate:

```bash
curl https://api.example.com/api/health      # {"ok":true}
curl -I http://api.example.com/api/health    # 301 to https
```

cert-manager renews the certificate automatically. Keep ports 80 and 443 reachable.

### 15.12 Verify everything

**1. Run code** (paste the token you saved):

```bash
read -rs TOKEN
curl https://api.example.com/api/run \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"console.log(6 * 7)"}'
```

**2. Network lock-down:** run the command in **14.6**. It must print `blocked`, also for `http://169.254.169.254/`. Do not expose the app if either address is reachable.

**3. Visitor IPs:** run this a few times, then once from another network such as a phone hotspot:

```bash
curl -si -X POST https://api.example.com/api/run | grep -i '^x-ratelimit'
```

Each network should have its own `X-Ratelimit-Remaining` count. A `401` is expected. **If they share one count**, first confirm the load balancer type:

```bash
doctl compute load-balancer list --output json | grep -i '"type"'
```

With a `REGIONAL_NETWORK` load balancer, set one value. This is the only change from the chart defaults, passed as a flag:

```bash
helm upgrade traefik traefik/traefik --version 43.0.0 -n traefik \
  --reuse-values \
  --set service.spec.externalTrafficPolicy=Local
```

Then test again, and include this `--set` in later upgrades. It does not preserve client IPs through an HTTP (`REGIONAL`) load balancer.

**4. Frontend:** in Vercel, set `VITE_API_URL` = `https://api.example.com`, redeploy, and enter the new token in the UI. Then follow the fallback and pipeline advice in **14.7**.

### 15.13 Release a new version

This is the manual method. For automatic releases, see 15.14.

Commit your change, then:

```bash
export DOCKERHUB_USER=your-dockerhub-username
export TAG=$(git rev-parse --short HEAD)
export IMAGE=docker.io/$DOCKERHUB_USER/coderunner-api:$TAG

docker build --platform linux/amd64 -t $IMAGE server
docker push $IMAGE

kubectl -n coderunner set image deployment/api api=$IMAGE
kubectl -n coderunner rollout status deployment/api

# To undo:
kubectl -n coderunner rollout undo deployment/api
```

Use a new tag for each release instead of reusing `latest`. If you change `api.yaml`, apply it with the `sed` command and the current tag.

### 15.14 Automate releases with GitHub Actions

This pipeline replaces the manual commands in 15.13.

| Event | Test | Build image | Push to Docker Hub | Deploy to DOKS |
|---|---|---|---|---|
| Pull request to `main` | Yes | Yes | No | No |
| Push or merge to `main` | Yes | Yes | Yes | Yes |
| **Run workflow** on `main` | Yes | Yes | Yes | Yes |
| **Run workflow** on another branch | Yes | Yes | No | No |

Automatic runs happen only when `server/`, `k8s/api.yaml` or the workflow file changes.

**Complete 15.1 to 15.12 first.** The workflow updates the app. It does not create the cluster, `api-secrets`, Traefik, cert-manager, the issuers or the Ingresses. The run token stays in the cluster and is not stored in GitHub.

**Step 1: DigitalOcean token.** Control panel → **API** → **Generate New Token** → **Custom Scopes**. Choose an expiry date, and select:

- `kubernetes:access_cluster`
- `kubernetes:read`, `regions:read`, `sizes:read`, `actions:read` (required by the scope above)

Treat this token as access to your cluster. Limited API scopes do not by themselves limit what the downloaded credentials can do inside Kubernetes.

**Step 2: Docker Hub token.** Create a separate **Read & Write** personal access token for CI, so you can revoke it on its own.

**Step 3: GitHub settings.** Repository → **Settings** → **Secrets and variables** → **Actions**.

| Tab | Name | Value |
|---|---|---|
| Secrets | `DOCKERHUB_TOKEN` | The CI token from step 2 |
| Secrets | `DIGITALOCEAN_ACCESS_TOKEN` | The token from step 1 |
| Variables | `DOCKERHUB_USERNAME` | Your Docker Hub username |
| Variables | `DOKS_CLUSTER_NAME` | `coderunner` |
| Variables | `API_URL` | `https://api.example.com` (no trailing slash) |

Add these as **repository** secrets and variables.

**Step 4: Commit real settings.** In `k8s/api.yaml`, set `ALLOWED_ORIGINS` to your real Vercel origin. Keep the `DOCKERHUB_USER` and `IMAGE_TAG` placeholders. The workflow stops before deploying if `YOUR-PROJECT` is still there.

**Step 5: Add the workflow.** Create `.github/workflows/deploy-api.yml`:

```yaml
# CI/CD for the API on DigitalOcean Kubernetes (guide section 15)
# Pull request: test and build the image. Push to main: test, push the image, deploy.
name: API CI/CD

on:
  pull_request:
    branches: [main]
    paths: [server/**, k8s/api.yaml, .github/workflows/deploy-api.yml]
  push:
    branches: [main]
    paths: [server/**, k8s/api.yaml, .github/workflows/deploy-api.yml]
  workflow_dispatch: # "Run workflow" button

permissions:
  contents: read

# One run at a time per branch. A running deployment is never cancelled.
concurrency:
  group: api-${{ github.ref }}
  cancel-in-progress: false

jobs:
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    defaults:
      run:
        working-directory: server
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0
        with:
          python-version: "3.12"
          cache: pip
          cache-dependency-path: server/requirements.txt
      - run: pip install -r requirements.txt
      - run: python -m unittest -v

  image:
    needs: test
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    env:
      PUBLISH: ${{ github.event_name != 'pull_request' && github.ref == 'refs/heads/main' }}
    outputs:
      tag: ${{ steps.meta.outputs.tag }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set the image tag
        id: meta
        run: echo "tag=${GITHUB_SHA::12}" >> "$GITHUB_OUTPUT"

      - uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1

      - name: Log in to Docker Hub
        if: env.PUBLISH == 'true'
        uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0
        with:
          username: ${{ vars.DOCKERHUB_USERNAME }}
          password: ${{ secrets.DOCKERHUB_TOKEN }}

      - name: Build the image (push only from main)
        uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0
        with:
          context: server
          platforms: linux/amd64
          push: ${{ env.PUBLISH == 'true' }}
          tags: docker.io/${{ vars.DOCKERHUB_USERNAME || 'local' }}/coderunner-api:${{ steps.meta.outputs.tag }}
          cache-from: type=gha
          cache-to: type=gha,mode=max

  deploy:
    needs: image
    if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    env:
      DOCKERHUB_USER: ${{ vars.DOCKERHUB_USERNAME }}
      CLUSTER_NAME: ${{ vars.DOKS_CLUSTER_NAME }}
      API_URL: ${{ vars.API_URL }}
      TAG: ${{ needs.image.outputs.tag }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Check settings
        run: |
          : "${DOCKERHUB_USER:?Set the repository variable DOCKERHUB_USERNAME}"
          : "${CLUSTER_NAME:?Set the repository variable DOKS_CLUSTER_NAME}"
          : "${API_URL:?Set the repository variable API_URL}"
          if grep -q 'YOUR-PROJECT' k8s/api.yaml; then
            echo "::error::Set your real ALLOWED_ORIGINS in k8s/api.yaml"
            exit 1
          fi

      - uses: digitalocean/action-doctl@3cb3953159719656269e044e0e24ca16dd2a690f # v2.5.2
        with:
          token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}

      - name: Get short-lived cluster credentials
        run: doctl kubernetes cluster kubeconfig save --expiry-seconds 600 "$CLUSTER_NAME"

      - name: Deploy and roll back on failure
        run: |
          sed "s/IMAGE_TAG/$TAG/; s/DOCKERHUB_USER/$DOCKERHUB_USER/" k8s/api.yaml > "$RUNNER_TEMP/api.yaml"
          kubectl apply -f "$RUNNER_TEMP/api.yaml"
          if ! kubectl -n coderunner rollout status deployment/api --timeout=180s; then
            echo "::error::Rollout failed. Rolling back the Deployment."
            kubectl -n coderunner get pods -l app=api || true
            kubectl -n coderunner describe pods -l app=api || true
            kubectl -n coderunner rollout undo deployment/api || true
            exit 1
          fi

      - name: Check the public health endpoint
        run: curl --fail --silent --show-error --max-time 10 --retry 5 --retry-delay 5 --retry-all-errors "$API_URL/api/health"
```

Check that `server/requirements.txt` is committed, because the tests and the Docker build install from it. Then push:

```bash
git add .github/workflows/deploy-api.yml k8s server
git status                          # confirm that no secret files are listed
git commit -m "Add API CI/CD for Kubernetes"
git push origin main
```

If you work on a branch, push it and open a pull request instead. The deployment starts after the merge.

**Step 6: Watch the run.** Open the repository's **Actions** tab → **API CI/CD**. Then check which image is running:

```bash
kubectl -n coderunner get deployment api \
  -o jsonpath='{.spec.template.spec.containers[0].image}'
```

The tag is the first 12 characters of the commit SHA.

**How rollback works**

- If the rollout does not finish within 180 seconds, the workflow runs `kubectl rollout undo` and fails. This restores the Deployment only, not changes to the Service or NetworkPolicy. A first-ever deployment has no earlier version to restore.
- If only the final public health check fails, there is **no automatic rollback**, because DNS or the certificate may be the cause. Investigate, and undo manually if needed.
- To roll back a bad release permanently, `git revert` the commit and push. A manual `rollout undo` is replaced by the next deployment.
- Do not re-run an old workflow run unless you want to deploy that old commit again.
- After changing the NetworkPolicy, repeat the network lock-down check in 15.12. The workflow does not test it.

**Common failures**

| Error | Check |
|---|---|
| Docker login fails | `DOCKERHUB_USERNAME` variable and `DOCKERHUB_TOKEN` secret |
| `doctl` or kubeconfig fails | Token scopes, token expiry and `DOKS_CLUSTER_NAME` |
| Tests fail or `pip install` fails | Run `cd server && python -m unittest` locally. `requirements.txt` is committed and the versions exist |
| Pod shows `CreateContainerConfigError` | `api-secrets` exists in the `coderunner` namespace and has the key `RUN_TOKEN_SHA256` (15.10) |

**About the EC2 pipeline:** CodePipeline is independent of this workflow, so a push to `main` can start both. While EC2 is your fallback, remember that it also receives new code. When you retire it, disable or delete that pipeline.

The actions are pinned to full commit SHAs. Update them from time to time, for example with Dependabot. For a team, also protect `main` and require reviews, because a change merged there can deploy to your cluster.

### 15.15 Only if you are switching from section 14

Expect an HTTPS interruption, so choose a quiet time and keep EC2 as a fallback.

1. Install cert-manager (15.8) and apply the issuers.
2. If your API image is still in another registry, push it to Docker Hub (15.4) and apply `api.yaml` as in 15.10.
3. Run the following command. `--reset-values` replaces your old values with the chart defaults. This keeps the same Service object but changes its load balancer settings. This upgrade path was not tested live.

```bash
helm upgrade traefik traefik/traefik --version 43.0.0 -n traefik --reset-values
```

4. Apply `k8s/easy/redirect.yaml` and `k8s/easy/ingress.yaml`, then continue from the certificate check in 15.10. After the production certificate works, you can delete the old certificate volume. The chart marks it to be kept, so Helm does not remove it, and it can still cost money:

```bash
kubectl -n traefik delete pvc traefik
```

5. Check `kubectl -n traefik get service traefik`. If the IP changed, update Cloudflare. The old file set the load balancer type explicitly. If DigitalOcean rejects the change, read the Service events. Replacing the Service gives you a new load balancer and IP.

---

## 16. Troubleshooting

| Symptom | Check |
|---|---|
| CodeBuild: `npm ci` fails | `client/package-lock.json` is committed and matches `package.json` |
| CodeBuild: tests fail | Run `cd server && python -m unittest -v` locally |
| CodeBuild: runtime version error | The image is `standard:8.0` and the buildspec says `python: 3.12` and `nodejs: 24` |
| AfterInstall: `pip install` finds no wheels | `server/wheels` is in the artifact (the `post_build` step), and EC2 uses Python 3.12 on x86_64 |
| AfterInstall: `ensurepip` or `venv` error | `sudo apt install python3-venv` (9.1) |
| CodeDeploy stays Pending | Agent is running, instance tag matches, instance has a role and outbound HTTPS. Restart the agent after changing the role |
| `AccessDenied` at DownloadBundle | The inline S3 (and KMS, if used) policy from 11.2 |
| All lifecycle events skipped | Agent status and agent log |
| `bad interpreter` or `$'\r'` | CRLF line endings in the scripts |
| ValidateService: metadata reachable | `sudo /usr/local/sbin/coderunner-firewall`, then `sudo iptables -S OUTPUT` |
| ValidateService: health failed | `cd / && sudo -u runner -H pyker logs coderunner-api -n 100`. Check that `/etc/coderunner.env` is owned by `root:runner` with mode 640, and that `RUN_TOKEN_SHA256` is 64 hex characters |
| `coderunner.service` not found, or fails with `CHDIR` | Repeat 9.5. The service needs `/opt/coderunner/server`, which exists after the first deployment |
| `pyker: command not found` | Repeat 9.2 |
| `pyker list` shows the API stopped | `sudo systemctl restart coderunner`, then read the log. Pyker prints no error code, so read its output |
| `pyker stop` prints a traceback | Known Pyker behaviour after an automatic restart. Check with `pyker list`, and use `systemctl stop coderunner` |
| 401 after changing the token | Update `RUN_TOKEN_SHA256` (the hash, not the token) and restart |
| A broken old `stop.sh` blocks every deploy | Create a deployment with **Don't fail if ApplicationStop fails** enabled |
| Caddy 502 | The API is down: `curl http://127.0.0.1:3001/api/health` |
| No TLS certificate | DNS points to the right IP and ports 80 and 443 are open. Remove a wrong `AAAA` record |
| Browser CORS error | `ALLOWED_ORIGINS` matches the origin exactly; restart the API (`sudo systemctl restart coderunner`, or apply `api.yaml` on Kubernetes) |
| 401 / 429 | Wrong token / rate limit or 2 jobs already running |
| `docker push` denied | `docker login`, token has write access, image name starts with your Docker Hub username |
| `ImagePullBackOff` | `kubectl -n coderunner describe pod`: image name and tag, repository is Public, built for amd64, Docker Hub pull limit |
| `exec format error` | Rebuild with `--platform linux/amd64` |
| ClusterIssuer not Ready | `kubectl describe clusterissuer`: email and outbound access from cert-manager |
| Certificate or Challenge pending | `dig` shows only the load balancer IP, Cloudflare is DNS only, ports 80 and 443 are open, `kubectl -n coderunner describe challenge` |
| Challenge self-check times out but works from your laptop | From inside the cluster, the load balancer address may be unreachable. Check cert-manager logs and the Service events |
| Too many redirects | Cloudflare SSL mode is Flexible. Use Full (strict) or DNS only |
| Traefik pod or PVC Pending | `kubectl -n traefik describe pod` and `describe pvc traefik` |
| Load balancer Pending | `kubectl -n traefik describe service traefik` |
| Traefik returns 404 | Host and `/api` path match, `ingressClassName: traefik`, router annotations are present. `/` returns 404 by design |
| 502, 503 or 504 from Traefik | API pod is Ready, and the NetworkPolicy labels match `kubectl -n traefik get pods --show-labels` |
| `TRAEFIK DEFAULT CERT` shown | Section 14: resolver annotation and Traefik logs. Section 15: Certificate is Ready and `secretName` matches. Both: DNS, ports 80 and 443 |
| `acme.json` permissions too open | The `acme-permissions` init container ran: `kubectl -n traefik describe pod` |

---

## 17. Cleanup

Delete what you no longer use so charges stop.

- **AWS:** the pipeline, CodeBuild project, CodeDeploy application, GitHub connection, artifact bucket contents (check that nothing else uses it), CloudWatch log groups, EC2 instance, leftover EBS volumes, **Elastic IP** (release it), and the unused IAM roles.
- **DigitalOcean:** **first** run `helm -n traefik uninstall traefik`, which removes the load balancer. Then run `kubectl delete namespace coderunner traefik`, and confirm that the load balancer and the certificate volume are gone. On the section 15 path, also run `helm -n cert-manager uninstall cert-manager` after deleting the app namespace. Then run `doctl kubernetes cluster delete coderunner`.
- **Docker Hub:** delete the `coderunner-api` repository if unused, and revoke the access token. Run `docker logout`.
- **Cloudflare:** remove the `coderunner` and `api` DNS records.

---

## References

- [Pyker](https://github.com/mrvi0/pyker) (read its source and README before you update the pinned commit)
- [Flask](https://flask.palletsprojects.com/), [Waitress](https://docs.pylonsproject.org/projects/waitress/en/stable/), [Flask-Limiter](https://flask-limiter.readthedocs.io/) and [Flask-Cors](https://flask-cors.readthedocs.io/)
- Python [`resource`](https://docs.python.org/3/library/resource.html) limits and [isolated mode (`-I`)](https://docs.python.org/3/using/cmdline.html#cmdoption-I)
- [Node.js releases](https://nodejs.org/en/blog/release) (frontend build only)
- [CodeDeploy agent versions](https://docs.aws.amazon.com/codedeploy/latest/userguide/codedeploy-agent.html) and [Ubuntu installation](https://docs.aws.amazon.com/codedeploy/latest/userguide/codedeploy-agent-operations-install-ubuntu.html)
- [CodeBuild runtimes](https://docs.aws.amazon.com/en_us/codebuild/latest/userguide/available-runtimes.html) and [buildspec reference](https://docs.aws.amazon.com/codebuild/latest/userguide/build-spec-ref.html)
- [Caddy installation](https://caddyserver.com/docs/install)
- [DOKS supported releases](https://docs.digitalocean.com/products/kubernetes/details/supported-releases/) and [pricing](https://www.digitalocean.com/pricing/kubernetes)
- [Traefik Helm chart](https://github.com/traefik/traefik-helm-chart), [chart examples](https://github.com/traefik/traefik-helm-chart/blob/master/EXAMPLES.md) and [24 November 2026 security update](https://community.traefik.io/t/new-security-update-for-traefik-2-11-2-11-64-3-7-3-7-20-and-3-8-3-8-0/30561)
- [DOKS load balancer settings](https://docs.digitalocean.com/products/kubernetes/how-to/configure-load-balancers/) and [load balancer pricing](https://docs.digitalocean.com/products/networking/load-balancers/details/pricing/)
- [cert-manager Helm installation](https://cert-manager.io/docs/installation/helm/) and [supported releases](https://cert-manager.io/docs/releases/)
- [Connect to a DOKS cluster](https://docs.digitalocean.com/products/kubernetes/how-to/connect-to-cluster/)
- [DigitalOcean `kubernetes:access_cluster` scope](https://docs.digitalocean.com/reference/api/scopes/kubernetes/access_cluster/) and [kubeconfig command](https://docs.digitalocean.com/reference/doctl/reference/kubernetes/cluster/kubeconfig/save/)
- [Docker Hub pull limits](https://docs.docker.com/docker-hub/usage/pulls/)
- Cloudflare: [create DNS records](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/), [proxy status](https://developers.cloudflare.com/dns/proxy-status/) and [redirect loops](https://developers.cloudflare.com/ssl/troubleshooting/too-many-redirects/)