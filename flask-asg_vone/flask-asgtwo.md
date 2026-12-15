# Flask Code Runner API: JWT, dataset, PostgreSQL, Docker Compose, AWS EC2 ASG + RDS

Users sign up and sign in, receive JWT tokens (`flask-jwt-extended`), and submit Python code that the API runs in a subprocess. PostgreSQL (accessed through `dataset`) stores **only user accounts**. Submitted code is never saved to the database.

## Contents

1. Architecture
2. What was tested
3. Project structure and full code
4. Test locally with Docker Compose
5. Deploy to AWS (console)
6. Verify, update, troubleshoot
7. Security limits
8. Tear down (single region)
9. Multi-region: Mumbai + N. Virginia, geo routing and failover

---

## 1. Architecture

```
Local:   curl ──► api container :8000 ──► postgres container

AWS:     Internet
            │
         ALB (public subnets, 2 AZs)
            │ :5000
         EC2 Auto Scaling group (private subnets) ── NAT ──► ECR, SSM
            │ :5432
         RDS PostgreSQL (private, no public access)
```

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | none | liveness (used by the ALB) |
| GET | `/ready` | none | checks the database |
| POST | `/auth/signup` | none | create user, returns tokens |
| POST | `/auth/signin` | none | returns tokens |
| POST | `/auth/refresh` | refresh token | new access token |
| GET | `/auth/me` | access token | current user |
| POST | `/execute` | access token | run Python code |

**How a run works:** the code is written to a temporary folder and run with `prlimit` (CPU, memory and file size limits) plus a 5 second timeout. Each gunicorn worker runs one submission at a time, so a busy instance may return `429`.

## 2. What was tested

| Part | Status |
|---|---|
| `/execute` and secret protection | Run on Linux as an unprivileged user: output, timeout, memory limit, output flood, hidden secrets |
| Table creation SQL and unique username | Run on a real PostgreSQL 16 |
| Routes and `scripts/smoke_test.sh` | Passed against **stand-in** versions of `flask-jwt-extended`, `dataset` and SQLAlchemy |
| `docker-compose.yml` | Syntax validated only |
| Image build, `docker compose up`, real libraries together | **Not run.** Section 4 is your first real run |
| AWS steps | **Not run.** Console labels change from time to time |

## 3. Project structure and full code

```
coderunner/
├── app/
│   ├── __init__.py        # app factory, JWT config, health routes
│   ├── db.py              # dataset + PostgreSQL
│   ├── auth.py            # signup, signin, refresh, me
│   └── execute.py         # POST /execute + subprocess
├── scripts/
│   ├── smoke_test.sh      # end to end test
│   └── user_data.sh       # EC2 boot script
├── wsgi.py
├── gunicorn.conf.py
├── requirements.txt
├── Dockerfile             # API only
├── docker-compose.yml     # local testing: API + Postgres
├── .dockerignore
├── .gitignore
└── .env.example
```

Create the folders first:

```bash
mkdir -p coderunner/app coderunner/scripts && cd coderunner
```

### `app/__init__.py`

```python
import os
from datetime import timedelta

from flask import Flask, jsonify
from flask_jwt_extended import JWTManager

from .auth import auth_bp
from .db import init_db, ping_db
from .execute import execute_bp


def create_app():
    app = Flask(__name__)

    secret = os.environ.get("JWT_SECRET_KEY", "")
    if len(secret) < 32:
        raise RuntimeError("JWT_SECRET_KEY must be set and at least 32 characters")

    app.config.update(
        JWT_SECRET_KEY=secret,
        JWT_ACCESS_TOKEN_EXPIRES=timedelta(minutes=30),
        JWT_REFRESH_TOKEN_EXPIRES=timedelta(days=7),
        MAX_CONTENT_LENGTH=100 * 1024,  # reject request bodies over 100 KB
    )

    JWTManager(app)
    init_db(os.environ["DATABASE_URL"])

    app.register_blueprint(auth_bp, url_prefix="/auth")
    app.register_blueprint(execute_bp)

    @app.get("/")
    def index():
        return jsonify(
            service="code-runner-api",
            status="ok",
            region=os.environ.get("REGION_NAME", "local"),
        )

    @app.get("/health")
    def health():
        # Liveness only. The load balancer uses this, so it must not depend on
        # the database: a short RDS outage should not replace every instance.
        return jsonify(status="ok")

    @app.get("/ready")
    def ready():
        try:
            ping_db()
        except Exception:
            app.logger.exception("database check failed")
            return jsonify(status="error", database="unreachable"), 503
        return jsonify(status="ok", database="reachable")

    return app
```

### `app/db.py`

```python
"""All database access. Only user accounts are stored, never submitted code."""
from datetime import datetime, timezone

import dataset
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

_db = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      VARCHAR(32)  NOT NULL UNIQUE,
    password_hash TEXT         NOT NULL,
    created_at    TIMESTAMPTZ  NOT NULL
)
"""


class UsernameTaken(Exception):
    pass


def init_db(url):
    global _db
    _db = dataset.connect(
        url,
        ensure_schema=False,  # dataset must never create or alter columns itself
        engine_kwargs={"pool_pre_ping": True, "pool_recycle": 1800},
    )
    # Several workers and instances start at once. The advisory lock makes
    # them create the table one at a time.
    with _db:
        _db.executable.execute(text("SELECT pg_advisory_xact_lock(727274)"))
        _db.executable.execute(text(SCHEMA))


# Every function uses "with _db" so the transaction ends and the connection
# goes back to the pool when the block exits.

def ping_db():
    with _db:
        _db.executable.execute(text("SELECT 1"))


def create_user(username, password_hash):
    try:
        with _db:
            return _db["users"].insert(
                {
                    "username": username,
                    "password_hash": password_hash,
                    "created_at": datetime.now(timezone.utc),
                }
            )
    except IntegrityError as exc:
        raise UsernameTaken(username) from exc


def find_user_by_username(username):
    with _db:
        return _db["users"].find_one(username=username)


def find_user_by_id(user_id):
    with _db:
        return _db["users"].find_one(id=user_id)
```

