# Three Simple Task CRUD APIs on Turso, deployed to ECS Fargate (custom VPC)

Three tiny apps with identical behavior, each backed by the same Turso (libSQL) database:

| App | Stack | Port | Base path |
|-----|-------|------|-----------|
| `node-tasks` | Node.js + Express | 3000 | `/node` |
| `flask-tasks` | Python + Flask + gunicorn | 5000 | `/flask` |
| `spring-tasks` | Java 21 + Spring Boot 3 | 8080 | `/spring` |

Each exposes:

```
GET    /<base>/health
GET    /<base>/tasks
GET    /<base>/tasks/{id}
POST   /<base>/tasks        {"title": "...", "description": "..."}
PUT    /<base>/tasks/{id}   {"title": "...", "description": "...", "done": true}
DELETE /<base>/tasks/{id}
```

## Architecture

```
                    Internet
                       |
                 [ Internet Gateway ]
                       |
   +-------------------+--------------------+   VPC 10.0.0.0/16
   |  Public subnet A        Public subnet B |
   |  10.0.1.0/24            10.0.2.0/24     |
   |   ALB (both) + NAT Gateway (in A)       |
   |-----------------------------------------|
   |  Private subnet A       Private subnet B|
   |  10.0.11.0/24           10.0.12.0/24    |
   |   ECS Fargate tasks: node / flask / spring
   +--------------------+--------------------+
                        |  outbound via NAT
                        v
                 Turso (https, internet)
```

- The **ALB** sits in the 2 public subnets and routes by path: `/node/*`, `/flask/*`, `/spring/*`.
- **Fargate tasks** run in the 2 private subnets with no public IP.
- Tasks need **outbound internet** (to pull images from ECR, read Secrets Manager, write CloudWatch logs, and reach Turso). That is what the NAT Gateway is for. Turso is a hosted service, so there is no way around internet egress.
- Turso credentials live in **AWS Secrets Manager**, injected into containers as env vars.

> Cost note: a NAT Gateway costs roughly $0.045/hour plus data. Delete everything when you are done (cleanup section at the end).

---

## How this guide is organized

| Section | What it covers |
|---------|----------------|
| 0 to 4 | Prerequisites, Turso, and the three apps (code and Dockerfiles) |
| 5 | Create the infrastructure and deploy by clicking through the **AWS Console (GUI)** |
| 6 | A **GitHub Actions** pipeline that builds, pushes to ECR and deploys to ECS on every push |
| 7 | The same infrastructure with the **AWS CLI** |
| 8 | The same infrastructure with **Pulumi** (Infrastructure as Code) |
| 9 to 12 | New versions, troubleshooting, cleanup, next steps |

Pick **one** of sections 5, 7 or 8 to create the infrastructure. They create resources with the same names (`turso-cluster`, `tursoEcsExecutionRole`, `node-tasks`, `turso/credentials` and so on), so running two of them in the same account and region will collide. Section 6 sits on top of whichever one you chose: it only ships new image versions to the existing ECS services.

---

## 0. Prerequisites

- AWS account and **AWS CLI v2** configured (`aws configure`)
- **Docker**
- **Node 20+**, **Python 3.11+**, **JDK 21 + Maven** (only needed if you want to run locally; Docker builds don't need them)
- **Turso CLI**
- A **GitHub** account and `git` (only for section 6)
- The **Pulumi CLI** (only for section 8)

If you are on an Apple Silicon Mac, always build images with `--platform linux/amd64` (already included below), otherwise Fargate shows `exec format error`.

---

## 1. Turso setup

```bash
# install CLI (macOS / Linux / WSL)
curl -sSfL https://get.tur.so/install.sh | bash

turso auth login
turso db create tasks-db

# the two values every app needs
turso db show tasks-db --url          # libsql://tasks-db-<org>.turso.io
turso db tokens create tasks-db       # long JWT, keep it secret
```

Export them in your shell for local testing:

```bash
export TURSO_DATABASE_URL="libsql://tasks-db-<org>.turso.io"
export TURSO_AUTH_TOKEN="<token>"
```

Each app creates this table on startup, so you don't need to run anything by hand:

```sql
CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  description TEXT,
  done        INTEGER NOT NULL DEFAULT 0
);
```

Create the project folder:

```bash
mkdir turso-ecs && cd turso-ecs
mkdir node-tasks flask-tasks spring-tasks
```

---

## 2. Node.js + Express API

```
node-tasks/
├── package.json
├── index.js
├── Dockerfile
└── .dockerignore
```

### `node-tasks/package.json`

```json
{
  "name": "node-tasks",
  "version": "1.0.0",
  "main": "index.js",
  "scripts": { "start": "node index.js" },
  "dependencies": {
    "@libsql/client": "^0.14.0",
    "express": "^4.19.2"
  }
}
```

### `node-tasks/index.js`

```js
const express = require("express");
const { createClient } = require("@libsql/client");

const BASE = "/node";
const PORT = process.env.PORT || 3000;

const db = createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const toTask = (r) => ({
  id: Number(r.id),
  title: r.title,
  description: r.description,
  done: Number(r.done) === 1,
});

const app = express();
app.use(express.json());

app.get(`${BASE}/health`, (_req, res) => res.json({ status: "ok" }));

// READ all
app.get(`${BASE}/tasks`, async (_req, res) => {
  try {
    const rs = await db.execute("SELECT id, title, description, done FROM tasks ORDER BY id");
    res.json(rs.rows.map(toTask));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// READ one
app.get(`${BASE}/tasks/:id`, async (req, res) => {
  try {
    const rs = await db.execute({
      sql: "SELECT id, title, description, done FROM tasks WHERE id = ?",
      args: [Number(req.params.id)],
    });
    if (rs.rows.length === 0) return res.status(404).json({ error: "not found" });
    res.json(toTask(rs.rows[0]));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// CREATE
app.post(`${BASE}/tasks`, async (req, res) => {
  const { title, description = null } = req.body || {};
  if (!title) return res.status(400).json({ error: "title is required" });
  try {
    const rs = await db.execute({
      sql: "INSERT INTO tasks (title, description) VALUES (?, ?)",
      args: [title, description],
    });
    res.status(201).json({
      id: Number(rs.lastInsertRowid),
      title,
      description,
      done: false,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// UPDATE
app.put(`${BASE}/tasks/:id`, async (req, res) => {
  const { title, description = null, done = false } = req.body || {};
  if (!title) return res.status(400).json({ error: "title is required" });
  try {
    const rs = await db.execute({
      sql: "UPDATE tasks SET title = ?, description = ?, done = ? WHERE id = ?",
      args: [title, description, done ? 1 : 0, Number(req.params.id)],
    });
    if (rs.rowsAffected === 0) return res.status(404).json({ error: "not found" });
    res.json({ id: Number(req.params.id), title, description, done: !!done });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE
app.delete(`${BASE}/tasks/:id`, async (req, res) => {
  try {
    const rs = await db.execute({
      sql: "DELETE FROM tasks WHERE id = ?",
      args: [Number(req.params.id)],
    });
    if (rs.rowsAffected === 0) return res.status(404).json({ error: "not found" });
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function init() {
  await db.execute(`CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    done INTEGER NOT NULL DEFAULT 0
  )`);
  app.listen(PORT, "0.0.0.0", () => console.log(`node-tasks listening on ${PORT}`));
}

init().catch((e) => {
  console.error("startup failed", e);
  process.exit(1);
});
```

### `node-tasks/Dockerfile`

```dockerfile
FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV PORT=3000
EXPOSE 3000
CMD ["node", "index.js"]
```

### `node-tasks/.dockerignore`

```
node_modules
.env
```

### Run locally

```bash
cd node-tasks
npm install
npm start
# in another terminal:
curl -X POST localhost:3000/node/tasks -H "Content-Type: application/json" \
     -d '{"title":"first task","description":"from node"}'
curl localhost:3000/node/tasks
```

---

## 3. Flask API

```
flask-tasks/
├── requirements.txt
├── app.py
├── Dockerfile
└── .dockerignore
```

This uses the `libsql-client` Python package (sync API, talks to Turso over HTTPS). The URL must start with `https://`, so the app converts `libsql://` to `https://` automatically.

### `flask-tasks/requirements.txt`

```
flask==3.0.3
gunicorn==22.0.0
libsql-client==0.3.1
```

### `flask-tasks/app.py`

