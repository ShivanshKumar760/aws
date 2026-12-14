# Bookshelf Microservices: Flask + Postgres on Elastic Beanstalk and EKS

A rework of the "Running Flask on Kubernetes" books API as two microservices:

| Piece | Tech | Runs on |
|---|---|---|
| **user-service** (signup, login, issues JWT) | Flask, `dataset`, Neon Postgres | **Elastic Beanstalk** (Docker, custom VPC via Pulumi) |
| **book-service** (authors manage their books, verifies the JWT) | Flask, `dataset`, Neon Postgres | **EKS** (deployed by **Argo CD**) |
| **frontend** | React (Vite) | **Cloudflare Pages** |
| Images | ECR | `books/user-service`, `books/book-service` |
| CI | GitHub Actions | build image, push to ECR, deploy to EB, bump k8s manifest |
| IaC | Pulumi (TypeScript) for VPC/EB/ECR/IAM, `eksctl` for the cluster | |

```
                      Cloudflare Pages (React)
                         |             |
              signup/login           books CRUD
                         v             v
      api-users.example.com      api-books.example.com   (Cloudflare proxied DNS = HTTPS)
                         |             |
            Elastic Beanstalk        EKS (NLB -> book-service pods)
            (custom VPC, ALB)              ^
                  |                        | ArgoCD watches k8s/ in Git
            user-service                   | GitHub Actions bumps the image tag
                  |                        |
              Neon: users_db           Neon: books_db

   JWT (HS256) is signed by user-service, verified by book-service using the same JWT_SECRET.
```

> **Nothing here has been run end to end.** Treat the first deploy as a debugging session and check version numbers against current docs. Details I checked while writing this are in the "Free-tier reality check" below.

---

## 0. Free-tier reality check (read first)

- **EKS control plane is not free-tier.** It costs about $0.10/hour (~$73/month) and only gets covered if you have AWS credits. Same for an ALB/NLB and a NAT gateway. The `m7i-flex.large` node and `t3.micro` are free-tier/credit eligible. Check **Billing → Free Tier** before you start, and tear everything down when you are not using it (section 12).
- **Your cluster YAML pinned Kubernetes 1.32. That is now in EKS *extended* support**, which costs extra per cluster-hour. This guide uses **1.35** (standard support until March 2027 per the EKS calendar). Pick the newest version your `eksctl` supports (`eksctl version`; upgrade it if 1.35 is rejected).
- From 1.33 on EKS only ships Amazon Linux 2023 / Bottlerocket AMIs, so the YAML sets `amiFamily: AmazonLinux2023`.
- I dropped the `aws-ebs-csi-driver` addon because nothing here is stateful (Neon holds the data). Add it back only if you later run a StatefulSet.
- Pulumi has a `mode` switch for Elastic Beanstalk:
  - `free`: one EC2 instance in a **public** subnet, no ALB, no NAT. Cheapest.
  - `prod`: ALB in the public subnets, instances in the **private** subnets, one NAT gateway. This is what the 2 public + 2 private design is for, but the ALB and NAT cost money.

---

## 1. Repo layout

One monorepo keeps CI simple.

```
bookshelf/
├── user-service/
│   ├── app.py
│   ├── db.py
│   ├── init_db.py
│   ├── requirements.txt
│   ├── Dockerfile
│   └── .dockerignore
├── book-service/
│   ├── app.py
│   ├── db.py
│   ├── init_db.py
│   ├── requirements.txt
│   ├── Dockerfile
│   └── .dockerignore
├── frontend/                      # Vite + React
├── k8s/
│   └── book-service/
│       ├── deployment.yaml
│       └── service.yaml
├── argocd/
│   └── book-service-app.yaml
├── infra/
│   ├── eks/cluster.yaml
│   └── pulumi-eb/                 # Pulumi project (VPC, EB, ECR, IAM, OIDC)
├── .github/workflows/
│   ├── user-service.yml
│   └── book-service.yml
├── docker-compose.yml             # local dev
└── local-db-init.sql
```

---

## 2. Neon databases

Microservices should not share a database, so create **two databases** (one Neon project is fine):

1. In the Neon console create a project, then two databases: `users_db` and `books_db`.
2. Copy each connection string. They look like:
   `postgresql://USER:PASSWORD@ep-xxxx.region.aws.neon.tech/users_db?sslmode=require`
3. Choose the Neon region closest to the AWS region you deploy to (the dropdown shows what exists).

Neon scales to zero after idle time and drops open connections. The `db.py` below pings and reconnects on every request, so the first request after a pause is slow but does not error.

Generate one shared JWT secret:

```bash
openssl rand -hex 32
```

---

## 3. user-service

### `user-service/requirements.txt`

```
Flask==3.1.0
flask-cors==5.0.0
gunicorn==23.0.0
PyJWT==2.10.1
dataset==1.6.2
SQLAlchemy>=1.4,<2.0
psycopg2-binary==2.9.10
```

`dataset` is built on SQLAlchemy 1.x, so keep SQLAlchemy below 2.0.

### `user-service/db.py`

```python
import os
import dataset


def _connect():
    url = os.environ["DATABASE_URL"].replace("postgres://", "postgresql://", 1)
    return dataset.connect(
        url,
        engine_kwargs={"pool_pre_ping": True, "pool_recycle": 240},
    )


_db = None


def get_db():
    """dataset pins one connection per thread. Neon closes idle connections,
    so ping first and rebuild the connection if it died."""
    global _db
    if _db is None:
        _db = _connect()
    try:
        list(_db.query("SELECT 1"))
    except Exception:
        try:
            _db.engine.dispose()
        except Exception:
            pass
        _db = _connect()
    return _db
```

This assumes sync gunicorn workers (one thread each), which is the default used below.

### `user-service/init_db.py`

Runs once before gunicorn starts. It is idempotent, and retries because Neon may be waking up.

```python
import time
from db import get_db


def init():
    db = get_db()
    users = db.create_table("users")  # creates "id" primary key if missing
    wanted = {
        "username": db.types.string(50),
        "email": db.types.string(255),
        "password_hash": db.types.string(255),
        "created_at": db.types.datetime,
    }
    for name, col_type in wanted.items():
        if name not in users.columns:
            users.create_column(name, col_type)
    users.create_index(["username"], unique=True)
    users.create_index(["email"], unique=True)


if __name__ == "__main__":
    for attempt in range(1, 6):
        try:
            init()
            print("users table ready")
            break
        except Exception as exc:  # noqa: BLE001
            print(f"init attempt {attempt} failed: {exc}")
            time.sleep(3)
    else:
        raise SystemExit("could not initialise database")
```

### `user-service/app.py`