### `app/auth.py`

```python
import re

from flask import Blueprint, jsonify, request
from flask_jwt_extended import (
    create_access_token,
    create_refresh_token,
    get_jwt_identity,
    jwt_required,
)
from werkzeug.security import check_password_hash, generate_password_hash

from .db import UsernameTaken, create_user, find_user_by_id, find_user_by_username

auth_bp = Blueprint("auth", __name__)

USERNAME_RE = re.compile(r"[a-z0-9_]{3,32}")
# Checked when the user does not exist, so both failures take similar time.
DUMMY_HASH = generate_password_hash("not-a-real-password")


def read_credentials():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, None
    username, password = data.get("username"), data.get("password")
    if not isinstance(username, str) or not isinstance(password, str):
        return None, None
    return username.strip().lower(), password


def token_pair(user_id):
    identity = str(user_id)  # the JWT "sub" claim must be a string
    return {
        "access_token": create_access_token(identity=identity),
        "refresh_token": create_refresh_token(identity=identity),
    }


@auth_bp.post("/signup")
def signup():
    username, password = read_credentials()
    if username is None:
        return jsonify(error="send JSON with string fields 'username' and 'password'"), 400
    if not USERNAME_RE.fullmatch(username):
        return jsonify(error="username must be 3-32 characters: a-z, 0-9, _"), 400
    if not 8 <= len(password) <= 128:
        return jsonify(error="password must be 8-128 characters"), 400
    try:
        user_id = create_user(username, generate_password_hash(password))
    except UsernameTaken:
        return jsonify(error="username already taken"), 409
    return jsonify(user={"id": user_id, "username": username}, **token_pair(user_id)), 201


@auth_bp.post("/signin")
def signin():
    username, password = read_credentials()
    if username is None or len(password) > 128:
        return jsonify(error="invalid username or password"), 401
    user = find_user_by_username(username) if USERNAME_RE.fullmatch(username) else None
    stored = user["password_hash"] if user else DUMMY_HASH
    if not check_password_hash(stored, password) or not user:
        return jsonify(error="invalid username or password"), 401
    return jsonify(user={"id": user["id"], "username": user["username"]}, **token_pair(user["id"]))


@auth_bp.post("/refresh")
@jwt_required(refresh=True)
def refresh():
    return jsonify(access_token=create_access_token(identity=get_jwt_identity()))


@auth_bp.get("/me")
@jwt_required()
def me():
    user = find_user_by_id(int(get_jwt_identity()))
    if not user:
        return jsonify(error="user not found"), 404
    return jsonify(id=user["id"], username=user["username"], created_at=user["created_at"].isoformat())
```

### `app/execute.py`

```python
import os
import signal
import subprocess
import sys
import tempfile
import threading

from flask import Blueprint, jsonify, request
from flask_jwt_extended import jwt_required

execute_bp = Blueprint("execute", __name__)

TIMEOUT = 5                     # seconds
MEMORY = 128 * 1024 * 1024      # bytes
OUTPUT = 64 * 1024              # bytes per stream
slot = threading.Semaphore(1)   # one run at a time per gunicorn worker


def run_python(code, stdin):
    with tempfile.TemporaryDirectory() as folder:
        with open(os.path.join(folder, "main.py"), "w", encoding="utf-8") as f:
            f.write(code)
        with open(os.path.join(folder, "in"), "w", encoding="utf-8") as f:
            f.write(stdin)

        # Output goes to files so that endless printing cannot fill our memory
        with open(os.path.join(folder, "in"), "rb") as inp, \
                tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            process = subprocess.Popen(
                # prlimit (part of Linux) applies CPU, memory and file size limits
                ["prlimit", f"--cpu={TIMEOUT}", f"--as={MEMORY}", f"--fsize={OUTPUT}",
                 "--", sys.executable, "-I", "main.py"],
                cwd=folder, stdin=inp, stdout=out, stderr=err,
                env={},                  # do not pass our secrets to user code
                start_new_session=True,  # so child processes can be killed too
            )
            timed_out = False
            try:
                process.wait(timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                timed_out = True
            finally:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass  # everything already exited
                process.wait()

            out.seek(0)
            err.seek(0)
            return {
                "stdout": out.read().decode(errors="replace"),
                "stderr": err.read().decode(errors="replace"),
                "exit_code": process.returncode,
                "timed_out": timed_out,
            }


@execute_bp.post("/execute")
@jwt_required()
def execute():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="send a JSON object"), 400
    code, stdin = data.get("code"), data.get("stdin", "")
    if not isinstance(code, str) or not isinstance(stdin, str) or not code.strip():
        return jsonify(error="'code' (required) and 'stdin' must be strings"), 400

    if not slot.acquire(blocking=False):
        return jsonify(error="runner is busy, retry shortly"), 429
    try:
        return jsonify(run_python(code, stdin))
    finally:
        slot.release()
```