```python
import os

import libsql_client
from flask import Flask, jsonify, request

BASE = "/flask"

URL = os.environ["TURSO_DATABASE_URL"].replace("libsql://", "https://", 1)
TOKEN = os.environ["TURSO_AUTH_TOKEN"]

app = Flask(__name__)


def run(sql, args=None):
    """Execute one statement against Turso and return the result set."""
    with libsql_client.create_client_sync(url=URL, auth_token=TOKEN) as client:
        return client.execute(sql, args or [])


def to_task(row):
    return {
        "id": int(row[0]),
        "title": row[1],
        "description": row[2],
        "done": int(row[3]) == 1,
    }


def init_db():
    run(
        """CREATE TABLE IF NOT EXISTS tasks (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             description TEXT,
             done INTEGER NOT NULL DEFAULT 0
           )"""
    )


init_db()


@app.get(f"{BASE}/health")
def health():
    return jsonify(status="ok")


@app.get(f"{BASE}/tasks")
def list_tasks():
    rs = run("SELECT id, title, description, done FROM tasks ORDER BY id")
    return jsonify([to_task(r) for r in rs.rows])


@app.get(f"{BASE}/tasks/<int:task_id>")
def get_task(task_id):
    rs = run("SELECT id, title, description, done FROM tasks WHERE id = ?", [task_id])
    if not rs.rows:
        return jsonify(error="not found"), 404
    return jsonify(to_task(rs.rows[0]))


@app.post(f"{BASE}/tasks")
def create_task():
    data = request.get_json(silent=True) or {}
    title = data.get("title")
    if not title:
        return jsonify(error="title is required"), 400
    description = data.get("description")
    rs = run("INSERT INTO tasks (title, description) VALUES (?, ?)", [title, description])
    return (
        jsonify(id=rs.last_insert_rowid, title=title, description=description, done=False),
        201,
    )


@app.put(f"{BASE}/tasks/<int:task_id>")
def update_task(task_id):
    data = request.get_json(silent=True) or {}
    title = data.get("title")
    if not title:
        return jsonify(error="title is required"), 400
    description = data.get("description")
    done = 1 if data.get("done") else 0
    rs = run(
        "UPDATE tasks SET title = ?, description = ?, done = ? WHERE id = ?",
        [title, description, done, task_id],
    )
    if rs.rows_affected == 0:
        return jsonify(error="not found"), 404
    return jsonify(id=task_id, title=title, description=description, done=bool(done))


@app.delete(f"{BASE}/tasks/<int:task_id>")
def delete_task(task_id):
    rs = run("DELETE FROM tasks WHERE id = ?", [task_id])
    if rs.rows_affected == 0:
        return jsonify(error="not found"), 404
    return "", 204


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
```

### `flask-tasks/Dockerfile`

```dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 5000
CMD ["gunicorn", "-b", "0.0.0.0:5000", "-w", "2", "app:app"]
```

### `flask-tasks/.dockerignore`

```
__pycache__
venv
.env
```

### Run locally

```bash
cd flask-tasks
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
python app.py
# another terminal:
curl -X POST localhost:5000/flask/tasks -H "Content-Type: application/json" \
     -d '{"title":"first task","description":"from flask"}'
curl localhost:5000/flask/tasks
```

---

## 4. Spring Boot API

There is no mature, official Spring/JDBC driver for remote Turso, so this app talks to Turso's **HTTP API** (`POST /v2/pipeline`) with Spring's `RestClient`. It is a small amount of code and has no native dependencies.

```
spring-tasks/
├── pom.xml
├── Dockerfile
├── .dockerignore
└── src/main/
    ├── resources/application.properties
    └── java/com/example/tasks/
        ├── TasksApplication.java
        ├── TursoClient.java
        └── TaskController.java
```

### `spring-tasks/pom.xml`

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.3.5</version>
    <relativePath/>
  </parent>

  <groupId>com.example</groupId>
  <artifactId>spring-tasks</artifactId>
  <version>1.0.0</version>

  <properties>
    <java.version>21</java.version>
  </properties>

  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>
```

### `spring-tasks/src/main/resources/application.properties`

```properties
server.port=8080
turso.url=${TURSO_DATABASE_URL}
turso.token=${TURSO_AUTH_TOKEN}
```

### `spring-tasks/src/main/java/com/example/tasks/TasksApplication.java`

```java
package com.example.tasks;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TasksApplication {
    public static void main(String[] args) {
        SpringApplication.run(TasksApplication.class, args);
    }
}
```

### `spring-tasks/src/main/java/com/example/tasks/TursoClient.java`

```java
package com.example.tasks;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Component
public class TursoClient {

    public record Result(List<List<JsonNode>> rows, long lastInsertRowid, long affectedRows) {}

    private final RestClient http;

    public TursoClient(@Value("${turso.url}") String url, @Value("${turso.token}") String token) {
        String base = url.replaceFirst("^libsql://", "https://");
        this.http = RestClient.builder()
                .baseUrl(base)
                .defaultHeader("Authorization", "Bearer " + token)
                .build();
    }

    @PostConstruct
    void init() {
        execute("""
                CREATE TABLE IF NOT EXISTS tasks (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  title TEXT NOT NULL,
                  description TEXT,
                  done INTEGER NOT NULL DEFAULT 0
                )""", List.of());
    }

    public Result execute(String sql, List<Object> args) {
        List<Map<String, Object>> encoded = new ArrayList<>();
        for (Object a : args) encoded.add(encode(a));

        Map<String, Object> stmt = new LinkedHashMap<>();
        stmt.put("sql", sql);
        stmt.put("args", encoded);

        Map<String, Object> body = Map.of("requests", List.of(
                Map.of("type", "execute", "stmt", stmt),
                Map.of("type", "close")));

        JsonNode root = http.post()
                .uri("/v2/pipeline")
                .body(body)
                .retrieve()
                .body(JsonNode.class);

        JsonNode first = root.path("results").get(0);
        if ("error".equals(first.path("type").asText())) {
            throw new IllegalStateException(first.path("error").path("message").asText("turso error"));
        }

        JsonNode result = first.path("response").path("result");
        List<List<JsonNode>> rows = new ArrayList<>();
        for (JsonNode row : result.path("rows")) {
            List<JsonNode> cells = new ArrayList<>();
            row.forEach(cells::add);
            rows.add(cells);
        }
        long lastId = result.path("last_insert_rowid").asLong(0);
        long affected = result.path("affected_row_count").asLong(0);
        return new Result(rows, lastId, affected);
    }

    private static Map<String, Object> encode(Object a) {
        if (a == null) return Map.of("type", "null");
        if (a instanceof Boolean b) return Map.of("type", "integer", "value", b ? "1" : "0");
        if (a instanceof Number n) return Map.of("type", "integer", "value", String.valueOf(n.longValue()));
        return Map.of("type", "text", "value", a.toString());
    }

    /** Cell helpers: Turso returns {"type": "...", "value": "..."} for each cell. */
    public static String text(JsonNode cell) {
        return "null".equals(cell.path("type").asText()) ? null : cell.path("value").asText();
    }

    public static long number(JsonNode cell) {
        return Long.parseLong(cell.path("value").asText("0"));
    }
}
```

### `spring-tasks/src/main/java/com/example/tasks/TaskController.java`

```java
package com.example.tasks;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.util.Arrays;
import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/spring")
public class TaskController {

    public record TaskRequest(String title, String description, Boolean done) {}

    public record Task(long id, String title, String description, boolean done) {}

    private final TursoClient turso;

    public TaskController(TursoClient turso) {
        this.turso = turso;
    }

    private static Task toTask(List<JsonNode> r) {
        return new Task(
                TursoClient.number(r.get(0)),
                TursoClient.text(r.get(1)),
                TursoClient.text(r.get(2)),
                TursoClient.number(r.get(3)) == 1);
    }

    @GetMapping("/health")
    public Map<String, String> health() {
        return Map.of("status", "ok");
    }

    @GetMapping("/tasks")
    public List<Task> list() {
        var rs = turso.execute("SELECT id, title, description, done FROM tasks ORDER BY id", List.of());
        return rs.rows().stream().map(TaskController::toTask).toList();
    }

    @GetMapping("/tasks/{id}")
    public Task get(@PathVariable long id) {
        var rs = turso.execute("SELECT id, title, description, done FROM tasks WHERE id = ?", List.of(id));
        if (rs.rows().isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "not found");
        return toTask(rs.rows().get(0));
    }

    @PostMapping("/tasks")
    @ResponseStatus(HttpStatus.CREATED)
    public Task create(@RequestBody TaskRequest req) {
        if (req.title() == null || req.title().isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "title is required");
        var rs = turso.execute(
                "INSERT INTO tasks (title, description) VALUES (?, ?)",
                Arrays.asList(req.title(), req.description()));
        return new Task(rs.lastInsertRowid(), req.title(), req.description(), false);
    }

    @PutMapping("/tasks/{id}")
    public Task update(@PathVariable long id, @RequestBody TaskRequest req) {
        if (req.title() == null || req.title().isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "title is required");
        boolean done = Boolean.TRUE.equals(req.done());
        var rs = turso.execute(
                "UPDATE tasks SET title = ?, description = ?, done = ? WHERE id = ?",
                Arrays.asList(req.title(), req.description(), done, id));
        if (rs.affectedRows() == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "not found");
        return new Task(id, req.title(), req.description(), done);
    }