```python
import datetime as dt
import os
import re
from functools import wraps

import jwt
from flask import Flask, g, jsonify, request
from flask_cors import CORS
from werkzeug.security import check_password_hash, generate_password_hash

from db import get_db

JWT_SECRET = os.environ["JWT_SECRET"]
JWT_ISSUER = os.environ.get("JWT_ISSUER", "user-service")
JWT_TTL_HOURS = int(os.environ.get("JWT_TTL_HOURS", "12"))

app = Flask(__name__)
CORS(app, origins=os.environ.get("CORS_ORIGINS", "*").split(","))

USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,50}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def err(message, status):
    return jsonify({"error": message}), status


def public_user(row):
    return {
        "id": row["id"],
        "username": row["username"],
        "email": row["email"],
        "created_at": row["created_at"].isoformat() if row["created_at"] else None,
    }


def make_token(user):
    now = dt.datetime.now(dt.timezone.utc)
    payload = {
        "sub": str(user["id"]),
        "username": user["username"],
        "iss": JWT_ISSUER,
        "iat": now,
        "exp": now + dt.timedelta(hours=JWT_TTL_HOURS),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm="HS256")


def auth_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        header = request.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return err("missing bearer token", 401)
        try:
            claims = jwt.decode(
                header[7:],
                JWT_SECRET,
                algorithms=["HS256"],
                issuer=JWT_ISSUER,
                options={"require": ["exp", "sub", "iss"]},
            )
        except jwt.PyJWTError as exc:
            return err(f"invalid token: {exc}", 401)
        g.claims = claims
        return fn(*args, **kwargs)

    return wrapper


@app.get("/")
@app.get("/health")
def health():
    return jsonify({"status": "ok", "service": "user-service"})


@app.post("/auth/signup")
def signup():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""

    if not USERNAME_RE.match(username):
        return err("username must be 3-50 chars: letters, digits, _ . -", 400)
    if not EMAIL_RE.match(email):
        return err("invalid email", 400)
    if len(password) < 8:
        return err("password must be at least 8 characters", 400)

    users = get_db()["users"]
    if users.find_one(username=username) or users.find_one(email=email):
        return err("username or email already taken", 409)

    try:
        user_id = users.insert(
            {
                "username": username,
                "email": email,
                "password_hash": generate_password_hash(password),
                "created_at": dt.datetime.now(dt.timezone.utc),
            }
        )
    except Exception:  # unique index race
        return err("username or email already taken", 409)

    user = users.find_one(id=user_id)
    return jsonify({"user": public_user(user), "token": make_token(user)}), 201


@app.post("/auth/login")
def login():
    data = request.get_json(silent=True) or {}
    identity = (data.get("username") or data.get("email") or "").strip()
    password = data.get("password") or ""

    users = get_db()["users"]
    user = users.find_one(username=identity) or users.find_one(email=identity.lower())
    if not user or not check_password_hash(user["password_hash"], password):
        return err("invalid credentials", 401)
    return jsonify({"user": public_user(user), "token": make_token(user)})


@app.get("/auth/me")
@auth_required
def me():
    user = get_db()["users"].find_one(id=int(g.claims["sub"]))
    if not user:
        return err("user no longer exists", 404)
    return jsonify({"user": public_user(user)})
```

### `user-service/Dockerfile`

```dockerfile
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
RUN useradd -m appuser && chown -R appuser /app
USER appuser

EXPOSE 5000
CMD ["sh", "-c", "python init_db.py && exec gunicorn --bind 0.0.0.0:5000 --workers 2 --timeout 60 app:app"]
```

### `user-service/.dockerignore`

```
__pycache__
*.pyc
.env
.venv
```

---

## 4. book-service

`requirements.txt`, `db.py`, `Dockerfile` and `.dockerignore` are **identical** to user-service (copy them).

### `book-service/init_db.py`

```python
import time
from db import get_db


def init():
    db = get_db()
    books = db.create_table("books")
    wanted = {
        "title": db.types.string(200),
        "description": db.types.text,
        "genre": db.types.string(80),
        "published_year": db.types.integer,
        "author_id": db.types.integer,
        "author_name": db.types.string(50),
        "created_at": db.types.datetime,
        "updated_at": db.types.datetime,
    }
    for name, col_type in wanted.items():
        if name not in books.columns:
            books.create_column(name, col_type)
    books.create_index(["author_id"])


if __name__ == "__main__":
    for attempt in range(1, 6):
        try:
            init()
            print("books table ready")
            break
        except Exception as exc:  # noqa: BLE001
            print(f"init attempt {attempt} failed: {exc}")
            time.sleep(3)
    else:
        raise SystemExit("could not initialise database")
```

If you run several replicas, two pods may race on first start. One may crash and restart once, which is harmless because the init is idempotent.

### `book-service/app.py`

The book service never talks to the user service and never touches the users database. It only checks the JWT signature, issuer and expiry, and trusts the `sub` and `username` claims.