### `wsgi.py`

```python
from app import create_app

app = create_app()
```

### `gunicorn.conf.py`

```python
import ctypes

# User code runs as the same Linux user as the API. Marking the API processes
# "non-dumpable" stops that code from reading their secrets through /proc.
# 4 is PR_SET_DUMPABLE. Workers forked from this process inherit the setting.
if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:
    raise RuntimeError("could not protect process memory")

bind = "0.0.0.0:5000"
workers = 2
worker_class = "gthread"
threads = 4
timeout = 30
accesslog = "-"
errorlog = "-"
```

### `requirements.txt`

```text
Flask>=3.1,<3.2
Flask-JWT-Extended>=4.7,<5
dataset==2.0.0
SQLAlchemy>=2.0
psycopg2-binary>=2.9.10,<3
gunicorn>=23,<24
```

### `Dockerfile`

```dockerfile
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY wsgi.py gunicorn.conf.py ./

EXPOSE 5000
# Run as an unprivileged user
USER 10001

CMD ["gunicorn", "-c", "gunicorn.conf.py", "wsgi:app"]
```

### `.dockerignore`

```text
**/__pycache__
*.pyc
.env
.git
scripts
docker-compose.yml
*.md
```

### `.gitignore`

```text
.env
__pycache__/
```

### `.env.example`

```bash
POSTGRES_PASSWORD=change_me_local_only
# generate with: openssl rand -hex 32
JWT_SECRET_KEY=replace_with_64_hex_characters
```

### `docker-compose.yml`

```yaml
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: appuser
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set it in .env}
      POSTGRES_DB: coderunner
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U appuser -d coderunner"]
      interval: 5s
      timeout: 3s
      retries: 10

  api:
    build: .
    ports:
      - "127.0.0.1:8000:5000" # 8000 because macOS AirPlay often holds 5000
    environment:
      DATABASE_URL: postgresql+psycopg2://appuser:${POSTGRES_PASSWORD}@db:5432/coderunner
      JWT_SECRET_KEY: ${JWT_SECRET_KEY:?set it in .env}
    depends_on:
      db:
        condition: service_healthy
    # Hardening: same flags are used with "docker run" on EC2
    read_only: true
    tmpfs:
      - /tmp:size=64m
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    mem_limit: 700m
    pids_limit: 256

volumes:
  pgdata:
```

### `scripts/smoke_test.sh`

```bash
#!/usr/bin/env bash
# Usage: ./scripts/smoke_test.sh [base_url]      Needs curl and python3.
set -euo pipefail
BASE="${1:-http://localhost:8000}"
USER_NAME="tester_$(date +%s)"
PASS="S3cretPass!23"
BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

check() { # check <label> <expected_status> <curl args...>
  local label="$1" expected="$2"; shift 2
  local got
  got=$(curl -sS -o "$BODY_FILE" -w '%{http_code}' "$@")
  if [ "$got" != "$expected" ]; then
    echo "FAIL $label: expected $expected, got $got"; cat "$BODY_FILE"; exit 1
  fi
  echo "ok   $label ($got)"
}
field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$BODY_FILE" "$1"; }
expect() { # expect <field> <value>
  [ "$(field "$1")" = "$2" ] || { echo "FAIL: $1 should be $2"; cat "$BODY_FILE"; exit 1; }
}
JSON=(-H 'Content-Type: application/json')
CREDS="{\"username\":\"$USER_NAME\",\"password\":\"$PASS\"}"

check "health" 200 "$BASE/health"
check "database ready" 200 "$BASE/ready"
check "signup" 201 "${JSON[@]}" -d "$CREDS" "$BASE/auth/signup"
check "duplicate signup" 409 "${JSON[@]}" -d "$CREDS" "$BASE/auth/signup"
check "wrong password" 401 "${JSON[@]}" -d "{\"username\":\"$USER_NAME\",\"password\":\"wrongpass1\"}" "$BASE/auth/signin"
check "signin" 200 "${JSON[@]}" -d "$CREDS" "$BASE/auth/signin"
TOKEN="$(field access_token)"; REFRESH="$(field refresh_token)"
AUTH=(-H "Authorization: Bearer $TOKEN")
check "me" 200 "${AUTH[@]}" "$BASE/auth/me"
check "refresh" 200 -X POST -H "Authorization: Bearer $REFRESH" "$BASE/auth/refresh"
check "execute without token" 401 "${JSON[@]}" -d '{"code":"print(1)"}' "$BASE/execute"
run() { check "$1" 200 "${AUTH[@]}" "${JSON[@]}" -d "$2" "$BASE/execute"; }
run "run code" '{"code":"print(int(input())*2)","stdin":"21"}'
expect exit_code 0
[ "$(field stdout)" = "42" ] || { echo "FAIL: wrong output"; cat "$BODY_FILE"; exit 1; }
run "infinite loop stopped" '{"code":"while True: pass"}'
[ "$(field exit_code)" != "0" ] || { echo "FAIL: loop was not stopped"; exit 1; }
run "memory limit" '{"code":"x = bytearray(10**9)"}'
[ "$(field exit_code)" != "0" ] || { echo "FAIL: memory not limited"; exit 1; }
run "secrets hidden" '{"code":"import os\nprint(os.environ.get(\"JWT_SECRET_KEY\"))\ntry:\n    open(f\"/proc/{os.getppid()}/environ\").read(); print(\"LEAK\")\nexcept PermissionError:\n    print(\"blocked\")"}'
[ "$(field stdout)" = $'None\nblocked' ] || { echo "FAIL: isolation"; cat "$BODY_FILE"; exit 1; }
echo "All checks passed."
```