    @DeleteMapping("/tasks/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(@PathVariable long id) {
        var rs = turso.execute("DELETE FROM tasks WHERE id = ?", List.of(id));
        if (rs.affectedRows() == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "not found");
    }
}
```

### `spring-tasks/Dockerfile`

```dockerfile
# ---- build stage ----
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build
COPY pom.xml .
RUN mvn -q dependency:go-offline
COPY src ./src
RUN mvn -q package -DskipTests

# ---- run stage ----
FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /build/target/spring-tasks-1.0.0.jar app.jar
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-jar", "app.jar"]
```

### `spring-tasks/.dockerignore`

```
target
.idea
*.iml
```

### Run locally

```bash
cd spring-tasks
mvn spring-boot:run
# another terminal:
curl -X POST localhost:8080/spring/tasks -H "Content-Type: application/json" \
     -d '{"title":"first task","description":"from spring"}'
curl localhost:8080/spring/tasks
```

All three apps write to the same `tasks` table, so a task created by one shows up in the others.

### Optional: test all three images together with Docker locally

```bash
docker build -t node-tasks   ./node-tasks
docker build -t flask-tasks  ./flask-tasks
docker build -t spring-tasks ./spring-tasks

docker run --rm -p 3000:3000 -e TURSO_DATABASE_URL -e TURSO_AUTH_TOKEN node-tasks
```

---

## 5. Deploy with the AWS Console (GUI)

This section builds exactly the same setup as the CLI section, by clicking. Set the region selector (top right of the console) to **Asia Pacific (Mumbai) ap-south-1**, or whichever region you prefer, and keep it the same for every step. Mixing regions is the most common reason a resource "doesn't show up".

The only step that is not clickable is pushing the Docker images (5.3); that needs Docker on your machine.

### 5.1 Create the VPC (2 public + 2 private subnets + NAT)

The console has a wizard that creates everything in one go.

1. Open **VPC** > **Your VPCs** > **Create VPC**.
2. Choose **VPC and more**.
3. Fill in:
   - **Name tag auto-generation**: tick it, value `turso`
   - **IPv4 CIDR block**: `10.0.0.0/16`
   - **Number of Availability Zones**: `2`
   - **Number of public subnets**: `2`
   - **Number of private subnets**: `2`
   - Expand **Customize subnets CIDR blocks** and set: public `10.0.1.0/24` and `10.0.2.0/24`, private `10.0.11.0/24` and `10.0.12.0/24`
   - **NAT gateways ($)**: `In 1 AZ`
   - **VPC endpoints**: `None`
   - **DNS options**: tick both *Enable DNS hostnames* and *Enable DNS resolution*
4. Click **Create VPC** and wait until all steps show a green tick (the NAT gateway takes a minute or two).

The wizard creates the Internet Gateway, the Elastic IP, the NAT gateway **in a public subnet**, one public route table and one route table per private subnet.

**Verify the routing** (this is the part worth understanding):

- **VPC** > **Route tables**, select the public one (name ends in `rtb-public`), open the **Routes** tab: `0.0.0.0/0` points to an `igw-...`.
- Select a private one (name contains `rtb-private`), **Routes** tab: `0.0.0.0/0` points to a `nat-...`.
- **VPC** > **NAT gateways**, open the NAT and check its subnet is one of the **public** subnets.

Note the VPC ID and the four subnet IDs, you will pick them from dropdowns later.

### 5.2 Security groups

**EC2** > **Security Groups** > **Create security group**. Create two, both in the VPC `turso-vpc`.

| Name | Inbound rules | Outbound |
|------|---------------|----------|
| `turso-alb-sg` | HTTP, TCP 80, source **Anywhere-IPv4** (`0.0.0.0/0`) | leave default (all traffic) |
| `turso-ecs-sg` | Custom TCP `3000`, `5000` and `8080`, each with source = **`turso-alb-sg`** (choose the security group, not a CIDR) | leave default (all traffic) |

Create `turso-alb-sg` first, because `turso-ecs-sg` refers to it. The default outbound rule is what lets the tasks reach ECR, Secrets Manager and Turso through the NAT.

### 5.3 ECR repositories and pushing the images

1. **ECR** > **Private registry** > **Repositories** > **Create repository**.
2. Visibility **Private**, name `node-tasks`. Enable **Scan on push** if you want. Create.
3. Repeat for `flask-tasks` and `spring-tasks`.
4. Open a repository and click **View push commands**. The console shows the exact commands for your account. They are the same as below.

On your machine, from the `turso-ecs` folder:

```bash
export REGION=ap-south-1
export ACCOUNT_ID=<your-12-digit-account-id>
export ECR=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com

aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ECR

docker build --platform linux/amd64 -t $ECR/node-tasks:v1   ./node-tasks
docker build --platform linux/amd64 -t $ECR/flask-tasks:v1  ./flask-tasks
docker build --platform linux/amd64 -t $ECR/spring-tasks:v1 ./spring-tasks

docker push $ECR/node-tasks:v1
docker push $ECR/flask-tasks:v1
docker push $ECR/spring-tasks:v1
```

Refresh each repository in the console, you should see an image tagged `v1`. Copy each **Image URI**, you need it in 5.8.

### 5.4 Store the Turso credentials in Secrets Manager

1. **Secrets Manager** > **Store a new secret**.
2. Secret type: **Other type of secret**.
3. **Key/value pairs**, add two rows:
   - `TURSO_DATABASE_URL` = `libsql://tasks-db-<org>.turso.io`
   - `TURSO_AUTH_TOKEN` = your token
4. Next. Secret name: `turso/credentials`. Next, keep rotation off, Next, **Store**.
5. Open the secret and copy the **Secret ARN**. You need it in 5.5 and 5.8.

### 5.5 IAM task execution role

This is the role ECS itself uses to pull images, write logs and fetch the secret.