```python
import datetime as dt
import os
from functools import wraps

import jwt
from flask import Flask, g, jsonify, request
from flask_cors import CORS

from db import get_db

JWT_SECRET = os.environ["JWT_SECRET"]
JWT_ISSUER = os.environ.get("JWT_ISSUER", "user-service")

app = Flask(__name__)
CORS(app, origins=os.environ.get("CORS_ORIGINS", "*").split(","))


def err(message, status):
    return jsonify({"error": message}), status


def now():
    return dt.datetime.now(dt.timezone.utc)


def serialize(row):
    out = dict(row)
    for key in ("created_at", "updated_at"):
        if out.get(key):
            out[key] = out[key].isoformat()
    return out


def auth_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        header = request.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return err("missing bearer token", 401)
        try:
            claims = jwt.decode(
                header[7:],
                JWT_SECRET,
                algorithms=["HS256"],
                issuer=JWT_ISSUER,
                options={"require": ["exp", "sub", "iss"]},
            )
        except jwt.PyJWTError as exc:
            return err(f"invalid token: {exc}", 401)
        g.user_id = int(claims["sub"])
        g.username = claims.get("username", "unknown")
        return fn(*args, **kwargs)

    return wrapper


def clean_book_payload(data, partial=False):
    fields = {}
    if "title" in data or not partial:
        title = (data.get("title") or "").strip()
        if not title or len(title) > 200:
            return None, "title is required (max 200 chars)"
        fields["title"] = title
    if "description" in data:
        fields["description"] = (data.get("description") or "").strip()
    if "genre" in data:
        fields["genre"] = (data.get("genre") or "").strip()[:80]
    if "published_year" in data:
        year = data.get("published_year")
        if year in (None, ""):
            fields["published_year"] = None
        else:
            try:
                fields["published_year"] = int(year)
            except (TypeError, ValueError):
                return None, "published_year must be a number"
    return fields, None


@app.get("/")
@app.get("/health")
def health():
    return jsonify({"status": "ok", "service": "book-service"})


# public: anyone can browse
@app.get("/books")
def list_books():
    limit = min(int(request.args.get("limit", 50)), 100)
    offset = max(int(request.args.get("offset", 0)), 0)
    filters = {}
    if request.args.get("author_id"):
        filters["author_id"] = int(request.args["author_id"])
    rows = get_db()["books"].find(order_by="-id", _limit=limit, _offset=offset, **filters)
    return jsonify({"books": [serialize(r) for r in rows]})


@app.get("/books/<int:book_id>")
def get_book(book_id):
    row = get_db()["books"].find_one(id=book_id)
    if not row:
        return err("book not found", 404)
    return jsonify({"book": serialize(row)})


# authenticated: the signed-in author's own books
@app.get("/books/mine")
@auth_required
def my_books():
    rows = get_db()["books"].find(author_id=g.user_id, order_by="-id")
    return jsonify({"books": [serialize(r) for r in rows]})


@app.post("/books")
@auth_required
def create_book():
    fields, problem = clean_book_payload(request.get_json(silent=True) or {})
    if problem:
        return err(problem, 400)
    books = get_db()["books"]
    book_id = books.insert(
        {
            **fields,
            "author_id": g.user_id,
            "author_name": g.username,
            "created_at": now(),
            "updated_at": now(),
        }
    )
    return jsonify({"book": serialize(books.find_one(id=book_id))}), 201


@app.put("/books/<int:book_id>")
@auth_required
def update_book(book_id):
    books = get_db()["books"]
    row = books.find_one(id=book_id)
    if not row:
        return err("book not found", 404)
    if row["author_id"] != g.user_id:
        return err("you can only edit your own books", 403)
    fields, problem = clean_book_payload(request.get_json(silent=True) or {}, partial=True)
    if problem:
        return err(problem, 400)
    books.update({**fields, "id": book_id, "updated_at": now()}, ["id"])
    return jsonify({"book": serialize(books.find_one(id=book_id))})


@app.delete("/books/<int:book_id>")
@auth_required
def delete_book(book_id):
    books = get_db()["books"]
    row = books.find_one(id=book_id)
    if not row:
        return err("book not found", 404)
    if row["author_id"] != g.user_id:
        return err("you can only delete your own books", 403)
    books.delete(id=book_id)
    return jsonify({"deleted": book_id})
```

`/books/mine` and `/books/<int:book_id>` do not collide because the second only matches integers.

> **Upgrade path:** HS256 means both services hold the same secret. For stricter isolation, switch to RS256: user-service signs with a private key, book-service only gets the public key.

---

## 5. Local development

### `local-db-init.sql`

```sql
CREATE DATABASE users_db;
CREATE DATABASE books_db;
```

### `docker-compose.yml`

```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: dev
      POSTGRES_PASSWORD: dev
    volumes:
      - ./local-db-init.sql:/docker-entrypoint-initdb.d/init.sql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U dev"]
      interval: 3s
      retries: 10

  user-service:
    build: ./user-service
    ports: ["5001:5000"]
    environment:
      DATABASE_URL: postgresql://dev:dev@postgres:5432/users_db
      JWT_SECRET: local-dev-secret-change-me-please-0123456789
      CORS_ORIGINS: "http://localhost:5173"
    depends_on:
      postgres: { condition: service_healthy }

  book-service:
    build: ./book-service
    ports: ["5002:5000"]
    environment:
      DATABASE_URL: postgresql://dev:dev@postgres:5432/books_db
      JWT_SECRET: local-dev-secret-change-me-please-0123456789
      CORS_ORIGINS: "http://localhost:5173"
    depends_on:
      postgres: { condition: service_healthy }
```

```bash
docker compose up --build
```

Smoke test the whole JWT flow:

```bash
# sign up, grab the token
TOKEN=$(curl -s -X POST localhost:5001/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"username":"jkr","email":"jkr@example.com","password":"supersecret1"}' | jq -r .token)

# create a book on the OTHER service using that token
curl -s -X POST localhost:5002/books \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"On the Road","genre":"Novel","published_year":1957}'

# public list, my list, and a request without a token (expect 401)
curl -s localhost:5002/books
curl -s localhost:5002/books/mine -H "Authorization: Bearer $TOKEN"
curl -s -o /dev/null -w "%{http_code}\n" -X POST localhost:5002/books -d '{}'
```

---

## 6. Frontend (React + Vite)

```bash
npm create vite@latest frontend -- --template react
cd frontend && npm install
```

### `frontend/.env.local` (local) and Cloudflare env vars (prod)

```
VITE_USER_API=http://localhost:5001
VITE_BOOK_API=http://localhost:5002
```

### `frontend/src/api.js`

```js
const USER_API = import.meta.env.VITE_USER_API;
const BOOK_API = import.meta.env.VITE_BOOK_API;

async function request(base, path, { method = "GET", body, token } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const signup = (body) => request(USER_API, "/auth/signup", { method: "POST", body });
export const login = (body) => request(USER_API, "/auth/login", { method: "POST", body });

export const listBooks = () => request(BOOK_API, "/books");
export const myBooks = (token) => request(BOOK_API, "/books/mine", { token });
export const addBook = (token, body) => request(BOOK_API, "/books", { method: "POST", body, token });
export const deleteBook = (token, id) => request(BOOK_API, `/books/${id}`, { method: "DELETE", token });
```

### `frontend/src/App.jsx`

