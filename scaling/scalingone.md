# Code-Runner API: from local code to a two-region, sharded, autoscaled DigitalOcean deployment

This guide takes you from the basics to a running system, **in the order you actually do things**:

0. **Part R, the refresher:** the internet, protocols, backends, load balancers and sharding, with a Flask CRUD server you build and run first.
1. Write the code and test it on your Mac with Docker.
2. Push it to GitHub.
3. Set up the cloud accounts and credentials (AWS Route 53 and IAM, Cloudflare, DigitalOcean Spaces).
4. Build the Bangalore (BLR) region: two Postgres shards, a golden droplet, a load balancer and an autoscale pool.
5. Build the identical US region.
6. Turn on GeoDNS **with health-checked failover** (if one region dies, everybody is sent to the other one automatically), then prove both from India with a SOCKS proxy and Safari.
7. **Part K:** run the same application on **Kubernetes** (one single-node cluster in BLR and one in NYC) with every code run in its own Job, and push the images to a public Docker Hub repository. The same failover applies there.
8. **Part L (the last part of the guide):** rehearse the two-region design **on your laptop** with Docker: a US network and a BLR network, the API and two Postgres shards in each, and a mini geo load balancer with an Asia flag that you can switch on and off. It needs no cloud account and can be done any time after Step 3.

Everything on DigitalOcean (DO) is done manually in the dashboard. Dashboards rename buttons now and then, so if a label differs slightly, look for the same concept.

Every step has the same shape: **Goal** (why), **Do** (the clicks and commands), **Check** (how you know it worked). Do not skip the checks, they save hours later.

---

# PART R: System design refresher (read this before the project)

You will build a two-region, sharded, load-balanced system. Every piece of it is a small idea that stacks on the one before. This refresher teaches those ideas in the order they stack, with one hands-on server you run on your own Mac. When you reach Step 1, nothing in the project should be a surprise.

**How to use it:** read R1 to R7 (about an hour), type in and run the code in R4 and R6, then answer the self-check in R9. Diagrams are Mermaid: GitHub, VS Code (with a Mermaid preview extension) and most Markdown viewers draw them. If yours shows raw text, paste the block into <https://mermaid.live>.

```mermaid
flowchart LR
    R1["R1 Internet<br/>IP, ports, DNS"] --> R2["R2 Protocols<br/>TCP, TLS, HTTP"]
    R2 --> R3["R3 Backend<br/>anatomy"]
    R3 --> R4["R4 Build a server<br/>Flask + raw SQL"]
    R4 --> R5["R5 Load balancer<br/>and scaling out"]
    R5 --> R6["R6 Sharding<br/>and replication"]
    R6 --> R7["R7 Regions<br/>and GeoDNS"]
    R7 --> R8["R8 Map to<br/>the project"]
    R8 --> R9["R9 Self-check"]
```

---

## R1. The internet in ten minutes

The internet is millions of networks that agree to pass small chunks of data (**packets**) to each other. Four ideas explain almost everything you will do:

| Idea | One-line meaning | Example |
|---|---|---|
| **IP address** | The street address of a machine | `203.0.113.10` (IPv4), `2001:db8::1` (IPv6) |
| **Port** | The door number on that machine; one machine runs many services | 22 SSH, 80 HTTP, 443 HTTPS, 5432 Postgres |
| **Domain name** | A human-friendly name that maps to an IP | `coderunner.multicluster.uk` |
| **DNS** | The phone book that turns a domain into an IP | `dig +short coderunner.multicluster.uk` |

**Public vs private IPs.** Addresses such as `10.x.x.x`, `172.16-31.x.x` and `192.168.x.x` are *private*: they only work inside one network. Your home router and a cloud **VPC** (virtual private cloud) both use them. The databases in this project live on private addresses in a VPC and are never reachable from the internet. Only the load balancer and bastion have public IPs you care about.

**What happens when you type a URL.** This sequence is the single most useful picture in this guide. Every later section is a zoom into one arrow.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as DNS resolver
    participant D as Authoritative DNS
    participant S as Web server

    B->>R: Where is coderunner.multicluster.uk?
    R->>D: Ask the zone that owns the name
    D-->>R: 203.0.113.10 (cacheable for the TTL)
    R-->>B: 203.0.113.10
    B->>S: TCP handshake (SYN, SYN-ACK, ACK)
    B->>S: TLS handshake (certificate, keys)
    B->>S: GET /notes (HTTP request)
    S-->>B: 200 OK + JSON body
```

Things to notice:

- **DNS answers are cached** for a number of seconds called the **TTL**. That is why we set TTL 60 on the GeoDNS records: changes take about a minute to spread.
- **The DNS server that answers can choose *what* to answer.** That is the whole trick behind GeoDNS (R7).
- A **round trip** across the world costs real time (roughly 150 to 250 ms between India and the US). Handshakes need several round trips, which is why serving users from a nearby region feels faster.

**Try it (any Mac or Linux terminal):**

```bash
dig +short example.com            # the IPs behind a name
dig NS example.com +short         # which servers are authoritative for it
curl -v https://example.com 2>&1 | head -40     # watch TCP, TLS and HTTP happen
traceroute example.com            # the hops your packets take
```

---

## R2. Protocols: the rules machines follow to talk

A **protocol** is an agreed format for a conversation. They stack in layers, each one using the one below it:

```mermaid
flowchart TB
    A["Application: HTTP, DNS, SSH, Postgres wire protocol<br/>what the conversation means"]
    T["Security: TLS<br/>encrypts and authenticates (the 's' in https)"]
    TR["Transport: TCP or UDP<br/>reliable stream, or fast but unreliable datagrams"]
    I["Internet: IP<br/>addressing and routing packets between networks"]
    L["Link: Wi-Fi, Ethernet<br/>one hop between neighbouring devices"]
    A --> T --> TR --> I --> L
```

### TCP vs UDP

| | TCP | UDP |
|---|---|---|
| Delivery | Reliable, ordered, retried | Best effort, may drop or reorder |
| Setup | 3-way handshake first | None |
| Used by | HTTP/1.1 and 2, SSH, Postgres | DNS lookups, video calls, HTTP/3 (via QUIC) |

Everything in this project (HTTP, Postgres, SSH) rides on **TCP**.

### TLS (HTTPS)

TLS gives you three things: **encryption** (nobody on the path can read it), **integrity** (nobody can alter it) and **authentication** (you are really talking to `coderunner.multicluster.uk`). The proof of identity is a **certificate** signed by a trusted authority; Let's Encrypt (what certbot uses) is a free one. The server needs the certificate and its **private key**: the private key must never leave the servers or enter Git.

### HTTP: the language of web backends

An HTTP exchange is one **request** and one **response**:

```http
POST /notes HTTP/1.1
Host: coderunner.multicluster.uk
Content-Type: application/json
Authorization: Bearer eyJhbGciOi...

{"title": "buy milk", "body": "2 litres"}
```

```http
HTTP/1.1 201 Created
Content-Type: application/json

{"id": 7, "title": "buy milk", "body": "2 litres"}
```

A request has a **method**, a **path**, **headers** and an optional **body**. A response has a **status code**, headers and a body.

**The methods you will use (the REST convention):**

| Method | Meaning | Body? | Safe (no changes)? | Idempotent (repeat = same result)? | Typical success |
|---|---|---|---|---|---|
| `GET` | Read | no | yes | yes | 200 |
| `POST` | Create (or run an action) | yes | no | **no** (two POSTs make two rows) | 201 |
| `PUT` | **Replace** the whole thing | yes | no | yes | 200 |
| `PATCH` | Change **some fields** | yes | no | usually | 200 |
| `DELETE` | Remove | no | no | yes (second delete finds nothing) | 204 |

**Status codes, grouped:**

| Range | Meaning | Ones to know |
|---|---|---|
| 2xx | Success | 200 OK, 201 Created, 204 No Content |
| 3xx | Go elsewhere | 301 permanent redirect (nginx uses it for http to https) |
| 4xx | **Your** mistake | 400 bad input, 401 not logged in, 403 not allowed, 404 not found, 405 wrong method, 409 conflict (duplicate), 413 too large, 408 timeout |
| 5xx | **Server's** mistake | 500 crashed, 502 bad gateway (proxy cannot reach the app), 503 unavailable |

**Other protocols you will meet in this project:**

| Protocol | Where | Why |
|---|---|---|
| **SSH** | You to the bastion and droplets | Encrypted remote shell; also tunnels (`ssh -D`) |
| **SOCKS5** | Your Mac to the bastion | A generic "forward my TCP connections through that machine" proxy |
| **Postgres wire protocol over TLS** | Droplets to the databases | `sslmode=require` |
| **DNS** | Everywhere | Names to IPs; NS records delegate a name |
| **S3 API over HTTPS** | Droplets to Spaces | `certsync.py` uses it to move the certificate |

**Stateless**: HTTP forgets you after each response. Anything that must persist (who you are, your data) is carried in each request (a **JWT** in the `Authorization` header) or stored in a database. Stateless servers are the secret to scaling: any server can answer any request.

---

## R3. Anatomy of a backend

A backend is a program that waits for requests, does work (usually involving a database) and replies. In production it is several layers, each with one job:

```mermaid
flowchart LR
    C["Client<br/>browser or app"] -->|"HTTPS"| LB["Load balancer<br/>spreads traffic"]
    LB --> NG["Reverse proxy<br/>nginx: TLS, limits, redirects"]
    NG --> AS["App server<br/>waitress / gunicorn<br/>many worker threads"]
    AS --> FL["Your code<br/>Flask routes"]
    FL --> POOL["Connection pool"]
    POOL --> DB[("Database<br/>Postgres")]
```

| Layer | Job | In this project |
|---|---|---|
| **Client** | Sends requests | Safari, `curl`, the HTML/JS page |
| **Load balancer** | Picks one healthy server per request | DigitalOcean load balancer |
| **Reverse proxy** | Terminates TLS, enforces body-size limits, serves redirects, hides the app | nginx on each droplet |
| **App server** | Runs many requests at once on threads or processes, speaks **WSGI** to Flask | waitress |
| **Framework** | Routes `GET /notes/7` to the right Python function | Flask |
| **Database** | The durable source of truth | Postgres shards |

Why not run `flask run` in production? Flask's built-in server is a development tool: one process, no hardening. A **WSGI** server such as waitress or gunicorn is the standard interface between a real web server and Python code.

**Three rules that make a backend scalable and safe:**

1. **Keep the server stateless.** No user data in process memory or local files that another copy would need. State goes in the database.
2. **Validate everything that comes in.** Every body, path and header comes from someone who may be hostile.
3. **Give every request a bounded cost.** Size limits, timeouts, connection limits (the project's `/execute` has a 20 KB code limit and a 5 s timeout for exactly this reason).

---

## R4. Build it: a Flask server with GET, POST, PUT, PATCH and DELETE (raw SQL)

Goal: a notes API that stores rows in a database using **raw SQL** (no ORM), so you see exactly what hits the database. We use **SQLite** here because it needs no setup (it is a file); the SQL is nearly identical to Postgres, and the one change is noted at the end.

### R4.1 Setup

```bash
mkdir refresher && cd refresher
python3 -m venv venv && source venv/bin/activate
pip install flask
```

### R4.2 `notes_api.py`

This file was run against a test client for every endpoint and error case before it was put in this guide.

```python
import sqlite3
from flask import Flask, g, jsonify, request

app = Flask(__name__)
DB_PATH = "notes.db"


# ---------------------------------------------------------------- database ----
def get_db():
    """One connection per request, stored on Flask's `g` object."""
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row      # rows behave like dicts
    return g.db