### `scripts/user_data.sh`

```bash
#!/bin/bash
# EC2 launch template user data (Amazon Linux 2023). Runs as root on first boot.
set -euo pipefail

REGION="ap-south-1"          # us-east-1 in the US launch template
ACCOUNT_ID="123456789012"   # <-- your AWS account ID
IMAGE_TAG="v1"
REGISTRY="$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"
IMAGE="$REGISTRY/coderunner-api:$IMAGE_TAG"

dnf install -y docker
systemctl enable --now docker

param() {
  aws ssm get-parameter --region "$REGION" --name "$1" \
    --with-decryption --query Parameter.Value --output text
}

# Assign first, so a failed lookup stops the script
DATABASE_URL="$(param /coderunner/DATABASE_URL)"
JWT_SECRET_KEY="$(param /coderunner/JWT_SECRET_KEY)"

umask 077
cat > /etc/coderunner.env <<ENV
DATABASE_URL=$DATABASE_URL
JWT_SECRET_KEY=$JWT_SECRET_KEY
REGION_NAME=$REGION
ENV

aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY"
docker pull "$IMAGE"

docker run -d --name coderunner-api --restart unless-stopped \
  -p 5000:5000 \
  --env-file /etc/coderunner.env \
  --read-only --tmpfs /tmp:size=64m \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --memory 700m --pids-limit 256 \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE"
```

---

## 4. Test locally with Docker Compose

You need Docker Desktop (or Docker Engine with the Compose plugin).

### 4.1 Create `.env`

```bash
cp .env.example .env
# put real values in it
sed -i.bak "s/replace_with_64_hex_characters/$(openssl rand -hex 32)/" .env
sed -i.bak "s/change_me_local_only/$(openssl rand -hex 16)/" .env
rm .env.bak
```

### 4.2 Build and start

```bash
docker compose up --build -d
docker compose ps            # db should be "healthy", api "running"
docker compose logs -f api   # Ctrl+C to stop following
```

### 4.3 Run the smoke test

```bash
chmod +x scripts/smoke_test.sh
./scripts/smoke_test.sh http://localhost:8000
```

Every line should start with `ok`, ending with `All checks passed.`

### 4.4 Try it by hand

```bash
BASE=http://localhost:8000

curl -s -X POST $BASE/auth/signup -H 'Content-Type: application/json' \
  -d '{"username":"shivansh","password":"MyStrongPass1"}'

TOKEN=$(curl -s -X POST $BASE/auth/signin -H 'Content-Type: application/json' \
  -d '{"username":"shivansh","password":"MyStrongPass1"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')

curl -s $BASE/auth/me -H "Authorization: Bearer $TOKEN"

curl -s -X POST $BASE/execute -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"code":"name=input()\nprint(\"hello\", name)","stdin":"world"}'
```

The last call returns:

```json
{"stdout":"hello world\n","stderr":"","exit_code":0,"timed_out":false}
```

A negative `exit_code` means the process was killed by a signal; `-9` usually means a limit was hit.

### 4.5 Check the database holds only users

```bash
docker compose exec db psql -U appuser -d coderunner -c '\dt' \
  -c 'SELECT id, username, left(password_hash, 20) AS hash, created_at FROM users;'
```

### 4.6 Stop

```bash
docker compose down        # keep data
docker compose down -v     # delete data too
```

---

## 5. Deploy to AWS (console)

Region used here: **Asia Pacific (Mumbai) `ap-south-1`** (called BLR below). Section 9 adds a second region. Keep the console in that region throughout.

> **Cost:** the NAT gateway, ALB, EC2 instances, RDS and public IPv4 addresses can all bill by the hour. Set a budget alert in **Billing → Budgets**, and follow section 8 when finished.

### Step 1: VPC

**VPC → Create VPC → VPC and more**

| Setting | Value |
|---|---|
| Name tag auto-generation | `coderunner` |
| IPv4 CIDR | `10.0.0.0/16` |
| Availability Zones | 2 |
| Public subnets | 2 |
| Private subnets | 2 |
| NAT gateways | In 1 AZ (cheaper; one per AZ for real availability) |
| VPC endpoints | None |
| DNS hostnames and DNS resolution | enabled |

Click **Create VPC**.

### Step 2: Security groups

**EC2 → Security Groups → Create security group**, all in the `coderunner` VPC. Create them in this order.

| Name | Inbound rule | Source |
|---|---|---|
| `coderunner-alb-sg` | HTTP 80 (and HTTPS 443 if doing step 12) | `0.0.0.0/0` |
| `coderunner-app-sg` | Custom TCP 5000 | `coderunner-alb-sg` |
| `coderunner-db-sg` | PostgreSQL 5432 | `coderunner-app-sg` |

Leave outbound rules at the default. No SSH port is opened.

### Step 3: RDS PostgreSQL

First create the subnet group: **RDS → Subnet groups → Create DB subnet group**

- Name `coderunner-db-subnets`, VPC `coderunner`
- Both AZs, and select the **two private subnets**

Generate a password on your machine (hex, so it needs no escaping inside a URL):

```bash
openssl rand -hex 24
```

Then **RDS → Databases → Create database** (choose the full / standard configuration option, not the express or easy one):