```jsx
import { useEffect, useState } from "react";
import * as api from "./api";
import "./App.css";

function AuthForm({ onAuth }) {
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ username: "", email: "", password: "" });
  const [error, setError] = useState("");

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setError("");
    try {
      const data = mode === "login"
        ? await api.login({ username: form.username, password: form.password })
        : await api.signup(form);
      onAuth(data);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <form onSubmit={submit} className="card">
      <h2>{mode === "login" ? "Log in" : "Sign up as an author"}</h2>
      <input placeholder="username" value={form.username} onChange={set("username")} required />
      {mode === "signup" && (
        <input type="email" placeholder="email" value={form.email} onChange={set("email")} required />
      )}
      <input type="password" placeholder="password (8+ chars)" value={form.password} onChange={set("password")} required />
      {error && <p className="error">{error}</p>}
      <button type="submit">{mode === "login" ? "Log in" : "Create account"}</button>
      <button type="button" className="link" onClick={() => setMode(mode === "login" ? "signup" : "login")}>
        {mode === "login" ? "Need an account? Sign up" : "Have an account? Log in"}
      </button>
    </form>
  );
}

function BookList({ books, onDelete }) {
  if (!books.length) return <p className="muted">No books yet.</p>;
  return (
    <ul className="books">
      {books.map((b) => (
        <li key={b.id}>
          <strong>{b.title}</strong>
          <span className="muted"> by {b.author_name}{b.published_year ? ` (${b.published_year})` : ""}</span>
          {b.genre && <em> · {b.genre}</em>}
          {b.description && <p>{b.description}</p>}
          {onDelete && <button className="link" onClick={() => onDelete(b.id)}>delete</button>}
        </li>
      ))}
    </ul>
  );
}

export default function App() {
  const [session, setSession] = useState(() => {
    try { return JSON.parse(localStorage.getItem("session")); } catch { return null; }
  });
  const [allBooks, setAllBooks] = useState([]);
  const [mine, setMine] = useState([]);
  const [draft, setDraft] = useState({ title: "", genre: "", published_year: "", description: "" });
  const [error, setError] = useState("");

  const token = session?.token;

  async function refresh() {
    try {
      setAllBooks((await api.listBooks()).books);
      if (token) setMine((await api.myBooks(token)).books);
    } catch (err) {
      setError(err.message);
      if (err.message.startsWith("invalid token")) logout();
    }
  }

  useEffect(() => { refresh(); /* eslint-disable-next-line */ }, [token]);

  function onAuth(data) {
    localStorage.setItem("session", JSON.stringify(data));
    setSession(data);
  }
  function logout() {
    localStorage.removeItem("session");
    setSession(null);
    setMine([]);
  }

  async function add(e) {
    e.preventDefault();
    setError("");
    try {
      await api.addBook(token, draft);
      setDraft({ title: "", genre: "", published_year: "", description: "" });
      refresh();
    } catch (err) { setError(err.message); }
  }

  async function remove(id) {
    try { await api.deleteBook(token, id); refresh(); } catch (err) { setError(err.message); }
  }

  const set = (k) => (e) => setDraft({ ...draft, [k]: e.target.value });

  return (
    <main>
      <header>
        <h1>Bookshelf</h1>
        {session && <span>{session.user.username} <button className="link" onClick={logout}>log out</button></span>}
      </header>
      {error && <p className="error">{error}</p>}

      {!session ? <AuthForm onAuth={onAuth} /> : (
        <section>
          <h2>My books</h2>
          <form onSubmit={add} className="card">
            <input placeholder="title" value={draft.title} onChange={set("title")} required />
            <input placeholder="genre" value={draft.genre} onChange={set("genre")} />
            <input type="number" placeholder="year" value={draft.published_year} onChange={set("published_year")} />
            <textarea placeholder="description" value={draft.description} onChange={set("description")} />
            <button type="submit">Add book</button>
          </form>
          <BookList books={mine} onDelete={remove} />
        </section>
      )}

      <section>
        <h2>All books</h2>
        <BookList books={allBooks} />
      </section>
    </main>
  );
}
```

### `frontend/src/App.css`

```css
body { font-family: system-ui, sans-serif; background: #f6f7f9; margin: 0; }
main { max-width: 720px; margin: 0 auto; padding: 24px 16px; }
header { display: flex; justify-content: space-between; align-items: center; }
.card { background: #fff; padding: 16px; border-radius: 8px; display: grid; gap: 8px; margin-bottom: 16px; box-shadow: 0 1px 3px #0001; }
input, textarea { padding: 8px; border: 1px solid #ccd; border-radius: 6px; font: inherit; }
button { padding: 8px 12px; border: 0; border-radius: 6px; background: #3b5bdb; color: #fff; cursor: pointer; }
button.link { background: none; color: #3b5bdb; padding: 0 4px; }
.books { list-style: none; padding: 0; display: grid; gap: 8px; }
.books li { background: #fff; padding: 12px; border-radius: 8px; }
.muted { color: #667; } .error { color: #c92a2a; }
```

Remove the default Vite `index.css` import in `main.jsx` if it fights this styling.

```bash
npm run dev     # http://localhost:5173
```

---

## 7. Infrastructure for Elastic Beanstalk with Pulumi (custom VPC, 2 public + 2 private subnets)

### Create the project

```bash
mkdir -p infra/pulumi-eb && cd infra/pulumi-eb
pulumi new aws-typescript --name books-eb --stack dev --yes
aws configure get region      # make sure you are on ap-south-1, or:
pulumi config set aws:region ap-south-1
```

### Config

```bash
pulumi config set mode free                       # or "prod" (ALB + private subnets + NAT)
pulumi config set githubRepo YOUR_GH_USER/bookshelf
pulumi config set corsOrigins "https://books.pages.dev"   # update once Pages URL is known
pulumi config set createGithubOidc true           # set false if the account already has the GitHub OIDC provider
pulumi config set --secret jwtSecret "$(openssl rand -hex 32)"   # reuse this exact value for book-service
pulumi config set --secret userDbUrl "postgresql://...users_db?sslmode=require"
```

### `infra/pulumi-eb/index.ts`