1. **IAM** > **Roles** > **Create role**.
2. Trusted entity type: **AWS service**. Use case: **Elastic Container Service**, then the option **Elastic Container Service Task**. Next.
3. Attach the policy **AmazonECSTaskExecutionRolePolicy**. Next.
4. Role name: `tursoEcsExecutionRole`. Create role.
5. Open the new role > **Permissions** tab > **Add permissions** > **Create inline policy** > **JSON** tab, paste (replace the ARN with your secret's ARN):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["secretsmanager:GetSecretValue"],
       "Resource": "arn:aws:secretsmanager:ap-south-1:<ACCOUNT_ID>:secret:turso/credentials-XXXXXX"
     }]
   }
   ```

6. Name it `read-turso-secret` and create it.

### 5.6 CloudWatch log groups

**CloudWatch** > **Logs** > **Log management** > **Create log group**. Create three: `/ecs/node-tasks`, `/ecs/flask-tasks`, `/ecs/spring-tasks` (retention 1 or 2 weeks is plenty).

They are created up front because the execution role does not have permission to create log groups itself.

### 5.7 ECS cluster

1. **ECS** > **Clusters** > **Create cluster**.
2. Cluster name: `turso-cluster`.
3. Infrastructure: keep only **AWS Fargate (serverless)** ticked.
4. Create.

### 5.8 Task definitions (one per app)

**ECS** > **Task definitions** > **Create new task definition**. Repeat the following three times with the values in the table.

**Task definition configuration**

- **Task definition family**: `node-tasks`
- **Launch type**: **AWS Fargate**
- **OS/Architecture**: `Linux/X86_64`
- **CPU**: `.5 vCPU`, **Memory**: `1 GB`
- **Task role**: none
- **Task execution role**: `tursoEcsExecutionRole`

**Container - 1**

- **Name**: `node-tasks`
- **Image URI**: the URI from 5.3, for example `<account>.dkr.ecr.ap-south-1.amazonaws.com/node-tasks:v1`
- **Container port**: `3000`, protocol `TCP`
- **Environment variables**: click **Add environment variable** twice and set **Type** to **ValueFrom** (not Value):

  | Key | Type | Value |
  |-----|------|-------|
  | `TURSO_DATABASE_URL` | ValueFrom | `<secret-arn>:TURSO_DATABASE_URL::` |
  | `TURSO_AUTH_TOKEN` | ValueFrom | `<secret-arn>:TURSO_AUTH_TOKEN::` |

  The trailing `::` is required. Format is `secretArn:jsonKey:versionStage:versionId`, and the last two are left empty.
- **Logging**: tick **Use log collection**, driver `awslogs`, and make sure `awslogs-group` is `/ecs/node-tasks`, `awslogs-region` is your region, `awslogs-stream-prefix` is `ecs`.

Click **Create**.

| Family / container name | Image | Container port | Log group |
|-------------------------|-------|----------------|-----------|
| `node-tasks` | `.../node-tasks:v1` | 3000 | `/ecs/node-tasks` |
| `flask-tasks` | `.../flask-tasks:v1` | 5000 | `/ecs/flask-tasks` |
| `spring-tasks` | `.../spring-tasks:v1` | 8080 | `/ecs/spring-tasks` |

### 5.9 Target groups and the Application Load Balancer

**Target groups first** (EC2 > Target Groups > Create target group). Three of them:

1. **Target type**: **IP addresses** (required for Fargate).
2. **Target group name**: `node-tg`. Protocol **HTTP**, port `3000`. VPC `turso-vpc`.
3. **Health checks**: path `/node/health`. Under **Advanced health check settings** set healthy threshold `2`, unhealthy threshold `3`, interval `20` seconds.
4. Next. On the *Register targets* page **do not register anything**, ECS does that. Click **Create target group**.

Repeat for `flask-tg` (port `5000`, path `/flask/health`) and `spring-tg` (port `8080`, path `/spring/health`).

**Then the load balancer** (EC2 > Load Balancers > Create load balancer > **Application Load Balancer**):

1. **Name**: `turso-alb`. **Scheme**: Internet-facing. **IP address type**: IPv4.
2. **VPC**: `turso-vpc`. **Mappings**: tick both Availability Zones and choose the **public** subnet in each.
3. **Security groups**: remove the default one and select `turso-alb-sg`.
4. **Listeners and routing**: HTTP, port 80. For the **default action** choose **Return fixed response** (response code `404`, content type `text/plain`, body `not found`) if your console offers it. If it only offers *Forward to target groups*, pick `node-tg` for now and change the default action later.
5. Create load balancer.

**Add the path rules:**

1. Open `turso-alb` > **Listeners and rules** tab > click the `HTTP:80` listener > **Rules** tab > **Add rule**.
2. Name `node`. Condition: **Path**, value `/node/*`. Action: **Forward to target groups** > `node-tg`. Priority `10`. Create.
3. Repeat: `/flask/*` to `flask-tg` with priority `20`, and `/spring/*` to `spring-tg` with priority `30`.

If you had to use a forward action as the default, edit the default rule now and set it to the fixed 404 response.

Copy the ALB **DNS name** from the load balancer's summary. It looks like `turso-alb-123456789.ap-south-1.elb.amazonaws.com`.

### 5.10 ECS services (tasks in the private subnets)

**ECS** > **Clusters** > `turso-cluster` > **Services** tab > **Create**. Repeat three times.

**Environment**

- **Compute options**: **Launch type**, **Launch type** = `FARGATE`, **Platform version** = `LATEST`

**Deployment configuration**

- **Application type**: **Service**
- **Family**: `node-tasks`, **Revision**: latest
- **Service name**: `node-tasks`
- **Desired tasks**: `2`

**Networking**

- **VPC**: `turso-vpc`
- **Subnets**: keep **only the two private subnets**. Remove the public ones.
- **Security group**: *Use an existing security group*, choose `turso-ecs-sg` and remove `default`.
- **Public IP**: **turned off**

**Load balancing**

- **Load balancer type**: Application Load Balancer
- **Use an existing load balancer**: `turso-alb`
- **Container to load balance**: `node-tasks 3000:3000`
- **Listener**: *Use an existing listener*, `80:HTTP`
- **Target group**: *Use an existing target group*, `node-tg`
- Expand the health check settings and set **Health check grace period** to `90` seconds.

Click **Create**. Repeat with `flask-tasks` (`flask-tg`, port 5000) and `spring-tasks` (`spring-tg`, port 8080).

### 5.11 Check it works

- **ECS** > cluster > each service should reach **Running 2/2**. If a service is stuck, open it and check the **Events** and **Logs** tabs.
- **EC2** > **Target Groups** > open each one > **Targets** tab, both should show **Healthy**.
- Test from your terminal, using your ALB DNS name:

```bash
export ALB_DNS=turso-alb-123456789.ap-south-1.elb.amazonaws.com

for S in node flask spring; do
  curl -s -X POST http://$ALB_DNS/$S/tasks -H "Content-Type: application/json" \
       -d "{\"title\":\"hello from $S\",\"description\":\"deployed from console\"}"
  echo
done

curl -s http://$ALB_DNS/node/tasks
```

### 5.12 Shipping a new version from the console

1. Build and push a new tag, for example `:v2` (commands in 5.3).
2. **ECS** > **Task definitions** > `node-tasks` > the latest revision > **Create new revision**. Change the **Image URI** tag to `v2`. Create.
3. **ECS** > cluster > service `node-tasks` > **Update service**. Keep the family, choose the new **Revision**, and click **Update**. ECS rolls the tasks one by one.

Section 6 automates exactly these three steps.

---

## 6. Automate deployments with GitHub Actions

Every push to `main` will: build the three Docker images, push them to ECR tagged with the commit SHA, register a new ECS task definition revision pointing at that image, and update the service. You never run `docker push` by hand again.

**Prerequisite:** the infrastructure from section 5, 7 or 8 already exists (VPC, ALB, ECR repos, ECS cluster and the three services). The pipeline only ships new image versions, it does not create infrastructure.

Authentication uses **OIDC**: GitHub proves its identity to AWS and gets short-lived credentials. There are no long-lived AWS access keys stored in GitHub.

### 6.1 Put the project in a GitHub repository

```bash
cd turso-ecs

cat > .gitignore <<'EOF'
node_modules
venv
__pycache__
target
.env
EOF

git init
git add .
git commit -m "turso task apis"
git branch -M main
git remote add origin git@github.com:<your-user>/<your-repo>.git
git push -u origin main
```

The repo layout the workflow expects:

```
turso-ecs/
├── .github/workflows/deploy.yml
├── node-tasks/
├── flask-tasks/
└── spring-tasks/
```

### 6.2 Let GitHub assume an AWS role (OIDC)

**Step 1: add GitHub as an identity provider (once per AWS account).**

- Console: **IAM** > **Identity providers** > **Add provider** > **OpenID Connect**. Provider URL `https://token.actions.githubusercontent.com`, Audience `sts.amazonaws.com`. Add provider.
- CLI:

  ```bash
  aws iam create-open-id-connect-provider \
    --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com
  ```

If AWS says the provider already exists, skip this step.

**Step 2: create the role the workflow will assume.**

Create `github-trust.json` (replace the account ID, GitHub user and repo name):

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
      "StringLike":   { "token.actions.githubusercontent.com:sub": "repo:<GITHUB_USER>/<REPO>:ref:refs/heads/main" }
    }
  }]
}
```

The `sub` condition is what restricts the role to your repo and your `main` branch. Without it, any GitHub repository could assume the role.

Create `github-deploy-policy.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage"
      ],
      "Resource": "arn:aws:ecr:<REGION>:<ACCOUNT_ID>:repository/*-tasks"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ecs:DescribeTaskDefinition",
        "ecs:RegisterTaskDefinition",
        "ecs:DescribeServices",
        "ecs:UpdateService"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/tursoEcsExecutionRole",
      "Condition": { "StringEquals": { "iam:PassedToService": "ecs-tasks.amazonaws.com" } }
    }
  ]
}
```

`iam:PassRole` is needed because registering a task definition hands the execution role to ECS.

Create the role:

- CLI:

  ```bash
  aws iam create-role --role-name github-actions-turso-deploy \
    --assume-role-policy-document file://github-trust.json
  aws iam put-role-policy --role-name github-actions-turso-deploy \
    --policy-name deploy --policy-document file://github-deploy-policy.json
  aws iam get-role --role-name github-actions-turso-deploy --query Role.Arn --output text
  ```

- Console: **IAM** > **Roles** > **Create role** > **Custom trust policy**, paste `github-trust.json`, skip the permission step, name it `github-actions-turso-deploy`, create. Then open the role > **Add permissions** > **Create inline policy** > **JSON**, paste `github-deploy-policy.json`, name it `deploy`.

Copy the **role ARN**.

### 6.3 Add the role ARN to GitHub

In the repo: **Settings** > **Secrets and variables** > **Actions** > **New repository secret**.

- Name: `AWS_ROLE_ARN`
- Value: the role ARN from above

No other secrets are needed. The Turso credentials stay in AWS Secrets Manager and never pass through GitHub.

### 6.4 The workflow

Create `.github/workflows/deploy.yml`:

```yaml
name: deploy

on:
  push:
    branches: [main]
    paths:
      - "node-tasks/**"
      - "flask-tasks/**"
      - "spring-tasks/**"
      - ".github/workflows/deploy.yml"
  workflow_dispatch:

permissions:
  id-token: write   # needed to request the OIDC token
  contents: read

env:
  AWS_REGION: ap-south-1
  ECS_CLUSTER: turso-cluster

jobs:
  deploy:
    name: deploy ${{ matrix.app }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        app: [node, flask, spring]

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Configure AWS credentials (OIDC)
        uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ secrets.AWS_ROLE_ARN }}
          aws-region: ${{ env.AWS_REGION }}

      - name: Login to Amazon ECR
        id: ecr
        uses: aws-actions/amazon-ecr-login@v2

      - name: Build and push image
        id: build
        env:
          REGISTRY: ${{ steps.ecr.outputs.registry }}
          REPOSITORY: ${{ matrix.app }}-tasks
          IMAGE_TAG: ${{ github.sha }}
        run: |
          docker build --platform linux/amd64 \
            -t "$REGISTRY/$REPOSITORY:$IMAGE_TAG" \
            -t "$REGISTRY/$REPOSITORY:latest" \
            "./$REPOSITORY"
          docker push "$REGISTRY/$REPOSITORY:$IMAGE_TAG"
          docker push "$REGISTRY/$REPOSITORY:latest"
          echo "image=$REGISTRY/$REPOSITORY:$IMAGE_TAG" >> "$GITHUB_OUTPUT"

      - name: Download the current task definition
        run: |
          aws ecs describe-task-definition \
            --task-definition "${{ matrix.app }}-tasks" \
            --query taskDefinition > task-definition.json

      - name: Put the new image into the task definition
        id: render
        uses: aws-actions/amazon-ecs-render-task-definition@v1
        with:
          task-definition: task-definition.json
          container-name: ${{ matrix.app }}-tasks
          image: ${{ steps.build.outputs.image }}

      - name: Deploy to ECS
        uses: aws-actions/amazon-ecs-deploy-task-definition@v2
        with:
          task-definition: ${{ steps.render.outputs.task-definition }}
          service: ${{ matrix.app }}-tasks
          cluster: ${{ env.ECS_CLUSTER }}
          wait-for-service-stability: true
```

What each part does:

- `matrix.app` runs the same job three times in parallel, once for `node`, `flask` and `spring`.
- The image is tagged with the **commit SHA**, so every deploy is traceable and you can roll back to an older SHA.
- Instead of keeping task definition JSON in git, the job downloads the live definition, swaps only the image, and registers it as a new revision. Secrets, ports and logging stay as you configured them.
- `wait-for-service-stability: true` makes the job fail if the new tasks never become healthy.
- All three apps redeploy on any change under the three folders. That is fine for a demo. If you want per-app deploys, split the paths into three workflows or add a path filter step such as `dorny/paths-filter`.

### 6.5 Try it

```bash
# make any change, for example edit a comment in node-tasks/index.js
git add -A
git commit -m "trigger deploy"
git push
```

Open the repo's **Actions** tab, you will see three parallel jobs. When they finish, the ECS services show a new task definition revision and the old tasks drain away. You can also run it manually from **Actions** > **deploy** > **Run workflow**.

### 6.6 If you created the infrastructure with Pulumi

Pulumi owns the task definition in that case, so a deploy from GitHub Actions makes the Pulumi state drift from reality. Either let Pulumi be the only thing that deploys (bump `imageTag` and run `pulumi up`), or mark the services with `ignoreChanges: ["taskDefinition"]` in the Pulumi program and let GitHub Actions own the image version.

---

## 7. Deploy with the AWS CLI

This is the same infrastructure as section 5, created from the terminal, so every step is copy-pasteable. Run it in **one terminal session** (it relies on shell variables). If you close the terminal, re-run the variable block and re-export the IDs you need.

### 7.1 Variables

```bash
export REGION=ap-south-1
export AWS_DEFAULT_REGION=$REGION
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export ECR=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com
export AZ_A=${REGION}a
export AZ_B=${REGION}b
```

### 7.2 Custom VPC: 2 public + 2 private subnets

```bash
# VPC
VPC_ID=$(aws ec2 create-vpc --cidr-block 10.0.0.0/16 \
  --tag-specifications 'ResourceType=vpc,Tags=[{Key=Name,Value=turso-vpc}]' \
  --query Vpc.VpcId --output text)
aws ec2 modify-vpc-attribute --vpc-id $VPC_ID --enable-dns-hostnames
aws ec2 modify-vpc-attribute --vpc-id $VPC_ID --enable-dns-support

# Subnets
PUB_A=$(aws ec2 create-subnet --vpc-id $VPC_ID --cidr-block 10.0.1.0/24 --availability-zone $AZ_A \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=public-a}]' --query Subnet.SubnetId --output text)
PUB_B=$(aws ec2 create-subnet --vpc-id $VPC_ID --cidr-block 10.0.2.0/24 --availability-zone $AZ_B \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=public-b}]' --query Subnet.SubnetId --output text)
PRIV_A=$(aws ec2 create-subnet --vpc-id $VPC_ID --cidr-block 10.0.11.0/24 --availability-zone $AZ_A \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=private-a}]' --query Subnet.SubnetId --output text)
PRIV_B=$(aws ec2 create-subnet --vpc-id $VPC_ID --cidr-block 10.0.12.0/24 --availability-zone $AZ_B \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=private-b}]' --query Subnet.SubnetId --output text)

# Internet gateway for the public subnets
IGW_ID=$(aws ec2 create-internet-gateway \
  --tag-specifications 'ResourceType=internet-gateway,Tags=[{Key=Name,Value=turso-igw}]' \
  --query InternetGateway.InternetGatewayId --output text)
aws ec2 attach-internet-gateway --internet-gateway-id $IGW_ID --vpc-id $VPC_ID

# Public route table: 0.0.0.0/0 -> IGW
PUB_RT=$(aws ec2 create-route-table --vpc-id $VPC_ID \
  --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=public-rt}]' \
  --query RouteTable.RouteTableId --output text)
aws ec2 create-route --route-table-id $PUB_RT --destination-cidr-block 0.0.0.0/0 --gateway-id $IGW_ID
aws ec2 associate-route-table --route-table-id $PUB_RT --subnet-id $PUB_A
aws ec2 associate-route-table --route-table-id $PUB_RT --subnet-id $PUB_B

# NAT gateway (lives in a PUBLIC subnet, gives private subnets outbound internet)
EIP_ALLOC=$(aws ec2 allocate-address --domain vpc --query AllocationId --output text)
NAT_ID=$(aws ec2 create-nat-gateway --subnet-id $PUB_A --allocation-id $EIP_ALLOC \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=turso-nat}]' \
  --query NatGateway.NatGatewayId --output text)
echo "waiting for NAT gateway..."
aws ec2 wait nat-gateway-available --nat-gateway-ids $NAT_ID

# Private route table: 0.0.0.0/0 -> NAT
PRIV_RT=$(aws ec2 create-route-table --vpc-id $VPC_ID \
  --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=private-rt}]' \
  --query RouteTable.RouteTableId --output text)
aws ec2 create-route --route-table-id $PRIV_RT --destination-cidr-block 0.0.0.0/0 --nat-gateway-id $NAT_ID
aws ec2 associate-route-table --route-table-id $PRIV_RT --subnet-id $PRIV_A
aws ec2 associate-route-table --route-table-id $PRIV_RT --subnet-id $PRIV_B
```

> For production-grade high availability you would create a second NAT gateway in `public-b` with its own private route table for `private-b`. One NAT is fine for learning and keeps cost down.

### 7.3 Security groups

```bash
# ALB: open to the internet on 80
ALB_SG=$(aws ec2 create-security-group --group-name turso-alb-sg \
  --description "ALB" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr 0.0.0.0/0

# ECS tasks: only accept traffic from the ALB, on the three app ports
ECS_SG=$(aws ec2 create-security-group --group-name turso-ecs-sg \
  --description "ECS tasks" --vpc-id $VPC_ID --query GroupId --output text)
for P in 3000 5000 8080; do
  aws ec2 authorize-security-group-ingress --group-id $ECS_SG --protocol tcp --port $P --source-group $ALB_SG
done
```

Outbound is open by default on both groups, which the tasks need for ECR, Secrets Manager, CloudWatch and Turso.

### 7.4 ECR repositories, build and push

```bash
for R in node-tasks flask-tasks spring-tasks; do
  aws ecr create-repository --repository-name $R --image-scanning-configuration scanOnPush=true
done

aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ECR

docker build --platform linux/amd64 -t $ECR/node-tasks:v1   ./node-tasks
docker build --platform linux/amd64 -t $ECR/flask-tasks:v1  ./flask-tasks
docker build --platform linux/amd64 -t $ECR/spring-tasks:v1 ./spring-tasks

docker push $ECR/node-tasks:v1
docker push $ECR/flask-tasks:v1
docker push $ECR/spring-tasks:v1
```

### 7.5 Store the Turso credentials in Secrets Manager

```bash
SECRET_ARN=$(aws secretsmanager create-secret --name turso/credentials \
  --secret-string "{\"TURSO_DATABASE_URL\":\"$TURSO_DATABASE_URL\",\"TURSO_AUTH_TOKEN\":\"$TURSO_AUTH_TOKEN\"}" \
  --query ARN --output text)
echo $SECRET_ARN
```

### 7.6 IAM task execution role

The execution role is what ECS itself uses to pull from ECR, write logs and fetch the secret.

```bash
cat > trust.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ecs-tasks.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
EOF

aws iam create-role --role-name tursoEcsExecutionRole --assume-role-policy-document file://trust.json
aws iam attach-role-policy --role-name tursoEcsExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy

cat > secret-policy.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["secretsmanager:GetSecretValue"],
    "Resource": "$SECRET_ARN"
  }]
}
EOF
aws iam put-role-policy --role-name tursoEcsExecutionRole \
  --policy-name read-turso-secret --policy-document file://secret-policy.json

EXEC_ROLE_ARN=arn:aws:iam::$ACCOUNT_ID:role/tursoEcsExecutionRole
```

### 7.7 CloudWatch log groups and ECS cluster

```bash
for S in node flask spring; do
  aws logs create-log-group --log-group-name /ecs/$S-tasks
done

aws ecs create-cluster --cluster-name turso-cluster
```

### 7.8 Task definitions

One helper function writes and registers a task definition for each app.

```bash
register_td () {
  NAME=$1; PORT=$2
  cat > td-$NAME.json <<EOF
{
  "family": "$NAME-tasks",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "512",
  "memory": "1024",
  "executionRoleArn": "$EXEC_ROLE_ARN",
  "runtimePlatform": { "cpuArchitecture": "X86_64", "operatingSystemFamily": "LINUX" },
  "containerDefinitions": [{
    "name": "$NAME-tasks",
    "image": "$ECR/$NAME-tasks:v1",
    "essential": true,
    "portMappings": [{ "containerPort": $PORT, "protocol": "tcp" }],
    "secrets": [
      { "name": "TURSO_DATABASE_URL", "valueFrom": "$SECRET_ARN:TURSO_DATABASE_URL::" },
      { "name": "TURSO_AUTH_TOKEN",   "valueFrom": "$SECRET_ARN:TURSO_AUTH_TOKEN::" }
    ],
    "logConfiguration": {
      "logDriver": "awslogs",
      "options": {
        "awslogs-group": "/ecs/$NAME-tasks",
        "awslogs-region": "$REGION",
        "awslogs-stream-prefix": "ecs"
      }
    }
  }]
}
EOF
  aws ecs register-task-definition --cli-input-json file://td-$NAME.json > /dev/null
}

register_td node   3000
register_td flask  5000
register_td spring 8080
```

### 7.9 Application Load Balancer, target groups, path rules

```bash
# ALB in the two public subnets
ALB_ARN=$(aws elbv2 create-load-balancer --name turso-alb \
  --subnets $PUB_A $PUB_B --security-groups $ALB_SG \
  --scheme internet-facing --type application \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)
ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN \
  --query 'LoadBalancers[0].DNSName' --output text)

# Target groups (target-type ip is required for Fargate/awsvpc)
mk_tg () {
  aws elbv2 create-target-group --name $1-tg --protocol HTTP --port $2 \
    --vpc-id $VPC_ID --target-type ip \
    --health-check-path /$1/health --health-check-interval-seconds 20 \
    --healthy-threshold-count 2 --unhealthy-threshold-count 3 \
    --query 'TargetGroups[0].TargetGroupArn' --output text
}
NODE_TG=$(mk_tg node 3000)
FLASK_TG=$(mk_tg flask 5000)
SPRING_TG=$(mk_tg spring 8080)

# Listener: default 404, then forward by path
LISTENER_ARN=$(aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 \
  --default-actions '[{"Type":"fixed-response","FixedResponseConfig":{"StatusCode":"404","ContentType":"text/plain","MessageBody":"not found"}}]' \
  --query 'Listeners[0].ListenerArn' --output text)

aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 10 \
  --conditions Field=path-pattern,Values='/node/*'   --actions Type=forward,TargetGroupArn=$NODE_TG   > /dev/null
aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 20 \
  --conditions Field=path-pattern,Values='/flask/*'  --actions Type=forward,TargetGroupArn=$FLASK_TG  > /dev/null
aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 30 \
  --conditions Field=path-pattern,Values='/spring/*' --actions Type=forward,TargetGroupArn=$SPRING_TG > /dev/null
```

### 7.10 ECS services (tasks run in the private subnets)

```bash
mk_service () {
  NAME=$1; PORT=$2; TG=$3
  aws ecs create-service --cluster turso-cluster \
    --service-name $NAME-tasks --task-definition $NAME-tasks \
    --desired-count 2 --launch-type FARGATE \
    --network-configuration "awsvpcConfiguration={subnets=[$PRIV_A,$PRIV_B],securityGroups=[$ECS_SG],assignPublicIp=DISABLED}" \
    --load-balancers "targetGroupArn=$TG,containerName=$NAME-tasks,containerPort=$PORT" \
    --health-check-grace-period-seconds 90 > /dev/null
}

mk_service node   3000 $NODE_TG
mk_service flask  5000 $FLASK_TG
mk_service spring 8080 $SPRING_TG

aws ecs wait services-stable --cluster turso-cluster \
  --services node-tasks flask-tasks spring-tasks
echo "ALB: http://$ALB_DNS"
```

If `create-service` complains about a missing service-linked role, run `aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com` once and retry.

### 7.11 Test

```bash
for S in node flask spring; do
  echo "== $S"
  curl -s -X POST http://$ALB_DNS/$S/tasks -H "Content-Type: application/json" \
       -d "{\"title\":\"hello from $S\",\"description\":\"deployed on ECS\"}"
  echo
done

curl -s http://$ALB_DNS/node/tasks      # should list tasks created by all three
curl -s -X PUT http://$ALB_DNS/flask/tasks/1 -H "Content-Type: application/json" \
     -d '{"title":"hello from node","description":"updated","done":true}'
curl -s -X DELETE -i http://$ALB_DNS/spring/tasks/2
```

---

## 8. Deploy with Pulumi (Infrastructure as Code)

This builds the same architecture as sections 5 and 7, but from one TypeScript program. Pulumi also builds the three Docker images and pushes them to ECR, so a single `pulumi up` takes you from nothing to a working ALB URL.

Use this **instead of** sections 5 and 7, not in addition. They create the same resource names.

### 8.1 Install and log in

```bash
# Pulumi CLI
curl -fsSL https://get.pulumi.com | sh
# restart your shell, or: export PATH=$PATH:$HOME/.pulumi/bin

# Where state is stored. Pulumi Cloud (free for individuals):
pulumi login
# or keep state on your own disk:
# pulumi login --local
```

You also need AWS credentials in your shell (`aws configure` or SSO) and Docker running, because Pulumi calls Docker to build the images.

### 8.2 Create the project

```bash
cd turso-ecs
mkdir infra && cd infra

pulumi new aws-typescript --name turso-ecs --stack dev --yes
npm install @pulumi/docker-build

pulumi config set aws:region ap-south-1
pulumi config set --secret tursoUrl   "$TURSO_DATABASE_URL"
pulumi config set --secret tursoToken "$TURSO_AUTH_TOKEN"
```

`--secret` encrypts the values in the stack config file, so it is safe to commit `Pulumi.dev.yaml`.

Folder layout:

```
turso-ecs/
├── node-tasks/
├── flask-tasks/
├── spring-tasks/
└── infra/
    ├── Pulumi.yaml
    ├── Pulumi.dev.yaml
    ├── package.json
    ├── tsconfig.json
    └── index.ts          <- you replace this file
```

### 8.3 `infra/index.ts`

Replace the generated `index.ts` with:

```ts
import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as dockerBuild from "@pulumi/docker-build";

// ---------------------------------------------------------------- config
const config = new pulumi.Config();
const tursoUrl = config.requireSecret("tursoUrl");
const tursoToken = config.requireSecret("tursoToken");
const imageTag = config.get("imageTag") ?? "v1";
const region = new pulumi.Config("aws").require("region");

const apps = [
  { name: "node", port: 3000, priority: 10 },
  { name: "flask", port: 5000, priority: 20 },
  { name: "spring", port: 8080, priority: 30 },
];

const tags = { Project: "turso-ecs" };
const azs = aws.getAvailabilityZonesOutput({ state: "available" });

// ------------------------------------------------------------------- VPC
const vpc = new aws.ec2.Vpc("turso-vpc", {
  cidrBlock: "10.0.0.0/16",
  enableDnsSupport: true,
  enableDnsHostnames: true,
  tags: { ...tags, Name: "turso-vpc" },
});

const igw = new aws.ec2.InternetGateway("turso-igw", {
  vpcId: vpc.id,
  tags: { ...tags, Name: "turso-igw" },
});

// 2 public subnets (ALB + NAT) and 2 private subnets (ECS tasks), one per AZ
const publicSubnets = ["10.0.1.0/24", "10.0.2.0/24"].map(
  (cidr, i) =>
    new aws.ec2.Subnet(`public-${i}`, {
      vpcId: vpc.id,
      cidrBlock: cidr,
      availabilityZone: azs.names[i],
      mapPublicIpOnLaunch: true,
      tags: { ...tags, Name: `public-${i === 0 ? "a" : "b"}` },
    }),
);

const privateSubnets = ["10.0.11.0/24", "10.0.12.0/24"].map(
  (cidr, i) =>
    new aws.ec2.Subnet(`private-${i}`, {
      vpcId: vpc.id,
      cidrBlock: cidr,
      availabilityZone: azs.names[i],
      tags: { ...tags, Name: `private-${i === 0 ? "a" : "b"}` },
    }),
);

// public route table: 0.0.0.0/0 -> Internet Gateway
const publicRt = new aws.ec2.RouteTable("public-rt", {
  vpcId: vpc.id,
  routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: igw.id }],
  tags: { ...tags, Name: "public-rt" },
});
publicSubnets.forEach(
  (s, i) =>
    new aws.ec2.RouteTableAssociation(`public-rta-${i}`, {
      subnetId: s.id,
      routeTableId: publicRt.id,
    }),
);

// NAT gateway lives in a PUBLIC subnet and has an Elastic IP
const natEip = new aws.ec2.Eip("nat-eip", { domain: "vpc", tags });
const nat = new aws.ec2.NatGateway(
  "turso-nat",
  {
    allocationId: natEip.id,
    subnetId: publicSubnets[0].id,
    tags: { ...tags, Name: "turso-nat" },
  },
  { dependsOn: [igw] },
);

// private route table: 0.0.0.0/0 -> NAT gateway
const privateRt = new aws.ec2.RouteTable("private-rt", {
  vpcId: vpc.id,
  routes: [{ cidrBlock: "0.0.0.0/0", natGatewayId: nat.id }],
  tags: { ...tags, Name: "private-rt" },
});
const privateAssocs = privateSubnets.map(
  (s, i) =>
    new aws.ec2.RouteTableAssociation(`private-rta-${i}`, {
      subnetId: s.id,
      routeTableId: privateRt.id,
    }),
);

// -------------------------------------------------------- security groups
const allEgress = [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }];

const albSg = new aws.ec2.SecurityGroup("alb-sg", {
  vpcId: vpc.id,
  description: "ALB",
  ingress: [{ protocol: "tcp", fromPort: 80, toPort: 80, cidrBlocks: ["0.0.0.0/0"] }],
  egress: allEgress,
  tags: { ...tags, Name: "turso-alb-sg" },
});

const ecsSg = new aws.ec2.SecurityGroup("ecs-sg", {
  vpcId: vpc.id,
  description: "ECS tasks",
  // only the ALB may talk to the tasks
  ingress: apps.map((a) => ({
    protocol: "tcp",
    fromPort: a.port,
    toPort: a.port,
    securityGroups: [albSg.id],
  })),
  egress: allEgress,
  tags: { ...tags, Name: "turso-ecs-sg" },
});

// ------------------------------------------------------ secret + IAM role
const secret = new aws.secretsmanager.Secret("turso-secret", {
  name: "turso/credentials",
  recoveryWindowInDays: 0, // delete immediately on destroy so the name can be reused
  tags,
});
const secretVersion = new aws.secretsmanager.SecretVersion("turso-secret-version", {
  secretId: secret.id,
  secretString: pulumi.secret(
    pulumi
      .all([tursoUrl, tursoToken])
      .apply(([u, t]) => JSON.stringify({ TURSO_DATABASE_URL: u, TURSO_AUTH_TOKEN: t })),
  ),
});

const execRole = new aws.iam.Role("exec-role", {
  name: "tursoEcsExecutionRole",
  assumeRolePolicy: JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "ecs-tasks.amazonaws.com" },
        Action: "sts:AssumeRole",
      },
    ],
  }),
  tags,
});

new aws.iam.RolePolicyAttachment("exec-managed-policy", {
  role: execRole.name,
  policyArn: "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
});

new aws.iam.RolePolicy("exec-read-secret", {
  role: execRole.id,
  policy: secret.arn.apply((arn) =>
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Action: ["secretsmanager:GetSecretValue"], Resource: arn }],
    }),
  ),
});

// ---------------------------------------------------------- ECS + ALB
const cluster = new aws.ecs.Cluster("turso-cluster", { name: "turso-cluster", tags });

const alb = new aws.lb.LoadBalancer("turso-alb", {
  name: "turso-alb",
  loadBalancerType: "application",
  internal: false,
  subnets: publicSubnets.map((s) => s.id),
  securityGroups: [albSg.id],
  tags,
});

const listener = new aws.lb.Listener("http", {
  loadBalancerArn: alb.arn,
  port: 80,
  protocol: "HTTP",
  defaultActions: [
    {
      type: "fixed-response",
      fixedResponse: { contentType: "text/plain", messageBody: "not found", statusCode: "404" },
    },
  ],
});

// ------------------------------------------------------ one block per app
for (const app of apps) {
  const svcName = `${app.name}-tasks`;

  // ECR repository + image build and push
  const repo = new aws.ecr.Repository(svcName, {
    name: svcName,
    forceDelete: true, // lets `pulumi destroy` remove a repo that still has images
    imageScanningConfiguration: { scanOnPush: true },
    tags,
  });

  const auth = aws.ecr.getAuthorizationTokenOutput({ registryId: repo.registryId });

  const image = new dockerBuild.Image(`${app.name}-image`, {
    tags: [pulumi.interpolate`${repo.repositoryUrl}:${imageTag}`],
    context: { location: `../${svcName}` },
    platforms: ["linux/amd64"],
    push: true,
    registries: [
      { address: repo.repositoryUrl, username: auth.userName, password: auth.password },
    ],
  });

  // logs
  const logGroup = new aws.cloudwatch.LogGroup(`${app.name}-logs`, {
    name: `/ecs/${svcName}`,
    retentionInDays: 14,
    tags,
  });

  // target group + path rule on the ALB
  const tg = new aws.lb.TargetGroup(`${app.name}-tg`, {
    name: `${app.name}-tg`,
    port: app.port,
    protocol: "HTTP",
    targetType: "ip", // required for Fargate
    vpcId: vpc.id,
    healthCheck: {
      path: `/${app.name}/health`,
      interval: 20,
      healthyThreshold: 2,
      unhealthyThreshold: 3,
      matcher: "200",
    },
    tags,
  });

  const rule = new aws.lb.ListenerRule(`${app.name}-rule`, {
    listenerArn: listener.arn,
    priority: app.priority,
    conditions: [{ pathPattern: { values: [`/${app.name}/*`] } }],
    actions: [{ type: "forward", targetGroupArn: tg.arn }],
  });

  // task definition
  const taskDef = new aws.ecs.TaskDefinition(`${app.name}-td`, {
    family: svcName,
    cpu: "512",
    memory: "1024",
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    executionRoleArn: execRole.arn,
    runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
    containerDefinitions: pulumi
      .all([image.ref, secret.arn, logGroup.name])
      .apply(([img, secretArn, lg]) =>
        JSON.stringify([
          {
            name: svcName,
            image: img,
            essential: true,
            portMappings: [{ containerPort: app.port, protocol: "tcp" }],
            secrets: [
              { name: "TURSO_DATABASE_URL", valueFrom: `${secretArn}:TURSO_DATABASE_URL::` },
              { name: "TURSO_AUTH_TOKEN", valueFrom: `${secretArn}:TURSO_AUTH_TOKEN::` },
            ],
            logConfiguration: {
              logDriver: "awslogs",
              options: {
                "awslogs-group": lg,
                "awslogs-region": region,
                "awslogs-stream-prefix": "ecs",
              },
            },
          },
        ]),
      ),
    tags,
  });

  // service: tasks run in the PRIVATE subnets with no public IP
  new aws.ecs.Service(
    `${app.name}-svc`,
    {
      name: svcName,
      cluster: cluster.arn,
      taskDefinition: taskDef.arn,
      desiredCount: 2,
      launchType: "FARGATE",
      healthCheckGracePeriodSeconds: 90,
      networkConfiguration: {
        subnets: privateSubnets.map((s) => s.id),
        securityGroups: [ecsSg.id],
        assignPublicIp: false,
      },
      loadBalancers: [
        { targetGroupArn: tg.arn, containerName: svcName, containerPort: app.port },
      ],
      tags,
    },
    // the NAT route and the secret must exist before tasks start,
    // and the target group must be attached to the ALB before the service
    { dependsOn: [rule, nat, secretVersion, ...privateAssocs] },
  );
}

// --------------------------------------------------------------- outputs
export const albUrl = pulumi.interpolate`http://${alb.dnsName}`;
export const vpcId = vpc.id;
export const natGatewayId = nat.id;
```

Things worth noticing in the code:

- The NAT gateway uses `publicSubnets[0]`, and the private route table points at it. That is the routing described in section 5.1.
- `ecsSg` only allows the three app ports **from the ALB's security group**, so the tasks are unreachable from anywhere else.
- `image.ref` contains the image digest. If the code changes, the digest changes, the task definition changes, and ECS does a rolling deployment.
- `dependsOn` on the service stops ECS from starting tasks before the NAT route and the secret exist. Without it you can get a flaky first deploy with `CannotPullContainerError`.

### 8.4 Deploy

```bash
cd turso-ecs/infra

pulumi preview     # shows everything it is about to create
pulumi up          # type "yes" when prompted, takes about 8 to 12 minutes
```

The NAT gateway, the ALB and the first Docker builds are the slow parts. If `pulumi up` complains about a missing ECS service-linked role, run `aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com` once and run `pulumi up` again.

When it finishes:

```bash
export ALB_URL=$(pulumi stack output albUrl)
echo $ALB_URL

for S in node flask spring; do
  curl -s -X POST $ALB_URL/$S/tasks -H "Content-Type: application/json" \
       -d "{\"title\":\"hello from $S\",\"description\":\"deployed with pulumi\"}"
  echo
done

curl -s $ALB_URL/node/tasks
```

### 8.5 Shipping a new version

```bash
# change code in node-tasks/, then:
cd infra
pulumi config set imageTag v2
pulumi up
```

Pulumi rebuilds only the changed image, pushes it, registers a new task definition revision and updates that service. `pulumi preview` shows the diff first.

To tear everything down, see section 11 (`pulumi destroy`).

---

## 9. Deploying a new version

How you ship a new version depends on how you set things up:

| Method | How |
|--------|-----|
| GitHub Actions (section 6) | `git push` to `main`. Nothing else. |
| Console (section 5.12) | New task definition revision, then **Update service**. |
| CLI (this section) | Build, push, register a new revision, `update-service`. |
| Pulumi (section 8.5) | `pulumi config set imageTag v2` then `pulumi up`. |

The CLI version:

```bash
# rebuild + push a new tag
docker build --platform linux/amd64 -t $ECR/node-tasks:v2 ./node-tasks
docker push $ECR/node-tasks:v2

# point the task definition at v2 (re-run register with the new tag), then:
sed -i.bak 's/node-tasks:v1/node-tasks:v2/' td-node.json
aws ecs register-task-definition --cli-input-json file://td-node.json > /dev/null
aws ecs update-service --cluster turso-cluster --service node-tasks \
  --task-definition node-tasks --force-new-deployment
```

ECS does a rolling deployment: it starts new tasks, waits for them to pass ALB health checks, then drains the old ones.

---

## 10. Troubleshooting

| Symptom | Likely cause / fix |
|---------|--------------------|
| Task stops with `CannotPullContainerError` or hangs in `PROVISIONING`/`PENDING` | Private subnets have no outbound route. Check the private route table has `0.0.0.0/0 -> NAT` and the NAT gateway is `available`. |
| `ResourceInitializationError: unable to pull secrets` | Execution role missing `secretsmanager:GetSecretValue` on the secret ARN, or no NAT route. |
| `exec format error` in logs | Image was built for ARM. Rebuild with `--platform linux/amd64`. |
| Target group shows `unhealthy` | Health path or port wrong. Check `/node/health`, `/flask/health`, `/spring/health`, and that `ecs-sg` allows the app port from `alb-sg`. |
| ALB returns 404 `not found` | Request path doesn't start with `/node`, `/flask` or `/spring`. |
| 502/503 right after deploy | Tasks still starting. Spring takes ~30-60s; the grace period is set to 90s. |
| App crashes on startup with Turso auth error | Wrong URL/token in the secret. Update it with `aws secretsmanager put-secret-value --secret-id turso/credentials --secret-string '{...}'`, then `update-service --force-new-deployment`. |
| GitHub Actions: `Not authorized to perform sts:AssumeRoleWithWebIdentity` | The role's trust policy does not match. Check the OIDC provider exists, the `aud` is `sts.amazonaws.com`, and the `sub` is exactly `repo:<user>/<repo>:ref:refs/heads/main` (case-sensitive). The workflow also needs `permissions: id-token: write`. |
| GitHub Actions: `AccessDeniedException` on `iam:PassRole` or `ecs:RegisterTaskDefinition` | The deploy policy on the GitHub role is missing that action, or the `PassRole` resource does not match `tursoEcsExecutionRole`. |
| Console: service stuck at 0 running tasks | Open the service > **Events**. Usually the private subnets have no route to the NAT, or the security group is wrong. Re-check section 5.1 (verify routing) and 5.2. |
| Pulumi: `pulumi up` fails at the Docker build | Docker is not running, or the build context path is wrong. The context is `../node-tasks` relative to the `infra/` folder. |

Look at logs:

```bash
aws logs tail /ecs/node-tasks --follow
aws ecs describe-services --cluster turso-cluster --services node-tasks \
  --query 'services[0].events[:5]'
```

---

## 11. Cleanup (to stop charges)

Use the part that matches how you deployed. Everything here costs money while it runs, mainly the NAT gateway and the ALB.

### If you used the AWS CLI (section 7)

Run roughly in this order:

```bash
# services and cluster
for S in node flask spring; do
  aws ecs update-service --cluster turso-cluster --service $S-tasks --desired-count 0 > /dev/null
  aws ecs delete-service --cluster turso-cluster --service $S-tasks --force > /dev/null
done
sleep 60
aws ecs delete-cluster --cluster turso-cluster

# load balancer and target groups
aws elbv2 delete-load-balancer --load-balancer-arn $ALB_ARN
sleep 30
for TG in $NODE_TG $FLASK_TG $SPRING_TG; do aws elbv2 delete-target-group --target-group-arn $TG; done

# NAT gateway (takes a minute), then elastic IP
aws ec2 delete-nat-gateway --nat-gateway-id $NAT_ID
aws ec2 wait nat-gateway-deleted --nat-gateway-ids $NAT_ID
aws ec2 release-address --allocation-id $EIP_ALLOC

# security groups, routing, subnets, IGW, VPC
aws ec2 delete-security-group --group-id $ECS_SG
aws ec2 delete-security-group --group-id $ALB_SG
for RT in $PUB_RT $PRIV_RT; do
  for A in $(aws ec2 describe-route-tables --route-table-ids $RT \
      --query 'RouteTables[0].Associations[?Main==`false`].RouteTableAssociationId' --output text); do
    aws ec2 disassociate-route-table --association-id $A
  done
  aws ec2 delete-route-table --route-table-id $RT
done
for S in $PUB_A $PUB_B $PRIV_A $PRIV_B; do aws ec2 delete-subnet --subnet-id $S; done
aws ec2 detach-internet-gateway --internet-gateway-id $IGW_ID --vpc-id $VPC_ID
aws ec2 delete-internet-gateway --internet-gateway-id $IGW_ID
aws ec2 delete-vpc --vpc-id $VPC_ID

# ECR, logs, secret, role
for R in node-tasks flask-tasks spring-tasks; do aws ecr delete-repository --repository-name $R --force; done
for S in node flask spring; do aws logs delete-log-group --log-group-name /ecs/$S-tasks; done
aws secretsmanager delete-secret --secret-id turso/credentials --force-delete-without-recovery
aws iam delete-role-policy --role-name tursoEcsExecutionRole --policy-name read-turso-secret
aws iam detach-role-policy --role-name tursoEcsExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws iam delete-role --role-name tursoEcsExecutionRole

```

### If you used the Console (section 5)

Delete in this order, because later items depend on earlier ones:

1. **ECS** > cluster > each service > **Delete service** (tick *Force delete*). Then delete the cluster `turso-cluster`.
2. **EC2** > **Load Balancers** > delete `turso-alb`. Then **Target Groups** > delete `node-tg`, `flask-tg`, `spring-tg`.
3. **VPC** > **NAT gateways** > delete the NAT, wait until it shows *Deleted*. Then **Elastic IPs** > release the address that was attached to it.
4. **EC2** > **Security Groups** > delete `turso-ecs-sg`, then `turso-alb-sg`.
5. **VPC** > **Your VPCs** > select `turso-vpc` > **Delete VPC**. The dialog also removes the subnets, route tables and Internet Gateway.
6. **ECR** > delete the three repositories. **CloudWatch** > delete the three `/ecs/...` log groups. **Secrets Manager** > delete `turso/credentials`. **IAM** > delete `tursoEcsExecutionRole`.
7. **ECS** > **Task definitions** > for each family, select all revisions > **Actions** > **Deregister**.

### If you used Pulumi (section 8)

```bash
cd turso-ecs/infra
pulumi destroy        # type yes, removes everything Pulumi created
pulumi stack rm dev   # optional: forget the stack
```

### If you used GitHub Actions (section 6)

Remove the pipeline's AWS access, and optionally the OIDC provider if nothing else uses it:

```bash
aws iam delete-role-policy --role-name github-actions-turso-deploy --policy-name deploy
aws iam delete-role --role-name github-actions-turso-deploy
```

Then delete the `AWS_ROLE_ARN` secret in the GitHub repository settings.

### Turso

```bash
turso db destroy tasks-db
```

---

## 12. Where to go next

- Add HTTPS: request an ACM certificate, add an HTTPS:443 listener, and redirect 80 to 443.
- Add autoscaling: `aws application-autoscaling` target tracking on ECS service CPU.
- Replace the single NAT with one per AZ for HA, or reduce NAT cost with VPC endpoints for ECR, S3, Secrets Manager and CloudWatch Logs (Turso traffic still needs NAT).
- Put the Pulumi stack in CI too: run `pulumi preview` on pull requests and `pulumi up` on merge to `main`.
- Add a staging stack (`pulumi stack init staging`) with its own config, and deploy to it before production.