| Setting | Value |
|---|---|
| Engine | PostgreSQL, version 16 or newer |
| Template | Free tier / Sandbox (or Dev/Test) |
| DB instance identifier | `coderunner-db` |
| Master username | `appuser` |
| Credentials management | Self managed, paste the password |
| Instance class | `db.t4g.micro` (or the smallest offered) |
| Storage | 20 GB gp3 |
| VPC | `coderunner` |
| DB subnet group | `coderunner-db-subnets` |
| Public access | **No** |
| Security group | choose existing `coderunner-db-sg` (remove `default`) |
| Additional configuration → **Initial database name** | `coderunner` (easy to miss) |

Create it, wait for **Available**, then copy the **Endpoint** from Connectivity & security.

RDS for PostgreSQL 15 and later requires SSL by default (`rds.force_ssl=1`), so the connection string below uses `sslmode=require`.

### Step 4: ECR repository and image push

**ECR → Create repository**: private, name `coderunner-api`.

From your machine, inside the project folder (AWS CLI v2 configured with an IAM identity that can push to ECR):

```bash
REGION=ap-south-1
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REGISTRY=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com

aws ecr get-login-password --region $REGION \
  | docker login --username AWS --password-stdin $REGISTRY

# --platform matters on Apple Silicon Macs: the EC2 instances here are x86_64
docker buildx build --platform linux/amd64 \
  -t $REGISTRY/coderunner-api:v1 --push .

echo $ACCOUNT_ID   # you need this in scripts/user_data.sh
```

### Step 5: Secrets in SSM Parameter Store

**Systems Manager → Parameter Store → Create parameter**, twice. Type **SecureString**, default KMS key.

| Name | Value |
|---|---|
| `/coderunner/DATABASE_URL` | `postgresql+psycopg2://appuser:PASSWORD@ENDPOINT:5432/coderunner?sslmode=require` |
| `/coderunner/JWT_SECRET_KEY` | output of `openssl rand -hex 32` |

All instances read the same JWT secret, so a token issued by one instance works on every other.

### Step 6: IAM role for EC2

**IAM → Roles → Create role → AWS service → EC2**