```ts
import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

const cfg = new pulumi.Config();
const mode = cfg.get("mode") ?? "free"; // "free" | "prod"
const isProd = mode === "prod";
const githubRepo = cfg.require("githubRepo");
const createGithubOidc = cfg.getBoolean("createGithubOidc") ?? true;
const jwtSecret = cfg.requireSecret("jwtSecret");
const userDbUrl = cfg.requireSecret("userDbUrl");
const corsOrigins = cfg.get("corsOrigins") ?? "*";
const instanceType = cfg.get("instanceType") ?? "t3.micro";

const azs = aws.getAvailabilityZonesOutput({ state: "available" }).names;

// ---------------------------------------------------------------- VPC
const vpc = new aws.ec2.Vpc("books-vpc", {
  cidrBlock: "10.0.0.0/16",
  enableDnsSupport: true,
  enableDnsHostnames: true,
  tags: { Name: "books-vpc" },
});

const igw = new aws.ec2.InternetGateway("books-igw", {
  vpcId: vpc.id,
  tags: { Name: "books-igw" },
});

const publicSubnets = [0, 1].map(
  (i) =>
    new aws.ec2.Subnet(`public-${i}`, {
      vpcId: vpc.id,
      cidrBlock: `10.0.${i + 1}.0/24`,
      availabilityZone: azs.apply((a) => a[i]),
      mapPublicIpOnLaunch: true,
      tags: { Name: `books-public-${i + 1}` },
    }),
);

const privateSubnets = [0, 1].map(
  (i) =>
    new aws.ec2.Subnet(`private-${i}`, {
      vpcId: vpc.id,
      cidrBlock: `10.0.${i + 11}.0/24`,
      availabilityZone: azs.apply((a) => a[i]),
      mapPublicIpOnLaunch: false,
      tags: { Name: `books-private-${i + 1}` },
    }),
);

const publicRt = new aws.ec2.RouteTable("public-rt", {
  vpcId: vpc.id,
  routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: igw.id }],
  tags: { Name: "books-public-rt" },
});
publicSubnets.forEach(
  (s, i) =>
    new aws.ec2.RouteTableAssociation(`public-rta-${i}`, {
      subnetId: s.id,
      routeTableId: publicRt.id,
    }),
);

const privateRt = new aws.ec2.RouteTable("private-rt", {
  vpcId: vpc.id,
  tags: { Name: "books-private-rt" },
});
privateSubnets.forEach(
  (s, i) =>
    new aws.ec2.RouteTableAssociation(`private-rta-${i}`, {
      subnetId: s.id,
      routeTableId: privateRt.id,
    }),
);

// Private instances need a NAT to reach ECR and Neon. Only build one in prod mode.
if (isProd) {
  const eip = new aws.ec2.Eip("nat-eip", { domain: "vpc" });
  const nat = new aws.ec2.NatGateway(
    "nat",
    { allocationId: eip.id, subnetId: publicSubnets[0].id, tags: { Name: "books-nat" } },
    { dependsOn: [igw] },
  );
  new aws.ec2.Route("private-default-route", {
    routeTableId: privateRt.id,
    destinationCidrBlock: "0.0.0.0/0",
    natGatewayId: nat.id,
  });
}

// ---------------------------------------------------------------- ECR
const lifecycle = JSON.stringify({
  rules: [
    {
      rulePriority: 1,
      description: "keep last 10 images",
      selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: 10 },
      action: { type: "expire" },
    },
  ],
});

const userRepo = new aws.ecr.Repository("user-service-repo", {
  name: "books/user-service",
  forceDelete: true,
  imageScanningConfiguration: { scanOnPush: true },
});
const bookRepo = new aws.ecr.Repository("book-service-repo", {
  name: "books/book-service",
  forceDelete: true,
  imageScanningConfiguration: { scanOnPush: true },
});
new aws.ecr.LifecyclePolicy("user-lifecycle", { repository: userRepo.name, policy: lifecycle });
new aws.ecr.LifecyclePolicy("book-lifecycle", { repository: bookRepo.name, policy: lifecycle });

// ---------------------------------------------------------------- IAM for Beanstalk
const assume = (service: string) =>
  JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      { Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" },
    ],
  });

const serviceRole = new aws.iam.Role("eb-service-role", {
  assumeRolePolicy: assume("elasticbeanstalk.amazonaws.com"),
});
["service-role/AWSElasticBeanstalkEnhancedHealth", "service-role/AWSElasticBeanstalkManagedUpdatesCustomerRolePolicy"].forEach(
  (p, i) =>
    new aws.iam.RolePolicyAttachment(`eb-service-attach-${i}`, {
      role: serviceRole.name,
      policyArn: `arn:aws:iam::aws:policy/${p}`,
    }),
);

const instanceRole = new aws.iam.Role("eb-instance-role", {
  assumeRolePolicy: assume("ec2.amazonaws.com"),
});
[
  "AWSElasticBeanstalkWebTier",
  "AmazonEC2ContainerRegistryReadOnly", // lets the instance pull from ECR
  "AmazonSSMManagedInstanceCore",       // shell access via SSM, no SSH keys needed
].forEach(
  (p, i) =>
    new aws.iam.RolePolicyAttachment(`eb-instance-attach-${i}`, {
      role: instanceRole.name,
      policyArn: `arn:aws:iam::aws:policy/${p}`,
    }),
);
const instanceProfile = new aws.iam.InstanceProfile("eb-instance-profile", {
  role: instanceRole.name,
});

// ---------------------------------------------------------------- S3 bucket for app versions
// The "elasticbeanstalk-" prefix matters: the AWSElasticBeanstalkWebTier policy only grants
// instances read access to buckets whose names start with it.
const versionsBucket = new aws.s3.BucketV2("eb-versions", {
  bucketPrefix: "elasticbeanstalk-books-",
  forceDestroy: true,
});

// A placeholder app version (public nginx) so the environment can be created before
// the first real image exists. CI replaces it on the first deploy.
const placeholderDockerrun = JSON.stringify({
  AWSEBDockerrunVersion: "1",
  Image: { Name: "public.ecr.aws/nginx/nginx:stable", Update: "true" },
  Ports: [{ ContainerPort: 80 }],
});
const placeholderBundle = new aws.s3.BucketObjectv2("placeholder-bundle", {
  bucket: versionsBucket.id,
  key: "bootstrap/placeholder.zip",
  source: new pulumi.asset.AssetArchive({
    "Dockerrun.aws.json": new pulumi.asset.StringAsset(placeholderDockerrun),
  }),
});

// ---------------------------------------------------------------- Beanstalk
const ebApp = new aws.elasticbeanstalk.Application("user-service-app", {
  name: "books-user-service",
});
const placeholderVersion = new aws.elasticbeanstalk.ApplicationVersion("placeholder-version", {
  application: ebApp.name,
  bucket: versionsBucket.id,
  key: placeholderBundle.key,
  name: "placeholder",
});

const solutionStack = aws.elasticbeanstalk
  .getSolutionStack({ mostRecent: true, nameRegex: "^64bit Amazon Linux 2023 (.*) running Docker$" })
  .then((s) => s.name);

type Setting = { namespace: string; name: string; value: pulumi.Input<string> };
const s = (namespace: string, name: string, value: pulumi.Input<string>): Setting => ({
  namespace,
  name,
  value,
});

const instanceSubnets = isProd ? privateSubnets : publicSubnets;
const ids = (subnets: aws.ec2.Subnet[]) =>
  pulumi.interpolate`${subnets[0].id},${subnets[1].id}`;

const settings: Setting[] = [
  s("aws:ec2:vpc", "VPCId", vpc.id),
  s("aws:ec2:vpc", "Subnets", ids(instanceSubnets)),
  s("aws:ec2:vpc", "AssociatePublicIpAddress", isProd ? "false" : "true"),
  s("aws:autoscaling:launchconfiguration", "IamInstanceProfile", instanceProfile.name),
  s("aws:autoscaling:launchconfiguration", "InstanceType", instanceType),
  s("aws:elasticbeanstalk:environment", "ServiceRole", serviceRole.arn),
  s("aws:elasticbeanstalk:healthreporting:system", "SystemType", "enhanced"),
  // app configuration (visible in the EB console; fine for a tutorial)
  s("aws:elasticbeanstalk:application:environment", "DATABASE_URL", userDbUrl),
  s("aws:elasticbeanstalk:application:environment", "JWT_SECRET", jwtSecret),
  s("aws:elasticbeanstalk:application:environment", "JWT_ISSUER", "user-service"),
  s("aws:elasticbeanstalk:application:environment", "CORS_ORIGINS", corsOrigins),
];

if (isProd) {
  settings.push(
    s("aws:elasticbeanstalk:environment", "EnvironmentType", "LoadBalanced"),
    s("aws:elasticbeanstalk:environment", "LoadBalancerType", "application"),
    s("aws:ec2:vpc", "ELBSubnets", ids(publicSubnets)),
    s("aws:ec2:vpc", "ELBScheme", "public"),
    s("aws:autoscaling:asg", "MinSize", "2"),
    s("aws:autoscaling:asg", "MaxSize", "3"),
    // "/" returns 200 on both the placeholder nginx and the real Flask app
    s("aws:elasticbeanstalk:environment:process:default", "HealthCheckPath", "/"),
  );
} else {
  settings.push(s("aws:elasticbeanstalk:environment", "EnvironmentType", "SingleInstance"));
}

const ebEnv = new aws.elasticbeanstalk.Environment(
  "user-service-env",
  {
    name: "books-user-env",
    application: ebApp.name,
    solutionStackName: solutionStack,
    version: placeholderVersion.name,
    settings,
  },
  // CI deploys new versions; do not let Pulumi roll them back to the placeholder.
  { ignoreChanges: ["version"] },
);

// ---------------------------------------------------------------- GitHub OIDC role for CI
const providerArn = createGithubOidc
  ? new aws.iam.OpenIdConnectProvider("github-oidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIdLists: ["sts.amazonaws.com"],
      thumbprintLists: ["6938fd4d98bab03faadb97b34396831e3780aea1"],
    }).arn
  : pulumi.output(
      aws.iam
        .getOpenIdConnectProvider({ url: "https://token.actions.githubusercontent.com" })
        .then((p) => p.arn),
    );

const ciRole = new aws.iam.Role("github-ci-role", {
  assumeRolePolicy: providerArn.apply((arn) =>
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Federated: arn },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
            // tighten to ":ref:refs/heads/main" once everything works
            StringLike: { "token.actions.githubusercontent.com:sub": `repo:${githubRepo}:*` },
          },
        },
      ],
    }),
  ),
});

new aws.iam.RolePolicyAttachment("ci-eb-admin", {
  role: ciRole.name,
  policyArn: "arn:aws:iam::aws:policy/AdministratorAccess-AWSElasticBeanstalk",
});

new aws.iam.RolePolicy("ci-ecr-push", {
  role: ciRole.id,
  policy: pulumi
    .all([userRepo.arn, bookRepo.arn, versionsBucket.arn])
    .apply(([u, b, bucket]) =>
      JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: "ecr:GetAuthorizationToken", Resource: "*" },
          {
            Effect: "Allow",
            Action: [
              "ecr:BatchCheckLayerAvailability",
              "ecr:BatchGetImage",
              "ecr:GetDownloadUrlForLayer",
              "ecr:InitiateLayerUpload",
              "ecr:UploadLayerPart",
              "ecr:CompleteLayerUpload",
              "ecr:PutImage",
            ],
            Resource: [u, b],
          },
          {
            Effect: "Allow",
            Action: ["s3:PutObject", "s3:GetObject"],
            Resource: `${bucket}/*`,
          },
        ],
      }),
    ),
});

// ---------------------------------------------------------------- outputs
export const vpcId = vpc.id;
export const userRepoUrl = userRepo.repositoryUrl;
export const bookRepoUrl = bookRepo.repositoryUrl;
export const ebApplicationName = ebApp.name;
export const ebEnvironmentName = ebEnv.name;
export const ebCname = ebEnv.cname;
export const ebBucket = versionsBucket.bucket;
export const ciRoleArn = ciRole.arn;
```

### Deploy

```bash
npm install
pulumi up
pulumi stack output
```

Environment creation takes 5-10 minutes. When it finishes, opening `http://<ebCname>` shows the nginx placeholder page, which proves the VPC, subnets, instance profile and routing work.

The OIDC provider is **one per AWS account**. If `pulumi up` says it already exists, run `pulumi config set createGithubOidc false` and re-run.

---

## 8. GitHub repo settings and CI workflows

### Repository **variables** (Settings → Secrets and variables → Actions → Variables)

| Variable | Value |
|---|---|
| `AWS_REGION` | `ap-south-1` |
| `AWS_ROLE_ARN` | `pulumi stack output ciRoleArn` |
| `ECR_USER_REPO` | `books/user-service` |
| `ECR_BOOK_REPO` | `books/book-service` |
| `EB_APP` | `books-user-service` |
| `EB_ENV` | `books-user-env` |
| `EB_BUCKET` | `pulumi stack output ebBucket` |

No AWS keys are stored in GitHub; the workflow assumes the role through OIDC.

### `.github/workflows/user-service.yml`: build, push to ECR, deploy to Elastic Beanstalk

```yaml
name: user-service

on:
  push:
    branches: [main]
    paths: ["user-service/**", ".github/workflows/user-service.yml"]
  workflow_dispatch:

permissions:
  id-token: write
  contents: read

concurrency:
  group: user-service-deploy
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}

      - id: ecr
        uses: aws-actions/amazon-ecr-login@v2

      - name: Build and push image
        id: image
        env:
          REGISTRY: ${{ steps.ecr.outputs.registry }}
          REPO: ${{ vars.ECR_USER_REPO }}
        run: |
          TAG="${GITHUB_SHA::8}"
          IMAGE="$REGISTRY/$REPO:$TAG"
          docker build -t "$IMAGE" user-service
          docker push "$IMAGE"
          echo "image=$IMAGE" >> "$GITHUB_OUTPUT"
          echo "tag=$TAG" >> "$GITHUB_OUTPUT"

      - name: Create Beanstalk bundle
        run: |
          jq -n --arg img "${{ steps.image.outputs.image }}" \
            '{AWSEBDockerrunVersion:"1", Image:{Name:$img, Update:"true"}, Ports:[{ContainerPort:5000}]}' \
            > Dockerrun.aws.json
          cat Dockerrun.aws.json
          zip bundle.zip Dockerrun.aws.json

      - name: Deploy new version
        env:
          TAG: ${{ steps.image.outputs.tag }}
        run: |
          KEY="user-service/$TAG.zip"
          aws s3 cp bundle.zip "s3://${{ vars.EB_BUCKET }}/$KEY"
          aws elasticbeanstalk create-application-version \
            --application-name "${{ vars.EB_APP }}" \
            --version-label "$TAG" \
            --source-bundle S3Bucket="${{ vars.EB_BUCKET }}",S3Key="$KEY"
          aws elasticbeanstalk update-environment \
            --environment-name "${{ vars.EB_ENV }}" \
            --version-label "$TAG"
          aws elasticbeanstalk wait environment-updated \
            --environment-names "${{ vars.EB_ENV }}"
```

### `.github/workflows/book-service.yml`: build, push to ECR, update the k8s manifest (Argo CD does the deploy)

```yaml
name: book-service

on:
  push:
    branches: [main]
    paths: ["book-service/**", ".github/workflows/book-service.yml"]
  workflow_dispatch:

permissions:
  id-token: write
  contents: write      # needed to commit the manifest change

concurrency:
  group: book-service-deploy
  cancel-in-progress: false

jobs:
  build-and-bump:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}

      - id: ecr
        uses: aws-actions/amazon-ecr-login@v2

      - name: Build and push image
        id: image
        env:
          REGISTRY: ${{ steps.ecr.outputs.registry }}
          REPO: ${{ vars.ECR_BOOK_REPO }}
        run: |
          TAG="${GITHUB_SHA::8}"
          IMAGE="$REGISTRY/$REPO:$TAG"
          docker build -t "$IMAGE" book-service
          docker push "$IMAGE"
          echo "image=$IMAGE" >> "$GITHUB_OUTPUT"
          echo "tag=$TAG" >> "$GITHUB_OUTPUT"

      - name: Update Kubernetes manifest
        env:
          IMAGE: ${{ steps.image.outputs.image }}
          TAG: ${{ steps.image.outputs.tag }}
        run: |
          sed -i "s|image: .*/book-service:.*|image: ${IMAGE}|" k8s/book-service/deployment.yaml
          git config user.name  "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add k8s/book-service/deployment.yaml
          git commit -m "ci: book-service -> ${TAG} [skip ci]" || echo "manifest unchanged"
          git pull --rebase origin main
          git push origin HEAD:main