@app.teardown_appcontext
def close_db(exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    with sqlite3.connect(DB_PATH) as db:
        db.execute(
            """
            CREATE TABLE IF NOT EXISTS notes (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                title      TEXT    NOT NULL,
                body       TEXT    NOT NULL DEFAULT '',
                created_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )


def row_to_dict(row):
    return {k: row[k] for k in row.keys()}


# --------------------------------------------------------------- endpoints ----
@app.get("/notes")                                   # READ (list)
def list_notes():
    rows = get_db().execute("SELECT * FROM notes ORDER BY id").fetchall()
    return jsonify([row_to_dict(r) for r in rows])


@app.get("/notes/<int:note_id>")                     # READ (one)
def get_note(note_id):
    row = get_db().execute("SELECT * FROM notes WHERE id = ?", (note_id,)).fetchone()
    if row is None:
        return jsonify(error="note not found"), 404
    return jsonify(row_to_dict(row))


@app.post("/notes")                                  # CREATE
def create_note():
    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify(error="title is required"), 400
    db = get_db()
    cur = db.execute(
        "INSERT INTO notes (title, body) VALUES (?, ?)",
        (title, data.get("body", "")),
    )
    db.commit()
    row = db.execute("SELECT * FROM notes WHERE id = ?", (cur.lastrowid,)).fetchone()
    return jsonify(row_to_dict(row)), 201


@app.put("/notes/<int:note_id>")                     # REPLACE (whole thing)
def replace_note(note_id):
    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()
    if not title or "body" not in data:
        return jsonify(error="PUT needs both title and body"), 400
    db = get_db()
    cur = db.execute(
        "UPDATE notes SET title = ?, body = ? WHERE id = ?",
        (title, data["body"], note_id),
    )
    db.commit()
    if cur.rowcount == 0:
        return jsonify(error="note not found"), 404
    row = db.execute("SELECT * FROM notes WHERE id = ?", (note_id,)).fetchone()
    return jsonify(row_to_dict(row))


@app.patch("/notes/<int:note_id>")                   # UPDATE (only some fields)
def patch_note(note_id):
    data = request.get_json(silent=True) or {}
    allowed = {k: data[k] for k in ("title", "body") if k in data}
    if not allowed:
        return jsonify(error="send title and/or body"), 400
    # column names come from OUR fixed list, values go through ? placeholders
    sets = ", ".join(f"{col} = ?" for col in allowed)
    db = get_db()
    cur = db.execute(
        f"UPDATE notes SET {sets} WHERE id = ?", (*allowed.values(), note_id)
    )
    db.commit()
    if cur.rowcount == 0:
        return jsonify(error="note not found"), 404
    row = db.execute("SELECT * FROM notes WHERE id = ?", (note_id,)).fetchone()
    return jsonify(row_to_dict(row))


@app.delete("/notes/<int:note_id>")                  # DELETE
def delete_note(note_id):
    db = get_db()
    cur = db.execute("DELETE FROM notes WHERE id = ?", (note_id,))
    db.commit()
    if cur.rowcount == 0:
        return jsonify(error="note not found"), 404
    return "", 204


if __name__ == "__main__":
    init_db()
    app.run(host="127.0.0.1", port=5000, debug=True)
```

### R4.3 Run it and exercise every method

```bash
python notes_api.py            # leave running (http://127.0.0.1:5000)
```

In a second terminal:

```bash
# CREATE: POST
curl -i -X POST localhost:5000/notes -H 'Content-Type: application/json' \
     -d '{"title":"buy milk","body":"2 litres"}'
#   HTTP/1.1 201 CREATED ... {"id":1,"title":"buy milk",...}

curl -i -X POST localhost:5000/notes -H 'Content-Type: application/json' -d '{}'
#   400 {"error":"title is required"}

# READ: GET
curl -s localhost:5000/notes               # list
curl -s localhost:5000/notes/1             # one
curl -i localhost:5000/notes/99            # 404

# REPLACE: PUT (must send the WHOLE note)
curl -s -X PUT localhost:5000/notes/1 -H 'Content-Type: application/json' \
     -d '{"title":"buy oat milk","body":"3 litres"}'
curl -i -X PUT localhost:5000/notes/1 -H 'Content-Type: application/json' \
     -d '{"title":"only a title"}'          # 400: PUT needs both fields

# CHANGE SOME FIELDS: PATCH
curl -s -X PATCH localhost:5000/notes/1 -H 'Content-Type: application/json' \
     -d '{"body":"4 litres"}'               # title untouched

# REMOVE: DELETE
curl -i -X DELETE localhost:5000/notes/1    # 204, no body
curl -i -X DELETE localhost:5000/notes/1    # 404: already gone

# WRONG METHOD
curl -i -X DELETE localhost:5000/notes      # 405 Method Not Allowed
```

Look at the database directly to see what your SQL did:

```bash
sqlite3 notes.db "SELECT * FROM notes;"
```

### R4.4 What to learn from this code

| Idea | Where it appears | Why it matters |
|---|---|---|
| **One verb, one meaning** | `@app.get`, `.post`, `.put`, `.patch`, `.delete` | The URL names the *thing* (`/notes/1`), the method says *what to do* to it |
| **Parameterised SQL** | `WHERE id = ?` with `(note_id,)` | Values travel **separately** from the SQL text, so input can never become code (see below) |
| **Commit** | `db.commit()` after writes | Changes are only durable once committed; a crash before commit leaves no half-write |
| **`rowcount`** | `cur.rowcount == 0` means 404 | Tells you whether the `UPDATE` or `DELETE` matched anything |
| **Validate first** | `if not title: return 400` | Reject bad input before touching the database |
| **Connection per request** | `get_db()` and `teardown_appcontext` | Each request opens and closes its own connection; the next section explains why that matters at scale |
| **Whitelisted columns in PATCH** | `allowed = {k: data[k] for k in ("title", "body") ...}` | Only *values* may come from the user; *column names* come from our fixed list |

### R4.5 SQL injection: the bug this style prevents

The tempting but **wrong** way to write the lookup is to paste input into the SQL string:

```python
# NEVER DO THIS
db.execute(f"SELECT * FROM notes WHERE id = {note_id}")
db.execute("SELECT * FROM users WHERE name = '" + name + "'")
```

If `name` is `x' OR '1'='1`, the query becomes `... WHERE name = 'x' OR '1'='1'` and returns every user. With placeholders (`?` in SQLite, `%s` in Postgres) the database receives the query and the values separately, and treats the values strictly as data. Rule: **never build SQL by joining strings with user input.** (This is why the project's `dataset` library and the code above both use bound parameters.)

### R4.6 Moving this to Postgres (what changes)

```python
# pip install psycopg2-binary
import psycopg2, psycopg2.extras
conn = psycopg2.connect("postgresql://app:app@localhost:5433/runner")
cur = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
cur.execute("SELECT * FROM notes WHERE id = %s", (note_id,))   # %s, not ?
```

| SQLite | Postgres |
|---|---|
| `?` placeholder | `%s` placeholder |
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGSERIAL PRIMARY KEY` |
| `cur.lastrowid` | `INSERT ... RETURNING id` |
| File on disk, one writer at a time | A server, many concurrent connections |

### R4.7 Exercise (15 minutes)

1. Add a `GET /notes?search=milk` filter using `WHERE title LIKE ?` with the value `f"%{search}%"` (the `%` goes in the *value*, never in the SQL text).
2. Add `updated_at` and set it in PUT and PATCH with `updated_at = CURRENT_TIMESTAMP`.
3. Make `POST` return the header `Location: /notes/<id>`.

---

## R5. Load balancers and scaling out

One server has a ceiling: CPU, memory, connections. There are two ways to raise it:

| | Vertical scaling | Horizontal scaling |
|---|---|---|
| What | Bigger machine | More machines |
| Pros | Simple, no code changes | No ceiling, survives a machine dying |
| Cons | Hard limit, one point of failure, downtime to resize | Needs a load balancer and a **stateless** app |

A **load balancer (LB)** sits in front and spreads requests over many identical servers:

```mermaid
flowchart LR
    U1["User A"] --> LB
    U2["User B"] --> LB
    U3["User C"] --> LB
    LB{{"Load balancer<br/>health checks every 10 s"}}
    LB --> S1["Server 1<br/>healthy"]
    LB --> S2["Server 2<br/>healthy"]
    LB -. "no traffic" .-> S3["Server 3<br/>failed health check"]
    S1 --> DB[("Shared database")]
    S2 --> DB
```

**What a load balancer does:**

- **Distributes** requests with an algorithm: *round robin* (take turns), *least connections* (pick the least busy), *IP hash* (same client, same server).
- **Health-checks** each server (`GET /healthz` every few seconds) and stops sending traffic to a failing one. This is why the project has a cheap `/healthz` and a deeper `/readyz`.
- **Removes the single point of failure** of one server (if the LB itself is managed and redundant, as on DigitalOcean).

**Layer 4 vs layer 7:**

| | L4 (TCP) | L7 (HTTP) |
|---|---|---|
| Sees | IPs and ports only | URLs, headers, cookies |
| Can do | Fast pass-through | Route by path, terminate TLS, rewrite headers |
| This project | TCP 443 pass-through (nginx does TLS) | Not used |

**Sticky sessions** pin a user to one server. They are only needed if servers keep per-user state in memory; a stateless app with JWTs does not need them, which is why we leave them off.

**Autoscaling** adds and removes servers automatically from a metric such as CPU:

```mermaid
flowchart LR
    M["Metric: average CPU"] --> D{"Above 60%<br/>for the cooldown?"}
    D -- "yes" --> UP["Create a droplet from the snapshot"]
    D -- "no, and idle" --> DOWN["Delete a droplet"]
    UP --> REG["Tag matches, so the LB adds it"]
    REG --> M
    DOWN --> M
```

Autoscaling only works if a new server can **start itself with no manual steps**. That is the entire reason for the golden-image snapshot plus the user-data script in the project. It also shows the cost of horizontal scaling: **every server opens its own database connections**, so more servers mean more connections to the database (the connection budget in Step 13).

**Capacity back-of-envelope (a skill worth practising):** if one droplet handles about 100 requests per second and you expect a 400 req/s peak, you need at least 4, plus headroom so that losing one still leaves enough. That is why the pool's minimum is 2 and the maximum is 4.

---

## R6. Databases at scale: indexes, replication, sharding

A single database also has a ceiling. In the order you should reach for them:

```mermaid
flowchart TB
    A["1. Query is slow"] --> B["Add an index<br/>and fix the query"]
    B --> C["2. Still too much read traffic"]
    C --> D["Add read replicas<br/>and a cache"]
    D --> E["3. Too much WRITE traffic or too much data<br/>for one machine"]
    E --> F["Shard: split rows across<br/>several databases"]
```

### Indexes (try this first, always)

An index is a sorted lookup structure that lets the database find rows without reading the whole table. `users.name` is `UNIQUE`, which creates an index automatically, so sign-in is a fast lookup. Cost: each index slows writes a little and uses disk.

### Replication

A **primary** takes all writes and copies them to **replicas** that serve reads. This scales reads and provides failover, but **not** writes, and replicas can lag slightly behind.

### Sharding

When one primary cannot hold the data or handle the writes, you split the rows across several independent databases called **shards**. A **shard key** decides which shard owns a row.

```mermaid
flowchart LR
    API["Flask API<br/>shard = hash of username mod 2"]
    API -->|"alice, carol, erin"| S0[("Shard 1<br/>users with hash 0")]
    API -->|"bob, dave, frank"| S1[("Shard 2<br/>users with hash 1")]
```

| Strategy | How | Good | Bad |
|---|---|---|---|
| **Hash** (this project) | `hash(key) % N` | Even spread, trivial to code | Changing N moves most rows |
| **Range** | A-M on shard 1, N-Z on shard 2 | Range scans are easy | Hot spots (everyone signs up today) |
| **Lookup table** | A small table says key to shard | Move one key at a time | Extra lookup, the table is a new single point |
| **Geo** | Region decides the shard | Data residency, low latency | Cross-region queries are hard (this is what the BLR and US split does) |

**Run this to feel it:**

```python
import hashlib
from collections import Counter


def shard_for(key: str, n_shards: int) -> int:
    digest = hashlib.sha256(key.encode()).digest()
    return int.from_bytes(digest[:8], "big") % n_shards


users = [f"user{i}" for i in range(10_000)]

print("2 shards:", dict(Counter(shard_for(u, 2) for u in users)))

moved = sum(shard_for(u, 2) != shard_for(u, 3) for u in users)
print(f"going from 2 to 3 shards moves {moved / len(users):.0%} of users")
```

Expected output (the shard counts depend on the hash but stay close to even):

```
2 shards: {1: 5017, 0: 4983}
going from 2 to 3 shards moves 67% of users
```

The second line is the headline lesson: with `hash % N`, going from 2 to 3 shards relocates about **two thirds of all rows**. That is why the project's appendix recommends "virtual shards" (say 64 logical shards living on 2 physical servers) or a lookup table if you expect to grow.

**What sharding costs you:**

- **Cross-shard queries** ("all users created today") must ask every shard and merge the answers.
- **No cross-shard transactions or foreign keys.** Design so each request touches one shard.
- **IDs repeat per shard**, so a user is identified by `shard:id`, which is exactly why the project's JWT contains `"1:42"`.
- **Connection count** multiplies: each app server talks to every shard.
- **Operations multiply**: the schema change runs on every shard.

A good rule: **shard last.** Most systems never need it, and an index or a replica is far cheaper. We shard here because the exercise is to learn how.

---

## R7. Regions, latency and GeoDNS

**Why more than one region?** Two reasons: **latency** (the speed of light: India to the US is a couple of hundred milliseconds per round trip, and a page load needs several) and **resilience** (a whole data centre can fail).

```mermaid
flowchart TB
    subgraph one["One region only"]
        direction LR
        UA1["User in India"] -- "slow: about 200 ms per round trip" --> R1["Server in US"]
    end
    subgraph two["Two regions with GeoDNS"]
        direction LR
        UA2["User in India"] -- "fast: about 20 ms" --> R2["Server in Bangalore"]
        UU2["User in US"] -- "fast" --> R3["Server in New York"]
    end
```

**GeoDNS** is DNS that answers **differently depending on where the question came from**. The name stays the same; the IP in the answer changes:

```mermaid
sequenceDiagram
    participant I as Resolver in India
    participant A as Resolver in the US
    participant R as Route 53 (geolocation records)
    I->>R: coderunner.multicluster.uk ?
    R-->>I: BLR load balancer IP (matches Asia)
    A->>R: coderunner.multicluster.uk ?
    R-->>A: US load balancer IP (default record)
```

Key points:

- It is **DNS trickery, not routing**: after the answer, the client simply connects to that IP.
- The location used is that of the **DNS resolver** (or the client subnet if supplied). That is why a SOCKS proxy that also does the DNS lookup abroad makes you "appear" to be in the US.
- By itself it does **not** notice that a region has died: a plain geolocation record keeps handing out the dead region's IP. **Failover** adds *health checks* (probes that fetch `/healthz` from each region's load balancer every few seconds) and records that name a backup, so a dead region's IP stops being handed out. It is still DNS, so it takes a minute or two because answers are cached (Step 24).
- It does **not** move data between regions. If BLR and US have separate databases, a user created in one region is invisible in the other (the lesson of Step 26). Real systems then choose: keep data regional on purpose (residency), keep a global user directory, or use a globally replicated database.

**CAP in one paragraph:** when the network between regions breaks, a replicated system must choose between staying **consistent** (refuse some requests) and staying **available** (answer, possibly with stale data). Our design avoids the question by not replicating between regions at all, which keeps it simple at the cost of global accounts.

---

## R8. How these ideas map onto the project

| Concept from this refresher | Where it appears in the project |
|---|---|
| IP, ports, VPC, private addresses | Steps 12 and 19 (VPCs), Postgres on private hosts, firewalls with port rules |
| DNS, NS delegation, TTL | Steps 8 and 24 (Cloudflare delegates `coderunner` to Route 53, TTL 60) |
| TCP, TLS, certificates | Steps 11 and 14.8 (certbot certificate, nginx terminates TLS) |
| HTTP methods and status codes | `app.py`: POST signup/signin/execute/refresh, GET me and health, 400/401/404/408/409/413 |
| Stateless server, JWT | Step 5 (one shared secret), every droplet interchangeable |
| Reverse proxy, WSGI server, framework | nginx, waitress (inside Pyker), Flask |
| Connection pooling | `pool_size=8` in `app.py`, connection budget in Step 13 |
| Raw SQL and parameter binding | `schema.sql`, `dataset` uses bound parameters |
| Load balancer, health checks | Steps 16 to 18 (`/healthz` on port 80, round robin) |
| Autoscaling, immutable images | Steps 15 and 17 (golden snapshot, user-data, pool of 2 to 4) |
| Sharding by hash | `shard_index()` in `app.py`, two Postgres clusters per region, `shard:id` in the JWT |
| Regions, GeoDNS and failover | Parts 4 to 6 (BLR and NYC3 stacks, Route 53 geolocation records, health checks and failover pairs in Step 24) |
| SSH tunnel, SOCKS proxy | Step 26 (Safari through the US bastion) |

---

## R9. Self-check

Answer these without scrolling up. If one stumps you, the section in brackets explains it.

1. What are the four things that happen, in order, between typing a URL and seeing a response? [R1]
2. Why is `POST` not idempotent but `PUT` is? What would happen if a client retried each after a timeout? [R2]
3. A user gets `502 Bad Gateway`. Which layer is complaining, and what is probably wrong? [R2, R3]
4. What is the difference between `PUT` and `PATCH`? Which one needs the whole object? [R2, R4]
5. Show the SQL injection that `"... WHERE name = '" + name + "'"` allows, and how a placeholder prevents it. [R4]
6. Why must a server behind a load balancer be stateless? What breaks if it keeps a user's login in memory? [R3, R5]
7. What does a load balancer health check protect you from? Why is `/healthz` shallow and `/readyz` deep? [R5]
8. Your database is slow. In what order do you try: sharding, an index, a read replica? [R6]
9. With `hash(key) % N`, what fraction of rows move when N goes from 2 to 3, and what would you use instead? [R6]
10. Why does a user created while connected through the US proxy fail to sign in from India? [R7]

**Answers in one line each:** (1) DNS lookup, TCP handshake, TLS handshake, HTTP request and response. (2) Repeating a PUT leaves the same final state; repeating a POST creates duplicates. (3) The proxy or load balancer could not get a valid answer from the app behind it; the app is down or unreachable. (4) PUT replaces the whole resource; PATCH changes only the fields sent. (5) With `name = x' OR '1'='1` the condition is always true; a placeholder sends the value separately so it is never parsed as SQL. (6) Any server must be able to answer any request; in-memory state exists on one server only, so the next request lands on a server that does not know you. (7) It stops traffic going to a dead server; shallow checks avoid taking everything out because one shared dependency hiccuped. (8) Index and query fix, then replicas and cache, then sharding. (9) About two thirds; use a lookup table or many virtual shards. (10) The two regions have separate databases, so the user only exists in the US shards.

---

### Ready for the project

You now know what each box in the architecture diagram is for. Continue below: **Part 1** builds the real API (the notes server you just wrote is a miniature of it, plus auth, sharding and `/execute`), then the cloud steps.

---

## 0. The big picture

```mermaid
flowchart TB
    UA["User in Asia"] --> DNS
    UW["User in the rest of the world"] --> DNS
    DNS{{"GeoDNS + failover<br/>coderunner.multicluster.uk<br/>(Route 53)"}}
    HC(["Route 53 health checks<br/>HTTPS /healthz every 10 s"])
    DNS -- "Asia" --> LB1
    DNS -- "default" --> LB2
    DNS -. "US dead: default users go to BLR" .-> LB1
    DNS -. "BLR dead: Asia users go to US" .-> LB2
    HC -. "probe" .-> LB1
    HC -. "probe" .-> LB2

    subgraph BLR["BLR1 region (vpc-blr)"]
        direction TB
        LB1["Load balancer<br/>TCP 443 pass-through"] --> P1
        subgraph P1["Autoscale pool-blr (2 to 4 droplets)"]
            direction LR
            N1["nginx (TLS)"] --> PY1["Pyker"] --> F1["Flask + waitress"]
        end
        F1 --> S11[("Shard 1<br/>Postgres")]
        F1 --> S12[("Shard 2<br/>Postgres")]
    end

    subgraph US["NYC3 region (vpc-us)"]
        direction TB
        LB2["Load balancer<br/>TCP 443 pass-through"] --> P2
        subgraph P2["Autoscale pool-us (2 to 4 droplets)"]
            direction LR
            N2["nginx (TLS)"] --> PY2["Pyker"] --> F2["Flask + waitress"]
        end
        F2 --> S21[("Shard 1<br/>Postgres")]
        F2 --> S22[("Shard 2<br/>Postgres")]
    end

    MAC["Your Mac in India<br/>Safari"] -. "ssh -D 1080<br/>SOCKS proxy" .-> BAS["us-bastion droplet<br/>NYC3 (US exit point)"]
    BAS -. "request appears<br/>to come from the US" .-> DNS
```

### Which platform holds what

| Thing | Platform | Why there |
|---|---|---|
| Source code | **GitHub** | Servers clone it |
| Your domain's main DNS (`multicluster.uk`) | **Cloudflare** | You already own the domain there |
| Geo-routed DNS for `coderunner.multicluster.uk` | **AWS Route 53** | Cloudflare's normal DNS cannot answer by visitor location |
| Credentials that let certbot prove domain ownership | **AWS IAM** | Route 53 is an AWS service |
| The **bucket** that carries the TLS certificate to every droplet | **DigitalOcean Spaces** | Same cloud as the droplets, cheap, S3-compatible |
| Droplets, load balancers, Postgres, firewalls, VPCs | **DigitalOcean** | The compute platform |
| Container images (Part K) | **Docker Hub** (public repositories) | Kubernetes pulls them with no credentials |
| Kubernetes clusters (Part K) | **DigitalOcean Kubernetes (DOKS)** | Managed control plane, one node per region |

### Decisions and caveats

| Topic | What is true | What we do |
|---|---|---|
| **GeoDNS** | DigitalOcean DNS has no geo routing. | Delegate `coderunner.multicluster.uk` from Cloudflare to Route 53 geolocation records. |
| **Failover** | DNS cannot redirect a visitor, it can only stop handing out the IP of a dead region. | Route 53 **health checks** probe each region's load balancer; each geolocation record points at a **failover pair** (own region first, other region second). If the US stack dies, US visitors get the BLR IP, and the other way round (Step 24). DNS-based, so it takes about 1 to 2 minutes, not instantly. |
| **Domain on the load balancer** | The DO load balancer does **not** need a domain, it is reached by IP. | Domain is used only for DNS and the TLS certificate. |
| **TLS** | nginx on each droplet terminates TLS; the load balancer passes TCP 443 through. | One certificate (certbot, DNS-01 via Route 53) is shared through a private Spaces bucket. |
| **Process manager** | Pyker, a PM2-style manager for Python scripts, runs the API as an unprivileged user. | Started by cloud-init user-data on each pool droplet. |
| **Data per region** | BLR and US stacks have **separate databases**; a user created in one region does not exist in the other. | Deliberate (data residency style). You will see it in the final test. It also limits failover: traffic moves, data does not (Step 24.8). |
| **Sharding key** | `hash(username) % 2` picks the shard. | Simple; adding a 3rd shard later means moving data. |
| **Sessions** | JWTs are stateless. | Every droplet, in both regions, shares one `JWT_SECRET_KEY`. |
| **Running untrusted code** | `/execute` runs arbitrary Python on the API machine. | Low-privilege `sandbox` user, resource limits, no network. A learning setup, not production isolation. |
| **Cost** | Two regions x (2 droplets + load balancer + 2 DB clusters) plus a bastion: roughly **$100-120/month if left running**, billed hourly. | Tear everything down at the end (Step 29). Check current DO pricing first. |

### Names used throughout

| Thing | BLR | US |
|---|---|---|
| Region slug | `blr1` | `nyc3` |
| VPC | `vpc-blr` (10.20.0.0/24) | `vpc-us` (10.30.0.0/24) |
| Droplet tag | `runner-blr` | `runner-us` |
| Firewall | `fw-runner-blr` | `fw-runner-us` |
| DB clusters | `pg-blr-shard1`, `pg-blr-shard2` | `pg-us-shard1`, `pg-us-shard2` |
| Load balancer | `lb-blr` | `lb-us` |
| Autoscale pool | `pool-blr` | `pool-us` |
| `REGION` env var | `blr` | `us` |
| Route 53 health check | `hc-blr` | `hc-us` |
| Failover pair record | `blr-pair.coderunner...` | `us-pair.coderunner...` |

Your hostname everywhere in this guide is **`coderunner.multicluster.uk`**: the domain `multicluster.uk` stays in Cloudflare and only the subdomain `coderunner` is handed to Route 53.

### Values worksheet

You will collect these as you go. Keep them in a password manager, never in Git.

| Value | Comes from | Used by |
|---|---|---|
| `JWT_SECRET_KEY` | Step 5 | Every droplet (both regions) |
| Route 53 **Hosted zone ID** and 4 **NS names** | Step 6 | IAM policy, Cloudflare |
| AWS **access key ID + secret** (`certbot-route53`) | Step 7 | Bastion only |
| Spaces bucket name | Step 9 | Bastion, all droplets |
| Spaces **read-write** key + secret | Step 9 | Bastion only |
| Spaces **read-only** key + secret | Step 9 | Every droplet (in user-data) |
| 4 DB **public** URLs (for loading the schema) | Steps 13 and 20 | Your Mac |
| 4 DB **VPC/private** URLs | Steps 13 and 20 | Droplets |
| 2 load balancer IPs | Steps 16 and 22 | Route 53 health checks and records |

---

# PART 1: Write, test and push the code

## Step 1. Prerequisites

**Accounts:** GitHub, DigitalOcean (with a payment method), AWS (a card is required; the Route 53 hosted zone costs roughly $0.50/month, IAM is free), Cloudflare (`multicluster.uk` already lives here).

**On your Mac:** Docker Desktop, Python 3.11+, git, `ssh`, `curl`, `dig`, `openssl`, and `hey` (`brew install hey`) for the load test.

**Your domain** `multicluster.uk` (its DNS is in Cloudflare), and an SSH key named `digital_ocean_key` (create it with `ssh-keygen -t ed25519 -f ~/.ssh/digital_ocean_key` if `~/.ssh/digital_ocean_key.pub` does not exist; Step 9.1 uploads it to DigitalOcean).

**Check:** `docker --version`, `python3 --version`, `git --version` all print versions.

## Step 2. Create the project

**Goal:** a repository containing the API, frontend, schema and a certificate helper.

**Do:**

```bash
mkdir runner && cd runner
mkdir static ops
```

Final layout:

```
runner/
  app.py
  schema.sql
  requirements.txt
  docker-compose.yml
  .gitignore
  .env                  # local only, never committed
  static/
    index.html
    app.js
  ops/
    certsync.py         # pushes/pulls the TLS certificate (used in Steps 11 and 14)
```

### 2.1 Two bugs in the original code (fixed below)

In `/signin` the original reads `users["password"]` and `users["id"]`. `users` is the **table**, not the row, so it must be `user["password"]` and `user["id"]`; as written every sign-in raises an error. And with two shards the JWT must remember **which shard** the user is on, otherwise `/me` would not know where to look. The identity becomes `"<shard>:<id>"`, for example `"1:42"`.

### 2.2 `.gitignore`

```
.env
venv/
__pycache__/
```

### 2.3 `requirements.txt`

```
Flask==3.0.3
Flask-JWT-Extended==4.6.0
dataset>=1.6.2
psycopg2-binary>=2.9
python-dotenv>=1.0
waitress>=3.0
SQLAlchemy>=2.0
```

### 2.4 `schema.sql` (applied once to **every** shard)

```sql
CREATE TABLE IF NOT EXISTS users (
    id         BIGSERIAL PRIMARY KEY,
    name       TEXT        NOT NULL UNIQUE,
    password   TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

We create the table ourselves because `dataset` would otherwise auto-create a bare table **without** the `UNIQUE` constraint, and two racing sign-ups could create duplicate users.

### 2.5 `app.py`

```python
import hashlib
import os
import shutil
import socket
import subprocess
import tempfile
from datetime import timedelta

import dataset
from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory
from flask_jwt_extended import (
    JWTManager,
    create_access_token,
    create_refresh_token,
    get_jwt,
    get_jwt_identity,
    jwt_required,
)
from sqlalchemy.exc import IntegrityError
from werkzeug.security import check_password_hash, generate_password_hash

load_dotenv()

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["JWT_SECRET_KEY"] = os.environ["JWT_SECRET_KEY"]
app.config["JWT_ACCESS_TOKEN_EXPIRES"] = timedelta(minutes=30)
app.config["JWT_REFRESH_TOKEN_EXPIRES"] = timedelta(days=7)
jwt = JWTManager(app)

REGION = os.environ.get("REGION", "local")
SANDBOX = os.environ.get("SANDBOX_MODE", "off") == "on"
RUNNER_TMP = os.environ.get("RUNNER_TMP")  # where job dirs live (None = system tmp)

# ---------------------------------------------------------------- shards ----
SHARD_URLS = [os.environ["SHARD1_URL"], os.environ["SHARD2_URL"]]

# dataset keeps one DB connection per worker thread, so pool_size >= threads.
shards = [
    dataset.connect(
        url,
        engine_kwargs={"pool_pre_ping": True, "pool_size": 8, "max_overflow": 0},
    )
    for url in SHARD_URLS
]
# load_table fails fast if schema.sql was not applied (instead of silently
# creating a table without the UNIQUE constraint).
user_tables = [s.load_table("users") for s in shards]


def shard_index(name: str) -> int:
    """Stable, process-independent hash (Python's hash() is randomised)."""
    digest = hashlib.sha256(name.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % len(shards)


def parse_identity():
    # Every region signs tokens with the same secret, so a token issued by the OTHER
    # region verifies here too. But its "<shard>:<id>" points at rows in the other
    # region's databases, where the same numbers can be a different person. Refuse it
    # for anything that needs a user row. (/execute needs none, so it keeps working:
    # that is what lets signed-in users keep running code while their home region is down.)
    if get_jwt().get("home") != REGION:
        raise ValueError("token was issued by another region")
    shard, _, uid = get_jwt_identity().partition(":")
    shard, uid = int(shard), int(uid)
    if not 0 <= shard < len(shards):
        raise ValueError("bad shard")
    return shard, uid


# ---------------------------------------------------------- health & info ----
@app.route("/healthz")
def healthz():
    """Shallow check used by the load balancer: is the process alive?"""
    return jsonify(status="ok")


@app.route("/readyz")
def readyz():
    """Deep check for humans: can we reach both shards?"""
    try:
        for s in shards:
            s.query("SELECT 1")
        return jsonify(status="ready", shards=len(shards))
    except Exception as e:  # noqa: BLE001
        return jsonify(status="not ready", error=str(e)), 503


@app.route("/info")
def info():
    return jsonify(region=REGION, host=socket.gethostname(), shards=len(shards))


@app.route("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


# ------------------------------------------------------------------- auth ----
@app.route("/signup", methods=["POST"])
def signup():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip().lower()
    password = data.get("password") or ""
    if not name or not password:
        return jsonify(error="name and password are required"), 400

    idx = shard_index(name)
    users = user_tables[idx]
    if users.find_one(name=name):
        return jsonify(error="user already exists"), 409
    try:
        user_id = users.insert(
            {"name": name, "password": generate_password_hash(password)}
        )
    except IntegrityError:
        return jsonify(error="user already exists"), 409
    return jsonify(message="signup success", id=user_id, shard=idx, region=REGION), 201


@app.route("/signin", methods=["POST"])
def signin():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip().lower()
    password = data.get("password") or ""
    if not name or not password:
        return jsonify(error="name and password are required"), 400

    idx = shard_index(name)
    user = user_tables[idx].find_one(name=name)
    if not user or not check_password_hash(user["password"], password):
        return jsonify(error="invalid credentials"), 401

    identity = f"{idx}:{user['id']}"
    claims = {"home": REGION}   # which region's databases this identity belongs to (see parse_identity)
    return jsonify(
        access_token=create_access_token(identity=identity, additional_claims=claims),
        refresh_token=create_refresh_token(identity=identity, additional_claims=claims),
        region=REGION,
    )


@app.route("/refresh", methods=["POST"])
@jwt_required(refresh=True)
def refresh():
    return jsonify(
        access_token=create_access_token(
            identity=get_jwt_identity(), additional_claims={"home": get_jwt().get("home")}
        )
    )


@app.route("/me", methods=["GET"])
@jwt_required()
def me():
    try:
        shard, uid = parse_identity()
    except ValueError:
        return jsonify(error="invalid token"), 401
    user = user_tables[shard].find_one(id=uid)
    if not user:
        return jsonify(error="user not found"), 404
    return jsonify(id=user["id"], name=user["name"], shard=shard, region=REGION)


# ---------------------------------------------------------------- execute ----
def run_python(code: str):
    tmp_dir = tempfile.mkdtemp(dir=RUNNER_TMP)
    try:
        script = os.path.join(tmp_dir, "script.py")
        with open(script, "w") as f:
            f.write(code)

        if SANDBOX:
            # Job dir is owned by the API user; the sandbox user may only
            # traverse the dir and read the script.
            os.chmod(tmp_dir, 0o711)
            os.chmod(script, 0o644)
            cmd = [
                "sudo", "-n", "-u", "sandbox",
                "/usr/bin/prlimit",
                "--cpu=5",             # seconds of CPU
                "--as=268435456",      # 256 MB address space
                "--nproc=64",          # fork-bomb brake
                "--nofile=64",
                "--fsize=1048576",     # 1 MB max file written
                "/usr/bin/timeout", "-s", "KILL", "5",   # wall-clock limit
                "/usr/bin/python3", "-I", "script.py",
            ]
        else:
            cmd = ["python3", "-I", "script.py"]

        return subprocess.run(
            cmd,
            cwd=tmp_dir,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=8,                       # outer safety net
            env={"PATH": "/usr/bin:/bin"},
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@app.route("/execute", methods=["POST"])
@jwt_required()
def execute():
    data = request.get_json(silent=True) or {}
    code = data.get("code")
    if not code:
        return jsonify(error="Please provide code to run"), 400
    if len(code) > 20_000:
        return jsonify(error="code too large"), 413
    try:
        result = run_python(code)
    except subprocess.TimeoutExpired:
        return jsonify(error="execution timed out"), 408
    if SANDBOX and result.returncode in (124, 137):  # killed by `timeout`
        return jsonify(error="execution timed out (5s)"), 408
    return jsonify(
        message="Success",
        stdout=result.stdout[:10_000],
        stderr=result.stderr[:10_000],
        returncode=result.returncode,
        region=REGION,
    )


if __name__ == "__main__":
    from waitress import serve

    serve(
        app,
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "8000")),
        threads=8,
    )
```

Why it looks like this:

- **`/healthz` vs `/readyz`**: the load balancer uses the shallow `/healthz`. If one shard hiccups you do not want the balancer to mark *every* droplet unhealthy and take the whole site down.
- **`pool_size=8`**: `dataset` pins one DB connection to each worker thread, so each droplet uses about `threads x shards` connections (budget in Step 13).
- **Lower-cased names**: `Alice` and `alice` become the same user on the same shard.
- **`load_table`**: fails at startup if the schema was not applied, instead of silently creating a table without the `UNIQUE` constraint.
- **The `home` claim**: every token records the region that issued it. The identity inside a token (`"1:42"`) only means something in that region's databases, and all regions share one signing secret, so without the claim a token carried to the other region (which is exactly what happens in a **failover**, Step 24) would be accepted there and could point at a different user's row. With it, `/me` refuses foreign tokens, while `/execute`, which needs no user row, still accepts them. Tokens issued before you add this claim have none and are refused by `/me`: users simply sign in again.

### 2.6 `static/index.html` (same origin as the API, so no CORS)

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Code Runner</title>
  <style>
    :root { --bg:#0f1117; --card:#181b24; --fg:#e6e8ee; --mut:#8b90a0; --acc:#5b8cff; --err:#ff6b6b; --ok:#4cd964; }
    * { box-sizing: border-box; }
    body { margin:0; font:15px/1.5 system-ui, sans-serif; background:var(--bg); color:var(--fg); }
    main { max-width:760px; margin:0 auto; padding:24px 16px; }
    .card { background:var(--card); border-radius:12px; padding:18px; margin-bottom:16px; }
    h1 { font-size:20px; margin:0 0 4px; }
    .badge { display:inline-block; padding:2px 10px; border-radius:999px; background:#232838; color:var(--mut); font-size:13px; }
    input, textarea { width:100%; padding:10px; margin:6px 0; border-radius:8px; border:1px solid #2a3042; background:#0f1117; color:var(--fg); font:inherit; }
    textarea { font-family: ui-monospace, Menlo, monospace; min-height:160px; }
    button { padding:9px 16px; border:0; border-radius:8px; background:var(--acc); color:#fff; font:inherit; cursor:pointer; margin-right:8px; }
    button.secondary { background:#2a3042; }
    pre { background:#0f1117; padding:12px; border-radius:8px; overflow:auto; white-space:pre-wrap; min-height:48px; }
    .err { color:var(--err); } .ok { color:var(--ok); }
    .hidden { display:none; }
  </style>
</head>
<body>
<main>
  <div class="card">
    <h1>Code Runner</h1>
    <span class="badge" id="where">checking region...</span>
  </div>

  <div class="card" id="authCard">
    <input id="name" placeholder="username" autocomplete="username" />
    <input id="password" type="password" placeholder="password" autocomplete="current-password" />
    <button id="signup">Sign up</button>
    <button id="signin" class="secondary">Sign in</button>
    <p id="authMsg"></p>
  </div>

  <div class="card hidden" id="appCard">
    <p>Signed in as <strong id="who"></strong> <span class="badge" id="shardBadge"></span>
       <button id="signout" class="secondary" style="float:right">Sign out</button></p>
    <textarea id="code" spellcheck="false">import math
print("hello from the", "cloud")
print(sum(i * i for i in range(10**6)))</textarea>
    <button id="run">Run</button>
    <pre id="out"></pre>
  </div>
</main>
<script src="/static/app.js"></script>
</body>
</html>
```

### 2.7 `static/app.js`

```js
const $ = (id) => document.getElementById(id);
const store = {
  get access() { return localStorage.getItem("access"); },
  get refresh() { return localStorage.getItem("refresh"); },
  set(a, r) { if (a) localStorage.setItem("access", a); if (r) localStorage.setItem("refresh", r); },
  clear() { localStorage.removeItem("access"); localStorage.removeItem("refresh"); },
};

async function call(path, { method = "GET", body, token } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (_) {}
  return { ok: res.ok, status: res.status, data };
}

// Call a protected endpoint; on 401 try the refresh token once.
async function authed(path, opts = {}) {
  let r = await call(path, { ...opts, token: store.access });
  if (r.status === 401 && store.refresh) {
    const rr = await call("/refresh", { method: "POST", token: store.refresh });
    if (rr.ok) {
      store.set(rr.data.access_token, null);
      r = await call(path, { ...opts, token: store.access });
    }
  }
  return r;
}

function say(msg, cls) {
  const el = $("authMsg");
  el.textContent = msg;
  el.className = cls || "";
}

async function showRegion() {
  const r = await call("/info");
  $("where").textContent = r.ok
    ? `served by: ${r.data.region} / ${r.data.host}`
    : "backend unreachable";
}

async function loadMe() {
  if (!store.access) return showLoggedOut();
  const r = await authed("/me");
  if (!r.ok) { store.clear(); return showLoggedOut(); }
  $("who").textContent = r.data.name;
  $("shardBadge").textContent = `shard ${r.data.shard + 1} - ${r.data.region}`;
  $("authCard").classList.add("hidden");
  $("appCard").classList.remove("hidden");
}

function showLoggedOut() {
  $("authCard").classList.remove("hidden");
  $("appCard").classList.add("hidden");
}

async function doSignup() {
  const body = { name: $("name").value, password: $("password").value };
  const r = await call("/signup", { method: "POST", body });
  r.ok ? say(`Signed up (shard ${r.data.shard + 1}, region ${r.data.region}). Now sign in.`, "ok")
       : say(r.data.error || "signup failed", "err");
}

async function doSignin() {
  const body = { name: $("name").value, password: $("password").value };
  const r = await call("/signin", { method: "POST", body });
  if (!r.ok) return say(r.data.error || "signin failed", "err");
  store.set(r.data.access_token, r.data.refresh_token);
  say("");
  loadMe();
}

async function doRun() {
  $("out").textContent = "running...";
  const r = await authed("/execute", { method: "POST", body: { code: $("code").value } });
  if (!r.ok) { $("out").textContent = `Error ${r.status}: ${r.data.error || "unknown"}`; return; }
  const { stdout, stderr, returncode } = r.data;
  $("out").textContent = `${stdout}${stderr ? "\n[stderr]\n" + stderr : ""}\n[exit ${returncode}] [ran in ${r.data.region}]`;
}

$("signup").onclick = doSignup;
$("signin").onclick = doSignin;
$("run").onclick = doRun;
$("signout").onclick = () => { store.clear(); showLoggedOut(); };

showRegion();
loadMe();
```

It uses `textContent` everywhere (never `innerHTML`), so code output cannot inject HTML into the page.

### 2.8 `ops/certsync.py`

This small script moves the TLS certificate between a server and a private Spaces bucket. It is used later (Steps 11 and 14); creating it now means it is in Git before any server needs it.

```python
#!/usr/bin/env python3
"""Push/pull the TLS certificate to/from a private DigitalOcean Spaces bucket.

  certsync.py push /etc/letsencrypt/live/coderunner.multicluster.uk   (on the bastion)
  certsync.py pull                                            (on every droplet)

Credentials come from /etc/certsync.env (KEY=VALUE lines).
"""
import os
import sys
import tempfile

import boto3

ENV_FILE = "/etc/certsync.env"
FILES = ["fullchain.pem", "privkey.pem"]


def load_env(path):
    cfg = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip()
    return cfg


cfg = load_env(ENV_FILE)
s3 = boto3.client(
    "s3",
    endpoint_url=cfg["SPACES_ENDPOINT"],
    region_name=cfg.get("SPACES_REGION", "nyc3"),
    aws_access_key_id=cfg["SPACES_KEY"],
    aws_secret_access_key=cfg["SPACES_SECRET"],
)
BUCKET = cfg["SPACES_BUCKET"]


def push(live_dir):
    for name in FILES:
        s3.upload_file(os.path.join(live_dir, name), BUCKET, f"tls/{name}")
    print("pushed", FILES)


def pull(dest="/etc/nginx/certs"):
    os.makedirs(dest, exist_ok=True)
    for name in FILES:
        fd, tmp = tempfile.mkstemp(dir=dest)
        os.close(fd)
        s3.download_file(BUCKET, f"tls/{name}", tmp)
        os.chmod(tmp, 0o600)
        os.replace(tmp, os.path.join(dest, name))  # atomic swap
    print("pulled", FILES)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "push":
        push(sys.argv[2])
    elif len(sys.argv) >= 2 and sys.argv[1] == "pull":
        pull()
    else:
        sys.exit(__doc__)
```

**Check:** `ls -R` shows the layout above (the `.env` comes in Step 3).

## Step 3. Run and test locally with two Dockerised Postgres shards

**Goal:** prove the code and the sharding logic work before any cloud money is spent.

### 3.1 `docker-compose.yml`

```yaml
services:
  shard1:
    image: postgres:16
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: runner
    ports: ["5433:5432"]
    volumes: [shard1_data:/var/lib/postgresql/data]
  shard2:
    image: postgres:16
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: runner
    ports: ["5434:5432"]
    volumes: [shard2_data:/var/lib/postgresql/data]
volumes:
  shard1_data:
  shard2_data:
```

### 3.2 `.env` (local only)

```
JWT_SECRET_KEY=change-me-to-a-long-random-string
SHARD1_URL=postgresql://app:app@localhost:5433/runner
SHARD2_URL=postgresql://app:app@localhost:5434/runner
REGION=local
```

### 3.3 Start the shards, load the schema, run the API

```bash
docker compose up -d

docker compose exec -T shard1 psql -U app -d runner < schema.sql
docker compose exec -T shard2 psql -U app -d runner < schema.sql

python3 -m venv venv && source venv/bin/activate
pip install -r requirements.txt
python app.py          # http://127.0.0.1:8000
```

### 3.4 Test it

Open <http://127.0.0.1:8000> and sign up, sign in and run some code in the UI. Then from another terminal:

```bash
curl -s localhost:8000/readyz        # {"shards":2,"status":"ready"}
curl -s localhost:8000/info

for u in alice bob carol dave erin frank; do
  curl -s -X POST localhost:8000/signup -H 'Content-Type: application/json' \
       -d "{\"name\":\"$u\",\"password\":\"pw-$u\"}"; echo
done

TOKEN=$(curl -s -X POST localhost:8000/signin -H 'Content-Type: application/json' \
        -d '{"name":"alice","password":"pw-alice"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')

curl -s localhost:8000/me -H "Authorization: Bearer $TOKEN"
curl -s -X POST localhost:8000/execute -H "Authorization: Bearer $TOKEN" \
     -H 'Content-Type: application/json' -d '{"code":"print(2**100)"}'
```

**Prove the sharding works** by looking inside each shard:

```bash
docker compose exec shard1 psql -U app -d runner -c "SELECT id, name FROM users;"
docker compose exec shard2 psql -U app -d runner -c "SELECT id, name FROM users;"
```

**Check:** your six users are split between the two shards (not necessarily 3/3, it is a hash) and each user is in exactly one. The `id` values restart per shard, which is why the JWT carries `shard:id`.

Stop the local API with Ctrl+C. Leave Docker running or `docker compose down` as you prefer.

## Step 4. Push to GitHub

**Goal:** the servers will `git clone` your code, so it must be on GitHub.

**Do:**

1. On github.com: **New repository**, name it `code-runner`, choose **Private**, leave "Add a README" etc. **unticked**, create it.
2. In your project folder:

```bash
git init -b main
git add .
git status          # make sure .env and venv/ are NOT listed
git commit -m "Sharded code runner API"
git remote add origin git@github.com:<your-github-username>/code-runner.git
git push -u origin main
```

**Check:** the files (including `ops/certsync.py`) appear on GitHub, and `.env` does not.

> Servers will read this private repo using a read-only **deploy key** that you create in Step 14. (A public repo needs no key, but it exposes your code.)

---

# PART 2: Cloud accounts and credentials (no servers yet)

## Step 5. Generate the shared JWT secret

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(48))"
```

Store the output in your password manager as `JWT_SECRET_KEY`. Every droplet in **both** regions uses this exact value, which is what makes stateless tokens work across a pool.

## Step 6. AWS: create the Route 53 hosted zone

**Platform: AWS console.** Route 53 is global, you do not pick a region.

**Goal:** a DNS zone for `coderunner.multicluster.uk` that can answer differently by visitor location.

**Do:**

1. Sign in to the AWS console, search for **Route 53**, open it.
2. **Hosted zones, Create hosted zone.**
3. Domain name: `coderunner.multicluster.uk`. Description: optional. Type: **Public hosted zone**. Click **Create hosted zone**.
4. Open the new zone. Write down:
   - the **Hosted zone ID** (a string like `Z0123456789ABCDEFGHIJ`, shown in the zone details and in the zone list), and
   - the four **NS** values in the record named `coderunner.multicluster.uk` of type `NS` (they look like `ns-123.awsdns-45.org`).

**Check:** you have one Hosted zone ID and four `awsdns` names.

## Step 7. AWS: IAM policy, user and access key for certbot

**Platform: AWS console, IAM.**

**Goal:** certbot (on a server that is **not** in AWS) needs permission to write one temporary TXT record in this one hosted zone, and nothing else.

> **User or role?** An IAM *role* is for things running inside AWS (EC2, Lambda). Our certificate machine is a DigitalOcean droplet, outside AWS, so it cannot assume a role. The standard answer here is an **IAM user with an access key**, limited by a policy. You create three things: a policy, a user, an access key.

### 7.1 Create the policy

1. Console search: **IAM**. Left menu: **Policies, Create policy**.
2. Switch the editor to the **JSON** tab, delete what is there and paste this, **replacing `<ZONE_ID>`** with the Hosted zone ID from Step 6:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["route53:ListHostedZones", "route53:GetChange"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets"],
      "Resource": "arn:aws:route53:::hostedzone/<ZONE_ID>"
    }
  ]
}
```

For example, with the zone ID `Z0123456789ABCDEFGHIJ` the last line reads `"arn:aws:route53:::hostedzone/Z0123456789ABCDEFGHIJ"`.

3. **Next**, name it `certbot-route53-app`, **Create policy**.

### 7.2 Create the user

1. IAM, **Users, Create user**.
2. User name: `certbot-route53`. Leave "Provide user access to the AWS Management Console" **unticked** (this account is for programs only). **Next**.
3. Permissions options: **Attach policies directly**. Search for `certbot-route53-app` and tick it. **Next, Create user**.

### 7.3 Create the access key

1. IAM, **Users**, click `certbot-route53`, open the **Security credentials** tab.
2. **Access keys, Create access key.**
3. Use case: **Command Line Interface (CLI)** (or "Application running outside AWS"). Tick the confirmation box. **Next**.
4. Description tag: `bastion certbot`. **Create access key.**
5. Copy the **Access key ID** and the **Secret access key** now (or **Download .csv file**). The secret is shown **only once**.

**Check:** the user's page shows one active access key and the permission `certbot-route53-app`.

## Step 8. Cloudflare: delegate `coderunner` to Route 53

**Platform: Cloudflare dashboard.**

**Goal:** Cloudflare keeps your domain, but hands the single name `coderunner.multicluster.uk` to Route 53.

**Do:** Cloudflare, select your domain, **DNS, Records, Add record**. Repeat **four times**, once per Route 53 name server from Step 6:

| Type | Name | Nameserver |
|---|---|---|
| NS | `coderunner` | `ns-123.awsdns-45.org` (first value) |
| NS | `coderunner` | second value |
| NS | `coderunner` | third value |
| NS | `coderunner` | fourth value |

Leave TTL on Auto and Save each one. (NS records are never proxied, so the orange cloud does not apply.) Do **not** create an `A` or `CNAME` record called `coderunner` in Cloudflare, it would conflict with the delegation. Everything else in `multicluster.uk` (the root, `www`, `api` and any other subdomains) is unaffected.

**Check (after a few minutes):**

```bash
dig NS coderunner.multicluster.uk +short @1.1.1.1      # must list the four awsdns names
```

> **Alternative:** Cloudflare's paid Load Balancing add-on has geo steering, so you could skip Route 53 entirely. Then certbot would use `certbot-dns-cloudflare` and you would skip Steps 6, 7 and 8. This guide uses Route 53 because it is cheap and simple for geolocation records.

## Step 9. DigitalOcean: project, SSH key and the Spaces bucket

**Platform: DigitalOcean control panel.**

### 9.1 Project and SSH key

1. **Projects, New Project**: `multi-region-runner`. New resources can be moved into it later.
2. Create the key pair if you do not have it yet (press Enter for an empty passphrase, or set one):

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/digital_ocean_key -C "digital_ocean_key"
   cat ~/.ssh/digital_ocean_key.pub     # copy this whole line
   ```

3. **Settings, Security, Add SSH Key**: paste the line, and set the **name** to `digital_ocean_key`. The key is global, you add it once.
4. So you never have to type `-i` every time, add this to `~/.ssh/config` on your Mac (create the file if missing):

   ```
   Host *
     IdentityFile ~/.ssh/digital_ocean_key
     IdentitiesOnly yes
   ```

   The commands in this guide still show `-i ~/.ssh/digital_ocean_key` explicitly, so they work with or without this block.

> `digital_ocean_key` is the name of your **SSH key**. It is not the name of a Spaces access key. In Step 9.3 the Spaces keys are separate things (`certsync-writer`, `certsync-reader`): their names are only labels, and `SPACES_KEY` must hold the `DO00...` key ID that DigitalOcean shows.

### 9.2 Create the bucket (this is where the "bucket" lives: DigitalOcean Spaces)

**Goal:** a private storage bucket that carries the TLS certificate from the machine that issues it to every droplet in both regions. It is created on **DigitalOcean** because the droplets are there; AWS is only used for DNS.

1. Left menu: **Spaces Object Storage, Create Bucket.**
2. Datacenter region: **NYC3** (one bucket serves both regions, the certificate is tiny).
3. CDN: **off**. Name: something globally unique like `runner-tls-7f3k2` (write it down). Project: your project. **Create a Spaces Bucket.**
4. Leave **File Listing** on "Restricted" (private). Never make the files public, `privkey.pem` is a secret.

### 9.3 Create two access keys for it

1. **Spaces Object Storage, Access Keys tab, Create Access Key.**
2. Key 1: name `certsync-writer`, access **Limited Access**, bucket = your bucket, permission **Read/Write/Delete**. **Create** and copy the **key and secret** (the secret is shown once). This key goes **only** on the bastion.
3. Key 2: name `certsync-reader`, **Limited Access**, same bucket, permission **Read**. Copy the key and secret. This key goes in the droplets' user-data, so a compromised droplet can read the certificate but cannot overwrite it.

> If your dashboard only offers "Full Access" keys, create them anyway but guard them carefully, and use bucket-scoped keys whenever the option exists.

**Check:** the bucket exists in NYC3 (it is empty for now) and you have two key/secret pairs recorded.

---

# PART 3: The bastion and the TLS certificate

The bastion is a small droplet in the US. It does two jobs: it **issues and renews** the certificate (this step), and later it is the **exit point of your SOCKS proxy** (Step 26). It must stay outside the autoscale pool, so it gets its own tag.

## Step 10. Create the bastion droplet

1. **Networking, Firewalls, Create Firewall**, name `fw-bastion`. Inbound: **SSH (22)** from **your current IP only** (`curl ifconfig.me` shows it). Outbound: leave the defaults. Apply it to Droplets with the **tag** `bastion`.
2. **Droplets, Create Droplet**: region `NYC3`, **Ubuntu 24.04**, cheapest Basic size, your SSH key `digital_ocean_key`, **Tags: `bastion`**, hostname `us-bastion`. Create.
3. Copy its public IPv4 address.

**Check:** `ssh -i ~/.ssh/digital_ocean_key root@<bastion-ip>` gives you a shell.

## Step 11. Issue the certificate with certbot and publish it to Spaces

**Goal:** one Let's Encrypt certificate for `coderunner.multicluster.uk`, stored in your private bucket.

**Why DNS-01 and Route 53?** certbot proves ownership by creating a temporary TXT record. Because `coderunner.multicluster.uk` is delegated, that record must go into the **Route 53** zone, so we use the `dns-route53` plugin and the IAM user from Step 7. It also needs no open port and the certificate is used by machines in two regions. Autoscaled droplets cannot each run certbot (Let's Encrypt limits duplicate certificates per week, and an HTTP challenge would land on a random droplet), so the model is: **issue once here, publish to the bucket, every droplet pulls it.**

**Do (on the bastion):**

```bash
apt update && apt -y install certbot python3-certbot-dns-route53 python3-boto3

# AWS credentials from Step 7
mkdir -p /root/.aws
cat > /root/.aws/credentials <<'EOF'
[default]
aws_access_key_id = <certbot-route53 access key ID>
aws_secret_access_key = <certbot-route53 secret>
EOF
chmod 600 /root/.aws/credentials
```

From your **Mac**, copy the helper from your project:

```bash
scp -i ~/.ssh/digital_ocean_key ops/certsync.py root@<bastion-ip>:/usr/local/bin/certsync.py
```

Back **on the bastion**:

```bash
chmod 755 /usr/local/bin/certsync.py

# Spaces credentials: the WRITE key from Step 9.3
cat > /etc/certsync.env <<'EOF'
SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com
SPACES_REGION=nyc3
SPACES_BUCKET=<your-bucket-name>
SPACES_KEY=<certsync-writer key>
SPACES_SECRET=<certsync-writer secret>
EOF
chmod 600 /etc/certsync.env

# after every successful issue or renewal, push the new certificate to Spaces
# (this file does not exist anywhere yet: the next lines CREATE it on the bastion)
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/push-to-spaces.sh <<'EOF'
#!/bin/sh
/usr/bin/python3 /usr/local/bin/certsync.py push "$RENEWED_LINEAGE"
EOF
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/push-to-spaces.sh

# rehearsal against Let's Encrypt's staging server (no rate-limit risk)
certbot certonly --dns-route53 -d coderunner.multicluster.uk --dry-run \
  -m you@example.com --agree-tos --no-eff-email

# the real certificate
certbot certonly --dns-route53 -d coderunner.multicluster.uk \
  -m you@example.com --agree-tos --no-eff-email

# make sure it is in Spaces even if the hook did not fire
python3 /usr/local/bin/certsync.py push /etc/letsencrypt/live/coderunner.multicluster.uk
```

**Where the hook file lives, and why:** `/etc/letsencrypt/renewal-hooks/deploy/push-to-spaces.sh` is **not** in your Git repo and not on your Mac. It is created **on the bastion droplet only**, by the `cat > ... <<'EOF'` command above. Certbot runs every executable script in that `deploy/` folder after each successful renewal; `$RENEWED_LINEAGE` is set by certbot to the certificate's folder. Check it with `ls -l /etc/letsencrypt/renewal-hooks/deploy/` (the file must be there and executable). The manual `certsync.py push` line above does the same job once, so the hook only matters from the first renewal onwards. The Kubernetes design (Part K) does not use this file at all.

**Check:**

- certbot says "Successfully received certificate".
- In the DO dashboard, your bucket now contains `tls/fullchain.pem` and `tls/privkey.pem`.
- `certbot renew --dry-run` succeeds, and `systemctl list-timers | grep certbot` shows the renewal timer (certificates last 90 days; the timer plus the deploy hook keep the bucket fresh).

If certbot fails with an authorization or DNS error, `dig NS coderunner.multicluster.uk +short` must show the `awsdns` names (Step 8) and the policy's zone ID must match (Step 7).

---

# PART 4: The Bangalore (BLR) region

## Step 12. BLR network and the two Postgres shards

**Platform: DigitalOcean.**

1. **Networking, VPC, Create VPC Network**: region `BLR1`, name `vpc-blr`, IP range `10.20.0.0/24`. (A VPC keeps droplet-to-database traffic on the private network.)
2. **Databases, Create Database Cluster**, twice:
   - Engine **PostgreSQL** (a recent stable version), smallest Basic plan (a single node is fine for the lab), region `BLR1`, VPC `vpc-blr`, name `pg-blr-shard1`.
   - The same again with name `pg-blr-shard2`.
3. Clusters take several minutes to provision. Continue with Step 13 when both show as ready.

> **Budget option for practice:** one cluster per region holding two *databases*. It behaves the same for the app and halves the DB cost, but it is not real physical sharding because both "shards" share one machine.
>
> **DIY alternative:** run `postgres:16` in Docker on a droplet bound to its private IP. The app only needs two connection URLs, so nothing else changes. Managed databases give you backups and failover, which is why this guide uses them.

## Step 13. Create the `runner` database, load the schema, record the URLs

For **each** BLR cluster:

1. Open the cluster, **Users & Databases, Add new database**: name `runner`.
2. **Settings, Trusted Sources, Edit**: add **your current IP** (there is an "Add my current IP" shortcut). This is temporary, so your Mac can load the schema. (You add the droplet tag in Step 14.)
3. On the **Overview** tab open **Connection details** and note both:
   - **Public network**: host, port (usually `25060`), user `doadmin`, password. Used from your Mac now.
   - **VPC network** (private): a host that starts with `private-`. Used by droplets later.

   A connection URL for the app looks like `postgresql://doadmin:PASSWORD@<host>:25060/runner?sslmode=require`. (If a password ever contains special characters, URL-encode them.)

Load the schema from your Mac using the **public** URL, once per cluster:

```bash
export URL='postgresql://doadmin:PASSWORD@<public-host>:25060/runner?sslmode=require'
docker run --rm -i postgres:16 psql "$URL" < schema.sql
docker run --rm -i postgres:16 psql "$URL" -c '\dt'
```

**Check:** `\dt` lists a `users` table for **both** clusters. Record all four URLs (two public, two VPC) in your worksheet.

### Connection budget (important with autoscaling)

Each droplet holds roughly `8 threads x 2 shards = 16` connections (one per thread per shard). With up to 4 droplets that is about 32 connections per shard, and the smallest DO Postgres plans allow far fewer (see the cluster's Settings for the exact limit). If you hit the cap:

- lower `threads` (and `pool_size`) in `app.py` from 8, or
- open the cluster's **Connection Pools**, create a pool in `transaction` mode for the `runner` database, and use **its** URL (different port) as `SHARDx_URL`. This is the standard fix.

## Step 14. Build the golden droplet

**Goal:** one droplet configured exactly the way every pool member should be. You will test it, snapshot it, and the pool will clone the snapshot.

### 14.1 Firewall and droplet

1. **Networking, Firewalls, Create Firewall**, name `fw-runner-blr`. Inbound rules for now: **SSH (22)** from your IP, and **HTTP (80)** and **HTTPS (443)** from your IP (temporary, for testing; Step 16 replaces these with the load balancer). Apply to **tag** `runner-blr`.
2. **Droplets, Create Droplet**: region `BLR1`, VPC `vpc-blr`, **Ubuntu 24.04 LTS**, Basic 1 vCPU / 2 GB, your SSH key `digital_ocean_key`, **Tags `runner-blr`**, hostname `golden-blr`.

### 14.2 Let the droplet reach the databases

Now that the tag `runner-blr` exists, on **each** BLR cluster: **Settings, Trusted Sources, Edit**, add the **tag** `runner-blr`. Every droplet with that tag (including all future pool droplets) can now connect. You may remove your own IP here once Step 13 is done.

### 14.3 Install packages, create users

```bash
ssh -i ~/.ssh/digital_ocean_key root@<golden-ip>

apt update && apt -y upgrade
apt -y install python3-venv python3-pip python3-boto3 nginx git iptables openssl cron

# the API runs as "app"; untrusted user code runs as "sandbox"
useradd --system --create-home --shell /usr/sbin/nologin app
useradd --system --no-create-home --shell /usr/sbin/nologin sandbox
chmod 750 /home/app

mkdir -p /opt/runner /var/tmp/runner
chown app:app /opt/runner /var/tmp/runner
chmod 750 /opt/runner        # the sandbox user cannot read the app or its code
chmod 711 /var/tmp/runner    # the sandbox can traverse, not list
```

### 14.4 Give the droplet read access to GitHub, then clone

Create a **deploy key** (a read-only key for one repository):

```bash
sudo -u app -H bash -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519 && ssh-keyscan github.com >> ~/.ssh/known_hosts'
cat /home/app/.ssh/id_ed25519.pub
```

On GitHub: your repo, **Settings, Deploy keys, Add deploy key**, title `golden-blr`, paste the public key, leave **Allow write access unticked**, add it. Then:

```bash
sudo -u app -H git clone git@github.com:<your-github-username>/code-runner.git /opt/runner
cd /opt/runner
sudo -u app python3 -m venv venv
sudo -u app venv/bin/pip install -r requirements.txt
```

**Check:** `ls /opt/runner` shows `app.py`, `ops`, `static`, `venv`.

### 14.5 Install Pyker (the process manager)

**Pyker** (`github.com/mrvi0/pyker`) is a small PM2-style manager for Python scripts: it runs without root, understands virtualenvs (`--venv`) and can restart a crashed process (`--auto-restart`). Install it as the `app` user so the API never runs as root:

```bash
sudo -u app -H bash -c 'curl -sSL https://raw.githubusercontent.com/mrvi0/pyker/main/install.py | python3'
sudo -u app -H bash -c 'command -v pyker || ls ~/.local/bin'     # where did it land?
sudo -u app -H /home/app/.local/bin/pyker --help
```

Two honest caveats:

- Pyker is a small, young project. Read `install.py` before piping it into Python, and consider pinning a specific commit instead of `main`.
- This guide assumes the binary is `/home/app/.local/bin/pyker`. If the command above printed a different path, use that path everywhere (including the user-data in Step 16).

Commands you will use (from Pyker's README): `pyker start <name> <script> --venv <dir> --auto-restart`, `pyker list`, `pyker logs <name> [-f]`, `pyker restart <name>`, `pyker stop <name>`, `pyker delete <name>`.

### 14.6 Sandbox rules for `/execute`

```bash
echo 'app ALL=(sandbox) NOPASSWD: /usr/bin/prlimit' > /etc/sudoers.d/runner
chmod 440 /etc/sudoers.d/runner
visudo -cf /etc/sudoers.d/runner        # must say "parsed OK"

# block ALL network traffic from the sandbox user (idempotent)
iptables -C OUTPUT -m owner --uid-owner sandbox -j REJECT 2>/dev/null || \
  iptables -A OUTPUT -m owner --uid-owner sandbox -j REJECT
iptables -S OUTPUT
```

Why: if user code ran as the **same user** as the API, it could read `/proc/<api-pid>/environ` and the app's `.env` (your JWT secret and DB passwords). A separate `sandbox` user cannot. Blocking its network stops it from calling the DO metadata service (`169.254.169.254`, where user-data lives) or attacking your databases. Kernel firewall rules are **not** part of a snapshot, so the pool's user-data re-applies the `iptables` line on every new droplet (Step 16).

### 14.7 App configuration and first start

```bash
cat > /opt/runner/.env <<'EOF'
JWT_SECRET_KEY=<from Step 5>
SHARD1_URL=postgresql://doadmin:PASSWORD@private-<blr-shard1-host>:25060/runner?sslmode=require
SHARD2_URL=postgresql://doadmin:PASSWORD@private-<blr-shard2-host>:25060/runner?sslmode=require
REGION=blr
HOST=127.0.0.1
PORT=8000
SANDBOX_MODE=on
RUNNER_TMP=/var/tmp/runner
EOF
chown app:app /opt/runner/.env
chmod 600 /opt/runner/.env

cd /opt/runner
sudo -u app -H /home/app/.local/bin/pyker start runner app.py --venv /opt/runner/venv --auto-restart
sudo -u app -H /home/app/.local/bin/pyker list
sudo -u app -H /home/app/.local/bin/pyker logs runner
curl -s localhost:8000/readyz        # {"shards":2,"status":"ready"}
curl -s localhost:8000/info          # "region":"blr"
```

The app's `load_dotenv()` finds `/opt/runner/.env` next to `app.py`, so Pyker does not have to pass environment variables.

Pyker does not hook into systemd, so it will not bring the app back after a reboot. Add a cron line (pool droplets are disposable, but this rescues a manually rebooted one):

```bash
echo '@reboot app cd /opt/runner && /home/app/.local/bin/pyker restart runner' > /etc/cron.d/runner
chmod 644 /etc/cron.d/runner
```

> **Fallback if Pyker misbehaves:** a plain systemd unit does the same job. Create `/etc/systemd/system/runner.service` with `User=app`, `WorkingDirectory=/opt/runner`, `ExecStart=/opt/runner/venv/bin/python app.py`, `Restart=always`, then `systemctl enable --now runner`. The `.env` file works unchanged.

If `readyz` fails: the cluster's trusted sources must include the tag `runner-blr` (14.2), the URLs must use the **private** host, and `sslmode=require` must be present.

### 14.8 nginx: HTTP for health checks, HTTPS for traffic

nginx needs a certificate file to start, so first create a **self-signed placeholder** (the real one is pulled in 14.9, and clones use the placeholder until their boot-time pull succeeds):

```bash
mkdir -p /etc/nginx/certs
openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=placeholder" \
  -keyout /etc/nginx/certs/privkey.pem -out /etc/nginx/certs/fullchain.pem
chmod 600 /etc/nginx/certs/privkey.pem
```

`/etc/nginx/sites-available/runner`:

```nginx
# Port 80: answers the load balancer's health check, redirects everything else
server {
    listen 80 default_server;
    server_name _;

    location = /healthz {
        proxy_pass http://127.0.0.1:8000/healthz;
        access_log off;
    }
    location / {
        return 301 https://$host$request_uri;
    }
}

# Port 443: TLS terminates HERE (the DO load balancer passes TCP through)
server {
    listen 443 ssl http2 default_server;
    server_name coderunner.multicluster.uk;

    ssl_certificate     /etc/nginx/certs/fullchain.pem;
    ssl_certificate_key /etc/nginx/certs/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 15s;
    }
}
```

```bash
ln -sf /etc/nginx/sites-available/runner /etc/nginx/sites-enabled/runner
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl enable --now nginx && systemctl reload nginx
```

(Ubuntu 24.04 ships nginx 1.24, so `listen 443 ssl http2` is the right syntax; on 1.25.1+ you would write `http2 on;`.) Because TLS passes through the load balancer untouched, nginx sees the **load balancer's** IP, not the visitor's. That is fine for this lab (the PROXY protocol is the later upgrade).

### 14.9 Pull the real certificate

```bash
install -m 755 /opt/runner/ops/certsync.py /usr/local/bin/certsync.py

# Spaces credentials: the READ-ONLY key from Step 9.3
cat > /etc/certsync.env <<'EOF'
SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com
SPACES_REGION=nyc3
SPACES_BUCKET=<your-bucket-name>
SPACES_KEY=<certsync-reader key>
SPACES_SECRET=<certsync-reader secret>
EOF
chmod 600 /etc/certsync.env

python3 /usr/local/bin/certsync.py pull && systemctl reload nginx

# every day, pick up renewed certificates
echo '17 3 * * * root /usr/bin/python3 /usr/local/bin/certsync.py pull && /usr/bin/systemctl reload nginx' > /etc/cron.d/certsync
chmod 644 /etc/cron.d/certsync
```

**Check from your Mac** (the temporary firewall rule lets your IP in; `--resolve` sends the request to the droplet's IP while still using the real hostname, so the certificate validates before any DNS exists):

```bash
curl -s --resolve coderunner.multicluster.uk:443:<golden-ip> https://coderunner.multicluster.uk/info
curl -sI http://<golden-ip>/                    # 301 redirect to https
curl -s http://<golden-ip>/healthz              # {"status":"ok"}
```

A valid-certificate response with `"region":"blr"` means nginx, TLS, Pyker, Flask and both shards all work.

### 14.10 Test the sandbox

Open `https://coderunner.multicluster.uk` through `--resolve` is awkward in a browser, so test on the droplet itself (sign up and sign in against `localhost:8000` as in Step 3.4 to get `$TOKEN`):

```bash
curl -s -X POST localhost:8000/execute -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"import os,urllib.request\nprint(os.getuid())\ntry: print(open(\"/opt/runner/.env\").read())\nexcept Exception as e: print(\"blocked:\", e)\ntry: urllib.request.urlopen(\"http://169.254.169.254\",timeout=2)\nexcept Exception as e: print(\"net blocked:\", e)"}'
```

**Check:** a uid that is **not** 0 and not the `app` user; "blocked" for the file read; "net blocked" for the network call. Also run `while True: pass` and confirm a 408 after about 5 seconds.

## Step 15. Clean the image, snapshot it, transfer it to the US

**Goal:** an image with no secrets and no first-boot state.

```bash
sudo -u app -H /home/app/.local/bin/pyker stop runner
sudo -u app -H /home/app/.local/bin/pyker delete runner      # forget it, each clone starts it fresh
rm -f /opt/runner/.env /etc/certsync.env
rm -rf /home/app/.ssh                                        # the deploy key must not live in the image

# replace the real certificate with a fresh placeholder (never bake the private key into an image)
openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=placeholder" \
  -keyout /etc/nginx/certs/privkey.pem -out /etc/nginx/certs/fullchain.pem
chmod 600 /etc/nginx/certs/privkey.pem

cloud-init clean --logs                                      # cloud-init and user-data run again on every clone
rm -rf /root/.bash_history /home/*/.bash_history
poweroff
```

In the DO dashboard: **Droplets, golden-blr, Snapshots (or Backups & Snapshots), Take Snapshot**, name it `runner-golden-v1`. When it finishes:

- **Images, Snapshots, runner-golden-v1, More, Transfer to region, NYC3.** Snapshots are regional and a pool can only use an image in its own region.
- You can destroy `golden-blr` after the snapshot is complete. (To build `v2` later, see Step 28.)

**Check:** `runner-golden-v1` appears in both BLR1 and NYC3.

## Step 16. Load balancer for BLR, then smoke-test the snapshot

### 16.1 Create the load balancer

**Networking, Load Balancers, Create Load Balancer**

- Type **regional**, region `BLR1`, VPC `vpc-blr`, name `lb-blr`.
- Forwarding rules, two of them:
  - **HTTP 80 to HTTP 80** (nginx redirects visitors to HTTPS)
  - **TCP 443 to TCP 443** (a pure pass-through: the balancer does **not** decrypt, so nginx and your certbot certificate do all the TLS work)
- Backends: choose **Tag** `runner-blr`. Any droplet with this tag, including each one the pool creates, joins automatically.
- Health check: **HTTP**, path `/healthz`, **port 80**, interval 10s, unhealthy threshold 3, healthy threshold 2. (Port 80 on purpose: nginx answers `/healthz` there without a redirect or a certificate.)
- Algorithm round robin, sticky sessions **off** (JWTs are stateless).
- Do **not** attach a DO-managed certificate and do **not** enter any domain. The balancer is addressed by its IP.

Write down the load balancer's public IP.

Then edit `fw-runner-blr`: remove your temporary HTTP/HTTPS rules and add **HTTP (80)** and **HTTPS (443)** with the **Load Balancer** `lb-blr` as the source. Keep SSH from your IP. Locking ports 80 and 443 to the balancer means nobody can bypass it.

### 16.2 The user-data script

This is what turns the clean snapshot into a working server on first boot. Save it as a text file (you will paste it into the droplet creation screen and into the pool):

```bash
#!/bin/bash
# 1. app config (readable only by the app user)
cat > /opt/runner/.env <<'EOF'
JWT_SECRET_KEY=<from Step 5>
SHARD1_URL=postgresql://doadmin:PASSWORD@private-<blr-shard1-host>:25060/runner?sslmode=require
SHARD2_URL=postgresql://doadmin:PASSWORD@private-<blr-shard2-host>:25060/runner?sslmode=require
REGION=blr
HOST=127.0.0.1
PORT=8000
SANDBOX_MODE=on
RUNNER_TMP=/var/tmp/runner
EOF
chown app:app /opt/runner/.env
chmod 600 /opt/runner/.env

# 2. no network for the sandbox user (kernel rules are not in the snapshot)
iptables -C OUTPUT -m owner --uid-owner sandbox -j REJECT 2>/dev/null || \
  iptables -A OUTPUT -m owner --uid-owner sandbox -j REJECT

# 3. fetch the real TLS certificate (READ-ONLY Spaces key)
cat > /etc/certsync.env <<'EOF'
SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com
SPACES_REGION=nyc3
SPACES_BUCKET=<your-bucket-name>
SPACES_KEY=<certsync-reader key>
SPACES_SECRET=<certsync-reader secret>
EOF
chmod 600 /etc/certsync.env
/usr/bin/python3 /usr/local/bin/certsync.py pull && systemctl reload nginx

# 4. start the API under Pyker
cd /opt/runner
sudo -u app -H /home/app/.local/bin/pyker start runner app.py --venv /opt/runner/venv --auto-restart
```

> User-data is visible to anyone with dashboard access to the droplet or pool and, on the droplet, through the metadata service (which the sandbox user is blocked from reaching). For a real deployment use a secrets manager instead.

### 16.3 Smoke test: one droplet from the snapshot

Before trusting the pool, boot a single droplet the same way the pool will:

1. **Droplets, Create Droplet**: region `BLR1`, VPC `vpc-blr`, image **Snapshots, runner-golden-v1**, same size, your SSH key `digital_ocean_key`, **tag `runner-blr`**, hostname `smoke-blr`. Under **Advanced Options** tick **Add initialization scripts** and paste the user-data from 16.2.
2. After a couple of minutes, check the load balancer's **Droplets** tab: `smoke-blr` should show **Healthy**.
3. From your Mac:

```bash
LB=<lb-blr-ip>
curl -sI http://$LB/healthz
curl -s --resolve coderunner.multicluster.uk:443:$LB https://coderunner.multicluster.uk/info
```

**Check:** a valid certificate (no `-k`) and `"region":"blr"`. If the droplet serves the placeholder certificate, the pull in the user-data failed, see Troubleshooting. If everything works, **destroy `smoke-blr`**.

## Step 17. Create the BLR autoscale pool

**Droplets, Autoscale** (or **Create, Droplet Autoscale Pool**):

| Field | Value |
|---|---|
| Name | `pool-blr` |
| Region / VPC | `BLR1` / `vpc-blr` |
| Image | **Snapshot** `runner-golden-v1` |
| Size | same as the golden droplet (1 vCPU / 2 GB) |
| SSH key | `digital_ocean_key` |
| Tags | `runner-blr` |
| Scaling | **Dynamic**, target CPU about 60%, min **2**, max **4**, cooldown of a few minutes |
| User data | the script from 16.2 |

**Check:** within a few minutes two droplets appear, join `lb-blr`, and show **Healthy** on the load balancer's Droplets tab.

## Step 18. Test the BLR stack on its own

```bash
LB=<lb-blr-ip>
curl -s --resolve coderunner.multicluster.uk:443:$LB https://coderunner.multicluster.uk/readyz
for i in $(seq 1 8); do
  curl -s --resolve coderunner.multicluster.uk:443:$LB https://coderunner.multicluster.uk/info; echo
done
```

**Check:** the `host` value alternates between the two pool droplets. That is the load balancer working.

---

# PART 5: The US region (same stack, different values)

The snapshot is already in NYC3 and the certificate and bucket are shared, so this goes faster. Only these values change: region `NYC3`, `vpc-us`, tag `runner-us`, `REGION=us`, the **US** database hosts. The `JWT_SECRET_KEY` and the Spaces read-only key stay the same.

## Step 19. US network and the two Postgres shards

Repeat Step 12 with: VPC `vpc-us` (region `NYC3`, range `10.30.0.0/24`), clusters `pg-us-shard1` and `pg-us-shard2` in `NYC3`.

## Step 20. US databases and schema

Repeat Step 13 for both US clusters: add database `runner`, add your IP as a trusted source, note the public and VPC connection details, and load `schema.sql`.

**Check:** `\dt` shows the `users` table on both US clusters.

## Step 21. US firewall, smoke-test droplet and trusted sources

1. **Firewall `fw-runner-us`:** inbound SSH from your IP **and from the tag `bastion`**; HTTP 80 and HTTPS 443 from your IP for now (the load balancer replaces them in Step 22). Apply to tag `runner-us`.
2. **Create a smoke-test droplet** exactly like Step 16.3 but in `NYC3`, `vpc-us`, tag `runner-us`, hostname `smoke-us`, with the user-data from 16.2 **edited for the US**: `REGION=us` and the two **US** private DB hosts.
3. **Add the tag `runner-us`** as a trusted source on both US clusters (Settings, Trusted Sources). This is why the droplet comes first: the tag only exists once a droplet uses it.
4. Reboot or re-run the user-data if the app started before the trusted source existed (`ssh` in and `sudo -u app -H /home/app/.local/bin/pyker restart runner`).

**Check:**

```bash
curl -s --resolve coderunner.multicluster.uk:443:<smoke-us-ip> https://coderunner.multicluster.uk/info    # "region":"us"
```

Then **destroy `smoke-us`**.

## Step 22. US load balancer and pool

1. **Load balancer `lb-us`:** the same as Step 16.1 but region `NYC3`, VPC `vpc-us`, backends tag `runner-us`. Note its IP. Update `fw-runner-us` so 80 and 443 come from `lb-us` only.
2. **Pool `pool-us`:** the same as Step 17 but region `NYC3`, VPC `vpc-us`, tag `runner-us`, and the **US user-data**.

## Step 23. Test the US stack on its own

```bash
LB_US=<lb-us-ip>
curl -s --resolve coderunner.multicluster.uk:443:$LB_US https://coderunner.multicluster.uk/info      # {"region":"us", ...}
```

**Check:** two healthy pool droplets and `"region":"us"`.

---

# PART 6: GeoDNS and the SOCKS-proxy proof

## Step 24. GeoDNS with automatic failover in Route 53

**Platform: AWS Route 53.** Both stacks already work by IP. This step does two jobs with one hostname:

1. **Geo-routing:** visitors from Asia get the BLR stack, everyone else gets the US stack.
2. **Failover:** if a whole region stops answering, **everybody** is sent to the other region automatically. US dead means US visitors land in Bangalore. BLR dead means Asian visitors land in New York.

### 24.1 How failover works, and why plain geolocation records are not enough

DNS cannot "redirect" anyone. A DNS server only answers the question *"which IP address is `coderunner.multicluster.uk`?"* Failover therefore means: **notice that a region is dead, and stop handing out its IP address.** Route 53 does the noticing with **health checks**: probes from many AWS locations around the world, every 10 seconds, that fetch `https://<load balancer IP>/healthz`. A health check is **healthy** when the probes get a 2xx/3xx answer in time, and **unhealthy** after several failures in a row.

You could attach a health check straight to the two geolocation records, and half of the problem would be solved:

| Region that dies | What a plain "Asia + Default" geolocation setup does |
|---|---|
| **BLR** (the Asia record) | Route 53 skips the unhealthy Asia record and falls back to the next record that matches the visitor, the **Default** record, which is the US. Works. |
| **US** (the Default record) | There is **no other record** to fall back to. When nothing in the group is healthy, Route 53 treats all of them as healthy and answers with the dead US IP anyway. **Does not work.** |

The fix is the layout AWS documents for "active-passive failover with geolocation records": each location does not point at an IP, it points at a small **failover pair**, a *primary* (the region's own load balancer) and a *secondary* (the other region's load balancer). Health checks on both let Route 53 pick the secondary when the primary is down.

### 24.2 The record layout

```mermaid
flowchart TB
    Q["DNS question:<br/>coderunner.multicluster.uk"] --> G{"two geolocation records<br/>(at the zone apex, type alias)"}
    G -- "visitor in Asia" --> BP["blr-pair<br/>(failover records)"]
    G -- "Default: everyone else" --> UP["us-pair<br/>(failover records)"]
    BP -- "PRIMARY, while hc-blr is healthy" --> LBB["lb-blr IP"]
    BP -- "SECONDARY, when BLR is down" --> LBU["lb-us IP"]
    UP -- "PRIMARY, while hc-us is healthy" --> LBU
    UP -- "SECONDARY, when US is down" --> LBB
    HCB(["hc-blr: HTTPS /healthz<br/>every 10 s"]) -.->|"probes"| LBB
    HCU(["hc-us: HTTPS /healthz<br/>every 10 s"]) -.->|"probes"| LBU
```

You will create **2 health checks and 6 records**:

| # | Record name | Routing policy | Value | Health check | Record ID |
|---|---|---|---|---|---|
| 1 | `blr-pair.coderunner.multicluster.uk` | Failover, **Primary** | `lb-blr` IP | `hc-blr` | `blr-primary` |
| 2 | `blr-pair.coderunner.multicluster.uk` | Failover, **Secondary** | `lb-us` IP | `hc-us` | `blr-secondary` |
| 3 | `us-pair.coderunner.multicluster.uk` | Failover, **Primary** | `lb-us` IP | `hc-us` | `us-primary` |
| 4 | `us-pair.coderunner.multicluster.uk` | Failover, **Secondary** | `lb-blr` IP | `hc-blr` | `us-secondary` |
| 5 | `coderunner.multicluster.uk` (zone apex) | Geolocation **Asia**, alias to `blr-pair` | (alias) | Evaluate target health: **Yes** | `geo-asia` |
| 6 | `coderunner.multicluster.uk` (zone apex) | Geolocation **Default**, alias to `us-pair` | (alias) | Evaluate target health: **Yes** | `geo-default` |

Records 1 to 4 are type **A** with **TTL 60**. Records 5 and 6 are **A Alias** records (they have no TTL of their own; the visitor receives the pair's TTL). The names `blr-pair` and `us-pair` are never typed by a visitor, they only exist so the geolocation records have something to point at.

The pairs are **mirror images**: the US pair prefers `lb-us` and falls back to `lb-blr`, the BLR pair prefers `lb-blr` and falls back to `lb-us`. So the same six records protect against either region dying.

### 24.3 Create the two health checks

**Route 53, Health checks, Create health check.** Make one for each region:

| Field | `hc-blr` | `hc-us` |
|---|---|---|
| Name | `hc-blr` | `hc-us` |
| What to monitor | **Endpoint** | **Endpoint** |
| Specify endpoint by | **IP address** | **IP address** |
| Protocol | **HTTPS** | **HTTPS** |
| IP address | the `lb-blr` IP | the `lb-us` IP |
| Host name | `coderunner.multicluster.uk` | `coderunner.multicluster.uk` |
| Port | `443` | `443` |
| Path | `/healthz` | `/healthz` |

Under **Advanced configuration**: **Request interval = Fast (10 seconds)**, **Failure threshold = 3**, **Enable SNI** ticked. Leave the checker regions at the default (all of them). **Next**, skip the alarm for now, **Create**.

Why these settings:

- **IP address *and* host name:** Route 53 connects to the **IP** (so it tests exactly that region's load balancer, whatever DNS says) and sends the **host name** in the `Host` header and the TLS SNI field. nginx on the droplets (and Traefik in Part K) serves the right site and certificate for that name.
- **HTTPS on 443, not HTTP on 80:** the probe travels the same road as a real visitor: load balancer, then TLS, then nginx, then the Flask app. (Route 53 does not validate the certificate, it only checks that the connection and the answer arrive in time.)
- **`/healthz`** is the shallow "is the process alive" check from Step 2.5. It is deliberately not `/readyz`: one slow database shard should not make Route 53 declare a whole region dead and move every user to the other side.
- **Healthy or not:** the TCP connection must open within 4 seconds and a 2xx/3xx answer must arrive within 2 more. Each checker decides for itself; Route 53 then combines them: if **more than 18%** of the checkers report healthy, the endpoint is healthy.
- A new health check starts out *healthy* until it has collected enough data. Wait a minute and refresh; both should read **Healthy**.

Fast (10 s) checks and HTTPS checks cost a little extra per health check per month (a dollar or two, check the Route 53 pricing page). They are deleted in Step 29.

### 24.4 Create the failover pairs, then the geolocation records

If an earlier version of this step left you two plain geolocation records at the zone apex, **delete them first**: the apex can only have one routing policy.

**Route 53, Hosted zones, `coderunner.multicluster.uk`, Create record** (use the **wizard** if the quick form hides the routing policies). Create the records **in this order**: the pairs first, because the geolocation records point at them.

1. **Record 1:** name `blr-pair`, type **A**, routing policy **Failover**, Failover record type **Primary**, value = `lb-blr` IP, TTL **60**, Health check ID **`hc-blr`**, Record ID `blr-primary`.
2. **Record 2:** name `blr-pair`, type **A**, **Failover**, **Secondary**, value = `lb-us` IP, TTL 60, Health check **`hc-us`**, Record ID `blr-secondary`.
3. **Record 3:** name `us-pair`, **A**, **Failover**, **Primary**, value = `lb-us` IP, TTL 60, health check **`hc-us`**, Record ID `us-primary`.
4. **Record 4:** name `us-pair`, **A**, **Failover**, **Secondary**, value = `lb-blr` IP, TTL 60, health check **`hc-blr`**, Record ID `us-secondary`.
5. **Record 5:** leave the name **empty** (the zone apex), type **A**, switch **Alias** on, *Route traffic to* **Alias to another record in this hosted zone**, choose `blr-pair.coderunner.multicluster.uk`; routing policy **Geolocation**, Location **Asia** (the continent); **Evaluate target health = Yes**; Record ID `geo-asia`.
6. **Record 6:** the apex again, **A**, **Alias**, to `us-pair.coderunner.multicluster.uk`; **Geolocation**, Location **Default**; **Evaluate target health = Yes**; Record ID `geo-default`.

The **Default** record is the catch-all for every location you did not list. If you want only India (not all of Asia) to reach BLR, use Location **Country: India** instead of the continent.

### 24.5 Alternative: the same thing with the AWS CLI

If you have the AWS CLI configured as **your own administrator user** (not the `certbot-route53` user from Step 7, which may only touch TXT records), you can create everything with a few commands. Fill in the four values first:

```bash
ZONE_ID=<hosted zone ID of coderunner.multicluster.uk, from Step 6>
LB_BLR=<lb-blr IP>
LB_US=<lb-us IP>
H=coderunner.multicluster.uk

mkhc() {   # mkhc <name> <ip>  -> prints the health check ID
  id=$(aws route53 create-health-check --caller-reference "$1-$(date +%s)" --health-check-config \
    "{\"IPAddress\":\"$2\",\"Port\":443,\"Type\":\"HTTPS\",\"ResourcePath\":\"/healthz\",\"FullyQualifiedDomainName\":\"$H\",\"RequestInterval\":10,\"FailureThreshold\":3,\"EnableSNI\":true}" \
    --query HealthCheck.Id --output text)
  aws route53 change-tags-for-resource --resource-type healthcheck --resource-id "$id" --add-tags Key=Name,Value="$1" >/dev/null
  echo "$id"
}
HC_BLR=$(mkhc hc-blr $LB_BLR)
HC_US=$(mkhc hc-us $LB_US)
echo $HC_BLR $HC_US

cat > failover-records.json <<JSON
{ "Changes": [
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "blr-pair.$H", "Type": "A", "SetIdentifier": "blr-primary",   "Failover": "PRIMARY",   "TTL": 60, "ResourceRecords": [{"Value": "$LB_BLR"}], "HealthCheckId": "$HC_BLR" } },
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "blr-pair.$H", "Type": "A", "SetIdentifier": "blr-secondary", "Failover": "SECONDARY", "TTL": 60, "ResourceRecords": [{"Value": "$LB_US"}],  "HealthCheckId": "$HC_US" } },
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "us-pair.$H",  "Type": "A", "SetIdentifier": "us-primary",    "Failover": "PRIMARY",   "TTL": 60, "ResourceRecords": [{"Value": "$LB_US"}],  "HealthCheckId": "$HC_US" } },
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "us-pair.$H",  "Type": "A", "SetIdentifier": "us-secondary",  "Failover": "SECONDARY", "TTL": 60, "ResourceRecords": [{"Value": "$LB_BLR"}], "HealthCheckId": "$HC_BLR" } }
] }
JSON

cat > geo-records.json <<JSON
{ "Changes": [
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "$H", "Type": "A", "SetIdentifier": "geo-asia",
      "GeoLocation": { "ContinentCode": "AS" },
      "AliasTarget": { "HostedZoneId": "$ZONE_ID", "DNSName": "blr-pair.$H", "EvaluateTargetHealth": true } } },
  { "Action": "UPSERT", "ResourceRecordSet": { "Name": "$H", "Type": "A", "SetIdentifier": "geo-default",
      "GeoLocation": { "CountryCode": "*" },
      "AliasTarget": { "HostedZoneId": "$ZONE_ID", "DNSName": "us-pair.$H", "EvaluateTargetHealth": true } } }
] }
JSON

aws route53 change-resource-record-sets --hosted-zone-id $ZONE_ID --change-batch file://failover-records.json
aws route53 change-resource-record-sets --hosted-zone-id $ZONE_ID --change-batch file://geo-records.json   # after the first one
```

Two calls, in that order, for the same reason as above: the geolocation records point at the pairs.

### 24.6 Check

```bash
dig +short coderunner.multicluster.uk                              # from India: the BLR LB IP
dig +short blr-pair.coderunner.multicluster.uk                     # the BLR LB IP (primary is healthy)
dig +short us-pair.coderunner.multicluster.uk                      # the US LB IP
curl -sI https://coderunner.multicluster.uk/healthz                # valid certificate, no -k
curl -s https://coderunner.multicluster.uk/info                    # "region":"blr"
openssl s_client -connect <lb-ip>:443 -servername coderunner.multicluster.uk </dev/null 2>/dev/null | openssl x509 -noout -subject -dates
```

In the console, **Route 53, Health checks** must show **both** `hc-blr` and `hc-us` as **Healthy**. An online "global DNS checker" should show Asian locations getting the BLR IP and the rest of the world the US IP. (Geolocation routing decides by the location of the **DNS resolver** that asked, or the client subnet when the resolver supplies it. That detail is what makes the proxy trick in Step 26 work.)

### 24.7 How fast is "immediately"?

Not instant, and it cannot be with DNS. This is the timeline when the US stack dies, with the settings above:

```mermaid
sequenceDiagram
    participant U as User in the US
    participant R as Route 53 (DNS)
    participant H as Health checkers (many AWS locations)
    participant X as US stack (lb-us)
    participant B as BLR stack (lb-blr)
    Note over X: t = 0 s: the US stack stops answering
    H->>X: probe fails (probes every 10 s)
    H->>X: probe fails
    H->>X: probe fails: third in a row, about t = 30 s
    H->>R: hc-us is now UNHEALTHY
    Note over R: us-pair now answers with its SECONDARY, the BLR IP
    U->>R: where is coderunner.multicluster.uk? (asked again once the cached answer expires, at most 60 s later)
    R-->>U: the lb-blr IP
    U->>B: https request
    B-->>U: {"region":"blr", ...}
```

| Delay | Typical | Controlled by |
|---|---|---|
| Notice the failure | about 30 s (3 failed probes x 10 s, plus up to 6 s for the last timeout) | health check interval x failure threshold |
| DNS answers change | a few seconds after the status flips | Route 53 |
| Everyone's cached answer expires | up to 60 s | TTL on records 1 to 4 |

Expect roughly **40 seconds in a good case and 1.5 to 2 minutes in a bad one** before a user in the US reaches BLR; some resolvers and browsers cache longer than the TTL you ask for. Requests in that window fail (the load balancer is gone). You can trade cost and safety for speed: failure threshold 2 and TTL 30 gives about 20 to 50 seconds, but a single dropped probe is then more likely to cause a needless failover. If you need **sub-second** failover (a request-level decision rather than a DNS one), the next step up is a global load balancer or anycast proxy in front of both regions, which is a different product, not a setting in this one.

**Failback is automatic.** When the US recovers, `hc-us` turns healthy again after a few good probes and the same mechanism hands US traffic back to the US within about a minute.

### 24.8 What users experience during a failover (read this)

Failover moves the **traffic**; it does not move the **data**. Each region has its own databases (a decision from Part 0), so while the US is down and its visitors are served from Bangalore:

| What the user does | Result in BLR | Why |
|---|---|---|
| Already signed in, presses **Run** (`/execute`) | **Works.** The response says `"region":"blr"`. | `/execute` needs only a valid token, not a database row. Every region shares one `JWT_SECRET_KEY`, so the US-issued token verifies. |
| Reloads the page (`/me`) | Sent back to the sign-in form. | The token carries a **`home`** claim (added in Step 2.5). `/me` needs a user row, and that row lives in the US databases, so BLR refuses the token instead of showing some *other* person's account. |
| Signs in with an account created earlier in the US | **"invalid credentials".** | The account is in the US databases, which BLR cannot see. |
| Signs up as a new user | Works, but the account lives only in BLR. | When the US recovers and DNS sends this person back to the US, that account will not be found there. |

Two more consequences:

- **Capacity.** Bangalore now carries the whole world's traffic. `pool-blr` scales out to its maximum of 4 droplets (Step 17), so for a real failover plan raise the pool maximum, or accept slower runs and errors under load.
- **TLS needs nothing extra.** Both regions serve the **same hostname with the same certificate** (Step 11), so the browser does not notice which region answered.

The data problem is the one genuine limitation; the ways out (replicating users, a global user directory, one global database) are in Appendix A.

## Step 25. Quick regression test of the whole thing from India

Open `https://coderunner.multicluster.uk` in Safari with no proxy. The badge on the page should read `served by: blr / <host>`. Sign up as `india-user`, sign in, run some code. Keep this user in mind for Step 26.

## Step 26. SOCKS proxy: look like you are in the US

**Goal:** from your Mac in India, open Safari and land on the **US** stack.

### 26.1 Open the tunnel (the bastion from Step 10)

```bash
ssh -i ~/.ssh/digital_ocean_key -D 1080 -N -C -o ServerAliveInterval=30 root@<us-bastion-ip>
```

`-D 1080` opens a SOCKS5 proxy on `127.0.0.1:1080`; `-N` means "no shell, just forward". Leave this terminal running, closing it closes the tunnel. Check it from a second terminal:

```bash
curl --socks5-hostname 127.0.0.1:1080 https://ifconfig.me ; echo      # the bastion's US IP
curl --socks5-hostname 127.0.0.1:1080 https://coderunner.multicluster.uk/info   # "region":"us"
```

`--socks5-hostname` (note `-hostname`) sends the hostname **through the tunnel**, so the DNS lookup also happens on the US side. That is the behaviour you want.

### 26.2 Point macOS (and Safari) at the proxy

**System Settings, Network, Wi-Fi (or your active network), Details..., Proxies**: turn on **SOCKS Proxy**, server `127.0.0.1`, port `1080`, OK, Apply. Or in a terminal:

```bash
networksetup -setsocksfirewallproxy "Wi-Fi" 127.0.0.1 1080
networksetup -setsocksfirewallproxystate "Wi-Fi" on

# when you are finished
networksetup -setsocksfirewallproxystate "Wi-Fi" off
```

Safari uses the system proxy, so its traffic now leaves through the New York droplet, and the DNS lookup for `coderunner.multicluster.uk` is made from the US as well, so Route 53 answers with the **US load balancer IP**.

Mac gotchas: turn off **iCloud Private Relay** while testing (it can bypass the proxy), and flush cached DNS if Safari still shows BLR: `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder`, then quit and reopen Safari. (Firefox with "Proxy DNS when using SOCKS v5" ticked is a good cross-check.)

### 26.3 The experiment

| Step | Proxy | Open `https://coderunner.multicluster.uk` | Badge on the page |
|---|---|---|---|
| 1 | **Off** | Safari from India | `served by: blr / <host>` |
| 2 | **On** | Safari through the tunnel | `served by: us / <host>` |
| 3 | On | Sign up as `us-user` | success (stored in a **US** shard) |
| 4 | **Off** | Sign in as `us-user` | **fails: "invalid credentials"**, that user lives in the US database, not the BLR one |
| 5 | **Off** | Sign in as `india-user` (Step 25) | works |

Step 4 is the lesson: geo-routing plus regional databases means each region has its own users. See "Limits" for the ways real systems handle that. Step 26.4 below uses the same tunnel to test **failover**.

### 26.4 The failover drill: kill the US stack

**Goal:** prove that when the US stack dies, a visitor "in the US" (you, through the SOCKS tunnel) is moved to Bangalore automatically, and moved back when the US recovers. **Needs:** Step 24 finished, both health checks **Healthy**, the tunnel from 26.1 open.

**Terminal A: watch DNS the way a US visitor sees it.** The bastion lives in New York, so its resolver is a US resolver:

```bash
ssh -i ~/.ssh/digital_ocean_key root@<us-bastion-ip> \
  'while true; do printf "%s  " "$(date +%T)"; dig +short coderunner.multicluster.uk | tr "\n" " "; echo; sleep 5; done'
```

**Terminal B: watch what a US visitor actually gets** (through the tunnel, so the lookup happens on the US side too):

```bash
while true; do printf '%s  ' "$(date +%T)"; curl -s -m 4 --socks5-hostname 127.0.0.1:1080 https://coderunner.multicluster.uk/info || printf 'no answer'; echo; sleep 3; done
```

Both should show the US load balancer IP and `"region":"us"`.

**Kill the US.** In DigitalOcean: **Networking, Firewalls, `fw-runner-us`, Inbound rules**. Note down the HTTP (80) and HTTPS (443) rules (source: `lb-us`), then **delete those two rules** and save. Keep the SSH rules. The load balancer can no longer reach any droplet, so from the outside the whole US stack is dead, but nothing is destroyed.

**Watch, and write down the times:**

| What you see | When (roughly) |
|---|---|
| Terminal B starts printing `no answer` | right away |
| Route 53 console, Health checks: `hc-us` turns **Unhealthy** | after about 30 to 40 s |
| Terminal A switches to the **BLR IP** | within about 60 s after that |
| Terminal B prints `"region":"blr"` | the same moment |

Now the user-experience table from Step 24.8, live:

```bash
# sign in as a user that exists in BLR but was created BEFORE the outage (india-user from Step 25):
curl -s --socks5-hostname 127.0.0.1:1080 https://coderunner.multicluster.uk/signin \
  -H 'Content-Type: application/json' -d '{"name":"india-user","password":"<its password>"}'
# "region":"blr" in the answer, with a token. Keep it:
TOKEN=<access_token>
curl -s --socks5-hostname 127.0.0.1:1080 https://coderunner.multicluster.uk/execute \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"code":"print(1+1)"}'   # works, "region":"blr"

# a US-only account cannot sign in here:
curl -s --socks5-hostname 127.0.0.1:1080 https://coderunner.multicluster.uk/signin \
  -H 'Content-Type: application/json' -d '{"name":"us-user","password":"<its password>"}'            # invalid credentials
```

**Bring the US back.** Re-create the two firewall rules (HTTP 80 and HTTPS 443, source `lb-us`). The load balancer turns healthy, `hc-us` becomes **Healthy** after a few good probes, and Terminal A returns to the US IP within about a minute. `us-user` can sign in again.

**Repeat in the other direction** (optional): delete the 80/443 rules of `fw-runner-blr` and, **with the proxy off**, watch `dig +short coderunner.multicluster.uk` from your Mac move from the BLR IP to the US IP.

**Done when:** you saw the answer flip to BLR while the US rules were missing, and flip back after you restored them.

---

# PART 7: Scale test, updates, teardown

## Step 27. Make the pool scale out

You need CPU load, and `/execute` with a busy loop is perfect. Sign in through the UI or curl to get a token (valid 30 minutes):

```bash
TOKEN=<access token from signin>

# run this from India: DNS sends you to the BLR pool
hey -z 4m -c 20 -m POST \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"print(sum(i*i for i in range(3*10**7)))"}' \
  https://coderunner.multicluster.uk/execute
```

Watch **Droplets, Autoscale, pool-blr**: once the CPU average passes the target and the cooldown elapses, a third (and fourth) droplet appears and turns Healthy on the load balancer. When the load stops, the pool scales back in after another cooldown. Expect some `408` or `5xx` responses while it is overloaded, that is what you are testing. A `503` from the balancer means the health check or the firewall rule from the balancer needs attention.

## Step 28. Deploying a new version

1. Push your change to GitHub.
2. Create a temporary droplet from `runner-golden-v1` (no user-data), add a fresh deploy key (Step 14.4), `git pull`, reinstall requirements if they changed, then repeat the clean-up from Step 15 and snapshot it as `runner-golden-v2`. Transfer it to the other region.
3. Edit each pool's template to use the new snapshot. Existing droplets are not changed, so roll them: scale the pool up, then delete old droplets one at a time while the balancer keeps serving. (Check the current pool docs for rolling or "replace" options, DO adds features here.)
4. Re-check `/readyz` and `/info` in each region.

**Schema changes:** apply the SQL to **all four shards** *before* deploying code that needs it, and keep changes backward compatible (add columns, do not rename or drop in the same release).

## Step 29. Tear everything down (stops the billing)

In this order:

1. Delete both **Autoscale Pools** (this deletes their droplets) and any smoke-test droplets.
2. Delete both **Load Balancers**.
3. Delete the four **Database clusters**.
4. Delete **us-bastion**, the **snapshots**, the **firewalls**, then the **VPCs**.
5. Delete the **Spaces bucket** (empty it first) and its two access keys.
6. AWS: delete the Route 53 records (the two geolocation records first, then the four failover records), the two **health checks** (they bill monthly even when idle), then the hosted zone; in IAM delete the `certbot-route53` user's access key, the user, and the `certbot-route53-app` policy.
7. Cloudflare: delete the four `NS` records for `coderunner`.
8. On your Mac: `networksetup -setsocksfirewallproxystate "Wi-Fi" off`.

---

# Appendix A. Limits of this design and what to do next

- **Users are region-locked.** Fixes: (a) a small *global user directory* (username to home region) consulted before routing, (b) on sign-in failure in one region, try the other region's API, (c) one global database with regional read replicas, (d) a distributed SQL database. Choose by whether you want data residency or global accounts.
- **Resharding is painful.** `hash % 2` changes the shard for most keys when you go to 3 shards. Use a lookup table, consistent hashing, or many "virtual shards" (say 64 logical shards on 2 physical servers) so you can move them later.
- **No rate limits.** Anyone with an account can burn CPU through `/execute`. Add per-user rate limits (Redis or nginx `limit_req`) and a concurrency cap.
- **Isolation is basic.** A separate Unix user, rlimits and no network is a decent start. For hostile users move execution to containers with seccomp/gVisor or to one-shot microVMs on separate machines.
- **Secrets in user-data.** Replace with a secrets manager.
- **Stale DB connections after failover.** `dataset` pins connections to threads. If a managed database fails over and you see "server closed the connection", restart the app (`pyker restart runner` as the `app` user) or put the DO connection pooler in front.
- **Pyker has no systemd integration.** Fine for disposable pool droplets; use systemd if you need guaranteed restarts after reboot.
- **Single bastion.** Fine for a lab. In production use two bastions or a VPN.
- **Failover is DNS-based, so it is not instant.** Expect about 40 seconds to 2 minutes (health check interval x threshold, plus the 60 s TTL, plus resolvers that cache longer). For request-level failover put a global load balancer or anycast proxy in front of both regions.
- **Failover moves traffic, not data.** While a region is down its users cannot sign in elsewhere, and accounts created in the surviving region during the outage do not exist in the recovered one (Step 24.8). Fixes are the same as for region-locked users above: a global user directory, replicating the `users` table between regions, or one global database.
- **The surviving region must be able to carry both.** Raise `pool-blr`'s maximum (and `pool-us`'s) or accept errors under load during a failover; on Kubernetes (Part K) the single node saturates and the API answers 429 "server busy".
- **Needless failovers.** A health check that is too sensitive (threshold 1, a very short timeout) can flip regions on a single lost probe. Keep the threshold at 3 unless you have measured. `/healthz` is shallow on purpose, so a database problem does **not** trigger failover; add a deeper check only if you want that, and expect it to flap.
- **Both regions down.** Route 53 then answers with something anyway (it treats an all-unhealthy group as healthy), so users see a timeout, not a DNS error.
- **Client IPs.** With TCP pass-through nginx sees the balancer's IP. The PROXY protocol fixes that later.

# Appendix B. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `certbot` fails with an authorization / DNS error | The `coderunner` NS delegation is not live yet, or the IAM policy has the wrong zone ID | `dig NS coderunner.multicluster.uk +short` must show `awsdns` names (Step 8); re-check the policy's `hostedzone/<ZONE_ID>` ARN (Step 7) |
| `certbot` says `Unable to locate credentials` | `/root/.aws/credentials` missing or wrong profile | Re-create it exactly as in Step 11 |
| LB shows droplets "Unhealthy" | Firewall blocks the balancer, nginx or the app is down, wrong health-check settings | Allow ports 80 and 443 from the balancer; on the droplet run `systemctl status nginx`, then as the `app` user `pyker list` and `pyker logs runner`; the health check must be HTTP `/healthz` on **port 80** |
| Browser warns "invalid certificate", droplet serves `CN=placeholder` | `certsync.py pull` failed at boot (cert not in the bucket, wrong key or bucket name) | On the droplet run `python3 /usr/local/bin/certsync.py pull` and read the error, then `systemctl reload nginx` |
| Renewed certificate never reaches droplets | Deploy hook did not push, or the image lacks the cron job | Run the push manually on the bastion; confirm `/etc/cron.d/certsync` exists |
| New pool droplets come up but the app is dead | user-data did not run (cloud-init state baked in) or a typo in the script | Re-snapshot after `cloud-init clean --logs`; read `/var/log/cloud-init-output.log` |
| `pyker: command not found` in user-data | Pyker lives somewhere other than `/home/app/.local/bin` | Use the path printed in Step 14.5 in the user-data and the cron line |
| `readyz` returns 503 | Droplet not a trusted source, public URL or wrong port used, missing `sslmode=require` | Add the tag as a trusted source; use the **VPC** host from inside the VPC |
| `relation "users" does not exist` at startup | `schema.sql` not applied to that shard | Step 13 / Step 20 |
| `too many connections` | threads x shards x droplets exceeds the plan | Lower threads, use a DO connection pool, or a bigger plan |
| Sign-in works on one droplet, 401 on another | `JWT_SECRET_KEY` differs between droplets | Use the same secret in every user-data script |
| `/execute` returns a `sudo` error | sudoers rule missing or wrong | Redo Step 14.6; test `sudo -n -u sandbox /usr/bin/prlimit --help` as `app` |
| Sandboxed code can still reach the network | iptables rule not applied | `iptables -S OUTPUT` should list `--uid-owner sandbox -j REJECT`; check that user-data ran the line (`/var/log/cloud-init-output.log`) |
| Safari still lands in BLR with the proxy on | Cached DNS, Private Relay, wrong network service | Flush DNS, turn off Private Relay, confirm with `curl --socks5-hostname` first |
| `dig` shows the same IP everywhere | One geolocation record missing, the Location is wrong, or a health check is Unhealthy so the failover pair is answering with the other region | Check both apex records (Asia vs Default), the health checks in Route 53, and the TTL |
| Cannot SSH to the bastion | Firewall allows an old IP | Update `fw-bastion` with your current IP |
| A health check says **Unhealthy** although the site works | Wrong IP, wrong port, missing host name, SNI off, or the path is not `/healthz` | Open the health check, **Edit**; the IP must be that region's load balancer, port 443, host name `coderunner.multicluster.uk`, path `/healthz`; try `curl -s --resolve coderunner.multicluster.uk:443:<lb-ip> https://coderunner.multicluster.uk/healthz` from your Mac |
| The US died but visitors still get the US IP | Failover pair or alias missing, **Evaluate target health** off, no health check attached to the pair records, or a cached answer | Check the six records of Step 24.2 (each pair record needs its health check); wait one TTL (60 s); `dig +short us-pair.coderunner.multicluster.uk` must show the BLR IP while `hc-us` is Unhealthy |
| Route 53 refuses the geolocation alias record | The pair records do not exist yet, or they are in another hosted zone | Create `blr-pair` and `us-pair` first; both geolocation records and both pairs must be in the same hosted zone |
| Users flip between regions for no reason | Health check too sensitive, or one region really is flaky | Failure threshold 3; look at the health check's **Health checkers** tab for which locations fail |
| After failover `/me` sends a signed-in user to the sign-in page | By design: the token's `home` claim names the dead region (Step 24.8) | Sign in again, or sign up, in the surviving region; `/execute` with the old token still works |

# Appendix C. Master checklist

- [ ] Local: two Docker shards, UI works, rows land in different shards (Step 3)
- [ ] Code on GitHub, `.env` not committed (Step 4)
- [ ] AWS: hosted zone, policy with your zone ID, user `certbot-route53`, access key saved (Steps 6, 7)
- [ ] Cloudflare: four `NS` records for `coderunner`; `dig NS` confirms (Step 8)
- [ ] DO Spaces bucket (NYC3) with writer and reader keys (Step 9)
- [ ] Bastion up; certbot issued the certificate; it is in the bucket (Steps 10, 11)
- [ ] BLR: VPC, two clusters with `runner` DB and schema, golden droplet tested, snapshot `runner-golden-v1` in BLR1 and NYC3 (Steps 12 to 15)
- [ ] BLR: load balancer (HTTP 80 + TCP 443), smoke test passed, pool of 2 healthy droplets (Steps 16 to 18)
- [ ] US: same stack, `REGION=us`, US databases (Steps 19 to 23)
- [ ] Route 53: two health checks `hc-blr` and `hc-us` both **Healthy**; four failover records (`blr-pair`, `us-pair`) and two geolocation alias records (Asia and Default), TTL 60 (Step 24)
- [ ] Failover drill: with the US firewall rules removed, a US visitor (SOCKS proxy) gets `"region":"blr"` within about 2 minutes, and returns to the US after you restore them (Step 26.4)
- [ ] Safari without proxy shows `blr`, with SOCKS proxy shows `us` (Step 26)
- [ ] Load test triggered a scale-out (Step 27)
- [ ] Everything torn down afterwards (Step 29)

---

---

# PART K: Deploy on Kubernetes (two single-node clusters, one Job per code run)

Parts 1 to 7 ran the API on droplets behind autoscale pools. This part runs **the same application on Kubernetes**, in two independent single-node clusters (**BLR1** and **NYC3**), and changes one important thing: **every `/execute` request runs in its own short-lived Kubernetes Job** instead of a subprocess on the API machine.

**How this part is organised.** K0 and K1 are the map: what you are building, **which file to write first, and which command to run first**. K3 to K22 then walk through ten phases in strict order. Every step has the same shape:

| Line | Meaning |
|---|---|
| **Phase / where** | Which of the ten phases it belongs to, and where you do it (your Mac, the DigitalOcean dashboard, the Route 53 console, a cluster) |
| **Needs** | What must already be done |
| **Create** | The files you write in this step |
| **Run** | The commands, in order |
| **Done when** | The check that tells you to move on |

---

## K0. What you are building

```mermaid
flowchart TB
    DNS{{"GeoDNS + failover coderunner.multicluster.uk<br/>Route 53 + health checks"}}
    DNS -- "Asia" --> LBB
    DNS -- "default" --> LBU
    DNS -. "US cluster down: default users go to BLR" .-> LBB
    DNS -. "BLR cluster down: Asia users go to US" .-> LBU

    subgraph BLR["DOKS cluster k8s-blr (1 node, BLR1, vpc-blr)"]
        direction TB
        LBB["DO load balancer<br/>created by the Traefik Service"] --> TB["Traefik ingress<br/>TLS certificate from cert-manager"]
        TB --> SB["Service runner-api"]
        SB --> AB["runner-api pods x2<br/>namespace runner"]
        AB -- "create Job, read logs" --> JB["Job pod per submission<br/>namespace runner-jobs<br/>no network, 256 MiB, 5 s"]
    end
    AB --> B1[("BLR shard 1")]
    AB --> B2[("BLR shard 2")]

    subgraph US["DOKS cluster k8s-us (1 node, NYC3, vpc-us)"]
        direction TB
        LBU["DO load balancer<br/>created by the Traefik Service"] --> TU["Traefik ingress<br/>TLS certificate from cert-manager"]
        TU --> SU["Service runner-api"]
        SU --> AU["runner-api pods x2<br/>namespace runner"]
        AU -- "create Job, read logs" --> JU["Job pod per submission<br/>namespace runner-jobs<br/>no network, 256 MiB, 5 s"]
    end
    AU --> U1[("US shard 1")]
    AU --> U2[("US shard 2")]
```

What happens on one `/execute` call:

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant A as API pod
    participant K as Kubernetes API
    participant J as Job pod
    U->>A: POST /execute (JWT and code)
    A->>K: create Job (code travels in an env var)
    K->>J: schedule a pod and start the container
    J->>J: run the code in a child process (5 s limit), print one JSON line
    A->>K: poll the Job status
    K-->>A: Job succeeded
    A->>K: read the pod logs
    K-->>A: stdout, stderr, returncode
    A->>K: delete the Job
    A-->>U: 200 with stdout, stderr, returncode
```

### Your names for this part

| Thing | Value |
|---|---|
| Domain (in Cloudflare) | `multicluster.uk` |
| Hostname for this project | `coderunner.multicluster.uk` |
| Route 53 hosted zone | `coderunner.multicluster.uk` (only this subdomain is delegated; the rest of `multicluster.uk` stays in Cloudflare) |
| Clusters | `k8s-blr` (BLR1, `vpc-blr`) and `k8s-us` (NYC3, `vpc-us`) |
| Namespaces | `runner` (the API) and `runner-jobs` (code runs) |
| Images | `<dockerhub-user>/code-runner-api:v1` and `<dockerhub-user>/code-runner-job:v1` |

### What is reused and what is replaced

| From the droplet design | In Kubernetes | Notes |
|---|---|---|
| GitHub repo, `app.py`, frontend | **Same**, plus a small edit (K6) | |
| Postgres shards, VPCs, `schema.sql` | **Same** (Steps 12, 13, 19, 20) | The clusters join the same VPCs |
| Route 53 zone, Cloudflare delegation, IAM user | **Same** (Steps 6 to 8) | cert-manager reuses the IAM key |
| `JWT_SECRET_KEY` | **Same** | One value for both clusters |
| Golden snapshot | A **container image** on Docker Hub | |
| Autoscale pool + user-data | **Deployment** (replicas) + ConfigMap + Secret | |
| DO load balancer pointed at a tag | DO load balancer **created automatically** by the Traefik Service | |
| nginx + certbot + Spaces certificate sync | **Traefik + cert-manager** (Let's Encrypt, DNS-01 on Route 53) | No Spaces bucket needed |
| Pyker / systemd | The **kubelet** restarts crashed containers | |
| `sandbox` user, sudo, iptables | **Job pod** security settings + NetworkPolicy + quota | Much stronger isolation than a Unix user |
| Bastion droplet | **Still used** for the SOCKS-proxy test (Step 26) | |

You can do Part K **instead of** the droplet-specific steps (the certificate in Step 11, Steps 14 to 18 and Steps 21 to 23) or **after** them to compare.

### Honest limits of this design

| Topic | Reality |
|---|---|
| **One node per cluster** | A single node is a single point of failure. If it dies or is upgraded, that region is down for a few minutes. Fine for learning, not for production. |
| **Jobs share the node with the API** | A burst of code runs competes with the API for the same 2 vCPUs. The ResourceQuota caps this and returns `429` when full. |
| **Ingress controller** | The community `ingress-nginx` was **retired in March 2026** (no more fixes), so this guide uses **Traefik**, which is maintained and also supports the newer Gateway API. |
| **Isolation** | A Job pod with no network, no service-account token, a read-only filesystem and memory/CPU/time limits is a solid learning setup. Containers still share the node's kernel. For hostile users add gVisor or Kata or a separate node pool (K24). |
| **Cost** | Per region: one node, one DO load balancer (created by Traefik), plus the two Postgres clusters. Control planes are free unless you enable HA (do not). Check current DigitalOcean pricing first, and tear down (K22) when done. |
| **Verification status** | The Job launcher and runner script were run against a stand-in Kubernetes client (success, non-zero exit, timeout, quota, out-of-memory, deadline, hang and malformed-output paths, 11 checks; you can run the same test in K5), the manifests were rendered with `kustomize`, and the container hardening flags are reproduced in a local `docker run` test (K8). They have **not** been run against a live DigitalOcean cluster, so expect the odd small fix; K23 lists the likely ones. |

---

## K1. The build order: what to write first, what to run first

### K1.1 The ten phases

```mermaid
flowchart TB
    P1["Phase 1: Prepare<br/>K3"] --> P2["Phase 2: Write and test the code<br/>K4, K5, K6"]
    P2 --> P3["Phase 3: Containerize<br/>K7, K8"]
    P3 --> P4["Phase 4: Publish images<br/>K9, K10"]
    P4 --> P5["Phase 5: Write the manifests<br/>K11, K12"]
    P1 --> P6["Phase 6: Create clusters and database access<br/>K13, K14"]
    P6 --> P7["Phase 7: Install add-ons<br/>K15, K16, K17"]
    P5 --> P8["Phase 8: Deploy<br/>K18"]
    P7 --> P8
    P8 --> P9["Phase 9: Test and go live<br/>K19, K20"]
    P9 --> P10["Phase 10: Operate and tear down<br/>K21, K22"]
```

| Phase | Steps | Where | Needs | You end up with |
|---|---|---|---|---|
| 1. Prepare | K3 | Mac | accounts | tools installed |
| 2. Write and test the code | K4 to K6 | Mac | Phase 1 | code that runs a submission as a Job (tested without a cluster) |
| 3. Containerize | K7, K8 | Mac | Phase 2 | two local images that pass hardened `docker run` tests |
| 4. Publish images | K9, K10 | Docker Hub, Mac | Phase 3 | two **public** `v1` images for `linux/amd64` |
| 5. Write the manifests | K11, K12 | Mac | image names (Phase 4) | a `k8s/` folder that renders for both regions, pushed to GitHub |
| 6. Create clusters and database access | K13, K14 | DO dashboard, Mac | Phase 1 | two Ready clusters, kubeconfigs, databases that trust them |
| 7. Install add-ons | K15 to K17 | Mac (per cluster) | Phase 6 | Traefik with a load balancer IP, cert-manager, working issuers |
| 8. Deploy | K18 | Mac (per cluster) | Phases 5 and 7 | API pods running in both clusters |
| 9. Test and go live | K19, K20 | Mac, Route 53 | Phase 8 | verified sandbox, real traffic through GeoDNS |
| 10. Operate and tear down | K21, K22 | Mac, dashboard | Phase 9 | rollouts, rollbacks, clean shutdown |

**Time saver:** the clusters take several minutes to create and Phase 6 only needs Phase 1. Start K13 right after K3 and let DigitalOcean build the clusters while you write code.

**Why the order matters (the dependencies that bite):**

- `job/job_runner.py` is written **before** `k8s_exec.py` because `k8s_exec.py` depends on the single JSON line the runner prints.
- Images must be **pushed** (Phase 4) before manifests can name them (Phase 5), and before pods can start (Phase 8).
- The databases must **trust the clusters** (K14) **before** you deploy (K18): the API connects to both shards when it starts, so without trust the pods crash-loop.
- cert-manager (K16) must exist **before** the issuers (K17), and the Route 53 delegation (Step 8) must already work, or the certificate never becomes Ready.
- Namespaces come **before** the Secret, and the Secret **before** the Deployment, or the pods cannot start.
- DNS (K20) is **last**: the certificate does not depend on it, so you can test everything with `--resolve` first.

### K1.2 Files, in the order you create them

```
runner/
  requirements.txt           (1) add one line
  job/
    job_runner.py            (2) the code that runs INSIDE a Job pod
    Dockerfile               (6)
  k8s_exec.py                (3) the API-side Job launcher
  tests/
    test_k8s_exec_offline.py (4) test that needs no cluster
  app.py                     (5) two small edits
  Dockerfile                 (7)
  .dockerignore              (8)
  k8s/
    base/                    (9 to 15) seven manifests and a kustomization
    overlays/blr/ us/        (16)
    cluster/
      traefik-values.yaml    (17)
      clusterissuers.yaml    (18)
  blr.secrets.env            (19) NEVER committed
  us.secrets.env             (20) NEVER committed
```

| # | File | Created in | Must exist before | First command that uses it |
|---|---|---|---|---|
| 1 | `requirements.txt` (add `kubernetes>=30`) | K4 | the API image build | `docker build` (K8) |
| 2 | `job/job_runner.py` | K4 | `k8s_exec.py`, the job image | `python3 -I job_runner.py` (K4) |
| 3 | `k8s_exec.py` | K5 | `app.py` edits, the API image | `python3 -m py_compile k8s_exec.py` (K5) |
| 4 | `tests/test_k8s_exec_offline.py` | K5 | nothing | `python3 tests/test_k8s_exec_offline.py` (K5) |
| 5 | `app.py` (two edits) | K6 | the API image | `python3 -m py_compile app.py` (K6) |
| 6 | `job/Dockerfile` | K7 | the job image build | `docker build job/` (K8) |
| 7 | `Dockerfile` | K7 | the API image build | `docker build .` (K8) |
| 8 | `.dockerignore` | K7 | both builds | `docker build` (K8) |
| 9 to 15 | `k8s/base/00..60-*.yaml`, `kustomization.yaml` | K11 | the overlays | `kubectl kustomize` (K12) |
| 16 | `k8s/overlays/blr` and `us` | K12 | deployment | `kubectl apply -k` (K18) |
| 17 | `k8s/cluster/traefik-values.yaml` | K15 | Traefik install | `helm upgrade --install traefik` (K15) |
| 18 | `k8s/cluster/clusterissuers.yaml` | K17 | the first certificate | `kubectl apply -f` (K17) |
| 19, 20 | `blr.secrets.env`, `us.secrets.env` | K18 | the Deployment | `kubectl create secret` (K18) |

### K1.3 Commands, in the order you run them

| # | Where | Command (short form) | Step | You should see |
|---|---|---|---|---|
| 1 | Mac | `brew install kubectl helm` | K3 | versions print |
| 2 | Mac | `python3 -I job_runner.py` (with `CODE_B64` set) | K4 | one JSON line with `"stdout": "42\n"` |
| 3 | Mac | `python3 tests/test_k8s_exec_offline.py` | K5 | `11/11 checks passed` |
| 4 | Mac | `python3 -m py_compile app.py k8s_exec.py` | K6 | no output (no errors) |
| 5 | Mac | `docker build ...` then hardened `docker run ...` | K8 | JSON lines; limits enforced |
| 6 | Mac | `docker login`, `docker buildx build --platform linux/amd64 ... --push` | K10 | images on Docker Hub |
| 7 | Mac | `docker logout; docker pull <image>` | K10 | pulls with no login |
| 8 | Mac | `sed -i '' ... DOCKERHUB_USER`, `kubectl kustomize k8s/overlays/blr` | K12 | `REGION: blr`, your image names |
| 9 | Mac | `git add`, `git commit`, `git push` | K12 | files on GitHub (no secrets) |
| 10 | Dashboard | Create clusters `k8s-blr`, `k8s-us`; download kubeconfigs | K13 | both clusters running |
| 11 | Mac | `kblr get nodes`, `kus get nodes` | K13 | 1 node Ready each |
| 12 | Dashboard | Trusted sources on all four databases | K14 | clusters listed as trusted |
| 13 | Mac | `hblr/hus upgrade --install traefik ...` | K15 | Traefik pod Running; `EXTERNAL-IP` appears |
| 14 | Mac | `hblr/hus upgrade --install cert-manager ...` | K16 | 3 pods Running |
| 15 | Mac | `kblr/kus create secret ... route53-credentials`, `apply -f clusterissuers.yaml` | K17 | issuers `READY True` |
| 16 | Mac | `kblr/kus apply -f k8s/base/00-namespaces.yaml` | K18 | two namespaces created |
| 17 | Mac | `kblr/kus create secret ... runner-secrets` | K18 | secret created |
| 18 | Mac | `kblr/kus apply -k k8s/overlays/blr` (and `us`) | K18 | resources created |
| 19 | Mac | `kblr/kus rollout status ...`, `get certificate` | K18 | pods Ready, certificate `READY True` |
| 20 | Mac | `curl --resolve ...` tests, sandbox tests | K19 | correct region, limits enforced |
| 21 | Route 53 | Point the two health checks and the four failover records at the Traefik IPs (the two geolocation alias records stay) | K20 | `dig` returns the right IP; both health checks Healthy |
| 22 | Mac | `ssh -D 1080 ...` and the Safari test | K20 | `blr` without proxy, `us` with it |

The same commands appear again, in copy-paste order with comments, in the runbook (K26).

---

## K2. The Kubernetes ideas you need (in one table)

| Object | One-line meaning | Used here for |
|---|---|---|
| **Cluster / node** | The machines that run containers | One node per region |
| **Pod** | One or more containers that run together | An API replica; a code run |
| **Deployment** | "Keep N identical pods running; roll out updates gradually" | `runner-api` with 2 replicas |
| **Service** | A stable internal address and load balancing for a set of pods | `runner-api` (ClusterIP) |
| **Ingress + controller** | Rules for HTTP traffic entering the cluster, and the program that applies them | Traefik routes the hostname to the Service |
| **Service type LoadBalancer** | Asks the cloud to create a real load balancer | Exposes Traefik to the internet |
| **ConfigMap / Secret** | Settings / sensitive settings injected as environment variables | `runner-config`, `runner-secrets` |
| **Namespace** | A named partition of the cluster | `runner` (API) and `runner-jobs` (code runs) |
| **Job** | A pod that runs **once to completion** | One per `/execute` request |
| **ServiceAccount + Role + RoleBinding (RBAC)** | Who may call the Kubernetes API, and what they may do | The API may manage Jobs **only** in `runner-jobs` |
| **ResourceQuota** | A cap on what a namespace may consume | At most 8 job pods / 3 CPU / 2 GiB limits |
| **NetworkPolicy** | Firewall rules between pods | Job pods get no network at all |
| **Pod Security (restricted)** | The cluster refuses unsafe pods | Enforced on `runner-jobs` |
| **Kustomize** | Layer small per-environment patches over shared YAML | One base, two overlays (`blr`, `us`) |
| **Helm** | A package manager for Kubernetes software | Installs Traefik and cert-manager |

---

# PHASE 1: Prepare

## K3. Tools and accounts

**Phase 1 of 10 · where: your Mac · needs: nothing**

**Run:**

```bash
brew install kubectl helm            # kubectl includes kustomize (kubectl apply -k)
docker --version                     # Docker Desktop, with buildx included
kubectl version --client
helm version
```

**Accounts and earlier steps:**

- **Docker Hub** account (free).
- **Steps 5 to 8** of this guide: the shared JWT secret, the Route 53 hosted zone for `coderunner.multicluster.uk`, the IAM policy/user/access key, and the Cloudflare `NS` records for `coderunner`. If you have not done them, do them now.
- **Steps 12, 13, 19, 20:** the VPCs, the four Postgres clusters, the `runner` databases and `schema.sql` loaded on all four.
- **Step 9.1 and Step 10:** your SSH key (`digital_ocean_key`) and the bastion droplet (for the proxy test in K20). You do **not** need the Spaces bucket (Steps 9.2, 9.3) or the bastion certificate (Step 11).

**Done when:** both version commands print, and `dig NS coderunner.multicluster.uk +short` lists four `awsdns` names.

> **Do this next, in the background:** go straight to **K13** and create both clusters now. They take several minutes, and nothing in Phases 2 to 5 depends on them.

---

# PHASE 2: Write and test the code (on your Mac)

## K4. Files 1 and 2: the dependency and the job runner

**Phase 2 of 10 · where: your Mac, in the project folder `runner/` · needs: Phase 1 · create: `requirements.txt` (edit), `job/job_runner.py` · run: the runner locally**

**Why this file first:** the runner is the smallest piece, depends on nothing, and defines the contract (one JSON line) that everything else relies on.

### K4.1 Create: add one line to `requirements.txt`

```
kubernetes>=30
```

### K4.2 Create: `job/job_runner.py`

```bash
mkdir -p job tests k8s
```

This runs **inside** the Job pod. It writes the code to a temp file, runs it in a child process with a timeout, and prints a single JSON line. Because the user's program runs in a child whose output is captured, it cannot forge or interrupt that line.

```python
"""Runs ONE submission inside a Kubernetes Job pod and prints ONE JSON line.

Input : env CODE_B64 (base64 of the Python source), optional RUN_TIMEOUT (seconds)
Output: {"stdout": ..., "stderr": ..., "returncode": ..., "timed_out": ...}
The user's program runs in a child process whose output is captured, so it can
never forge or interrupt the JSON line printed here.
"""
import base64
import json
import os
import subprocess
import sys
import tempfile

LIMIT = 10_000


def as_text(value):
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return value


def main():
    code = base64.b64decode(os.environ["CODE_B64"]).decode("utf-8")
    timeout = int(os.environ.get("RUN_TIMEOUT", "5"))

    with tempfile.TemporaryDirectory(dir="/tmp") as work:
        script = os.path.join(work, "script.py")
        with open(script, "w") as f:
            f.write(code)
        try:
            r = subprocess.run(
                [sys.executable, "-I", script],
                cwd=work,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout,
                env={"PATH": "/usr/local/bin:/usr/bin:/bin"},
            )
            result = {
                "stdout": r.stdout[:LIMIT],
                "stderr": r.stderr[:LIMIT],
                "returncode": r.returncode,
                "timed_out": False,
            }
        except subprocess.TimeoutExpired as e:
            result = {
                "stdout": as_text(e.stdout)[:LIMIT],
                "stderr": as_text(e.stderr)[:LIMIT],
                "returncode": -1,
                "timed_out": True,
            }
    print(json.dumps(result))


if __name__ == "__main__":
    main()
```

### K4.3 Run it (no Docker, no cluster)

```bash
cd job
export RUN_TIMEOUT=3
run() { CODE_B64=$(printf '%s' "$1" | base64 | tr -d '\n') python3 -I job_runner.py; }

run 'print(6*7)'                          # {"stdout": "42\n", ... "returncode": 0, "timed_out": false}
run 'import sys; sys.exit(3)'             # "returncode": 3
run 'while True: pass'                    # "timed_out": true  (after 3 seconds)
run 'raise ValueError("boom")'            # traceback in "stderr", returncode 1
cd ..
```

**Done when:** each line prints exactly one JSON object with the expected values.

---

## K5. Files 3 and 4: the Job launcher and its offline test

**Phase 2 of 10 · where: your Mac · needs: K4 · create: `k8s_exec.py`, `tests/test_k8s_exec_offline.py` · run: a compile check and the offline test**

### K5.1 Create: `k8s_exec.py` (next to `app.py`)

This module creates the Job, waits for it, reads the result and **always** deletes the Job. It authenticates with the pod's own ServiceAccount (`load_incluster_config`), so there are no credentials to manage.

```python
"""Run user code as a Kubernetes Job (used when EXECUTOR=k8s)."""
import base64
import json
import os
import threading
import time
import uuid

from kubernetes import client, config
from kubernetes.client.rest import ApiException

NAMESPACE = os.environ.get("JOB_NAMESPACE", "runner-jobs")
JOB_IMAGE = os.environ.get("JOB_IMAGE", "")          # e.g. youruser/code-runner-job:v1
RUN_TIMEOUT = int(os.environ.get("RUN_TIMEOUT", "5"))   # seconds the program may run
WAIT_SECONDS = float(os.environ.get("JOB_WAIT_SECONDS", "25"))  # includes image pull + start
POLL = 0.5

if not JOB_IMAGE:
    raise RuntimeError("JOB_IMAGE is not set (e.g. youruser/code-runner-job:v1)")


class ClusterBusy(Exception):
    """Quota reached: too many jobs already running."""


class JobTimeout(Exception):
    """The job did not finish in time."""


class JobFailed(Exception):
    """The job pod failed for a reason other than the user's own exit code."""


_lock = threading.Lock()
_apis = None


def _get_apis():
    """Lazily create the API clients (in-cluster first, kubeconfig for local tests)."""
    global _apis
    with _lock:
        if _apis is None:
            try:
                config.load_incluster_config()
            except config.ConfigException:
                config.load_kube_config()
            _apis = (client.BatchV1Api(), client.CoreV1Api())
        return _apis


def build_job(name: str, code: str) -> dict:
    code_b64 = base64.b64encode(code.encode("utf-8")).decode("ascii")
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"name": name, "labels": {"app": "code-job"}},
        "spec": {
            "backoffLimit": 0,                    # never retry user code
            "activeDeadlineSeconds": RUN_TIMEOUT + 15,   # hard kill by the control plane
            "ttlSecondsAfterFinished": 60,        # safety net if we fail to delete it
            "template": {
                "metadata": {"labels": {"app": "code-job"}},
                "spec": {
                    "restartPolicy": "Never",
                    "automountServiceAccountToken": False,   # no API access from user code
                    "enableServiceLinks": False,
                    "securityContext": {
                        "runAsNonRoot": True,
                        "runAsUser": 10001,
                        "runAsGroup": 10001,
                        "seccompProfile": {"type": "RuntimeDefault"},
                    },
                    "containers": [{
                        "name": "run",
                        "image": JOB_IMAGE,
                        "imagePullPolicy": "IfNotPresent",
                        "env": [
                            {"name": "CODE_B64", "value": code_b64},
                            {"name": "RUN_TIMEOUT", "value": str(RUN_TIMEOUT)},
                        ],
                        "resources": {
                            "requests": {"cpu": "100m", "memory": "64Mi"},
                            "limits": {"cpu": "500m", "memory": "256Mi"},
                        },
                        "securityContext": {
                            "allowPrivilegeEscalation": False,
                            "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]},
                        },
                        "volumeMounts": [{"name": "tmp", "mountPath": "/tmp"}],
                    }],
                    "volumes": [{"name": "tmp", "emptyDir": {"sizeLimit": "16Mi"}}],
                },
            },
        },
    }


def _job_state(batch, name):
    """Return 'running', 'succeeded' or 'failed:<reason>'."""
    status = batch.read_namespaced_job_status(name, NAMESPACE).status
    if status.succeeded:
        return "succeeded"
    for cond in status.conditions or []:
        if cond.type == "Failed" and cond.status == "True":
            return f"failed:{cond.reason or 'Unknown'}"
    return "running"


def _pod_failure_reason(core, name):
    pods = core.list_namespaced_pod(NAMESPACE, label_selector=f"job-name={name}").items
    for pod in pods:
        for cs in (pod.status.container_statuses or []):
            term = cs.state.terminated if cs.state else None
            if term and term.reason:
                return term.reason              # e.g. OOMKilled
            waiting = cs.state.waiting if cs.state else None
            if waiting and waiting.reason in ("ErrImagePull", "ImagePullBackOff"):
                return waiting.reason
    return None


def _read_result(core, name):
    pods = core.list_namespaced_pod(NAMESPACE, label_selector=f"job-name={name}").items
    if not pods:
        raise JobFailed("pod disappeared")
    logs = core.read_namespaced_pod_log(pods[0].metadata.name, NAMESPACE)
    lines = [ln for ln in logs.strip().splitlines() if ln.strip()]
    if not lines:
        raise JobFailed("job produced no output")
    try:
        return json.loads(lines[-1])
    except ValueError:
        raise JobFailed("job output was not valid JSON")


def run_in_job(code: str) -> dict:
    """Create a Job, wait for it, return {stdout, stderr, returncode}."""
    batch, core = _get_apis()
    name = f"run-{uuid.uuid4().hex[:12]}"
    try:
        batch.create_namespaced_job(NAMESPACE, build_job(name, code))
    except ApiException as e:
        if e.status in (403, 429):               # ResourceQuota exceeded
            raise ClusterBusy("too many code jobs running, try again") from e
        raise JobFailed(f"could not create job ({e.status})") from e

    try:
        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            state = _job_state(batch, name)
            if state == "succeeded":
                result = _read_result(core, name)
                if result.get("timed_out"):
                    raise JobTimeout(f"code ran longer than {RUN_TIMEOUT}s")
                return {
                    "stdout": result.get("stdout", ""),
                    "stderr": result.get("stderr", ""),
                    "returncode": result.get("returncode", 0),
                }
            if state.startswith("failed"):
                reason = _pod_failure_reason(core, name) or state.split(":", 1)[1]
                if reason == "DeadlineExceeded":
                    raise JobTimeout("job exceeded its deadline")
                raise JobFailed(reason)
            if time.monotonic() > deadline:
                raise JobTimeout("job did not finish in time")
            time.sleep(POLL)
    finally:
        try:                                     # clean up, ignore errors
            batch.delete_namespaced_job(
                name, NAMESPACE, propagation_policy="Background"
            )
        except Exception:                        # noqa: BLE001
            pass
```

How it protects you:

- The code travels as a **base64 environment variable**, so no file or volume is needed, and the Job pod has **no ServiceAccount token** (`automountServiceAccountToken: False`), so user code cannot talk to the Kubernetes API.
- `backoffLimit: 0` (never retry user code), `activeDeadlineSeconds` (the control plane kills a job that runs too long), `ttlSecondsAfterFinished` (cleanup even if the API pod crashes mid-request), and a `finally` that deletes the Job.
- The pod is `runAsNonRoot`, has a **read-only root filesystem** (only a 16 MiB `/tmp`), **drops all capabilities**, uses the runtime-default seccomp profile, and is limited to 256 MiB of memory and half a CPU.
- A `403` or `429` from Kubernetes while creating the Job means the **ResourceQuota is full**: that becomes `ClusterBusy` and then an HTTP `429`.

### K5.2 Create: `tests/test_k8s_exec_offline.py`

A self-contained test with an in-memory stand-in for the Kubernetes API. It really runs `job/job_runner.py` to produce the "pod logs", so the whole path is exercised without a cluster and without installing the `kubernetes` package.

```python
"""Offline test for k8s_exec.py: no cluster and no `kubernetes` package needed.

Run from the repository root:   python3 tests/test_k8s_exec_offline.py
A tiny in-memory fake stands in for the Kubernetes API and really runs
job/job_runner.py to produce the pod "logs", so the whole path is exercised.
"""
import os
import subprocess
import sys
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNNER = os.path.join(ROOT, "job", "job_runner.py")
sys.path.insert(0, ROOT)
os.environ.update(JOB_IMAGE="user/code-runner-job:v1", JOB_WAIT_SECONDS="3", RUN_TIMEOUT="2")

# ------------------------------------------------------------ the fake cluster
STATE = {"mode": "ok", "jobs": {}, "deleted": []}


class ApiException(Exception):
    def __init__(self, status=0, reason=""):
        super().__init__(reason)
        self.status = status


def ns(**kw):
    return types.SimpleNamespace(**kw)


class FakeBatch:
    def create_namespaced_job(self, namespace, body):
        if STATE["mode"] == "quota":
            raise ApiException(403, "exceeded quota")
        env = {e["name"]: e["value"] for e in body["spec"]["template"]["spec"]["containers"][0]["env"]}
        STATE["jobs"][body["metadata"]["name"]] = {"env": env, "polls": 0}

    def read_namespaced_job_status(self, name, namespace):
        job = STATE["jobs"][name]
        job["polls"] += 1
        mode = STATE["mode"]
        if mode == "hang":
            return ns(status=ns(succeeded=None, conditions=[]))
        if mode == "deadline":
            return ns(status=ns(succeeded=None, conditions=[ns(type="Failed", status="True", reason="DeadlineExceeded")]))
        if mode == "oom":
            return ns(status=ns(succeeded=None, conditions=[ns(type="Failed", status="True", reason="BackoffLimitExceeded")]))
        if job["polls"] < 2:
            return ns(status=ns(succeeded=None, conditions=[]))
        return ns(status=ns(succeeded=1, conditions=[]))

    def delete_namespaced_job(self, name, namespace, propagation_policy=None):
        STATE["deleted"].append(name)


class FakeCore:
    def list_namespaced_pod(self, namespace, label_selector=""):
        name = label_selector.split("=", 1)[1]
        term = ns(reason="OOMKilled") if STATE["mode"] == "oom" else None
        status = ns(state=ns(terminated=term, waiting=None))
        return ns(items=[ns(metadata=ns(name=name + "-pod"), status=ns(container_statuses=[status]))])

    def read_namespaced_pod_log(self, pod, namespace):
        if STATE["mode"] == "badjson":
            return "this is not json\n"
        env = dict(os.environ)
        env.update(STATE["jobs"][pod[: -len("-pod")]]["env"])
        return subprocess.run([sys.executable, "-I", RUNNER], env=env, capture_output=True, text=True).stdout


def install_fake_kubernetes():
    pkg = types.ModuleType("kubernetes")
    client = types.ModuleType("kubernetes.client")
    rest = types.ModuleType("kubernetes.client.rest")
    config = types.ModuleType("kubernetes.config")
    rest.ApiException = ApiException
    client.rest = rest
    client.BatchV1Api = FakeBatch
    client.CoreV1Api = FakeCore
    config.ConfigException = type("ConfigException", (Exception,), {})
    config.load_incluster_config = lambda: None
    config.load_kube_config = lambda: None
    pkg.client, pkg.config = client, config
    sys.modules.update({"kubernetes": pkg, "kubernetes.client": client,
                        "kubernetes.client.rest": rest, "kubernetes.config": config})


install_fake_kubernetes()
import k8s_exec as x  # noqa: E402

x.POLL = 0.05


def attempt(mode, code="print(6*7)"):
    STATE.update(mode=mode, jobs={}, deleted=[])
    try:
        return "ok", x.run_in_job(code), len(STATE["deleted"])
    except Exception as e:  # noqa: BLE001
        return type(e).__name__, str(e), len(STATE["deleted"])


# ------------------------------------------------------------------ the checks
checks = []


def check(name, condition):
    checks.append(condition)
    print(("PASS  " if condition else "FAIL  ") + name)


kind, out, deleted = attempt("ok")
check("success returns stdout 42 and deletes the Job", kind == "ok" and out["stdout"] == "42\n" and deleted == 1)

kind, out, deleted = attempt("ok", "import sys; sys.exit(4)")
check("the program's own exit code is passed through", kind == "ok" and out["returncode"] == 4)

kind, out, deleted = attempt("ok", "while True: pass")
check("infinite loop becomes JobTimeout", kind == "JobTimeout" and deleted == 1)

kind, out, deleted = attempt("quota")
check("quota exceeded becomes ClusterBusy (HTTP 429)", kind == "ClusterBusy")

kind, out, deleted = attempt("oom")
check("out of memory becomes JobFailed: OOMKilled", kind == "JobFailed" and out == "OOMKilled" and deleted == 1)

kind, out, deleted = attempt("deadline")
check("Job deadline becomes JobTimeout", kind == "JobTimeout" and deleted == 1)

kind, out, deleted = attempt("hang")
check("a Job that never finishes times out and is deleted", kind == "JobTimeout" and deleted == 1)

kind, out, deleted = attempt("badjson")
check("garbage in the logs becomes JobFailed", kind == "JobFailed" and deleted == 1)

body = x.build_job("run-abc", "print(1)")
pod = body["spec"]["template"]["spec"]
container = pod["containers"][0]
check("Job spec: no retries, hard deadline", body["spec"]["backoffLimit"] == 0 and body["spec"]["activeDeadlineSeconds"] == 17)
check("Job spec: no service-account token", pod["automountServiceAccountToken"] is False)
check("Job spec: non-root, seccomp, read-only root, all capabilities dropped",
      pod["securityContext"]["runAsNonRoot"] and pod["securityContext"]["seccompProfile"]["type"] == "RuntimeDefault"
      and container["securityContext"]["readOnlyRootFilesystem"] and container["securityContext"]["capabilities"]["drop"] == ["ALL"])

print(f"\n{sum(checks)}/{len(checks)} checks passed")
sys.exit(0 if all(checks) else 1)
```

### K5.3 Run

```bash
python3 -m py_compile k8s_exec.py            # silence means the syntax is fine
python3 tests/test_k8s_exec_offline.py       # run from the repository root
```

**Done when:** the second command ends with `11/11 checks passed`.

---

## K6. File 5: two small edits to `app.py`

**Phase 2 of 10 · where: your Mac · needs: K5 · edit: `app.py` · run: a compile check, and optionally your local server**

**Edit 1.** Right after the line `SANDBOX = os.environ.get("SANDBOX_MODE", "off") == "on"`, add:

```python
EXECUTOR = os.environ.get("EXECUTOR", "local")   # "local" = subprocess, "k8s" = Kubernetes Job
if EXECUTOR == "k8s":
    import k8s_exec
```

**Edit 2.** In `execute()`, immediately **before** the line `try:` that precedes `result = run_python(code)`, insert:

```python
    if EXECUTOR == "k8s":
        try:
            out = k8s_exec.run_in_job(code)
        except k8s_exec.ClusterBusy:
            return jsonify(error="server busy, try again shortly"), 429
        except k8s_exec.JobTimeout:
            return jsonify(error="execution timed out"), 408
        except k8s_exec.JobFailed as e:
            return jsonify(error=f"execution failed: {e}"), 500
        return jsonify(message="Success", region=REGION, **out)

```

With `EXECUTOR` unset the app behaves exactly as before (subprocess), so the droplet design and your local testing keep working. The response keeps the same shape (`stdout`, `stderr`, `returncode`, `region`), so the frontend needs no change.

**Run:**

```bash
python3 -m py_compile app.py
python3 app.py          # optional: the Step 3 local setup still works (EXECUTOR is unset)
```

**Done when:** the compile check is silent and the local server still starts.

---

# PHASE 3: Containerize

## K7. Files 6, 7 and 8: Dockerfiles and `.dockerignore`

**Phase 3 of 10 · where: your Mac · needs: Phase 2 · create: `job/Dockerfile`, `Dockerfile`, `.dockerignore` · run: nothing yet (they are used in K8)**

Create them in this order, the small one first.

### K7.1 `job/Dockerfile` (the code-runner image)

```dockerfile
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY job_runner.py /opt/job_runner.py
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin runner
USER 10001
WORKDIR /tmp
ENTRYPOINT ["python", "-I", "/opt/job_runner.py"]
```

### K7.2 `Dockerfile` (the API image, repo root)

```dockerfile
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app.py k8s_exec.py ./
COPY static ./static
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin app
USER 10001
EXPOSE 8000
CMD ["python", "app.py"]
```

### K7.3 `.dockerignore` (repo root)

Everything you do not want inside an image. The images will be **public**, so secrets must never be in the build context.

```
.git
.gitignore
venv
__pycache__
.env
*.secrets.env
notes.db
k8s
job
```

Also add these two lines to `.gitignore` so secrets can never be committed:

```
*.secrets.env
docker.env
```

**Done when:** the three files exist (`ls Dockerfile job/Dockerfile .dockerignore`).

---

## K8. Build both images and test them locally

**Phase 3 of 10 · where: your Mac · needs: K7 · run: `docker build`, then hardened `docker run` tests**

### K8.1 The job image, with the same restrictions the cluster will apply

```bash
docker build -t code-runner-job:dev job/

CODE() { printf '%s' "$1" | base64 | tr -d '\n'; }
RUN="docker run --rm --read-only --tmpfs /tmp:size=16m --network none --memory 256m \
     --cap-drop ALL --security-opt no-new-privileges --user 10001"

$RUN -e CODE_B64=$(CODE 'print(6*7)') code-runner-job:dev
$RUN -e CODE_B64=$(CODE 'open("/etc/x","w")') code-runner-job:dev        # PermissionError / read-only
$RUN -e CODE_B64=$(CODE 'import urllib.request; urllib.request.urlopen("http://1.1.1.1", timeout=2)') code-runner-job:dev   # network blocked
$RUN -e RUN_TIMEOUT=2 -e CODE_B64=$(CODE 'while True: pass') code-runner-job:dev    # timed_out true
$RUN -e CODE_B64=$(CODE 'x = "a" * 10**9') code-runner-job:dev           # killed (out of memory), no JSON line
```

**Done when:** each command prints one JSON line with the expected error in `stderr`, except the last one, where Docker kills the container for exceeding memory (in the cluster that becomes the `OOMKilled` error).

### K8.2 The API image against your local Docker shards

```bash
docker build -t code-runner-api:dev .

cat > docker.env <<'EOF'
JWT_SECRET_KEY=dev-secret-for-local-test-only
SHARD1_URL=postgresql://app:app@host.docker.internal:5433/runner
SHARD2_URL=postgresql://app:app@host.docker.internal:5434/runner
REGION=local
HOST=0.0.0.0
EXECUTOR=local
EOF

docker compose up -d                       # the two local shards from Step 3
docker run --rm -p 8000:8000 --env-file docker.env code-runner-api:dev
```

In another terminal: `curl -s localhost:8000/readyz`, and open <http://localhost:8000>.

**Done when:** `readyz` returns `"status":"ready"` and the page loads. With `EXECUTOR=local` this tests the image, the database connection and the frontend. The Job path (`EXECUTOR=k8s`) needs a cluster and is tested in K19. Stop the container with Ctrl+C.

---

# PHASE 4: Publish the images

## K9. Docker Hub: public repositories, token and login

**Phase 4 of 10 · where: hub.docker.com, then your Mac · needs: K8**

### K9.1 Create the two repositories (Docker Hub website)

1. Sign in at <https://hub.docker.com>, **Repositories, Create repository**.
2. Name `code-runner-api`, visibility **Public**, **Create**.
3. Repeat with name `code-runner-job`, visibility **Public**.

> **Public means everyone can pull and inspect the image.** That is fine here because neither image contains secrets (all secrets arrive as Kubernetes Secrets at runtime). Keep it that way: never `COPY .env` or bake passwords into an image.

### K9.2 Create an access token and log in

1. Docker Hub, **Account settings, Personal access tokens, Generate new token**: description `laptop-push`, permissions **Read & Write**. Copy it (shown once).
2. In a terminal:

```bash
docker login -u <dockerhub-user>        # paste the TOKEN as the password
```

**Done when:** it prints `Login Succeeded`.

---

## K10. Build for the cluster's CPU type, push, and verify

**Phase 4 of 10 · where: your Mac · needs: K9 · run: two `buildx` pushes, then an anonymous pull**

**Important:** DigitalOcean nodes are **amd64**. If your Mac has an Apple Silicon chip (M1/M2/M3/M4), a normal `docker build` makes an **arm64** image that fails in the cluster with `exec format error`. Always build for `linux/amd64`:

```bash
DH=<dockerhub-user>

docker buildx build --platform linux/amd64 -t $DH/code-runner-job:v1 --push job/
docker buildx build --platform linux/amd64 -t $DH/code-runner-api:v1 --push .
```

Use **versioned tags** (`v1`, `v2`), not `latest`: a tag you never change makes rollouts and rollbacks predictable.

**Verify, as a stranger would:**

```bash
docker buildx imagetools inspect $DH/code-runner-api:v1 | grep -i platform     # linux/amd64
docker logout
docker pull $DH/code-runner-api:v1          # works without logging in = truly public
docker pull $DH/code-runner-job:v1
docker login -u $DH                         # log back in when you need to push again
```

**Done when:** both pulls succeed while logged out and the platform line says `linux/amd64`.

> Docker limits **anonymous** pulls per source IP (see Docker's current policy). With `imagePullPolicy: IfNotPresent` each node pulls an image once per tag, so one node per region stays far below any limit.

---

# PHASE 5: Write the manifests

## K11. Files 9 to 15: the base manifests, in this order

**Phase 5 of 10 · where: your Mac · needs: K10 (you know your image names) · create: seven YAML files and a kustomization · run: nothing yet**

Create them in the order below. Each file only refers to things defined **above** it, which is also the order Kubernetes needs them.

| Order | File | Defines | Refers to |
|---|---|---|---|
| 9 | `00-namespaces.yaml` | the two namespaces | nothing |
| 10 | `10-rbac.yaml` | the API's identity and its permissions | both namespaces |
| 11 | `20-jobs-guardrails.yaml` | quota and default-deny network | `runner-jobs` |
| 12 | `30-configmap.yaml` | non-secret settings | `runner` |
| 13 | `40-deployment.yaml` | the API pods | the ServiceAccount, ConfigMap and the Secret `runner-secrets` (created in K18) |
| 14 | `50-service.yaml` | the internal address | the Deployment's pod label |
| 15 | `60-ingress.yaml` | hostname, TLS, routing | the Service, Traefik's class, the issuer from K17 |

```bash
mkdir -p k8s/base k8s/overlays/blr k8s/overlays/us k8s/cluster
```

### K11.1 `k8s/base/00-namespaces.yaml`

The job namespace is labelled so the cluster **refuses** any pod in it that is privileged, runs as root, and so on.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: runner
---
apiVersion: v1
kind: Namespace
metadata:
  name: runner-jobs
  labels:
    # the cluster itself rejects any pod here that is privileged, runs as root, etc.
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: latest
```

### K11.2 `k8s/base/10-rbac.yaml`

The API's identity may do **only** what it needs, **only** in `runner-jobs`. It cannot read Secrets, cannot touch its own namespace and cannot create pods directly.

```yaml
# The API pod runs as this ServiceAccount (namespace "runner") ...
apiVersion: v1
kind: ServiceAccount
metadata:
  name: runner-api
  namespace: runner
---
# ... and may ONLY manage jobs, read pods and logs inside "runner-jobs".
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: job-manager
  namespace: runner-jobs
rules:
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["create", "get", "list", "delete"]
  - apiGroups: ["batch"]
    resources: ["jobs/status"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: runner-api-job-manager
  namespace: runner-jobs
subjects:
  - kind: ServiceAccount
    name: runner-api
    namespace: runner
roleRef:
  kind: Role
  name: job-manager
  apiGroup: rbac.authorization.k8s.io
```

### K11.3 `k8s/base/20-jobs-guardrails.yaml`

A quota that caps total job resources, and a default-deny NetworkPolicy so user code has no network at all (no internet, no databases, no cloud metadata service, no other pods). DOKS uses Cilium, which enforces NetworkPolicy.

```yaml
# Cap how much the code jobs can consume in total (a single 2-vCPU node!)
apiVersion: v1
kind: ResourceQuota
metadata:
  name: job-quota
  namespace: runner-jobs
spec:
  hard:
    pods: "8"
    limits.cpu: "3"
    limits.memory: 2Gi
---
# Default-deny: user code gets NO network at all (no internet, no databases,
# no cloud metadata service, no other pods). Needs a CNI that enforces policy
# (DOKS uses Cilium).
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: deny-all
  namespace: runner-jobs
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
```

With 500m CPU per job and a 3 CPU quota, about six code runs execute at once; more are rejected with `429` instead of starving the API.

### K11.4 `k8s/base/30-configmap.yaml`

Non-secret settings. `REGION` is a placeholder that each overlay replaces. `DOCKERHUB_USER` is replaced in K12.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: runner-config
  namespace: runner
data:
  REGION: "CHANGED_BY_OVERLAY"
  EXECUTOR: "k8s"
  JOB_NAMESPACE: "runner-jobs"
  JOB_IMAGE: "DOCKERHUB_USER/code-runner-job:v1"
  RUN_TIMEOUT: "5"
  HOST: "0.0.0.0"
  PORT: "8000"
```

### K11.5 `k8s/base/40-deployment.yaml`

Two API replicas, rolling updates with no downtime (`maxUnavailable: 0`), non-root, health probes on `/healthz`, secrets and config injected as environment variables.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: runner-api
  namespace: runner
spec:
  replicas: 2
  selector:
    matchLabels:
      app: runner-api
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  template:
    metadata:
      labels:
        app: runner-api
    spec:
      serviceAccountName: runner-api
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: api
          image: DOCKERHUB_USER/code-runner-api:v1
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8000
          envFrom:
            - configMapRef:
                name: runner-config      # REGION, EXECUTOR, JOB_IMAGE, ...
            - secretRef:
                name: runner-secrets     # JWT_SECRET_KEY, SHARD1_URL, SHARD2_URL
          readinessProbe:
            httpGet: {path: /healthz, port: 8000}
            periodSeconds: 5
          livenessProbe:
            httpGet: {path: /healthz, port: 8000}
            initialDelaySeconds: 10
            periodSeconds: 10
          resources:
            requests: {cpu: 100m, memory: 128Mi}
            limits: {cpu: 500m, memory: 384Mi}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
```

### K11.6 `k8s/base/50-service.yaml`

```yaml
apiVersion: v1
kind: Service
metadata:
  name: runner-api
  namespace: runner
spec:
  type: ClusterIP
  selector:
    app: runner-api
  ports:
    - port: 80
      targetPort: 8000
```

### K11.7 `k8s/base/60-ingress.yaml`

It names the host, asks cert-manager for a certificate through the `letsencrypt-prod` issuer, and stores it in the Secret `runner-tls`:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: runner-api
  namespace: runner
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  ingressClassName: traefik
  tls:
    - hosts: ["coderunner.multicluster.uk"]
      secretName: runner-tls          # cert-manager creates and renews this Secret
  rules:
    - host: coderunner.multicluster.uk
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: runner-api
                port:
                  number: 80
```

### K11.8 `k8s/base/kustomization.yaml`

The list of the files above (this one is created last):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - 00-namespaces.yaml
  - 10-rbac.yaml
  - 20-jobs-guardrails.yaml
  - 30-configmap.yaml
  - 40-deployment.yaml
  - 50-service.yaml
  - 60-ingress.yaml
```

**Done when:** `ls k8s/base` shows eight files.

---

## K12. File 16: the overlays, the placeholders, the render check and the push to GitHub

**Phase 5 of 10 · where: your Mac · needs: K11 · create: two overlay files · run: `sed`, `kubectl kustomize`, `git`**

### K12.1 Create: `k8s/overlays/blr/kustomization.yaml`

For `us`, create the same file at `k8s/overlays/us/kustomization.yaml` with `value: "us"`.

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
patches:
  - target:
      kind: ConfigMap
      name: runner-config
    patch: |-
      - op: replace
        path: /data/REGION
        value: "blr"
```

### K12.2 Run: fill in the one placeholder

Only your Docker Hub name is left to fill in (the hostname `coderunner.multicluster.uk` is already in the files):

```bash
DH=<dockerhub-user>
sed -i '' "s/DOCKERHUB_USER/$DH/g" k8s/base/30-configmap.yaml k8s/base/40-deployment.yaml
# (on Linux use sed -i without the '')
```

### K12.3 Run: render both overlays and read the result

```bash
kubectl kustomize k8s/overlays/blr | grep -E "REGION|image:|JOB_IMAGE|host:"
kubectl kustomize k8s/overlays/us  | grep -E "REGION"
```

**Done when:** you see `REGION: blr` and `REGION: us`, your Docker Hub image names for both the API and `JOB_IMAGE`, and the host `coderunner.multicluster.uk`.

### K12.4 Run: commit and push (secrets are not in the repo)

```bash
git status                  # make sure no *.secrets.env or docker.env is listed
git add requirements.txt app.py k8s_exec.py job tests Dockerfile .dockerignore k8s .gitignore
git commit -m "Run code as Kubernetes Jobs; Dockerfiles and manifests"
git push
```

(Leave `k8s/cluster/clusterissuers.yaml` for K17: it receives your zone ID and key ID, so decide whether you want those in Git.)

---

# PHASE 6: Create the clusters and database access

## K13. Create the two clusters and connect kubectl

**Phase 6 of 10 · where: DigitalOcean dashboard, then your Mac · needs: Phase 1 (you can do this early, see the time saver in K1) · run: the dashboard, then `mv`, `chmod`, `kubectl get nodes`**

### K13.1 BLR cluster (dashboard)

**Kubernetes, Create Cluster**

| Field | Value |
|---|---|
| Region | `BLR1` |
| VPC | `vpc-blr` (**choose it now, it cannot be changed later**; this lets the cluster reach the databases on their private addresses) |
| Kubernetes version | the latest recommended |
| Node pool: type | **Basic, Regular CPU** |
| Node pool: size | **2 vCPU / 4 GB** (the API, Traefik, cert-manager and the job pods all share this one node, so avoid the smaller sizes) |
| Node count | **1**, autoscaling **off** |
| High-availability control plane | **off** (costs extra) |
| Cluster name | `k8s-blr` |
| Project | `multi-region-runner` |

**Create Cluster.** It takes several minutes.

### K13.2 US cluster (dashboard)

Repeat with region `NYC3`, VPC `vpc-us`, cluster name `k8s-us`.

### K13.3 Download the kubeconfig files and name them

For each cluster, open it, **Overview**, **Download Config File**. Then:

```bash
mv ~/Downloads/k8s-blr-kubeconfig.yaml ~/.kube/k8s-blr.yaml
mv ~/Downloads/k8s-us-kubeconfig.yaml  ~/.kube/k8s-us.yaml
chmod 600 ~/.kube/k8s-*.yaml
```

### K13.4 Define four helper functions (once)

They let you address each cluster without merging config files:

```bash
cat >> ~/.zshrc <<'EOF'
kblr() { kubectl --kubeconfig "$HOME/.kube/k8s-blr.yaml" "$@"; }
kus()  { kubectl --kubeconfig "$HOME/.kube/k8s-us.yaml"  "$@"; }
hblr() { helm --kubeconfig "$HOME/.kube/k8s-blr.yaml" "$@"; }
hus()  { helm --kubeconfig "$HOME/.kube/k8s-us.yaml"  "$@"; }
EOF
source ~/.zshrc
```

From now on **`kblr ...` means "run kubectl against Bangalore"**, **`kus ...` means "against New York"**, and `hblr` / `hus` are the same for Helm. Every command from here on is shown for both. (If you use bash, put the functions in `~/.bashrc`.)

### K13.5 Check

```bash
kblr get nodes        # 1 node, STATUS Ready
kus  get nodes
kblr get pods -A      # system pods (coredns, cilium, ...) Running
```

**Done when:** each cluster shows exactly one `Ready` node. If `kubectl` later says `Unauthorized`, download the kubeconfig again; configs downloaded from the dashboard can expire (`doctl kubernetes cluster kubeconfig save` is the alternative).

---

## K14. Let the databases trust the clusters

**Phase 6 of 10 · where: DigitalOcean dashboard · needs: K13 · run: four dashboard edits**

The databases from Steps 12, 13, 19 and 20 are reused, including their `runner` database and `users` table. For **each of the four** database clusters: **Databases, the cluster, Settings, Trusted Sources, Edit**, then add the **Kubernetes cluster**: `k8s-blr` for the two BLR clusters and `k8s-us` for the two US clusters. Save.

> **Do this before K18.** The API connects to both shards at startup. Until the cluster is a trusted source the pods crash-loop with a connection error.

Use the **VPC (private)** connection details in the Secrets (K18): the `private-...` host, port `25060`, `sslmode=require`.

**Done when:** each of the four databases lists its Kubernetes cluster under Trusted Sources.

---

# PHASE 7: Install the add-ons (once per cluster)

## K15. File 17: Traefik, the ingress controller

**Phase 7 of 10 · where: your Mac, against each cluster · needs: K13 · create: `k8s/cluster/traefik-values.yaml` · run: `helm upgrade --install`**

### K15.1 Create: `k8s/cluster/traefik-values.yaml`

```yaml
# Helm values for the Traefik ingress controller (one per cluster)
ingressClass:
  enabled: true
  isDefaultClass: true
  name: traefik
providers:
  kubernetesIngress:
    enabled: true
ports:
  web:
    http:
      redirections:               # plain HTTP is redirected to HTTPS
        entryPoint:
          to: websecure
          scheme: https
          permanent: true
```

### K15.2 Run

```bash
helm repo add traefik https://traefik.github.io/charts
helm repo add jetstack https://charts.jetstack.io
helm repo update

hblr upgrade --install traefik traefik/traefik -n traefik --create-namespace -f k8s/cluster/traefik-values.yaml
hus  upgrade --install traefik traefik/traefik -n traefik --create-namespace -f k8s/cluster/traefik-values.yaml
```

Traefik's Service is of type `LoadBalancer`, so DigitalOcean **creates a load balancer automatically**. Wait for its public IP:

```bash
kblr -n traefik get svc traefik -w      # EXTERNAL-IP changes from <pending> to an IP (1 to 3 minutes)
kus  -n traefik get svc traefik -w
```

Record both IPs as `LB_BLR` and `LB_US`. That load balancer needs **no domain and no certificate**: it passes TCP 80 and 443 to Traefik, which terminates TLS.

> Manage these load balancers **only through Kubernetes**. Renaming or editing them in the DigitalOcean control panel can break the link to the cluster.

### K15.3 Check the ingress class name

```bash
kblr get ingressclass          # must list "traefik"
kus  get ingressclass
```

If it lists a different name, put that name in `ingressClassName` in `k8s/base/60-ingress.yaml`.

**Done when:** you have two `EXTERNAL-IP` values and both clusters list the `traefik` class.

---

## K16. cert-manager (automatic certificates)

**Phase 7 of 10 · where: your Mac, against each cluster · needs: K15 (the Helm repos are already added) · run: `helm upgrade --install`**

```bash
hblr upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --set crds.enabled=true
hus  upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --set crds.enabled=true

kblr -n cert-manager get pods     # three pods, all Running (about a minute)
kus  -n cert-manager get pods
```

**Done when:** three `cert-manager` pods are `Running` in each cluster. **Wait for this before K17**: the issuers are a type that only exists once cert-manager's CRDs are installed.

---

## K17. File 18: Route 53 credentials and the ClusterIssuers

**Phase 7 of 10 · where: your Mac, against each cluster · needs: K16, and the Cloudflare delegation from Step 8 working · create: `k8s/cluster/clusterissuers.yaml` · run: `sed`, `kubectl create secret`, `kubectl apply`**

cert-manager replaces certbot. It uses the same **DNS-01** idea as Step 11: it writes a temporary TXT record into the **Route 53** zone `coderunner.multicluster.uk`, so it works in both clusters independently, even though the hostname is geo-routed and an HTTP check could otherwise land in the other region.

It reuses the IAM user from **Step 7** (`certbot-route53`, with the zone-scoped policy). You need its **access key ID** and **secret** (if you no longer have the secret, create a second access key on that user in the IAM console).

### K17.1 Create: `k8s/cluster/clusterissuers.yaml`

```yaml
# Let's Encrypt via DNS-01 on Route 53 (works no matter which region DNS points to)
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging
spec:
  acme:
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef:
      name: letsencrypt-staging-account
    solvers:
      - dns01:
          route53:
            region: us-east-1
            hostedZoneID: ZONE_ID
            accessKeyID: AWS_ACCESS_KEY_ID
            secretAccessKeySecretRef:
              name: route53-credentials
              key: secret-access-key
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef:
      name: letsencrypt-prod-account
    solvers:
      - dns01:
          route53:
            region: us-east-1
            hostedZoneID: ZONE_ID
            accessKeyID: AWS_ACCESS_KEY_ID
            secretAccessKeySecretRef:
              name: route53-credentials
              key: secret-access-key
```

### K17.2 Run: fill in the placeholders

```bash
sed -i '' -e 's/ZONE_ID/<your Route 53 hosted zone ID>/g' \
          -e 's/AWS_ACCESS_KEY_ID/<certbot-route53 access key ID>/g' \
          -e 's/you@example.com/<your email>/g' k8s/cluster/clusterissuers.yaml
```

### K17.3 Run: store the secret key in each cluster, then apply

```bash
kblr -n cert-manager create secret generic route53-credentials --from-literal=secret-access-key='<the secret access key>'
kus  -n cert-manager create secret generic route53-credentials --from-literal=secret-access-key='<the secret access key>'

kblr apply -f k8s/cluster/clusterissuers.yaml
kus  apply -f k8s/cluster/clusterissuers.yaml
```

**Done when:** `kblr get clusterissuer` and `kus get clusterissuer` show both issuers `READY True` (a few seconds). Do not commit `clusterissuers.yaml` after filling it in if you consider your zone ID and key ID sensitive (the secret key itself lives only in the clusters).

---

# PHASE 8: Deploy the API

## K18. Files 19 and 20: the secrets, then the deploy

**Phase 8 of 10 · where: your Mac, against each cluster · needs: Phase 5 (manifests), Phase 7 (add-ons) and K14 (database trust) · create: `blr.secrets.env`, `us.secrets.env` · run: three commands per cluster, in this order**

### K18.1 Create: one secrets file per region (never committed)

`blr.secrets.env`:

```
JWT_SECRET_KEY=<the same value you generated in Step 5>
SHARD1_URL=postgresql://doadmin:PASSWORD@private-<blr-shard1-host>:25060/runner?sslmode=require
SHARD2_URL=postgresql://doadmin:PASSWORD@private-<blr-shard2-host>:25060/runner?sslmode=require
```

`us.secrets.env` has the same `JWT_SECRET_KEY` and the **US** shard URLs. (`--from-env-file` takes each line literally, so characters like `&` and `?` need no quoting. URL-encode special characters in passwords.)

### K18.2 Run: namespaces, then the Secret, then the app

The order is mandatory: the namespaces give the Secret a home, and the Secret must exist before the pods start.

```bash
# Bangalore
kblr apply -f k8s/base/00-namespaces.yaml
kblr -n runner create secret generic runner-secrets --from-env-file=blr.secrets.env
kblr apply -k k8s/overlays/blr

# New York
kus apply -f k8s/base/00-namespaces.yaml
kus -n runner create secret generic runner-secrets --from-env-file=us.secrets.env
kus apply -k k8s/overlays/us
```

### K18.3 Run: watch it come up

```bash
kblr -n runner rollout status deployment/runner-api
kblr -n runner get pods                       # 2 pods, READY 1/1
kblr -n runner logs deployment/runner-api --tail=20
kblr -n runner get certificate                # READY True after 1 to 3 minutes
```

Repeat the same four commands with `kus`.

The certificate shows `READY False` while cert-manager creates the TXT record in Route 53 and Let's Encrypt validates it. Until it is ready, Traefik serves its own default (untrusted) certificate.

**Done when:** in **both** clusters there are 2 pods with `READY 1/1` and the certificate is `READY True`.

---

# PHASE 9: Test and go live

## K19. Test everything before touching DNS

**Phase 9 of 10 · where: your Mac · needs: K18 · run: `curl --resolve` tests, sandbox tests, RBAC checks**

Set the two load balancer IPs, then talk to each cluster with `--resolve` (it sends the request to that IP while using your real hostname, so the certificate validates before DNS is switched):

```bash
LB_BLR=<traefik IP in BLR>
LB_US=<traefik IP in NYC>
H=coderunner.multicluster.uk

curl -sI http://$LB_BLR/ -H "Host: $H"                               # 301/308 redirect to https
curl -s --resolve $H:443:$LB_BLR https://$H/readyz                   # {"shards":2,"status":"ready"}
curl -s --resolve $H:443:$LB_BLR https://$H/info                     # "region":"blr", host = a pod name
curl -s --resolve $H:443:$LB_US  https://$H/info                     # "region":"us"
```

### K19.1 Sign up, sign in, run code (BLR; repeat against `$LB_US`)

```bash
R="--resolve $H:443:$LB_BLR"
curl -s $R -X POST https://$H/signup -H 'Content-Type: application/json' -d '{"name":"k8s-user","password":"pw-k8s"}'
TOKEN=$(curl -s $R -X POST https://$H/signin -H 'Content-Type: application/json' \
        -d '{"name":"k8s-user","password":"pw-k8s"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')

curl -s $R -X POST https://$H/execute -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"code":"print(sum(range(10**6)))"}'
```

In a second terminal **watch the Job appear and disappear** while you run it again:

```bash
kblr -n runner-jobs get jobs,pods -w
```

You will see `run-xxxxxxxxxxxx` created, a pod go `ContainerCreating`, `Running`, `Completed`, and then both vanish a moment later (the API deletes the Job). The first run after a fresh node is slower because the job image is pulled once; later runs start quickly.

### K19.2 Prove the sandbox

Run each of these as code through `/execute` (the same curl, different `code`):

| Code | Expected result | What it proves |
|---|---|---|
| `while True: pass` | `408 execution timed out` | Time limit |
| `x = "a" * 10**9` | `500 execution failed: OOMKilled` | Memory limit (256 MiB) |
| `import urllib.request; urllib.request.urlopen("http://1.1.1.1", timeout=2)` | an error in `stderr`, never a page | NetworkPolicy: no network |
| `import os; print(os.listdir("/var/run/secrets"))` | file not found (no token mounted) | No Kubernetes credentials in the pod |
| `open("/etc/x", "w")` | `stderr` shows a read-only file system error | Read-only root filesystem |
| `import os; print(os.getuid())` | `10001` | Not root |
| `print("{\"stdout\": \"forged\"}")` | printed inside `stdout`, nothing forged | The result line cannot be spoofed |

If the network test returns a web page, your cluster is not enforcing NetworkPolicy; stop and read K23.

### K19.3 Prove the permissions (RBAC)

```bash
SA=system:serviceaccount:runner:runner-api
kblr auth can-i create jobs -n runner-jobs --as=$SA        # yes
kblr auth can-i get pods/log -n runner-jobs --as=$SA       # yes
kblr auth can-i create pods -n runner-jobs --as=$SA        # no
kblr auth can-i get secrets -n runner --as=$SA             # no
kblr auth can-i create jobs -n runner --as=$SA             # no (wrong namespace)
```

### K19.4 Prove the quota

Fire more parallel runs than the quota allows and look for `429`:

```bash
for i in $(seq 1 12); do
  curl -s -o /dev/null -w "%{http_code}\n" $R -X POST https://$H/execute \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"code":"import time; time.sleep(4)"}' &
done; wait
```

**Done when:** `/info` shows the right region in both clusters, code runs work, every sandbox row in K19.2 behaves as listed, the RBAC answers match, and the quota test shows a mix of `200` and `429`.

---

## K20. Switch GeoDNS to the clusters and run the SOCKS test

**Phase 9 of 10 · where: AWS Route 53 console, then your Mac · needs: K19 passing in both clusters · run: edit two DNS records, then `dig`, `curl` and the proxy test**

### K20.1 Point Route 53 at the Traefik load balancers (with failover)

The failover design is **exactly the one in Step 24**: two health checks (`hc-blr`, `hc-us`) and six records (`blr-pair` and `us-pair` failover pairs, plus the two apex geolocation alias records). Read Steps 24.1 and 24.2 first, they explain *why* each location points at a failover pair and not at an IP. Only the **IP addresses** are different here: they are the Traefik load balancers (`LB_BLR`, `LB_US`) and not the droplet load balancers.

- If you **already built the droplet stack**, edit what exists: set **`hc-blr`**'s IP address to `LB_BLR` and **`hc-us`**'s to `LB_US`; then edit the four pair records: `blr-primary` and `us-secondary` get `LB_BLR`, `blr-secondary` and `us-primary` get `LB_US`. The two apex geolocation records stay as they are. (Keep TTL 60.)
- If you **did not**, do Steps 24.3 and 24.4 now (or the CLI version in 24.5) using `LB_BLR` and `LB_US`.

The health checks work unchanged against Traefik: they connect to the Traefik IP, and send the host name `coderunner.multicluster.uk` in the `Host` header and in TLS SNI, which is what the Ingress rule in K11.7 matches on; the path `/healthz` falls under `path: /`, so Traefik forwards it to the API pods, which answer 200 while at least one pod is Ready. When **no** pod is Ready, Traefik has nothing to forward to and answers with an error (a 5xx), which Route 53 counts as a failure. That is the failover trigger in this part.

The certificates do not depend on this switch: cert-manager proves ownership through Route 53's TXT records, not through traffic. That also means **both clusters hold a valid certificate for the same hostname**, so after a failover the browser sees a normal, valid HTTPS site whichever cluster answers.

**Check:**

```bash
dig +short coderunner.multicluster.uk                       # from India: LB_BLR
curl -s https://coderunner.multicluster.uk/info             # "region":"blr", host = a runner-api pod name
```

In the Route 53 console both health checks must show **Healthy**.

### K20.2 The proxy experiment, unchanged

The SOCKS proxy test from Step 26 works as before because it only depends on DNS and the bastion droplet:

```bash
ssh -i ~/.ssh/digital_ocean_key -D 1080 -N -C -o ServerAliveInterval=30 root@<bastion-ip>
```

Turn the macOS SOCKS proxy on (Step 26.2) and reload `https://coderunner.multicluster.uk`. The badge now shows `served by: us / runner-api-...` (the `host` is a **pod name** instead of a droplet name). Users still live in separate regional databases, so the Step 26 sign-in lesson is identical.

**Done when:** Safari shows `blr` with the proxy off and `us` with it on.

### K20.3 The failover drill: kill the US cluster's API

The mechanism and the timings are those of Step 24.7 (about 30 to 40 seconds to notice, up to 60 more for cached DNS answers). The drill is Step 26.4 with a different way to "kill" the US. Open the tunnel (K20.2), run the two watcher terminals from Step 26.4 (**Terminal A** on the bastion, **Terminal B** through the SOCKS proxy), then:

```bash
# If you created the optional HPA in K21, delete it first or it will scale the pods back up:
#   kus -n runner delete hpa runner-api
kus -n runner scale deployment/runner-api --replicas=0         # the US cluster has no API pods left
kus -n runner get pods                                          # "No resources found"
```

Traefik is still running and its load balancer still has an IP, but it has no backend for the host, so it answers with an error. `hc-us` turns **Unhealthy**, and the answer for US visitors moves to `LB_BLR` and `"region":"blr"`. The user-experience table in Step 24.8 applies unchanged (the pod names in `/info` are BLR pods).

**Bring the US back:**

```bash
kus -n runner scale deployment/runner-api --replicas=2
kus -n runner rollout status deployment/runner-api
```

`hc-us` turns **Healthy** again and US visitors return to the US within about a minute.

**Capacity warning for a single-node cluster.** While the US is down, the **one BLR node** carries the world's traffic. The guardrails from K11.3 keep it alive: the job quota (8 pods, 3 CPU, 2 Gi) means that when the node is saturated, `k8s_exec` raises `ClusterBusy` and the API answers **429 "server busy, try again shortly"** instead of overloading the node. That is the correct failure mode, but the visitors will notice it. For real failover capacity add nodes to each cluster's pool, or raise the quota together with the node size.

**Done when:** with the US pods scaled to zero, a visitor through the proxy is served by `blr` pods, and after scaling back up is served by `us` pods again.

---

# PHASE 10: Operate and tear down

## K21. Day-2 operations

**Phase 10 of 10 · where: your Mac · needs: K20**

```bash
# logs and state
kblr -n runner logs deployment/runner-api -f --tail=50
kblr -n runner get pods -o wide
kblr top nodes                                    # needs metrics-server (DOKS normally includes it)

# scale the API pods (the node is the real limit)
kblr -n runner scale deployment/runner-api --replicas=3
kblr -n runner autoscale deployment runner-api --cpu-percent=60 --min=2 --max=4    # optional HPA
```

### Ship a new version (zero downtime)

```mermaid
flowchart LR
    A["Edit code"] --> B["docker buildx build<br/>--platform linux/amd64<br/>-t user/code-runner-api:v2 --push"]
    B --> C["Docker Hub"]
    C --> D["Change the tag in<br/>k8s/base/40-deployment.yaml"]
    D --> E["kubectl apply -k overlays/blr and us"]
    E --> F["Rolling update<br/>one new pod, then one old pod stops"]
    F --> G{"Healthy?"}
    G -- "no" --> H["kubectl rollout undo"]
    G -- "yes" --> I["Done"]
```

```bash
DH=<dockerhub-user>
docker buildx build --platform linux/amd64 -t $DH/code-runner-api:v2 --push .

sed -i '' "s#code-runner-api:v1#code-runner-api:v2#" k8s/base/40-deployment.yaml
kblr apply -k k8s/overlays/blr
kus  apply -k k8s/overlays/us
kblr -n runner rollout status deployment/runner-api

# roll back if needed
kblr -n runner rollout undo deployment/runner-api
```

**Changing the job image** (`code-runner-job:v2`): edit `JOB_IMAGE` in `k8s/base/30-configmap.yaml`, apply, then **restart the API pods**. Environment variables from a ConfigMap are only read at pod start:

```bash
kblr apply -k k8s/overlays/blr
kblr -n runner rollout restart deployment/runner-api
```

**Secrets change:** recreate the Secret (`kubectl delete secret ...` then `kubectl create secret ...`), then `rollout restart`. Schema changes still go to **all four shards** first, as in Step 28.

**Load test:** same idea as Step 27, against `https://coderunner.multicluster.uk/execute`. Watch `kblr top nodes` and `kblr -n runner-jobs get pods`. Expect `429` once the quota fills; that is the system protecting the node, not a bug.

---

## K22. Tear everything down

**Phase 10 of 10 · where: your Mac and the dashboards · needs: nothing**

In this order (the order prevents orphaned, still-billed load balancers):

1. **DNS:** if you want traffic to stop, delete or repoint the Route 53 records, and delete the two Route 53 **health checks** (`hc-blr`, `hc-us`), which bill monthly.
2. **Remove the load balancers through Kubernetes first:**
   ```bash
   hblr uninstall traefik -n traefik
   hus  uninstall traefik -n traefik
   ```
   Check **Networking, Load Balancers** in the dashboard: the two Traefik load balancers should disappear within a minute or two.
3. **Delete the apps:** `kblr delete -k k8s/overlays/blr` and `kus delete -k k8s/overlays/us`.
4. **Delete the clusters** in the dashboard (**Kubernetes, the cluster, Settings, Destroy**). When asked about associated resources (load balancers, volumes), choose to delete them.
5. Remove the Kubernetes clusters from the databases' **Trusted Sources**, then delete the databases, VPCs and the bastion as in Step 29 if you are finished with the whole project.
6. Docker Hub: delete the two repositories if you do not want them public any more. Revoke the access token.
7. AWS IAM: delete the access key you used for cert-manager (and the user and policy if you are done, as in Step 29).
8. Delete `~/.kube/k8s-blr.yaml`, `~/.kube/k8s-us.yaml`, `blr.secrets.env`, `us.secrets.env` and `docker.env`.

---

## K23. Troubleshooting (Kubernetes)

Start with these three commands, they answer most questions:

```bash
kblr -n runner get pods                         # state of the API pods
kblr -n runner describe pod <pod-name>          # the "Events" at the bottom explain most failures
kblr -n runner logs <pod-name>                  # application errors
```

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod `ImagePullBackOff` / `ErrImagePull` | Typo in the image name or tag, repository not **public**, or tag not pushed | `docker pull <image>` from your Mac while logged out; fix `DOCKERHUB_USER` / tag in the manifests |
| Pod `CrashLoopBackOff` with `exec format error` | Image built for **arm64** on an Apple Silicon Mac | Rebuild with `docker buildx build --platform linux/amd64 ... --push`, bump the tag |
| Pod `CrashLoopBackOff`, logs show a database connection error | The cluster is not yet a trusted source of the databases, wrong (public) URL, or wrong password | Re-check K14 and the private `SHARDx_URL` values; `kblr logs` shows the exact error |
| Pod `CreateContainerConfigError` | Secret `runner-secrets` missing or misnamed | Create it (K18.2) in the `runner` namespace, then the pod recovers on its own |
| Pod `Pending` | Not enough CPU or memory on the single node | `kblr describe pod`, read "Insufficient cpu"; scale replicas down or use a bigger node size |
| `/execute` returns `500 execution failed: could not create job (403)` and it is not busy | RBAC or namespace mismatch (`JOB_NAMESPACE`) | Re-run the checks in K19.3; `kblr -n runner-jobs get role,rolebinding` |
| `/execute` returns `500 ... ErrImagePull` or `ImagePullBackOff` | The **job** image name in `JOB_IMAGE` is wrong or private | Fix `30-configmap.yaml`, apply, then `rollout restart` (K21) |
| `/execute` always `429` | Old job pods stuck and filling the quota | `kblr -n runner-jobs get pods`; `kblr -n runner-jobs delete jobs --all` clears them |
| Pods in `runner-jobs` rejected: `violates PodSecurity` | A field in the Job spec conflicts with the `restricted` profile | Read the event in `kblr -n runner-jobs get events`; the manifest in `k8s_exec.py` is written to satisfy it |
| The network test (K19.2) returns a page | The cluster is not enforcing NetworkPolicy | Confirm the policy exists (`kblr -n runner-jobs get netpol`) and the cluster uses a policy-capable network plugin (DOKS uses Cilium); do not run untrusted code until it blocks |
| `kblr get certificate` stays `READY False` | cert-manager cannot write the TXT record or validation cannot see it | `kblr describe certificate runner-tls -n runner`, then `kblr describe challenge -A`; check the Route 53 key/secret, the zone ID, and `dig NS coderunner.multicluster.uk +short` (Step 8) |
| Issuers do not exist / `no matches for kind ClusterIssuer` | cert-manager not installed yet | Finish K16 first, then repeat K17.3 |
| Browser or curl shows an **untrusted** certificate | Certificate not issued yet, so Traefik serves its default one | Wait for `READY True` in `get certificate` |
| 404 page from Traefik | Host name mismatch, or the Ingress is not using the `traefik` class | `kblr -n runner describe ingress runner-api`; match `host` and `ingressClassName` |
| `EXTERNAL-IP` stuck on `<pending>` | DigitalOcean load balancer quota or a transient error | `kblr -n traefik describe svc traefik` (Events); check your account's load balancer limit |
| `kubectl` says `Unauthorized` | Expired kubeconfig token | Download the kubeconfig again (K13.3) |
| ConfigMap change has no effect | Pods read env vars only at start | `kblr -n runner rollout restart deployment/runner-api` |

---

## K24. Limits of this design and what to do next

- **Dedicated node pool for jobs.** With two or more nodes, add a second pool, label and taint it, and give the Job pods a matching `nodeSelector` and `tolerations` so hostile code can never compete with, or sit next to, the API pods.
- **Stronger isolation.** Containers share the node kernel. For untrusted users run jobs under **gVisor** or **Kata Containers** (a `RuntimeClass`), which adds a second barrier.
- **Faster starts.** One Job per request costs a scheduling and container-start round trip. A queue plus a small pool of warm workers is the usual next step if latency matters.
- **High availability.** Add nodes and a second replica per component; enable the HA control plane; use a PodDisruptionBudget so upgrades do not take the API down.
- **Gateway API.** The ingress API is stable but the project direction is Gateway API; Traefik supports both, so the move can be gradual.
- **Secrets management.** Use an external secrets operator or sealed secrets instead of `kubectl create secret` from a local file.
- **GitOps.** Let a controller such as Argo CD or Flux apply `k8s/overlays/*` from Git instead of you running `kubectl apply`.
- **Pin by digest.** Production deployments reference `image@sha256:...` so a tag cannot be silently re-pointed.
- **Failover capacity and data.** Each cluster is one node, so when the other region fails over to it, the node carries both regions' traffic (excess runs get 429 "server busy"), and users stay region-locked (Step 24.8). Add nodes per cluster for real headroom, and replicate users between regions for real continuity. Failover itself is DNS-based, about 40 seconds to 2 minutes.
- **Client IPs.** Traefik is behind a TCP load balancer; to see real client IPs, use a `REGIONAL_NETWORK` load balancer (the default on recent DOKS versions) or the PROXY protocol, and trust forwarded headers only from the load balancer.

---

## K25. Kubernetes checklist

- [ ] Phase 1: tools installed; `dig NS coderunner.multicluster.uk +short` shows four `awsdns` names (K3)
- [ ] Phase 2: `job_runner.py` prints correct JSON; offline test says `11/11 checks passed`; `app.py` compiles (K4 to K6)
- [ ] Phase 3: both images pass the hardened `docker run` tests; API image passes the local smoke test (K7, K8)
- [ ] Phase 4: two **public** Docker Hub repos with `v1` of both images for `linux/amd64`; pull works while logged out (K9, K10)
- [ ] Phase 5: `kubectl kustomize` renders both overlays with the right `REGION` and your image names; code pushed to GitHub with no secrets (K11, K12)
- [ ] Phase 6: `k8s-blr` (BLR1, `vpc-blr`) and `k8s-us` (NYC3, `vpc-us`), one node each; `kblr get nodes` and `kus get nodes` Ready; all four databases trust their cluster (K13, K14)
- [ ] Phase 7: Traefik has an `EXTERNAL-IP` in both clusters; cert-manager pods Running; both ClusterIssuers `READY True` (K15 to K17)
- [ ] Phase 8: namespaces, Secret and `apply -k` done in both clusters; 2 pods Ready and a Ready certificate each (K18)
- [ ] Phase 9: sign-up, sign-in and `/execute` work in both regions; sandbox, RBAC and quota checks behave; Route 53 health checks and records point at the Traefik IPs; Safari shows `blr` without the proxy and `us` with it; with the US pods scaled to 0 the proxy user is served by `blr` (K19, K20)
- [ ] Phase 10: you practised a version bump and a rollback; everything torn down afterwards with the load balancers verified gone (K21, K22)

---

## K26. The runbook: every command, in order

This is K1.3 expanded into one page. Lines starting with `#` say where you are. Replace `<dockerhub-user>`, the IPs and the other `<...>` values as you go.

```bash
# ---------- PHASE 1: prepare (Mac) ----------
brew install kubectl helm

# ---------- PHASE 2: write and test the code (Mac, in runner/) ----------
mkdir -p job tests k8s
#  create: requirements.txt (+kubernetes>=30), job/job_runner.py          (K4)
cd job && export RUN_TIMEOUT=3
CODE_B64=$(printf 'print(6*7)' | base64 | tr -d '\n') python3 -I job_runner.py
cd ..
#  create: k8s_exec.py, tests/test_k8s_exec_offline.py                    (K5)
python3 -m py_compile k8s_exec.py
python3 tests/test_k8s_exec_offline.py                                    # 11/11 checks passed
#  edit: app.py (two edits)                                               (K6)
python3 -m py_compile app.py

# ---------- PHASE 3: containerize (Mac) ----------
#  create: job/Dockerfile, Dockerfile, .dockerignore                      (K7)
docker build -t code-runner-job:dev job/
docker build -t code-runner-api:dev .
#  hardened docker run tests: see K8.1 and K8.2

# ---------- PHASE 4: publish (Docker Hub + Mac) ----------
#  Docker Hub website: create public repos code-runner-api and code-runner-job; create an access token   (K9)
docker login -u <dockerhub-user>
docker buildx build --platform linux/amd64 -t <dockerhub-user>/code-runner-job:v1 --push job/
docker buildx build --platform linux/amd64 -t <dockerhub-user>/code-runner-api:v1 --push .
docker logout && docker pull <dockerhub-user>/code-runner-api:v1          # proves it is public

# ---------- PHASE 5: manifests (Mac) ----------
#  create: k8s/base/* (9 to 15), k8s/overlays/blr and us                  (K11, K12)
sed -i '' "s/DOCKERHUB_USER/<dockerhub-user>/g" k8s/base/30-configmap.yaml k8s/base/40-deployment.yaml
kubectl kustomize k8s/overlays/blr | grep -E "REGION|image:|JOB_IMAGE|host:"
git add -A && git commit -m "k8s manifests" && git push                   # make sure *.secrets.env is NOT staged

# ---------- PHASE 6: clusters (DigitalOcean dashboard, then Mac) ----------
#  dashboard: create k8s-blr (BLR1, vpc-blr) and k8s-us (NYC3, vpc-us), 1 node each    (K13)
mv ~/Downloads/k8s-blr-kubeconfig.yaml ~/.kube/k8s-blr.yaml
mv ~/Downloads/k8s-us-kubeconfig.yaml  ~/.kube/k8s-us.yaml
chmod 600 ~/.kube/k8s-*.yaml
#  define kblr, kus, hblr, hus (K13.4), then:
kblr get nodes && kus get nodes
#  dashboard: add each cluster as a Trusted Source on its two databases                (K14)

# ---------- PHASE 7: add-ons (Mac, both clusters) ----------
#  create: k8s/cluster/traefik-values.yaml                                (K15)
helm repo add traefik https://traefik.github.io/charts
helm repo add jetstack https://charts.jetstack.io
helm repo update
hblr upgrade --install traefik traefik/traefik -n traefik --create-namespace -f k8s/cluster/traefik-values.yaml
hus  upgrade --install traefik traefik/traefik -n traefik --create-namespace -f k8s/cluster/traefik-values.yaml
kblr -n traefik get svc traefik          # note EXTERNAL-IP  = LB_BLR
kus  -n traefik get svc traefik          # note EXTERNAL-IP  = LB_US
hblr upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --set crds.enabled=true
hus  upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --set crds.enabled=true
kblr -n cert-manager get pods && kus -n cert-manager get pods            # wait for 3 Running each
#  create: k8s/cluster/clusterissuers.yaml, fill in placeholders          (K17)
kblr -n cert-manager create secret generic route53-credentials --from-literal=secret-access-key='<secret>'
kus  -n cert-manager create secret generic route53-credentials --from-literal=secret-access-key='<secret>'
kblr apply -f k8s/cluster/clusterissuers.yaml
kus  apply -f k8s/cluster/clusterissuers.yaml
kblr get clusterissuer && kus get clusterissuer                          # READY True

# ---------- PHASE 8: deploy (Mac, both clusters) ----------
#  create: blr.secrets.env and us.secrets.env                             (K18)
kblr apply -f k8s/base/00-namespaces.yaml
kblr -n runner create secret generic runner-secrets --from-env-file=blr.secrets.env
kblr apply -k k8s/overlays/blr
kus  apply -f k8s/base/00-namespaces.yaml
kus  -n runner create secret generic runner-secrets --from-env-file=us.secrets.env
kus  apply -k k8s/overlays/us
kblr -n runner rollout status deployment/runner-api && kus -n runner rollout status deployment/runner-api
kblr -n runner get certificate && kus -n runner get certificate          # READY True

# ---------- PHASE 9: test and go live ----------
H=coderunner.multicluster.uk
curl -s --resolve $H:443:<LB_BLR> https://$H/info                        # "region":"blr"
curl -s --resolve $H:443:<LB_US>  https://$H/info                        # "region":"us"
#  sign up, sign in, /execute, sandbox table, RBAC and quota checks       (K19)
#  Route 53 console: health checks hc-blr/hc-us -> LB_BLR/LB_US; pair records and Asia/Default alias records (Step 24, K20.1)
dig +short coderunner.multicluster.uk
ssh -i ~/.ssh/digital_ocean_key -D 1080 -N -C -o ServerAliveInterval=30 root@<bastion-ip>             # then the Safari test
kus -n runner scale deployment/runner-api --replicas=0                  # failover drill (K20.3): US visitors now get blr
kus -n runner scale deployment/runner-api --replicas=2                  # ...and back

# ---------- PHASE 10: operate ----------
kblr -n runner logs deployment/runner-api -f --tail=50
docker buildx build --platform linux/amd64 -t <dockerhub-user>/code-runner-api:v2 --push .
sed -i '' "s#code-runner-api:v1#code-runner-api:v2#" k8s/base/40-deployment.yaml
kblr apply -k k8s/overlays/blr && kus apply -k k8s/overlays/us
kblr -n runner rollout undo deployment/runner-api                         # only if something is wrong
```

---

# PART L: Rehearse the two-region design on your laptop (two Docker networks and a mini geo load balancer)

Everything before this part spends cloud money. Part L runs the **same API twice on your Mac**, once as a "US region" and once as a "BLR region", each on its **own private Docker network** with its **own two Postgres shards**. In front of them sits a small **geo load balancer** that you write yourself. It reads an **Asia flag** and sends the request to the BLR copy when the flag is **on**, and to the US copy when it is **off**. It is the DNS-plus-load-balancer of the real deployment, shrunk into one container, so you can watch the routing decision happen and break things safely.

You can do Part L at any point after Step 3. It does **not** need AWS, Cloudflare, DigitalOcean, certificates or Kubernetes, and it costs nothing.

## L0. What you are building

```mermaid
flowchart LR
    subgraph EDGE["network edge: the pretend internet"]
        CA["client-asia-on<br/>GEO_ASIA=on"]
        CO["client-asia-off<br/>GEO_ASIA=off"]
        ME["Your Mac<br/>curl or browser on :8080"]
    end
    LB{{"geo-lb :8080<br/>mini geo load balancer<br/>flag + Asia switch + health"}}
    CA --> LB
    CO --> LB
    ME --> LB
    subgraph BLR["network net-blr: Bangalore"]
        AB["blr-api<br/>REGION=blr"] --> B1[("blr-shard1")]
        AB --> B2[("blr-shard2")]
    end
    subgraph US["network net-us: New York"]
        AU["us-api<br/>REGION=us"] --> U1[("us-shard1")]
        AU --> U2[("us-shard2")]
    end
    LB -- "Asia flag on" --> AB
    LB -- "Asia flag off, no flag, or failover" --> AU
```

The two private networks cannot see each other. Only `geo-lb` is attached to all three networks, exactly like the real design where the only way into a region is its own load balancer.

**How each piece maps to the real deployment:**

| In Part L | In the real deployment | Difference |
|---|---|---|
| `net-us`, `net-blr` | `vpc-us`, `vpc-blr` (Steps 12 and 19) | Docker networks instead of DigitalOcean VPCs |
| `us-api`, `blr-api` | the autoscaled droplets, or the Kubernetes pods (Part K) | one container per region instead of a pool |
| `*-shard1`, `*-shard2` | the managed Postgres shards | plain Postgres containers, schema auto-loaded |
| `geo-lb` | Route 53 geolocation records (Step 24) **plus** the DigitalOcean load balancers | one container does both jobs |
| `X-Geo-Asia: on/off` header | the location of the resolver that asked Route 53 | here the client simply tells you where it is |
| the `ASIA_ROUTING` switch | deleting or editing the Asia record | flip it live and see the effect at once |
| health polling and failover | Route 53 health checks plus failover pairs (Step 24) | on by default here (the decision chart below, and Test 5) |
| `CROSS_REGION_MS` | the real distance, roughly 250 ms between India and the US | a pretend delay so you can feel it |

### The decision the load balancer makes

```mermaid
flowchart TD
    R["request arrives"] --> F{"X-Geo-Asia header<br/>or geo_asia cookie"}
    F -- "on" --> S{"Asia routing switch"}
    F -- "off or missing" --> WU["want: us (the default region)"]
    S -- "on" --> WB["want: blr (nearest region)"]
    S -- "off" --> WU
    WB --> HB{"blr healthy?"}
    WU --> HU{"us healthy?"}
    HB -- "yes" --> GB["forward to blr-api"]
    HB -- "no" --> HU2{"us healthy?"}
    HU -- "yes" --> GU["forward to us-api"]
    HU -- "no" --> HB2{"blr healthy?"}
    HU2 -- "yes" --> GF1["forward to us-api: FAILOVER"]
    HU2 -- "no" --> E["503: both regions down"]
    HB2 -- "yes" --> GF2["forward to blr-api: FAILOVER"]
    HB2 -- "no" --> E
```

## L1. The build order: what to write first, what to run first

**Where: your Mac, in the project folder `runner/` from Step 2. You need: Docker Desktop running, and the Step 2 files `app.py`, `schema.sql`, `requirements.txt` and `static/`.**

| # | Create this file | Used by | First command that needs it |
|---|---|---|---|
| 1 | `geo-mock/Dockerfile.api` | builds the API image | `docker compose ... up --build` (L4) |
| 2 | `geo-mock/geo_lb.py` | the load balancer container | L4 |
| 3 | `geo-mock/client.py` | the pretend-user containers | L5 |
| 4 | `geo-mock/docker-compose.yml` | wires networks, containers and the three files above | L4 |
| 5 | `.dockerignore` (repo root, only if you do not have one yet) | keeps secrets out of the image | L4 |

Create the folder first:

```bash
cd runner
mkdir geo-mock
```

Final layout (new files marked):

```
runner/
  app.py  schema.sql  requirements.txt  static/ ...      (from Step 2)
  .dockerignore                    # NEW (or extended)
  geo-mock/                        # NEW
    Dockerfile.api
    geo_lb.py
    client.py
    docker-compose.yml
```

## L2. File 1: `geo-mock/Dockerfile.api` (the API image)

One image, used by **both** regions. Only the environment variables differ.

```dockerfile
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app.py ./
COPY static ./static
# the app runs user code with PATH=/usr/bin:/bin, but this image keeps python in /usr/local/bin
RUN ln -s /usr/local/bin/python3 /usr/bin/python3
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin app
USER 10001
EXPOSE 8000
CMD ["python", "app.py"]
```

Two details worth knowing. The app runs user code with `PATH=/usr/bin:/bin`, but the official Python image keeps Python in `/usr/local/bin`, so the `ln -s` line makes `/execute` work. And `app.py` listens on `127.0.0.1` unless told otherwise, which a container cannot use, so the compose file sets `HOST=0.0.0.0`.

Create the root `.dockerignore` (or add these lines if Part K already made one). The build context is the whole `runner/` folder, and your `.env` and `venv/` must not end up in an image:

```
.git
venv
__pycache__
.env
```

## L3. File 2: `geo-mock/geo_lb.py` (the mini geo load balancer)

Standard library only, so the container needs no `pip install`. Read it once: the numbered rules in the docstring are the whole behaviour.

```python
#!/usr/bin/env python3
"""geo_lb.py - a mini geo load balancer (Python standard library only).

It sits in front of two copies of the API (one per "region") and decides, per
request, which copy answers. The decision uses three inputs:

  1. the client's geo flag    header  X-Geo-Asia: on|off   (or cookie geo_asia)
  2. the LB's own Asia switch env ASIA_ROUTING, flipped live with POST /_lb/flag
  3. backend health           polled every HEALTH_INTERVAL seconds

Rules, in order:
  flag on  + Asia routing on   -> blr   ("nearest region")
  flag on  + Asia routing off  -> us    (Asia traffic is drained to the US)
  flag off or missing          -> us    (the "Default" record of GeoDNS)
  chosen region is down        -> the other region (failover)

Cross-region traffic pays a pretend latency (CROSS_REGION_MS), so you can feel
what "far away" costs.
"""
import http.client
import json
import os
import socket
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PORT", "8080"))
BACKENDS = {
    "us": os.environ.get("US_BACKEND", "http://us-api:8000"),
    "blr": os.environ.get("BLR_BACKEND", "http://blr-api:8000"),
}
CROSS_REGION_MS = int(os.environ.get("CROSS_REGION_MS", "250"))  # far away
LOCAL_MS = int(os.environ.get("LOCAL_MS", "10"))                 # nearby
ADMIN_TOKEN = os.environ.get("LB_ADMIN_TOKEN", "admin")
HEALTH_PATH = os.environ.get("HEALTH_PATH", "/healthz")
HEALTH_INTERVAL = float(os.environ.get("HEALTH_INTERVAL", "2"))
FAIL_THRESHOLD = int(os.environ.get("FAIL_THRESHOLD", "2"))

HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate",
              "proxy-authorization", "te", "trailers", "transfer-encoding",
              "upgrade", "host", "content-length"}

lock = threading.Lock()
state = {
    "asia_routing": os.environ.get("ASIA_ROUTING", "on").lower() == "on",
    "health": {r: {"up": True, "fails": 0, "checked": None} for r in BACKENDS},
    "served": {r: 0 for r in BACKENDS},
}


def log(msg):
    print(f"[geo-lb] {msg}", flush=True)


# ------------------------------------------------------------ health checks --
def probe(region):
    u = urlparse(BACKENDS[region])
    try:
        conn = http.client.HTTPConnection(u.hostname, u.port, timeout=2)
        conn.request("GET", HEALTH_PATH)
        ok = conn.getresponse().status == 200
        conn.close()
    except OSError:
        ok = False
    return ok


def health_loop():
    while True:
        for region in BACKENDS:
            ok = probe(region)
            with lock:
                h = state["health"][region]
                h["checked"] = time.strftime("%H:%M:%S")
                was_up = h["up"]
                if ok:
                    h["fails"], h["up"] = 0, True
                else:
                    h["fails"] += 1
                    if h["fails"] >= FAIL_THRESHOLD:
                        h["up"] = False
                if h["up"] != was_up:
                    log(f"backend {region} is now {'UP' if h['up'] else 'DOWN'}")
        time.sleep(HEALTH_INTERVAL)


def mark_down(region):
    with lock:
        h = state["health"][region]
        if h["up"]:
            log(f"backend {region} refused a connection: marked DOWN")
        h["up"], h["fails"] = False, FAIL_THRESHOLD


# ------------------------------------------------------------------ routing --
def client_geo(headers):
    """Returns (asia_on: bool, where_the_flag_came_from)."""
    value, source = headers.get("X-Geo-Asia"), "header"
    if value is None:
        jar = SimpleCookie(headers.get("Cookie", ""))
        value = jar["geo_asia"].value if "geo_asia" in jar else None
        source = "cookie"
    if value is None:
        return False, "none"
    return value.strip().lower() in ("on", "1", "true", "yes", "asia"), source


def choose(asia_on):
    """Returns (region or None, human-readable reason)."""
    with lock:
        routing_on = state["asia_routing"]
        up = {r: state["health"][r]["up"] for r in BACKENDS}
    if asia_on and routing_on:
        want, why = "blr", "Asia flag on: nearest region"
    elif asia_on:
        want, why = "us", "Asia flag on, but Asia routing is switched OFF at the LB: sent to us"
    else:
        want, why = "us", "Asia flag off or missing: default region"
    if up[want]:
        return want, why
    other = "us" if want == "blr" else "blr"
    if up[other]:
        return other, f"FAILOVER: {want} is down, so {other} answers ({why})"
    return None, "both regions are down"


def forward(region, method, path, headers, body):
    """Send the request to one backend. Raises ConnectionError only if we could
    not even connect (so it is safe to try the other region)."""
    u = urlparse(BACKENDS[region])
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=30)
    try:
        conn.connect()
    except OSError as exc:
        raise ConnectionError(str(exc)) from exc
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        return resp.status, resp.getheaders(), resp.read()
    finally:
        conn.close()


class Handler(BaseHTTPRequestHandler):
    server_version = "geo-lb/1.0"

    def log_message(self, *args):  # we print our own line per request
        pass

    # ------------------------------------------------------- LB's own pages --
    def reply_json(self, code, obj, extra=None):
        body = json.dumps(obj, indent=2).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def lb_page(self, method, parsed):
        query = parse_qs(parsed.query)
        asia = (query.get("asia") or [""])[0].lower()
        if parsed.path == "/_lb/status" and method == "GET":
            with lock:
                self.reply_json(200, {
                    "asia_routing": "on" if state["asia_routing"] else "off",
                    "health": state["health"],
                    "served": state["served"],
                    "cross_region_ms": CROSS_REGION_MS,
                })
        elif parsed.path == "/_lb/flag" and method == "POST":
            if self.headers.get("X-Admin-Token") != ADMIN_TOKEN:
                return self.reply_json(403, {"error": "bad or missing X-Admin-Token"})
            if asia not in ("on", "off"):
                return self.reply_json(400, {"error": "use ?asia=on or ?asia=off"})
            with lock:
                state["asia_routing"] = asia == "on"
            log(f"ADMIN: Asia routing switched {asia.upper()}")
            self.reply_json(200, {"asia_routing": asia})
        elif parsed.path == "/_lb/geo" and method == "GET":
            # lets a BROWSER pretend to be in Asia (on) or elsewhere (off)
            if asia not in ("on", "off"):
                return self.reply_json(400, {"error": "use ?asia=on or ?asia=off"})
            self.send_response(302)
            self.send_header("Set-Cookie", f"geo_asia={asia}; Path=/; Max-Age=86400")
            self.send_header("Location", "/")
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self.reply_json(404, {"error": "unknown /_lb/ page"})

    # ------------------------------------------------------------- proxying --
    def handle_any(self):
        method = self.command
        parsed = urlparse(self.path)
        if parsed.path.startswith("/_lb/"):
            return self.lb_page(method, parsed)

        started = time.time()
        asia_on, source = client_geo(self.headers)
        region, reason = choose(asia_on)
        if region is None:
            return self.reply_json(503, {"error": reason})

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        fwd = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        fwd["X-Forwarded-For"] = self.client_address[0]
        fwd["X-Geo-Asia"] = "on" if asia_on else "off"

        try:
            status, resp_headers, data = forward(region, method, self.path, fwd, body)
        except ConnectionError:
            mark_down(region)
            region, reason = choose(asia_on)
            if region is None:
                return self.reply_json(503, {"error": "both regions are down"})
            try:
                status, resp_headers, data = forward(region, method, self.path, fwd, body)
            except (ConnectionError, OSError, socket.timeout):
                return self.reply_json(502, {"error": "backend unreachable"})
        except (OSError, socket.timeout):
            return self.reply_json(502, {"error": "backend did not answer"})

        # pretend distance: the client is "near" blr when the flag is on, else near us
        near = "blr" if asia_on else "us"
        pretend_ms = LOCAL_MS if region == near else CROSS_REGION_MS
        time.sleep(pretend_ms / 1000)

        with lock:
            state["served"][region] += 1

        self.send_response(status)
        for k, v in resp_headers:
            if k.lower() not in HOP_BY_HOP and k.lower() not in ("server", "date"):
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Routed-To", region)
        self.send_header("X-Client-Geo-Asia", "on" if asia_on else "off")
        self.send_header("X-Route-Reason", reason)
        self.send_header("X-Simulated-Latency-Ms", str(pretend_ms))
        self.end_headers()
        if method != "HEAD":
            self.wfile.write(data)
        took = int((time.time() - started) * 1000)
        log(f"{method:6} {parsed.path:12} geo-asia={'on ' if asia_on else 'off'}"
            f"({source}) -> {region:3} {status} {took}ms | {reason}")

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = handle_any


if __name__ == "__main__":
    threading.Thread(target=health_loop, daemon=True).start()
    log(f"listening on :{PORT}  us={BACKENDS['us']}  blr={BACKENDS['blr']}  "
        f"asia_routing={'on' if state['asia_routing'] else 'off'}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
```

What the interesting parts do:

- **`client_geo`** reads the flag from the `X-Geo-Asia` header, or from a `geo_asia` cookie so that a browser can use it too. No flag at all counts as "off", which is the same as the **Default** record in Route 53.
- **`choose`** applies the rules and falls back to the other region when the wanted one is down.
- **`health_loop`** asks each region's `/healthz` every 2 seconds and marks it down after 2 failures. It uses the shallow `/healthz` on purpose, for the reason given in Step 2.
- **`forward`** only fails over when it could not even **connect**. A request that reached the API is never repeated, so a `POST /execute` cannot run twice.
- **`/_lb/status`**, **`/_lb/flag`** and **`/_lb/geo`** are the load balancer's own pages. They are checked before any proxying.
- **`time.sleep(pretend_ms / 1000)`** is the pretend distance: 10 ms when the client is served by its nearest region, 250 ms otherwise.

## L4. File 3: `geo-mock/client.py`, then File 4: `geo-mock/docker-compose.yml`

### L4.1 `geo-mock/client.py` (a pretend user)

It runs in a container attached to the `edge` network **only**, so the only thing it can reach is the load balancer.

```python
#!/usr/bin/env python3
"""client.py - a pretend user. It lives on the 'edge' network only, so the ONLY
thing it can reach is the geo load balancer (it cannot see the APIs).

  GEO_ASIA=on   this user is "in Asia"      GEO_ASIA=off   "not in Asia"
  python client.py          one full journey: info, signup, signin, me, execute
  python client.py loop     GET /info once a second, forever (flip the flag meanwhile)
"""
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

LB = os.environ.get("LB_URL", "http://geo-lb:8080").rstrip("/")
GEO = os.environ.get("GEO_ASIA", "off")
NAME = os.environ.get("USER_NAME") or f"demo-{GEO}-{random.randrange(16**4):04x}"


def call(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(LB + path, data=data, method=method)
    req.add_header("X-Geo-Asia", GEO)                    # <- "where am I?"
    if body is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    started = time.time()
    try:
        resp = urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as err:
        resp = err
    raw = resp.read()
    ms = int((time.time() - started) * 1000)
    try:
        payload = json.loads(raw)
    except ValueError:
        payload = {"raw": raw[:80].decode(errors="replace")}
    h = resp.headers
    print(f"{method:5} {path:9} -> {resp.status}  routed={h.get('X-Routed-To', '?'):3}  "
          f"region={payload.get('region', '-'):4}  took={ms:4}ms  | {h.get('X-Route-Reason', '')}")
    return resp.status, payload


def journey():
    print(f"--- {NAME} | geo-asia={GEO} | via {LB}")
    call("GET", "/info")
    call("POST", "/signup", {"name": NAME, "password": "pw-" + NAME})
    _, tokens = call("POST", "/signin", {"name": NAME, "password": "pw-" + NAME})
    token = tokens.get("access_token")
    call("GET", "/me", token=token)
    call("POST", "/execute", {"code": "print(6 * 7)"}, token=token)


def loop():
    print(f"--- looping as geo-asia={GEO}; Ctrl+C to stop")
    while True:
        call("GET", "/info")
        time.sleep(1)


if __name__ == "__main__":
    loop() if sys.argv[1:] == ["loop"] else journey()
```

### L4.2 `geo-mock/docker-compose.yml`

```yaml
# Two "regions" on one laptop. Nothing in net-us can talk to anything in net-blr
# except the geo load balancer, which is attached to both.
name: geo-mock

x-shard-env: &shard-env
  POSTGRES_USER: app
  POSTGRES_PASSWORD: app
  POSTGRES_DB: runner

x-shard: &shard
  image: postgres:16
  environment: *shard-env
  volumes:
    # schema.sql from Step 2.4 is loaded automatically on the first start
    - ../schema.sql:/docker-entrypoint-initdb.d/01-schema.sql:ro
  healthcheck:
    test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d runner"]   # -h 127.0.0.1 = TCP, true only after the init phase
    interval: 3s
    timeout: 3s
    retries: 20

x-api-healthcheck: &api-healthcheck
  test: ["CMD", "python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/healthz', timeout=2)"]
  interval: 3s
  timeout: 3s
  retries: 20

services:
  # ------------------------------------------------------------- US region --
  us-shard1:
    <<: *shard
    hostname: us-shard1
    networks: [net-us]
  us-shard2:
    <<: *shard
    hostname: us-shard2
    networks: [net-us]
  us-api:
    build: &api-build
      context: ..
      dockerfile: geo-mock/Dockerfile.api
    image: code-runner-api:geo-mock
    hostname: us-api
    environment:
      HOST: 0.0.0.0
      REGION: us
      JWT_SECRET_KEY: ${JWT_SECRET_KEY:-geo-mock-secret-change-me-0123456789abcdef}
      SANDBOX_MODE: "off"
      SHARD1_URL: postgresql://app:app@us-shard1:5432/runner
      SHARD2_URL: postgresql://app:app@us-shard2:5432/runner
    depends_on:
      us-shard1: {condition: service_healthy}
      us-shard2: {condition: service_healthy}
    healthcheck: *api-healthcheck
    restart: on-failure
    networks: [net-us]

  # ------------------------------------------------------------ BLR region --
  blr-shard1:
    <<: *shard
    hostname: blr-shard1
    networks: [net-blr]
  blr-shard2:
    <<: *shard
    hostname: blr-shard2
    networks: [net-blr]
  blr-api:
    build: *api-build
    image: code-runner-api:geo-mock       # the SAME image as us-api: only REGION and the DB hosts differ
    hostname: blr-api
    environment:
      HOST: 0.0.0.0
      REGION: blr
      JWT_SECRET_KEY: ${JWT_SECRET_KEY:-geo-mock-secret-change-me-0123456789abcdef}
      SANDBOX_MODE: "off"
      SHARD1_URL: postgresql://app:app@blr-shard1:5432/runner
      SHARD2_URL: postgresql://app:app@blr-shard2:5432/runner
    depends_on:
      blr-shard1: {condition: service_healthy}
      blr-shard2: {condition: service_healthy}
    healthcheck: *api-healthcheck
    restart: on-failure
    networks: [net-blr]

  # --------------------------------------------------------- geo load balancer --
  geo-lb:
    image: python:3.12-slim
    hostname: geo-lb
    command: ["python", "-u", "/app/geo_lb.py"]
    volumes:
      - ./geo_lb.py:/app/geo_lb.py:ro
    environment:
      US_BACKEND: http://us-api:8000
      BLR_BACKEND: http://blr-api:8000
      ASIA_ROUTING: "on"          # the live switch; flip it with POST /_lb/flag
      CROSS_REGION_MS: "250"      # pretend latency when a request is served far away
      LB_ADMIN_TOKEN: admin
    ports:
      - "8080:8080"               # the only port published to your Mac
    networks: [edge, net-us, net-blr]   # the only container that touches all three

  # ------------------------------------------------------- pretend users ("demo" profile) --
  client-asia-on:
    profiles: [demo]
    image: python:3.12-slim
    command: ["python", "-u", "/app/client.py"]
    volumes: ["./client.py:/app/client.py:ro"]
    environment: {LB_URL: "http://geo-lb:8080", GEO_ASIA: "on"}
    networks: [edge]
  client-asia-off:
    profiles: [demo]
    image: python:3.12-slim
    command: ["python", "-u", "/app/client.py"]
    volumes: ["./client.py:/app/client.py:ro"]
    environment: {LB_URL: "http://geo-lb:8080", GEO_ASIA: "off"}
    networks: [edge]

networks:
  net-us: {}       # the "US" private network:  us-api + us-shard1 + us-shard2
  net-blr: {}      # the "BLR" private network: blr-api + blr-shard1 + blr-shard2
  edge: {}         # the "internet": your clients and the load balancer
```

Read the `networks:` line of each service, because that is the whole design:

- `us-api` and `us-shard1/2` are on `net-us` only. `blr-api` and `blr-shard1/2` are on `net-blr` only.
- `geo-lb` is on `edge`, `net-us` and `net-blr`. It is the only container that can reach both APIs, and the only one with a published port (`8080`).
- The two client containers are on `edge` only and are in the `demo` profile, so they do not start with `up`. You run them on demand.
- The database passwords are `app`/`app` because nothing outside its own network can reach these databases. Never reuse that on a real server.

### L4.3 Start everything

```bash
docker compose -f geo-mock/docker-compose.yml up -d --build
docker compose -f geo-mock/docker-compose.yml ps
```

The first run downloads the Postgres and Python images and builds the API image, so give it a few minutes. Each shard loads `schema.sql` automatically on its first start (that is the `docker-entrypoint-initdb.d` mount), so there is no manual schema step.

**Check:** `ps` shows `us-api` and `blr-api` as **healthy**, the four shards **healthy**, and `geo-lb` **running** with `0.0.0.0:8080->8080/tcp`. Then:

```bash
curl -s localhost:8080/_lb/status
```

You should see `"asia_routing": "on"` and both `us` and `blr` with `"up": true`. If a region shows `"up": false`, wait ten seconds and ask again, because the API starts only after its shards are healthy.

Shorten the typing for the rest of this part:

```bash
alias gm='docker compose -f geo-mock/docker-compose.yml'
```

## L5. Test 1: two pretend users, one with the Asia flag on and one off

```bash
gm --profile demo run --rm client-asia-on
gm --profile demo run --rm client-asia-off
```

Each run does a whole user journey: `/info`, `/signup`, `/signin`, `/me`, `/execute`. **Expected output** (timings will vary):

```
--- demo-on-1a2b | geo-asia=on | via http://geo-lb:8080
GET   /info     -> 200  routed=blr  region=blr   took=  16ms  | Asia flag on: nearest region
POST  /signup   -> 201  routed=blr  region=blr   took=  13ms  | Asia flag on: nearest region
POST  /signin   -> 200  routed=blr  region=blr   took=  12ms  | Asia flag on: nearest region
GET   /me       -> 200  routed=blr  region=blr   took=  12ms  | Asia flag on: nearest region
POST  /execute  -> 200  routed=blr  region=blr   took=  27ms  | Asia flag on: nearest region
--- demo-off-9f3c | geo-asia=off | via http://geo-lb:8080
GET   /info     -> 200  routed=us   region=us    took=  16ms  | Asia flag off or missing: default region
...
```

`routed=` is what the load balancer decided, and `region=` is what the **API itself** reported, so seeing them agree proves the request really reached that region. The two users live in different regions' databases, which you can see directly:

```bash
gm exec blr-shard1 psql -U app -d runner -c "SELECT id, name FROM users;"
gm exec blr-shard2 psql -U app -d runner -c "SELECT id, name FROM users;"
gm exec us-shard1  psql -U app -d runner -c "SELECT id, name FROM users;"
gm exec us-shard2  psql -U app -d runner -c "SELECT id, name FROM users;"
```

**Check:** the `demo-on-...` user is in exactly one BLR shard, the `demo-off-...` user is in exactly one US shard, and neither appears in the other region.

## L6. Test 2: the flag by hand, with curl

From your Mac, you play the client yourself and send the flag as a header. Add `-i` to see the headers the load balancer adds.

```bash
curl -s -i -H 'X-Geo-Asia: on'  localhost:8080/info | grep -i -E '^x-|region'
curl -s -i -H 'X-Geo-Asia: off' localhost:8080/info | grep -i -E '^x-|region'
curl -s -i                      localhost:8080/info | grep -i -E '^x-|region'
```

| Request | `X-Routed-To` | `X-Simulated-Latency-Ms` | Why |
|---|---|---|---|
| `X-Geo-Asia: on` | `blr` | 10 | nearest region |
| `X-Geo-Asia: off` | `us` | 10 | the default region, and it is "near" for a non-Asia client |
| no header | `us` | 10 | no flag counts as off, like the Route 53 **Default** record |

## L7. Test 3: switch Asia off and watch the traffic move

This is the "Asia on / Asia off" switch. Open **two terminals**.

**Terminal A**: an Asia user polling once a second:

```bash
gm --profile demo run --rm client-asia-on python -u /app/client.py loop
```

**Terminal B**: flip the load balancer's Asia switch (the token is `LB_ADMIN_TOKEN` from the compose file):

```bash
curl -s -X POST 'localhost:8080/_lb/flag?asia=off' -H 'X-Admin-Token: admin'
sleep 8
curl -s -X POST 'localhost:8080/_lb/flag?asia=on'  -H 'X-Admin-Token: admin'
```

**Check:** in terminal A the lines change from `routed=blr ... took= 15ms` to `routed=us ... took=260ms | Asia flag on, but Asia routing is switched OFF at the LB: sent to us`, and back to `blr` after the second command. The jump from about 15 ms to about 260 ms is the pretend India-to-US distance. Stop terminal A with Ctrl+C.

You can read the load balancer's own record of it:

```bash
gm logs geo-lb --tail 20
```

## L8. Test 4: prove the networks are isolated

The claim is that a client can reach nothing except the load balancer, and one region cannot see the other. Prove it with name lookups from inside the containers:

```bash
probe='import socket,sys
for h in sys.argv[1:]:
    try: print("  ", h, "->", socket.gethostbyname(h))
    except Exception: print("  ", h, "-> CANNOT RESOLVE")'

echo "from geo-lb:";  gm exec -T geo-lb  python -c "$probe" us-api blr-api geo-lb
echo "from us-api:";  gm exec -T us-api  python -c "$probe" us-api blr-api geo-lb
echo "from blr-api:"; gm exec -T blr-api python -c "$probe" us-api blr-api geo-lb
echo "from a client:"; gm --profile demo run --rm --no-deps -T client-asia-on python -c "$probe" us-api blr-api geo-lb
```

**Expected:** `geo-lb` resolves all three. `us-api` resolves `us-api` and `geo-lb` but **cannot resolve `blr-api`**. `blr-api` cannot resolve `us-api`. The client resolves only `geo-lb`. And the same fact from Docker's side:

```bash
for n in net-us net-blr edge; do echo -n "$n: "; docker network inspect geo-mock_$n --format '{{range .Containers}}{{.Name}} {{end}}'; done
```

`geo-lb` is the only container listed on all three networks. Note that `us-api` can see `geo-lb` because they share `net-us`; that is how the load balancer reaches it, and it is the same as the real load balancer sitting in front of its region's droplets.

## L9. Test 5: kill a region and watch the failover

Stop the BLR API container, as if the Bangalore region had died:

```bash
gm stop blr-api
sleep 6
curl -s -i -H 'X-Geo-Asia: on' localhost:8080/info | grep -i -E '^x-route|region'
```

**Expected:** `X-Routed-To: us`, `X-Route-Reason: FAILOVER: blr is down, so us answers (Asia flag on: nearest region)`, `"region": "us"`, and a latency of 250. `gm logs geo-lb` shows `backend blr is now DOWN`. Bring it back:

```bash
gm start blr-api
sleep 8
curl -s -i -H 'X-Geo-Asia: on' localhost:8080/info | grep -i '^x-routed'      # blr again
```

This is the mock of Step 24: the real deployment does the same thing with Route 53 health checks and failover records, only slower (about a minute or two, because DNS answers are cached). Now stop **both** (`gm stop us-api blr-api`, wait six seconds) and any request returns `503 {"error": "both regions are down"}`. Start them again with `gm start us-api blr-api` before moving on.

## L10. Test 6: the browser

The frontend from Step 2 is served by the API, so it works through the load balancer too. The browser cannot set a header, so the load balancer offers a page that sets the flag as a cookie:

1. Open <http://localhost:8080/_lb/geo?asia=on>. You are redirected to the app, and the badge at the top reads **served by: blr / blr-api**.
2. Sign up, sign in and run `print("hello")`. The output ends with `[ran in blr]`.
3. Open <http://localhost:8080/_lb/geo?asia=off>. The badge now reads **served by: us / us-api**.

This is the local version of the Safari-over-SOCKS test in Step 26: your location changes, the region that answers changes with it.

## L11. A lesson the sign-in test teaches (read this one)

Run these three commands:

```bash
curl -s -H 'X-Geo-Asia: on' -H 'Content-Type: application/json' \
     -d '{"name":"zed","password":"p"}' localhost:8080/signup                  # lands in a BLR shard
curl -s -X POST 'localhost:8080/_lb/flag?asia=off' -H 'X-Admin-Token: admin'
curl -s -H 'X-Geo-Asia: on' -H 'Content-Type: application/json' \
     -d '{"name":"zed","password":"p"}' localhost:8080/signin                  # {"error":"invalid credentials"}
curl -s -X POST 'localhost:8080/_lb/flag?asia=on'  -H 'X-Admin-Token: admin'
```

`zed` signed up in Bangalore, but when the traffic was moved to the US, the US databases had never heard of `zed`, so the sign-in failed. **That is not a bug in the load balancer, it is the design of the whole guide:** each region is an independent deployment with its own shards, and GeoDNS only decides which one answers. The same thing would happen in the cloud if you deleted the Asia record, or if a traveller's resolver changed region.

There is a second, quieter effect. Both regions share the same `JWT_SECRET_KEY`, so a token issued in BLR is **cryptographically valid** in the US. But its identity is `<shard>:<id>`, and those numbers refer to rows in the US databases, where the same id can belong to a different user or to nobody. That is why Step 2.5 puts a `home` claim in every token: anything that needs a user row (`/me`) refuses a token from another region, while `/execute`, which needs none, accepts it. See it happen, using the user `zed` from above:

```bash
TOKEN=$(curl -s -H 'X-Geo-Asia: on' -H 'Content-Type: application/json' -d '{"name":"zed","password":"p"}' localhost:8080/signin \
        | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')
gm stop blr-api; sleep 6                                        # Bangalore dies, Asia traffic fails over to the US
curl -s -H 'X-Geo-Asia: on' -H "Authorization: Bearer $TOKEN" localhost:8080/me          # {"error":"invalid token"}
curl -s -H 'X-Geo-Asia: on' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"code":"print(1)"}' localhost:8080/execute                                     # works, "region":"us"
gm start blr-api
```

Treat the first result as a safety net, not a feature: it keeps a failover from showing one person another person's account.

The usual ways out, for a real product, are: send each user always to their **home region** (store it in the token or a cookie), replicate users between regions, or move accounts to one global database. All of them are bigger designs than this guide builds, and this mock is the cheapest place to see why you would need one.

## L12. What this mock does not prove

| Not covered | Why it matters |
|---|---|
| Real latency and real distance | `CROSS_REGION_MS` is a pretend delay, not a measurement. |
| How the client's location is found | Here the client **declares** it with a header. Real GeoDNS decides from the IP of the DNS resolver, and a header like this must never be trusted on a public service. |
| TLS | Everything here is plain HTTP on your own machine. Certificates are Steps 11 and 14. |
| The sandbox | `SANDBOX_MODE` is `off`, so user code runs as the container's user without the `sandbox` user, `prlimit` or the firewall rule of Step 14. |
| Autoscaling | Each region has one API container. Add `--scale` or more services if you want to experiment, but the load balancer here picks a region, not a replica. |
| Several load balancer instances | `geo_lb.py` keeps its flag and health state in memory, so run only one. |

## L13. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Bind for 0.0.0.0:8080 failed: port is already allocated` | something else uses 8080 | change `"8080:8080"` to `"8081:8080"` in the compose file and use port 8081 in the curl commands |
| `us-api` or `blr-api` restarts, never healthy | the API could not reach its shards yet, or a typo in the environment | `gm logs us-api --tail 40`; shards must show **healthy** in `gm ps`; the policy `restart: on-failure` retries by itself |
| `/_lb/status` shows a region `"up": false` for more than 20 seconds | that API is not healthy | `gm ps`, then `gm logs <name>`; `curl` from inside: `gm exec us-api python -c "import urllib.request as u;print(u.urlopen('http://127.0.0.1:8000/healthz').read())"` |
| everything is routed to `us` even with the flag on | the header is not reaching the load balancer, or Asia routing was switched off | `curl -s localhost:8080/_lb/status` and check `"asia_routing": "on"`; send `-H 'X-Geo-Asia: on'` exactly |
| `{"error": "bad or missing X-Admin-Token"}` | token mismatch | the header must equal `LB_ADMIN_TOKEN` (`admin` in the compose file) |
| `/execute` returns an error about `python3` | the `ln -s` line is missing from the Dockerfile | restore it and run `gm up -d --build` |
| A change to `geo_lb.py` or `client.py` has no effect | the container is still running the old file | `gm restart geo-lb` (the file is mounted, so no rebuild is needed) |
| A change to `app.py` has no effect | the image was not rebuilt | `gm up -d --build` |
| `pull access denied` or an image will not download | no network, or a registry rate limit | check your connection, `docker login`, and retry |

## L14. Clean up

```bash
docker compose -f geo-mock/docker-compose.yml --profile demo down -v     # -v also deletes the shard data
```

Commit the folder if you want to keep it (`git add geo-mock .dockerignore && git commit -m "Local two-region mock"`). The servers in the cloud parts never use it.