1. Attach `AmazonSSMManagedInstanceCore` (shell access through Session Manager)
2. Attach `AmazonEC2ContainerRegistryReadOnly` (pull the image)
3. Name it `coderunner-ec2-role` and create it. The console also creates an **instance profile** with the same name, which is what the launch template selects
4. Open the role → **Add permissions → Create inline policy → JSON**, replace `ACCOUNT_ID`, name it `coderunner-read-params`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:*:ACCOUNT_ID:parameter/coderunner/*"
    }
  ]
}
```

### Step 7: Target group

**EC2 → Target Groups → Create target group**

| Setting | Value |
|---|---|
| Target type | Instances |
| Name | `coderunner-tg` |
| Protocol / port | HTTP / **5000** |
| VPC | `coderunner` |
| Health check path | `/health` |
| Healthy / unhealthy threshold | 2 / 3 |
| Interval | 15 seconds |

Do not register any targets. The Auto Scaling group does that.

### Step 8: Application Load Balancer

**EC2 → Load Balancers → Create → Application Load Balancer**

- Name `coderunner-alb`, **Internet-facing**, IPv4
- VPC `coderunner`, both AZs, **public** subnets
- Security group: only `coderunner-alb-sg`
- Listener HTTP:80 → forward to `coderunner-tg`

### Step 9: Launch template

**EC2 → Launch Templates → Create launch template**

| Setting | Value |
|---|---|
| Name | `coderunner-lt` |
| AMI | Amazon Linux 2023, **64-bit (x86)** |
| Instance type | `t3.micro` |
| Key pair | none |
| Subnet | do not include |
| Security group | `coderunner-app-sg` |
| Advanced → IAM instance profile | `coderunner-ec2-role` |
| Advanced → Metadata accessible | Enabled |
| Advanced → Metadata version | **V2 only (token required)** |
| Advanced → Metadata response hop limit | **1** |
| Advanced → User data | contents of `scripts/user_data.sh`, with your `ACCOUNT_ID` |

The hop limit of 1 matters: it stops containers (and therefore submitted code) from obtaining the instance's IAM credentials from the metadata service, while the boot script on the host still can.

### Step 10: Auto Scaling group

**EC2 → Auto Scaling Groups → Create**

1. Name `coderunner-asg`, launch template `coderunner-lt`, version **Latest**
2. VPC `coderunner`, select the **two private subnets**
3. Attach to an existing load balancer target group: `coderunner-tg`
4. Turn on **Elastic Load Balancing health checks**, grace period **180** seconds
5. Desired **2**, minimum **2**, maximum **4**
6. Scaling policy: **Target tracking**, Average CPU utilization, target **50**, instance warmup 180
7. Create

After a few minutes, **Target Groups → coderunner-tg → Targets** should show two **healthy** instances.

### Step 11: Test through the load balancer

Copy the ALB **DNS name**:

```bash
./scripts/smoke_test.sh http://coderunner-alb-XXXXXXXX.ap-south-1.elb.amazonaws.com
```

Confirm submitted code cannot reach instance credentials (set `BASE` to the ALB URL and get a `TOKEN` as in 4.4):

```bash
curl -s -X POST $BASE/execute -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"code":"import urllib.request as u\nr=u.Request(\"http://169.254.169.254/latest/api/token\",method=\"PUT\",headers={\"X-aws-ec2-metadata-token-ttl-seconds\":\"60\"})\ntry:\n    u.urlopen(r,timeout=2); print(\"REACHABLE - fix hop limit\")\nexcept Exception:\n    print(\"blocked\")"}'
```

`stdout` should be `blocked`.

### Step 12: HTTPS (do this before real passwords go over the internet)

Over plain HTTP, passwords and tokens travel unencrypted. With a domain such as `multicluster.uk` on Cloudflare:

1. **ACM** (in `ap-south-1`) → Request public certificate → `runner.multicluster.uk` → DNS validation
2. Add the shown CNAME record in Cloudflare, set to **DNS only**; wait for **Issued**
3. ALB → Add listener **HTTPS:443** → forward to `coderunner-tg`, select the certificate
4. Add inbound 443 to `coderunner-alb-sg`
5. Edit the HTTP:80 listener to **redirect to HTTPS 443**
6. In Cloudflare add a CNAME `runner` → the ALB DNS name (start with DNS only)
7. `./scripts/smoke_test.sh https://runner.multicluster.uk`

### Step 13: Watch autoscaling (optional)

Send many CPU-heavy runs in parallel, then watch **Auto Scaling group → Activity**:

```bash
for i in $(seq 1 2000); do echo $i; done | xargs -P 20 -I{} \
  curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/execute \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"while True: pass"}' | sort | uniq -c
```

A mix of `200` and `429` is expected. Burstable `t3` instances use CPU credits, so a long load test can add cost.

---

## 6. Verify, update, troubleshoot

### Ship a new version

```bash
docker buildx build --platform linux/amd64 -t $REGISTRY/coderunner-api:v2 --push .
```

1. **Launch Templates → coderunner-lt → Modify (create new version)**, change `IMAGE_TAG="v2"` in user data. Check the metadata settings from step 9 are still there.
2. **Auto Scaling group → Instance refresh → Start**, minimum healthy percentage 50.

### Get a shell on an instance

**EC2 → Instances → select → Connect → Session Manager**

```bash
sudo tail -n 80 /var/log/cloud-init-output.log   # boot script output
sudo docker ps -a
sudo docker logs --tail 100 coderunner-api
curl -s localhost:5000/ready
```

### Common problems

| Symptom | Likely cause |
|---|---|
| Targets unhealthy, no container | user data failed: read `cloud-init-output.log` (wrong `ACCOUNT_ID`, missing IAM policy, no NAT route) |
| `exec format error` | image built for ARM; rebuild with `--platform linux/amd64` |
| `/health` ok but `/ready` returns 503 | DB security group, wrong endpoint or password in the parameter |
| `no pg_hba.conf entry ... SSL off` | `?sslmode=require` missing from `DATABASE_URL` |
| `database "coderunner" does not exist` | initial database name was left empty in step 3 |
| 502 from the ALB | container not listening yet, or app security group blocks 5000 from the ALB |
| Instances replaced in a loop | health check grace period too short, or the container keeps crashing |
| `/execute` returns 500 | check container logs; `prlimit` and a writable `/tmp` are needed |
| Port 8000 busy locally | change the left side of `ports` in `docker-compose.yml` |
| Changed a parameter, nothing happened | values are read at boot; start an instance refresh |

---

## 7. Security limits

Running strangers' code is remote code execution by design. This setup is suitable for learning, **not** for an open public service.

**Covered:** resource limits, timeout, output cap, secrets hidden from user code, non-root container with no capabilities, read-only filesystem, private instances and database, metadata blocked by hop limit.

**Not covered:**

- Submitted code shares the host kernel with the API
- It runs as the same user as the API, so it can stop API processes, read other runs' temporary files, and leave detached processes or files behind
- It has outbound network access: it can call the internet through NAT, reach the API itself, and open a connection to the RDS port (it does not have the password)
- It can read the application source files in the container
- No rate limiting, and anyone can sign up. Restrict the ALB security group to your own IP while learning
- No token revocation (sign out) and no schema migrations
- The app connects as the RDS master user; create a lesser user for anything real

For production, run each submission in a separate sandbox with no network (for example gVisor, Firecracker microVMs, or AWS Lambda) behind a queue, and keep the API away from execution.

---

## 8. Tear down (single region)

Delete in this order:

1. Auto Scaling group (this terminates the instances)
2. Load balancer, then target group
3. Launch template
4. RDS instance (skip the final snapshot if you don't need data, and check for leftover snapshots and backups), then the DB subnet group
5. **NAT gateway**, wait until deleted, then **release its Elastic IP**
6. Security groups (`db`, then `app`, then `alb`), then the VPC
7. ECR repository, SSM parameters, IAM role
8. ACM certificate and Cloudflare records, if created


---

## 9. Multi-region: Mumbai (BLR) + N. Virginia (US), geo routing and failover

**Goal**

- Users in Asia are answered by BLR.
- Users in the west (US, Europe, everything else) are answered by US.
- If US goes down, all traffic goes to BLR. If BLR goes down, Asia users fall back to US.

Finish sections 1 to 5 for BLR first and confirm it works. Section 9 then adds US.

### 9.1 Architecture

```
                 runner.multicluster.uk  (Route 53, geolocation + health checks)
                    │                                   │
            Asia (continent AS)                   everything else
                    │                                   │
                BLR ALB  ◄──── US region down ────  US ALB (primary)
                    │                                   │
            ASG (ap-south-1)                      ASG (us-east-1)
                    │                                   │
                    └──────────►  RDS PostgreSQL  ◄─────┘
                               (BLR, VPC peering)
```

Decisions you should know about:

| Topic | Choice | Consequence |
|---|---|---|
| Database | One RDS instance in BLR; US app servers connect to it over VPC peering | Simple, and users and tokens work in both regions. Sign in and sign up from the US take roughly 200 ms longer. |
| If **BLR's database** fails | Everything fails (including US) | This design protects against **US** failure. To also survive a BLR database failure you need a cross-region read replica you promote by hand, or Aurora Global Database. That is a separate project. |
| JWT secret | **Identical** in both regions | A token issued in one region is accepted by the other. This matters during failover. |
| DNS | Route 53 hosts `runner.multicluster.uk` | Cloudflare only delegates the subdomain, so Cloudflare proxying is not in the path. |
| Failover speed | About 30 s to detect plus the DNS TTL (60 s) | Not instant. Browsers and resolvers that cache longer take longer. |

### 9.2 Build the US region (us-east-1)

Switch the console to **N. Virginia (us-east-1)** and repeat these steps. The differences from BLR are in the table; everything else is the same as the matching BLR step.

| BLR step | In US |
|---|---|
| 1 VPC | CIDR **`10.1.0.0/16`**. Ranges must not overlap with BLR (`10.0.0.0/16`) or peering fails. Same layout: 2 public, 2 private subnets, 1 NAT |
| 2 Security groups | Same `alb-sg` and `app-sg`. Create **no** `db-sg` and no RDS here |
| 3 RDS | **Skip.** The database stays in BLR |
| 4 ECR | See 9.3: replicate the image instead of pushing again |
| 5 Parameter Store | Create `/coderunner/JWT_SECRET_KEY` with the **same value as BLR**, and `/coderunner/DATABASE_URL` with the **BLR endpoint** (same string as BLR, see 9.4) |
| 6 IAM role | Reuse `coderunner-ec2-role` (IAM is global). The policy now uses `arn:aws:ssm:*:...` so it covers both regions |
| 7 to 10 | Same target group, ALB, launch template, and Auto Scaling group. Pick the **x86 Amazon Linux 2023 AMI shown in us-east-1**. In user data set `REGION="us-east-1"` |

Check **Target Groups → Targets** shows healthy instances. They will stay unhealthy for `/ready` until 9.4 is done, but the ALB check uses `/health`, so they should be healthy now.

### 9.3 Replicate the image to US

In **BLR**: **ECR → Private registry → Replication → Edit → Add rule**

- Destination: **us-east-1**
- Filter (repository prefix): `coderunner-api`

Replication only copies images pushed **after** the rule exists, so push the tag again from your machine (use a new tag, for example `v2`, and set `IMAGE_TAG="v2"` in both launch templates), or run `docker buildx build ... --push` again. Check **ECR (us-east-1) → coderunner-api** shows the tag before refreshing instances.

### 9.4 Connect the regions privately (VPC peering)

1. In **us-east-1**: **VPC → Peering connections → Create**. Requester: the US VPC. Accepter: **another region → ap-south-1**, and paste the **BLR VPC ID**.
2. In **ap-south-1**: **Peering connections → select the request → Actions → Accept request**.
3. In both regions, select the peering connection → **Actions → Edit DNS settings** and enable **DNS resolution** for both sides (so the RDS hostname resolves to its private address from the US).
4. **Routes.** In BLR, open the route table of **each private subnet** and add `10.1.0.0/16 → the peering connection`. In US do the reverse: `10.0.0.0/16 → peering` in each private route table.
5. **Database security group.** In BLR `coderunner-db-sg`, add inbound PostgreSQL 5432 from **`10.1.0.0/16`**. (Security groups cannot be referenced across regions, so use the CIDR.)

The US `DATABASE_URL` is the BLR endpoint with `?sslmode=require`, exactly as in step 5.

Test from a US instance (EC2 → Connect → Session Manager):

```bash
curl -s localhost:5000/ready
```

Expected `{"database":"reachable","status":"ok"}`. If it fails: check the peering is **Active**, both route tables, the DNS setting, and the DB security group.

Redeploy US instances if they started before this step (**Instance refresh**), and check `curl -s localhost:5000/` shows `"region":"us-east-1"`.

### 9.5 HTTPS certificates (one per region)

An ALB can only use a certificate from its own region.

- **ACM in ap-south-1** and **ACM in us-east-1**: request a certificate for `runner.multicluster.uk` in each.
- The DNS validation record is the same in both regions, so one CNAME in the Route 53 hosted zone (9.6) validates both.
- Add an HTTPS:443 listener on each ALB with its own region's certificate, then follow step 12's listener and security group changes in both regions.

### 9.6 Route 53 hosted zone

1. **Route 53 → Hosted zones → Create hosted zone**: `runner.multicluster.uk`, public.
2. Copy the 4 name servers. In **Cloudflare** add 4 **NS** records for the name `runner` pointing to them. Remove any older `runner` CNAME from step 12.
3. Add the ACM validation CNAME records here (9.5), then wait for both certificates to show **Issued**.

### 9.7 Health checks

**Route 53 → Health checks → Create**, two of them:

| Setting | BLR check | US check |
|---|---|---|
| Name | `coderunner-blr` | `coderunner-us` |
| What to monitor | Endpoint | Endpoint |
| Specify endpoint by | Domain name | Domain name |
| Domain name | BLR ALB DNS name | US ALB DNS name |
| Protocol / port | HTTPS / 443 (or HTTP / 80 before HTTPS) | same |
| Path | `/ready` | `/ready` |
| Advanced: Host name | `runner.multicluster.uk` | `runner.multicluster.uk` |
| Advanced: Enable SNI | on (HTTPS only) | on (HTTPS only) |
| Request interval | Fast (10 seconds) | Fast (10 seconds) |
| Failure threshold | 3 | 3 |

`/ready` is used on purpose: if a region cannot reach the database, it is not usable and should be taken out.

### 9.8 DNS records

In the `runner.multicluster.uk` hosted zone. First create the helper record, then the two geolocation records.

**A. Helper: `west.runner.multicluster.uk`, failover routing**

| Field | Primary | Secondary |
|---|---|---|
| Record type | A, **Alias** to ALB | A, **Alias** to ALB |
| Route traffic to | US ALB (us-east-1) | BLR ALB (ap-south-1) |
| Failover record type | Primary | Secondary |
| Health check | `coderunner-us` | `coderunner-blr` |
| Evaluate target health | No | No |
| Record ID | `west-primary-us` | `west-secondary-blr` |

**B. Asia: `runner.multicluster.uk` (the zone apex), geolocation routing**

| Field | Value |
|---|---|
| Record type | A, Alias to ALB (BLR) |
| Location | **Asia** (continent) |
| Health check | `coderunner-blr` |
| Evaluate target health | No |
| Record ID | `geo-asia-blr` |

Also create the same with location **Oceania** if you want Australia and New Zealand served from BLR.

**C. Everything else: `runner.multicluster.uk`, geolocation routing**

| Field | Value |
|---|---|
| Record type | A, **Alias to another record in this hosted zone** → `west.runner.multicluster.uk` |
| Location | **Default** |
| Evaluate target health | **Yes** |
| Record ID | `geo-default-west` |

So: Asia goes to BLR. Everyone else goes to the helper record, which is US while it is healthy and BLR when it is not. If BLR becomes unhealthy, the Asia record is skipped and Route 53 uses the less specific Default record, so Asia fails over to US.

### 9.9 Test geo routing

Route 53 decides by the **location of the DNS resolver**, or of the client subnet if the resolver passes it. Use the console's tester: **hosted zone → record → Test record**, name `runner.multicluster.uk`, type A, and fill **EDNS0 client subnet IP** with an address from the country you want to test.

| Test client | Expected answer |
|---|---|
| A Mumbai or Singapore IP | BLR ALB addresses |
| A US or German IP | US ALB addresses |

With real DNS, from any machine:

```bash
dig +short runner.multicluster.uk
curl -s https://runner.multicluster.uk/        # shows "region": ...
```

From India you should see `"region":"ap-south-1"`. To see the US answer from India, either use a US VPN or a SOCKS proxy through a US host (`curl --socks5-hostname localhost:1080 ...`).

Use the region field to check which side answered, then run the smoke test against the domain:

```bash
./scripts/smoke_test.sh https://runner.multicluster.uk
```

### 9.10 Test failure of the US region

1. From a US vantage point, run: `watch -n 5 'curl -s https://runner.multicluster.uk/'` and keep it open. It shows `"region":"us-east-1"`.
2. In **us-east-1 → Auto Scaling group → Edit**, set desired, minimum and maximum to **0**. Instances terminate and the ALB has no healthy targets. (Or on one instance run `sudo docker stop coderunner-api` if you have a single one left.)
3. In **Route 53 → Health checks**, `coderunner-us` turns **Unhealthy** after about 30 seconds.
4. After the 60 second TTL the same command shows `"region":"ap-south-1"`.
5. Bring US back: set the ASG back to min 2, desired 2, max 4. Once targets are healthy and `coderunner-us` is **Healthy**, traffic returns to US.

Tokens issued by US during this test still work on BLR, because the secret is shared.

What to expect, honestly:

- Requests during the first 30 to 90 seconds fail or time out for users still sent to US. Clients should retry.
- Users whose resolver caches longer than the TTL stay on the dead region longer.
- All of BLR must handle the full load. Size the BLR Auto Scaling maximum (and your NAT and RDS) for the combined traffic.

### 9.11 Troubleshooting

| Symptom | Likely cause |
|---|---|
| Health check unhealthy though the app works | ALB security group blocks Route 53 checkers (open 443/80 to `0.0.0.0/0`), wrong Host header, or HTTPS without SNI |
| US `/ready` returns 503 | Peering route or DB security group missing, DNS resolution over peering off, or wrong password |
| Everyone lands in one region | Geolocation record missing Default, or testing from a resolver in the same country (use the console tester) |
| `Alias target ... not found` | The helper record `west` must exist before record C |
| US image pull fails | ECR replication did not copy the tag; check `ECR (us-east-1)` |
| 401 on one region only | The two `JWT_SECRET_KEY` parameters are different |
| Slow sign in from US | Expected: database is in BLR |

### 9.12 Extra cost and teardown

Second region adds: another NAT gateway, ALB, EC2 instances, public IPv4 addresses, 2 Route 53 health checks, and inter-region data transfer for database traffic. Not tested by me; check your own bill.

Tear down in addition to section 8: the Route 53 records (but not the zone's NS and SOA records), health checks, hosted zone and Cloudflare `runner` NS records, the VPC peering connection and the routes pointing to it, the whole US stack in the same order as section 8 (without RDS), the ECR replication rule and the replicated repository in us-east-1, the US SSM parameters, and the US ACM certificate.