```

The manifest commit only touches `k8s/`, which is not in the workflow's `paths` filter, so it does not trigger a loop. If `main` is branch-protected, allow the Actions bot to push, or have the job open a PR instead.

---

## 9. Kubernetes manifests (book-service)

### `k8s/book-service/deployment.yaml`

Replace `<ACCOUNT_ID>` once; CI keeps the tag current afterwards.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: book-service
  namespace: books
  labels:
    app: book-service
spec:
  replicas: 2
  selector:
    matchLabels:
      app: book-service
  template:
    metadata:
      labels:
        app: book-service
    spec:
      containers:
        - name: book-service
          image: <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/books/book-service:bootstrap
          ports:
            - containerPort: 5000
          env:
            - name: JWT_ISSUER
              value: "user-service"
            - name: CORS_ORIGINS
              value: "https://books.pages.dev"   # your Cloudflare Pages URL / custom domain
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef: { name: book-service-secrets, key: DATABASE_URL }
            - name: JWT_SECRET
              valueFrom:
                secretKeyRef: { name: book-service-secrets, key: JWT_SECRET }
          readinessProbe:
            httpGet: { path: /health, port: 5000 }
            initialDelaySeconds: 5
            periodSeconds: 10
          livenessProbe:
            httpGet: { path: /health, port: 5000 }
            initialDelaySeconds: 15
            periodSeconds: 20
          resources:
            requests: { cpu: 50m, memory: 128Mi }
            limits: { cpu: 300m, memory: 256Mi }
```

### `k8s/book-service/service.yaml`

One internet-facing Network Load Balancer, mapped to port 80.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: book-service
  namespace: books
  annotations:
    service.beta.kubernetes.io/aws-load-balancer-type: "nlb"
spec:
  type: LoadBalancer
  selector:
    app: book-service
  ports:
    - port: 80
      targetPort: 5000
```

A cheaper/richer option later is to install the AWS Load Balancer Controller and put an ALB Ingress in front. For this guide the NLB keeps the moving parts down.

Secrets are not in Git. You create them by hand (next section). Sealed Secrets or External Secrets Operator are the next step up.

### `argocd/book-service-app.yaml`

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: book-service
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/YOUR_GH_USER/bookshelf.git
    targetRevision: main
    path: k8s/book-service
  destination:
    server: https://kubernetes.default.svc
    namespace: books
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

For a private repo, add credentials in Argo CD (Settings → Repositories) or with `argocd repo add`.

---

## 10. EKS cluster (free-tier friendly)

### `infra/eks/cluster.yaml`

```yaml
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig

metadata:
  name: books-demo
  region: ap-south-1
  version: "1.35"          # use the newest your eksctl supports; 1.32 is now extended (paid) support

iam:
  withOIDC: true

# Uncomment if eksctl picks an AZ where m7i-flex.large is not offered:
# availabilityZones: ["ap-south-1a", "ap-south-1b"]

managedNodeGroups:
  - name: app
    amiFamily: AmazonLinux2023     # required choice on 1.33+; AL2 AMIs are no longer published
    instanceTypes: ["m7i-flex.large"]   # 2 vCPU / 8 GiB, free-tier/credit eligible
    minSize: 1
    maxSize: 1
    desiredCapacity: 1
    volumeSize: 30
    privateNetworking: false       # nodes in public subnets: no NAT gateway cost

# Add this back only if you later run stateful workloads (nothing here needs it):
# addons:
#   - name: aws-ebs-csi-driver
#     wellKnownPolicies:
#       ebsCSIController: true
```

Checks before creating it:

```bash
eksctl version
aws ec2 describe-instance-type-offerings --region ap-south-1 \
  --location-type availability-zone \
  --filters Name=instance-type,Values=m7i-flex.large \
  --query "InstanceTypeOfferings[].Location" --output text
```

Create it (about 15-20 minutes):

```bash
eksctl create cluster -f infra/eks/cluster.yaml
kubectl get nodes
```

One `m7i-flex.large` node is enough for Argo CD plus two book-service pods, and leaves room for the system add-ons.

ECR pulls need no extra setup. The managed node group role already carries the ECR read-only policy, and the registry is in the same account.

---

## 11. Bring it all up (in this order)

### Step 1: First images through CI

The first CI run must happen before Argo CD syncs, because the manifest's `:bootstrap` tag does not exist yet.

```bash
git add -A && git commit -m "initial" && git push origin main
```

- The `user-service` workflow deploys to Beanstalk. Check with `aws elasticbeanstalk describe-environment-health --environment-name books-user-env --attribute-names All`.
- The `book-service` workflow pushes the image and commits the real tag into `k8s/book-service/deployment.yaml`. Run `git pull` locally afterwards.

### Step 2: Secrets in the cluster

```bash
kubectl create namespace books

kubectl -n books create secret generic book-service-secrets \
  --from-literal=DATABASE_URL='postgresql://...books_db?sslmode=require' \
  --from-literal=JWT_SECRET='<the same value you gave Pulumi>'
```

### Step 3: Install Argo CD and register the app

```bash
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts \
  -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl -n argocd rollout status deploy/argocd-server

# initial admin password
kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath="{.data.password}" | base64 -d; echo

# UI at https://localhost:8080 (user: admin)
kubectl -n argocd port-forward svc/argocd-server 8080:443

kubectl apply -f argocd/book-service-app.yaml
kubectl -n books get pods
kubectl -n books get svc book-service     # EXTERNAL-IP column = NLB hostname
```

`--server-side` is needed because some Argo CD CRDs exceed the size limit of client-side apply.

### Step 4: Public HTTPS URLs through Cloudflare

Browsers on an `https://` Pages site block calls to plain `http://` APIs, and neither Beanstalk nor the NLB gives you a certificate for free. Cloudflare's proxy solves that without any certificate work on AWS:

1. Add your domain to Cloudflare (or use a subdomain you already have there).
2. DNS records, **proxied** (orange cloud):
   - `api-users` → CNAME → `pulumi stack output ebCname`
   - `api-books` → CNAME → the NLB hostname from `kubectl -n books get svc book-service`
3. SSL/TLS mode **Flexible** (browser to Cloudflare is HTTPS; Cloudflare to AWS is plain HTTP on port 80). That is acceptable for a demo. For production, put an ACM certificate on the Beanstalk ALB or a Cloudflare Origin Certificate on the origin and switch to **Full (strict)**.

### Step 5: Frontend on Cloudflare Pages

1. Cloudflare dashboard → Workers & Pages → Create → Pages → connect the GitHub repo.
2. Settings: root directory `frontend`, build command `npm run build`, output directory `dist`.
3. Environment variables (Production):
   - `VITE_USER_API=https://api-users.example.com`
   - `VITE_BOOK_API=https://api-books.example.com`
4. After the first deploy, take the `*.pages.dev` URL and put it in both services' CORS settings:
   - user-service: `pulumi config set corsOrigins https://<project>.pages.dev && pulumi up`
   - book-service: edit `CORS_ORIGINS` in `k8s/book-service/deployment.yaml` and push (Argo CD rolls it out).

Pages builds on every push, so frontend deploys need no extra workflow.

### Step 6: End-to-end test

```bash
USERS=https://api-users.example.com
BOOKS=https://api-books.example.com

curl -s $USERS/health
curl -s $BOOKS/health

TOKEN=$(curl -s -X POST $USERS/auth/signup -H 'Content-Type: application/json' \
  -d '{"username":"seuss","email":"seuss@example.com","password":"supersecret1"}' | jq -r .token)

curl -s -X POST $BOOKS/books -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"Green Eggs and Ham","genre":"Children","published_year":1960}'

curl -s $BOOKS/books
curl -s -o /dev/null -w "no token -> %{http_code}\n" -X POST $BOOKS/books -d '{}'
curl -s -o /dev/null -w "bad token -> %{http_code}\n" $BOOKS/books/mine -H "Authorization: Bearer nope"
```

Expected: 201 with the book, a public list, and 401 for the last two. Then repeat in the React page.

Scale-out check, borrowed from the original tutorial:

```bash
kubectl -n books scale deploy/book-service --replicas=3
kubectl -n books get pods -o wide
```

(Argo CD's `selfHeal` will revert this to the `replicas` value in Git. That is the point of GitOps: change it in the manifest instead.)

---

## 12. Day-2 notes and troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| EB environment health stays red after first deploy | `eb` logs: EB console → Logs → Request logs. Check the image tag exists in ECR and that `DATABASE_URL` is valid. In `prod` mode, private instances need the NAT route to reach ECR/Neon |
| EB create fails on the placeholder image | Instance cannot reach `public.ecr.aws`. In `free` mode check `AssociatePublicIpAddress`; in `prod` mode check the NAT route |
| `ImagePullBackOff` on EKS | Wrong account ID/tag in `deployment.yaml`, or CI has not pushed that tag yet |
| `book-service` pods `CrashLoopBackOff` | `kubectl -n books logs deploy/book-service`. Usually a missing secret key or Neon connection string |
| 401 `invalid token: Signature verification failed` | `JWT_SECRET` differs between Pulumi config and the k8s Secret |
| 401 `Invalid issuer` | `JWT_ISSUER` differs between the services |
| Browser CORS error | `CORS_ORIGINS` does not exactly match the Pages origin (scheme + host, no trailing slash) |
| First request after idle is slow | Neon waking from scale-to-zero. `db.py` reconnects automatically |
| `SubnetsNotFound`/NLB stuck pending | Public subnet tags. `eksctl` creates the VPC with the right tags; do not run the cluster in the Pulumi VPC without adding them |
| Argo CD shows `OutOfSync` for the Deployment right after CI | Normal for a moment; auto-sync applies the new tag within about 3 minutes (or hit Refresh/Sync) |

Rotating the JWT secret: change it in Pulumi config (`pulumi up`) and in the k8s secret (`kubectl -n books create secret ... --dry-run=client -o yaml | kubectl apply -f -`, then `kubectl -n books rollout restart deploy/book-service`). All existing tokens become invalid, so users log in again.

### Teardown (do this to stop charges)

```bash
# 1. remove the app first so Kubernetes deletes the NLB it created
kubectl delete -f argocd/book-service-app.yaml
kubectl -n books delete svc book-service --ignore-not-found

# 2. the cluster
eksctl delete cluster -f infra/eks/cluster.yaml

# 3. Beanstalk, VPC, ECR, IAM
cd infra/pulumi-eb && pulumi destroy

# 4. Cloudflare: delete the two DNS records and the Pages project
# 5. Neon: delete the project (or keep it, it is free)
```

---

## 13. What to try next

- Replace the shared HS256 secret with RS256 and a public key on book-service.
- Put an ALB Ingress (AWS Load Balancer Controller) in front of the cluster instead of one NLB per service.
- Move secrets to Sealed Secrets or External Secrets Operator so they can live in Git safely.
- Add an Argo CD Image Updater or a PR-based flow instead of CI committing to `main`.
- Add a GitHub Actions job that runs `pulumi preview` on pull requests.