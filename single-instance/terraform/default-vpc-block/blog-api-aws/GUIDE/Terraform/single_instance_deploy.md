# Deploy the blog API in the default VPC: one public instance, with Terraform

This guide deploys the same JWT blog API as the previous guide, but in the simplest possible AWS layout:

- it uses the **default VPC** that every AWS account already has, so Terraform creates **no network at all**,
- the server sits in a **public (default) subnet** with a **fixed public IP** (an Elastic IP),
- there is **one EC2 instance**, no load balancer and no NAT gateway,
- the server gets its code by **cloning a Git repository** when it boots. The code is **not** embedded in Terraform.

Terraform creates only **four resources**: a security group, a network interface, an Elastic IP and the instance. It looks up the default VPC, its subnets and the Ubuntu image instead of building them. The guide contains the API (`server.js` and `package.json`, which live in your Git repo), the three Terraform files, the commands, and an explanation of the Terraform syntax that is new compared with the previous guide.

## Contents

1. [What you will build](#1-what-you-will-build)
2. [Project layout](#2-project-layout)
3. [The API and its Git repository](#3-the-api-and-its-git-repository)
4. [MongoDB Atlas setup](#4-mongodb-atlas-setup)
5. [The new Terraform syntax in this project](#5-the-new-terraform-syntax-in-this-project)
6. [The complete Terraform files](#6-the-complete-terraform-files)
7. [Every block in `main.tf`](#7-every-block-in-maintf)
8. [`terraform.tfvars`](#8-terraformtfvars)
9. [Deploy it](#9-deploy-it)
10. [Test the API](#10-test-the-api)
11. [Get a shell on the server (optional)](#11-get-a-shell-on-the-server-optional)
12. [Load test it](#12-load-test-it)
13. [Security notes](#13-security-notes)
14. [Experiments](#14-experiments)
15. [Troubleshooting](#15-troubleshooting)
16. [Destroy everything](#16-destroy-everything)
17. [Which layout should I use?](#17-which-layout-should-i-use)

---

## 1. What you will build

```
                      Internet
                         │
                ┌────────▼────────┐
                │ Internet Gateway│      (already there: part of the default VPC)
                └────────┬────────┘
┌────────────────────────┼─────────────────────────────────────────────┐
│ Default VPC (172.31.0.0/16 in most accounts)                         │
│                        │                                             │
│  A default subnet (public: its route table sends 0.0.0.0/0 to the    │
│  internet gateway)                                                   │
│  ┌───────────────────────────────────────────────────────────────┐   │
│  │  Network interface (ENI) ──── Elastic IP  x.x.x.x  ◄── the API │   │
│  │        │  security group: app port from allowed_cidrs,         │   │
│  │        │                  SSH from ssh_cidr (optional)         │   │
│  │        ▼                                                       │   │
│  │  EC2 instance (Ubuntu 24.04 + Node.js API under systemd)       │   │
│  └───────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────────┘
        │ outbound: apt, npm, git clone (GitHub), MongoDB Atlas (from the Elastic IP)
        ▼
  GitHub (your repo)            MongoDB Atlas (allows only the Elastic IP)
```

### Compared with the previous guide

| | Previous guide (private design) | This guide (default VPC) |
|---|---|---|
| VPC and subnets | Terraform creates them (`10.0.0.0/16`, 2 public, 2 private) | **Already exist.** Terraform only looks them up |
| Where the server runs | A **private** subnet, no public IP | A **public** default subnet, with a public IP |
| How you reach the API | Through an Application Load Balancer | **Directly**, at the server's own IP |
| Internet access for the server | Through a NAT gateway | Directly (it has a public IP) |
| IP that MongoDB Atlas sees | The NAT gateway's Elastic IP | The server's own Elastic IP |
| Shell access | None (boot log only) | Optional SSH from your own IP |
| Where the code comes from | Embedded in the boot script | **`git clone` of your repository** at boot |
| Resources Terraform creates | 23 | **4** |
| Setup time | about 5 minutes | **about 1 minute** |
| Extra hourly cost | NAT gateway and load balancer | None of those (see section 13 for the public IP) |
| Good for | Learning a realistic network, and growing into Auto Scaling | A quick, cheap deployment or a demo |

---

## 2. Project layout

There are now **two separate things**: the application repository (the code) and the Terraform folder (the infrastructure).

```
blog-api/                          # 1) Git repository with the code (section 3), pushed to GitHub
├── server.js                      #    the API
└── package.json                   #    its dependencies

blog-api-default-vpc/              # 2) Terraform folder, its own state (this guide)
├── variables.tf                   #    inputs (section 6)
├── main.tf                        #    the infrastructure (section 6)
├── outputs.tf                     #    values printed at the end (section 6)
└── terraform.tfvars               #    your values (section 8), optional
```

Terraform no longer reads `server.js`. The server downloads it from GitHub when it boots, so you can change the application without touching Terraform.

```bash
mkdir blog-api-default-vpc && cd blog-api-default-vpc
```

Use a **new, separate folder** for Terraform so this stack has its own state and cannot interfere with the previous one. A `.gitignore` for the Terraform folder that keeps state and secrets out of Git:

```gitignore
.terraform/
*.tfstate
*.tfstate.*
*.tfvars
crash.log
jwt.secret
```

---

## 3. The API and its Git repository

### 3.1 Create the repository

In a **different folder** from the Terraform one:

```bash
mkdir blog-api && cd blog-api
git init -b main
```

Create `package.json` (the previous version of this guide generated it on the server; now it lives in the repo):

```json
{
  "name": "blog-api",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node server.js"
  },
  "dependencies": {
    "bcryptjs": "^2.4.3",
    "express": "^5.1.0",
    "jsonwebtoken": "^9.0.2",
    "mongoose": "^8.8.0"
  }
}
```

Run `npm install` once on your computer. It creates `package-lock.json`, which you should commit too: the server then installs the **exact** versions with `npm ci`. Add a `.gitignore` containing `node_modules/` and `.env`.

### 3.2 `server.js`

This is the same API as in the previous guide. Save it as `server.js` in the repository.

```javascript
// server.js - JWT blog API on MongoDB Atlas (Express 5 + Mongoose), plus a /load endpoint for load testing.
import os from 'node:os';
import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

// ---------- Configuration (environment variables) ----------
const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1h';

if (!MONGODB_URI || !JWT_SECRET) {
  console.error('MONGODB_URI and JWT_SECRET are required');
  process.exit(1);
}

// ---------- Models ----------
const User = mongoose.model('User', new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true, select: false },
}, { timestamps: true }));

const Post = mongoose.model('Post', new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 200 },
  content: { type: String, required: true, maxlength: 20000 },
  tags: { type: [String], default: [], index: true },
  published: { type: Boolean, default: true },
  author: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: true }));

// ---------- Helpers ----------
const signToken = (user) =>
  jwt.sign({ sub: String(user._id) }, JWT_SECRET, { algorithm: 'HS256', expiresIn: JWT_EXPIRES_IN });

// Requires "Authorization: Bearer <token>"; sets req.userId
function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Authentication required' });
  try {
    req.userId = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }).sub;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

const cleanTags = (tags) => tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean);

// ---------- App ----------
const app = express();
app.set('trust proxy', 1); // one proxy in front: the load balancer
app.use(express.json({ limit: '100kb' }));

app.get('/', (_req, res) => res.json({ app: 'blog-api', host: os.hostname(), docs: 'see /health, /ready, /load, /api/auth/*, /api/posts' }));

// Load balancer health check: never touches the database
app.get('/health', (_req, res) => res.json({ status: 'ok', host: os.hostname() }));

// Is MongoDB connected? (503 until it is)
app.get('/ready', (_req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ db: ok ? 'connected' : 'disconnected' });
});

// Load test endpoint: busy-loops for ?ms= milliseconds (default 100, max 2000) to burn CPU on purpose
app.get('/load', (req, res) => {
  const asked = Number.parseInt(req.query.ms, 10);
  const ms = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 2000) : 100;
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(Math.random() * 1e6) * Math.sin(x);
  res.json({ host: os.hostname(), pid: process.pid, burnedMs: ms });
});

// ----- Auth -----
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body ?? {};
  if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'name, email and password are required' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 10) });
  res.status(201).json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+passwordHash');
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  res.json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) return res.status(401).json({ error: 'User no longer exists' });
  res.json({ user: { id: user.id, name: user.name, email: user.email } });
});

// ----- Blog posts -----
// GET /api/posts?page=1&limit=10&tag=aws  (public, published posts only)
app.get('/api/posts', async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
  const filter = { published: true };
  if (typeof req.query.tag === 'string') filter.tags = req.query.tag.toLowerCase();
  const [items, total] = await Promise.all([
    Post.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('author', 'name'),
    Post.countDocuments(filter),
  ]);
  res.json({ items, page, limit, total, pages: Math.ceil(total / limit) });
});

// Your own posts, drafts included. Declared BEFORE /:id so "mine" is not treated as an id.
app.get('/api/posts/mine', requireAuth, async (req, res) => {
  res.json({ items: await Post.find({ author: req.userId }).sort({ createdAt: -1 }) });
});

app.get('/api/posts/:id', async (req, res) => {
  const post = await Post.findOne({ _id: req.params.id, published: true }).populate('author', 'name');
  if (!post) return res.status(404).json({ error: 'Post not found' });
  res.json({ post });
});

app.post('/api/posts', requireAuth, async (req, res) => {
  const { title, content, tags, published } = req.body ?? {};
  const post = await Post.create({
    title, content,
    tags: Array.isArray(tags) ? cleanTags(tags) : [],
    published: published === undefined ? true : Boolean(published),
    author: req.userId,
  });
  res.status(201).json({ post });
});

// Only the author can change or delete a post
app.put('/api/posts/:id', requireAuth, async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (String(post.author) !== req.userId) return res.status(403).json({ error: 'Forbidden' });
  const { title, content, tags, published } = req.body ?? {};
  if (title !== undefined) post.title = title;
  if (content !== undefined) post.content = content;
  if (Array.isArray(tags)) post.tags = cleanTags(tags);
  if (published !== undefined) post.published = Boolean(published);
  await post.save();
  res.json({ post });
});

app.delete('/api/posts/:id', requireAuth, async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (String(post.author) !== req.userId) return res.status(403).json({ error: 'Forbidden' });
  await post.deleteOne();
  res.status(204).end();
});

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.name === 'ValidationError') return res.status(400).json({ error: 'Validation failed', details: Object.values(err.errors).map((e) => e.message) });
  if (err.name === 'CastError') return res.status(400).json({ error: `Invalid ${err.path}` });
  if (err.code === 11000) return res.status(409).json({ error: 'Already exists' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------- Start ----------
// Listen first so /health answers at once; keep trying to reach Atlas until it works
// (the Atlas allow-list may not contain this server's IP yet when it first boots).
const server = app.listen(PORT, '0.0.0.0', () => console.log(`blog-api listening on :${PORT}`));

(async function connectToMongo() {
  for (;;) {
    try {
      await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
      console.log('MongoDB connected');
      return;
    } catch (err) {
      console.error('MongoDB connection failed, retrying in 5s:', err.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
})();

// Graceful shutdown (systemd sends SIGTERM): finish in-flight requests, then exit
const shutdown = () => {
  server.close(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.disconnect().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

| Method | Path | Auth | What it does |
|---|---|---|---|
| GET | `/` | none | Small info message with the server's hostname |
| GET | `/health` | none | `200 OK` always (never touches the database) |
| GET | `/ready` | none | `200` when MongoDB is connected, `503` otherwise |
| GET | `/load?ms=100` | none | Burns CPU for `ms` milliseconds (default 100, maximum 2000) |
| POST | `/api/auth/register` | none | Create an account, returns a JWT |
| POST | `/api/auth/login` | none | Returns a JWT |
| GET | `/api/auth/me` | JWT | The logged-in user |
| GET | `/api/posts` | none | Published posts, paginated (`?page=1&limit=10&tag=aws`) |
| GET | `/api/posts/mine` | JWT | Your posts, drafts included |
| GET | `/api/posts/:id` | none | One published post |
| POST | `/api/posts` | JWT | Create a post |
| PUT | `/api/posts/:id` | JWT (author only) | Update a post |
| DELETE | `/api/posts/:id` | JWT (author only) | Delete a post |

A JWT is sent as `Authorization: Bearer <token>`. The server starts listening immediately and connects to MongoDB in the background, retrying every 5 seconds, so it keeps working while you add the server's IP to the Atlas allow-list.

### 3.3 Push it to GitHub

Create an empty repository on GitHub (for example `your-user/blog-api`), then:

```bash
git add .
git commit -m "Blog API"
git remote add origin https://github.com/your-user/blog-api.git
git push -u origin main
```

Terraform will need two things from this step:

| Terraform variable | Example | Meaning |
|---|---|---|
| `repo_url` | `https://github.com/your-user/blog-api.git` | The HTTPS clone address |
| `repo_ref` | `main` | The branch, tag or full commit hash to deploy |

**Public or private?** The easiest choice is a **public** repository, because the server can clone it with no credentials. Do not commit secrets: they would be public. For a **private** repository, create a fine-grained personal access token with read-only **Contents** permission for that one repository, and pass it as the optional `repo_token` variable (section 6). Terraform then uses it only while cloning and removes it from the repository settings on the server right afterwards.

---

## 4. MongoDB Atlas setup

1. In Atlas, create a cluster (the free **M0** tier is enough), ideally in a region near your AWS region.
2. **Database Access, Add New Database User.** Username `blog_app`, a long random password (letters and digits avoid escaping problems), and the privilege **Read and write to any database**.
3. **Connect, Drivers**, copy the connection string, replace `<password>`, and add the database name `blogdb` before the `?`:

   ```
   mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/blogdb?retryWrites=true&w=majority
   ```

   URL-encode special characters in the password (`@` is `%40`, `/` is `%2F`, `#` is `%23`).
4. **Leave Network Access for after `terraform apply`.** The server's fixed IP (the Elastic IP) is printed at the end of the apply, and you add it to Atlas then (section 9.5).

---

## 5. The new Terraform syntax in this project

The previous guide covered the basics: blocks, variables, locals, `count`, heredocs, `depends_on`. This guide reuses all of that and adds the following.

### 5.1 Looking up the default VPC and its subnets

You do not create the network, you **read** it with data sources:

```hcl
data "aws_vpc" "default" {
  default = true                          # "the default VPC of this region"
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]    # only subnets of that VPC
  }
  filter {
    name   = "default-for-az"
    values = ["true"]                     # only the default subnet of each zone
  }
}
```

- `data.aws_vpc.default.id` is the VPC's ID, and `data.aws_subnets.default.ids` is a **list** of subnet IDs, one per Availability Zone.
- A `filter` block is a nested block that narrows the search. You can repeat it, and all filters must match.
- Why these subnets are **public**: in the default VPC, every default subnet uses the VPC's main route table, which sends `0.0.0.0/0` to the internet gateway, and servers launched there get a public IP. (If someone changed your default VPC, check with `aws ec2 describe-route-tables`.)
- Data sources never create or delete anything, so `terraform destroy` will not touch your default VPC.

### 5.2 Choosing one subnet: conditional, `try`, `sort`

```hcl
subnet_id = var.subnet_id != "" ? var.subnet_id : try(sort(data.aws_subnets.default.ids)[0], "")
```

Read it from left to right:

| Piece | Meaning |
|---|---|
| `var.subnet_id != ""` | Did you set the `subnet_id` variable? |
| `? A : B` | The **conditional**: if yes use `A`, otherwise `B` |
| `sort(...)` | Sorts the subnet IDs, so the choice is the same on every run (the lookup does not promise an order) |
| `[0]` | The first one in the sorted list |
| `try(expr, "")` | Evaluate `expr`, and if it fails (for example the list is empty) give `""` instead of an error |

An empty result is then caught by a `precondition` on the network interface, which prints a helpful message (section 5.6).

### 5.3 A `dynamic` block: a nested block that exists only sometimes

A security group needs one `ingress` block per rule. SSH should exist **only if you asked for it**, so the SSH rule is a `dynamic` block:

```hcl
dynamic "ingress" {
  for_each = var.ssh_cidr == "" ? [] : [var.ssh_cidr]    # an empty list means "create zero blocks"

  content {
    description = "SSH from my IP"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [ingress.value]                        # ingress.value is the current item
  }
}
```

| Part | Meaning |
|---|---|
| `dynamic "ingress"` | "Generate nested `ingress` blocks" |
| `for_each = [...]` | One block is generated **per item** of the list. `[]` makes none, `["203.0.113.7/32"]` makes one |
| `content { ... }` | What each generated block looks like |
| `ingress.value` | The current item, named after the block type |

So with `ssh_cidr = ""` the security group has no SSH rule at all, and with `ssh_cidr = "203.0.113.7/32"` it gains exactly one.

### 5.4 Validating a whole list: `alltrue`, `for`, `can`

```hcl
condition = length(var.allowed_cidrs) > 0 && alltrue([for c in var.allowed_cidrs : can(cidrhost(c, 0))])
```

- `[for c in var.allowed_cidrs : can(cidrhost(c, 0))]` builds a list of `true`/`false`, one per CIDR. `cidrhost` fails for a malformed CIDR and `can` turns that failure into `false`.
- `alltrue([...])` is `true` only if **every** item is `true`.
- `length(...) > 0` refuses an empty list.

### 5.5 A network interface with an Elastic IP

A normal instance gets a random public IP that **changes whenever it stops and starts**. Atlas allows only IPs you list, so a changing IP would break the database connection. An **Elastic IP** is a public address that stays yours. This project builds the connection in an order that has no gap:

```
1. aws_network_interface.app   a virtual network card in the chosen subnet, wearing the security group
2. aws_eip.app                 an Elastic IP attached to that network card
3. aws_instance.app            the server, started WITH that network card
```

```hcl
resource "aws_eip" "app" {
  domain            = "vpc"
  network_interface = aws_network_interface.app.id   # attach the IP to the card, not to the server
}

resource "aws_instance" "app" {
  network_interface {
    network_interface_id = aws_network_interface.app.id
    device_index         = 0                          # 0 = the main network card
  }
  depends_on = [aws_eip.app]                          # attach the IP BEFORE the server boots
}
```

Why not simply attach the Elastic IP to the server afterwards? The server would first boot with a temporary public IP and then **switch** to the Elastic IP in the middle of cloning the repo and downloading packages, which can break the boot script. With the IP on the network card first, the server has its final address from its first second. It also means the same IP survives replacing the server: when Terraform replaces the instance, the network card and its Elastic IP stay, and the new server simply plugs into them.

When an instance uses a `network_interface` block, the subnet and the security group come from the card, so the instance has no `subnet_id` or `vpc_security_group_ids` of its own.

### 5.6 A `precondition` on the network interface

```hcl
lifecycle {
  precondition {
    condition     = local.subnet_id != ""
    error_message = "No default subnet was found. Run 'aws ec2 create-default-vpc', or set subnet_id to a public subnet."
  }
}
```

If the account has no default subnet, `local.subnet_id` is `""` (thanks to `try`), the condition is false, and Terraform stops with this message instead of a confusing error from AWS.

### 5.7 Cloning the code: `regex`, `replace` and an optional token

The boot script runs `git clone` on the server. Three small pieces of syntax make that safe and flexible.

**Validating text with a regular expression.** The repository address and the Git reference are pasted into a shell script, so they must not contain quotes or spaces:

```hcl
condition = can(regex("^[A-Za-z0-9._/-]+$", var.repo_ref))
```

`regex(pattern, text)` fails when the text does not match, and `can(...)` turns that failure into `false`. This is the same `can` trick as in 5.4, now with `regex` instead of `cidrhost`.

**Adding an optional token to the URL.**

```hcl
clone_url = var.repo_token == "" ? var.repo_url : replace(var.repo_url, "https://", "https://x-access-token:${var.repo_token}@")
```

`replace(text, search, replacement)` swaps one piece of text for another. With no token the URL is used as it is (public repository). With a token it becomes `https://x-access-token:TOKEN@github.com/...`, which GitHub accepts for private repositories.

**Why the script resets the remote afterwards.** `git clone` saves the address it used in `.git/config`. If that address contained a token, the token would stay on the server's disk. So the script runs `git remote set-url origin <the plain URL>` right after cloning.

### 5.8 What is missing, and why

| Not in this project | Because |
|---|---|
| `aws_vpc`, subnets, internet gateway, route tables | The default VPC already has all of them |
| NAT gateway and its Elastic IP | The server has a public IP and reaches the internet directly |
| Load balancer, target group, listener | You talk to the single server directly |
| `count` | There is exactly one of everything |
| `file()` and `base64encode()` of `server.js` | The server clones the code from Git instead, so the boot script stays small |

### 5.9 New syntax at a glance

| Syntax | Meaning | Where |
|---|---|---|
| `data "aws_vpc" "default" { default = true }` | Look up the default VPC | `main.tf` |
| `data "aws_subnets"` with `filter { }` | List subnets matching conditions | `main.tf` |
| `cond ? a : b` | If/else | `local.subnet_id`, `local.clone_url`, `local.api_url`, outputs |
| `try(expr, fallback)` | Use a fallback when an expression fails | `local.subnet_id` |
| `sort(list)` | Sort a list | `local.subnet_id` |
| `dynamic "block" { for_each, content }` | A nested block that appears 0 or more times | the SSH rule |
| `alltrue([for ...])` | True when every item is true | `allowed_cidrs` validation |
| `can(regex(...))` | True when text matches a pattern | `repo_url`, `repo_ref` validation |
| `replace(text, a, b)` | Replace text | `local.clone_url` |
| `list(string)` | A variable that is a list of strings | `allowed_cidrs` |
| `network_interface { }` on an instance | Boot the server from an existing network card | `aws_instance.app` |

---

## 6. The complete Terraform files

Put these three files in the Terraform folder (`blog-api-default-vpc/`). The code itself is in the Git repository from section 3, not in this folder.

### File 1: `variables.tf`

```hcl
variable "aws_region" {
  description = "AWS region to deploy into."
  type        = string
  default     = "ap-south-1"
}

variable "project_name" {
  description = "Prefix for the names of the resources (blog-sg, blog-eni, ...)."
  type        = string
  default     = "blog"
}

variable "instance_type" {
  description = "EC2 instance type. t3 is recommended, t2 throttles the CPU during load tests."
  type        = string
  default     = "t3.micro"
}

variable "repo_url" {
  description = "HTTPS clone URL of the Git repository that contains server.js and package.json, for example https://github.com/your-user/blog-api.git"
  type        = string

  validation {
    condition     = can(regex("^https://[A-Za-z0-9._/~%+-]+$", var.repo_url))
    error_message = "repo_url must be an https:// address without spaces or quotes, for example https://github.com/your-user/blog-api.git."
  }
}

variable "repo_ref" {
  description = "Branch, tag or full commit hash to deploy. A tag or commit hash makes the deployment reproducible."
  type        = string
  default     = "main"

  validation {
    condition     = can(regex("^[A-Za-z0-9._/-]+$", var.repo_ref))
    error_message = "repo_ref may contain only letters, digits, dots, underscores, slashes and hyphens."
  }
}

variable "repo_token" {
  description = "Optional. Read-only access token for a PRIVATE repository. Leave empty for a public repository."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]*$", var.repo_token))
    error_message = "repo_token may contain only letters, digits, underscores and hyphens."
  }
}

variable "app_port" {
  description = "Port the API listens on and the security group opens. 80 gives a plain http://IP address."
  type        = number
  default     = 80

  validation {
    condition     = var.app_port == 80 || (var.app_port >= 1024 && var.app_port <= 65535)
    error_message = "app_port must be 80, or a number between 1024 and 65535."
  }
}

variable "allowed_cidrs" {
  description = "Who may reach the API, as a list of CIDR ranges. 0.0.0.0/0 is the whole internet. While testing, use only your own IP, for example [\"203.0.113.7/32\"]."
  type        = list(string)
  default     = ["0.0.0.0/0"]

  validation {
    condition     = length(var.allowed_cidrs) > 0 && alltrue([for c in var.allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "allowed_cidrs must be a non-empty list of valid CIDR ranges, for example [\"203.0.113.7/32\"]."
  }
}

variable "ssh_cidr" {
  description = "Optional. Your IP as a CIDR (for example 203.0.113.7/32) to open SSH. Leave empty to keep SSH closed."
  type        = string
  default     = ""

  validation {
    condition     = var.ssh_cidr == "" || can(cidrhost(var.ssh_cidr, 0))
    error_message = "ssh_cidr must be empty, or a valid CIDR range such as 203.0.113.7/32."
  }
}

variable "subnet_id" {
  description = "Optional. The ID of one of the default subnets. Leave empty to use the first default subnet."
  type        = string
  default     = ""
}

variable "mongodb_uri" {
  description = "MongoDB Atlas connection string, including the database name. No default: you must supply it."
  type        = string
  sensitive   = true

  validation {
    condition     = startswith(var.mongodb_uri, "mongodb")
    error_message = "mongodb_uri must start with mongodb:// or mongodb+srv://."
  }
}

variable "jwt_secret" {
  description = "Secret used to sign JWTs. Use at least 32 random characters (openssl rand -base64 48)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.jwt_secret) >= 32
    error_message = "jwt_secret must be at least 32 characters long."
  }
}

variable "jwt_expires_in" {
  description = "How long a login token stays valid (for example 15m, 1h, 7d)."
  type        = string
  default     = "1h"
}

variable "tags" {
  description = "Extra tags added to every resource."
  type        = map(string)
  default     = {}
}
```

### File 2: `main.tf`

```hcl
############################################################
# 1. Terraform settings and the AWS provider
############################################################

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region

  # Tags added automatically to every resource that supports tags
  default_tags {
    tags = merge({ Project = var.project_name, ManagedBy = "terraform" }, var.tags)
  }
}

############################################################
# 2. Data sources: look up the default VPC, its subnets and the Ubuntu image
############################################################

# The default VPC that every AWS account has in every region
data "aws_vpc" "default" {
  default = true
}

# Its default subnets: one per Availability Zone. They are PUBLIC: their route table
# sends internet traffic to the internet gateway, and servers get a public IP.
data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }

  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

# The newest official Ubuntu 24.04 image published by Canonical
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical's AWS account ID

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

############################################################
# 3. Locals: named values calculated once and reused
############################################################

locals {
  name = var.project_name

  # Use the subnet you asked for, otherwise the first default subnet.
  # sort() makes the choice stable, and try() gives "" instead of an error when there is none.
  subnet_id = var.subnet_id != "" ? var.subnet_id : try(sort(data.aws_subnets.default.ids)[0], "")

  # The address of the API. Port 80 is the web default, so it is left out of the URL.
  api_url = var.app_port == 80 ? "http://${aws_eip.app.public_ip}" : "http://${aws_eip.app.public_ip}:${var.app_port}"

  # The address used for git clone: with a token for a private repository, plain for a public one
  clone_url = var.repo_token == "" ? var.repo_url : replace(var.repo_url, "https://", "https://x-access-token:${var.repo_token}@")

  # The script the instance runs once, as root, on its first boot
  user_data = <<-EOT
    #!/bin/bash
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    export HOME=/root

    APP_DIR=/opt/blog-api

    # 1) Install git and Node.js 22 (the instance has a public IP, so it reaches the internet directly)
    apt-get -o DPkg::Lock::Timeout=300 update -y
    apt-get -o DPkg::Lock::Timeout=300 install -y git curl ca-certificates gnupg
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get -o DPkg::Lock::Timeout=300 install -y nodejs

    # 2) The application: clone the repository, check out the requested branch, tag or commit,
    #    then remove any access token from the saved remote address
    mkdir -p "$APP_DIR"
    cd "$APP_DIR"
    git clone --quiet '${local.clone_url}' .
    git checkout --quiet '${var.repo_ref}'
    git remote set-url origin '${var.repo_url}'
    echo "Deployed commit: $(git rev-parse HEAD)"

    # Install the dependencies (exact versions when the repository has a package-lock.json)
    if [ -f package-lock.json ]; then
      npm ci --omit=dev
    else
      npm install --omit=dev
    fi

    # 3) Settings and secrets (the quoted 'EOF' stops bash from expanding a $ inside the values)
    cat > .env <<'EOF'
    PORT=${var.app_port}
    NODE_ENV=production
    MONGODB_URI=${var.mongodb_uri}
    JWT_SECRET=${var.jwt_secret}
    JWT_EXPIRES_IN=${var.jwt_expires_in}
    EOF
    chmod 600 .env

    # 4) Run the app as a systemd service: starts now, restarts after a crash, starts again after a reboot.
    #    It runs as root, which is what allows it to listen on port 80.
    cat > /etc/systemd/system/blog-api.service <<'EOF'
    [Unit]
    Description=Blog API
    After=network-online.target
    Wants=network-online.target

    [Service]
    WorkingDirectory=/opt/blog-api
    EnvironmentFile=/opt/blog-api/.env
    ExecStart=/usr/bin/node server.js
    Restart=always
    RestartSec=5

    [Install]
    WantedBy=multi-user.target
    EOF
    systemctl daemon-reload
    systemctl enable --now blog-api
  EOT
}

############################################################
# 4. Security group: the firewall
############################################################

resource "aws_security_group" "app" {
  name        = "${local.name}-sg"
  description = "Blog API: the app port from allowed_cidrs, optional SSH from ssh_cidr"
  vpc_id      = data.aws_vpc.default.id

  ingress {
    description = "The API"
    from_port   = var.app_port
    to_port     = var.app_port
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }

  # A dynamic block creates this ingress rule ONLY when ssh_cidr is set
  dynamic "ingress" {
    for_each = var.ssh_cidr == "" ? [] : [var.ssh_cidr]

    content {
      description = "SSH from my IP"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = [ingress.value]
    }
  }

  egress {
    description = "All outbound (package downloads, git clone and MongoDB Atlas)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = { Name = "${local.name}-sg" }
}

############################################################
# 5. A network interface with a fixed public IP (Elastic IP)
############################################################

resource "aws_network_interface" "app" {
  subnet_id       = local.subnet_id
  security_groups = [aws_security_group.app.id]
  description     = "${local.name} API network interface"

  tags = { Name = "${local.name}-eni" }

  lifecycle {
    precondition {
      condition     = local.subnet_id != ""
      error_message = "No default subnet was found. Run 'aws ec2 create-default-vpc', or set subnet_id to a public subnet."
    }
  }
}

# The Elastic IP is attached to the network interface BEFORE the server exists, so the server has its
# final public IP from its very first second, and the same IP survives replacing or restarting the server.
resource "aws_eip" "app" {
  domain            = "vpc"
  network_interface = aws_network_interface.app.id

  tags = { Name = "${local.name}-eip" }
}

############################################################
# 6. The EC2 instance, in a PUBLIC (default) subnet
############################################################

resource "aws_instance" "app" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.instance_type
  user_data                   = local.user_data
  user_data_replace_on_change = true # a new user_data (a new repo_url, repo_ref, port, secret...) replaces the instance

  # Use the network interface created above (its subnet, security group and Elastic IP)
  network_interface {
    network_interface_id = aws_network_interface.app.id
    device_index         = 0
  }

  # IMDSv2 only
  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 12
    encrypted   = true
  }

  tags = { Name = "${local.name}-api" }

  # Make sure the Elastic IP is attached to the interface before the server boots
  depends_on = [aws_eip.app]
}
```

### File 3: `outputs.tf`

```hcl
output "api_url" {
  description = "Public URL of the API."
  value       = local.api_url
}

output "elastic_ip" {
  description = "The fixed public IP of the server. Add it to the MongoDB Atlas Network Access list (as x.x.x.x/32)."
  value       = aws_eip.app.public_ip
}

output "instance_id" {
  description = "ID of the EC2 instance."
  value       = aws_instance.app.id
}

output "default_vpc_id" {
  description = "ID of the default VPC the server lives in."
  value       = data.aws_vpc.default.id
}

output "subnet_id" {
  description = "The default (public) subnet the server was placed in."
  value       = local.subnet_id
}

output "deployed_ref" {
  description = "The Git repository and reference the server clones at boot."
  value       = "${var.repo_url} @ ${var.repo_ref}"
}

output "boot_log_command" {
  description = "Command that prints the instance's boot log (the output of the user data script)."
  value       = "aws ec2 get-console-output --instance-id ${aws_instance.app.id} --latest --output text --region ${var.aws_region}"
}

output "ssh_command" {
  description = "How to get a shell on the server."
  value       = var.ssh_cidr == "" ? "SSH is closed. Set ssh_cidr to your IP (for example 203.0.113.7/32), run terraform apply, then use this output again." : "aws ec2-instance-connect ssh --instance-id ${aws_instance.app.id} --os-user ubuntu --region ${var.aws_region}"
}

output "load_test_command" {
  description = "autocannon command that burns CPU on the server through the /load endpoint."
  value       = "npx autocannon -c 10 -d 120 -t 30 \"${local.api_url}/load?ms=100\""
}
```

### Check that you pasted everything correctly

```bash
ls
# main.tf  outputs.tf  variables.tf

terraform fmt -check      # prints nothing when the formatting is already correct
terraform init
terraform validate        # Success! The configuration is valid.
```

If `validate` reports an error it names the file and line. Common copy-paste slips are a missing closing `}`, and quotes that turned into curly quotes when copied from a document (Terraform only accepts straight `"`).

---

## 7. Every block in `main.tf`

| Block | Section | What it does |
|---|---|---|
| `terraform { ... }` | 1 | Requires Terraform 1.5 or newer and the AWS provider version 5.x |
| `provider "aws"` | 1 | Sets the region and adds the default tags to everything |
| `data "aws_vpc" "default"` | 2 | Finds the default VPC |
| `data "aws_subnets" "default"` | 2 | Lists the default subnets (one per zone) |
| `data "aws_ami" "ubuntu"` | 2 | Finds the newest official Ubuntu 24.04 image (published by Canonical) |
| `locals { ... }` | 3 | `name`; `subnet_id` (the subnet to use); `api_url` (the address of the API); `clone_url` (the address for `git clone`, with the token if one is set); `user_data` (the boot script) |
| `aws_security_group.app` | 4 | The firewall: the app port open to `allowed_cidrs`, SSH open to `ssh_cidr` if set (dynamic block), all outbound allowed |
| `aws_network_interface.app` | 5 | A network card in the chosen public subnet, wearing the security group. Its `precondition` checks that a subnet exists |
| `aws_eip.app` | 5 | The fixed public IP, attached to the network card |
| `aws_instance.app` | 6 | The server: boots from the network card, runs the boot script, IMDSv2 only, 12 GB encrypted disk. `user_data_replace_on_change` replaces it when the script changes |

### The boot script (the `user_data` local)

It runs once, as root, at the server's first boot:

| Step | What it does |
|---|---|
| 1 | Installs `git` and Node.js 22 from NodeSource (the server reaches the internet directly through its public IP) |
| 2 | Clones `repo_url` into `/opt/blog-api`, checks out `repo_ref`, resets the saved remote address (so a token is not kept on disk), prints the deployed commit hash, and installs the dependencies with `npm ci` (or `npm install` when there is no lock file) |
| 3 | Writes `/opt/blog-api/.env` with the port, the MongoDB URI and the JWT secret, readable only by root |
| 4 | Creates a systemd service that loads the `.env`, restarts the app after a crash, and starts it on every boot. It runs as root, which is what allows the default port 80 |

Terraform fills in `${local.clone_url}`, `${var.repo_ref}`, `${var.repo_url}`, `${var.app_port}`, `${var.mongodb_uri}`, `${var.jwt_secret}` and `${var.jwt_expires_in}` while building the script. Shell variables in the script are written without braces (`$APP_DIR`) so Terraform leaves them alone, and the quoted `<<'EOF'` stops the shell from expanding a `$` inside your secrets. The script is now only about 50 lines, far below the 16 KB user data limit, which is why the old size check is gone.

### Code changes versus infrastructure changes

Because the code is no longer part of the Terraform configuration, **pushing a commit does not change the plan** when `repo_ref = "main"`. To deploy new code, pick one of these:

| Way | Command | What happens |
|---|---|---|
| Pin a tag or commit | Set `repo_ref = "v1.1.0"` (or a commit hash) and run `terraform apply` | The boot script changes, so the instance is **replaced** with a clean server. The Elastic IP stays. Best for repeatable deployments |
| Rebuild from the same branch | `terraform apply -replace=aws_instance.app` | The instance is replaced and clones the current head of the branch |
| Update in place | SSH in and run `cd /opt/blog-api && sudo git pull && sudo npm ci --omit=dev && sudo systemctl restart blog-api` | No replacement, but the server drifts away from what Terraform describes |

### Outputs

| Output | Use |
|---|---|
| `api_url` | The address of the API (`http://IP`, or `http://IP:port` for a port other than 80) |
| `elastic_ip` | **The IP to allow-list in MongoDB Atlas** |
| `instance_id`, `default_vpc_id`, `subnet_id` | Which server, VPC and subnet were used |
| `deployed_ref` | Which repository and reference the server clones |
| `boot_log_command` | A ready-made command that prints the server's boot log |
| `ssh_command` | How to get a shell (or how to enable SSH) |
| `load_test_command` | A ready-made autocannon command for section 12 |

---

## 8. `terraform.tfvars`

Only `repo_url`, `mongodb_uri` and `jwt_secret` have no default, so a `terraform.tfvars` is nearly always useful. This one lists the useful variables. Save it next to `main.tf`:

```hcl
# terraform.tfvars  (loaded automatically; keep it private, it is in .gitignore)

aws_region    = "ap-south-1"
project_name  = "blog"
instance_type = "t3.micro"

# The Git repository with server.js and package.json (section 3)
repo_url = "https://github.com/your-user/blog-api.git"
repo_ref = "main"            # a branch, a tag such as "v1.0.0", or a full commit hash
# repo_token = "github_pat_..."   # only for a PRIVATE repository (read-only token)

# 80 gives a plain http://IP address. Any port from 1024 up also works (the URL then ends with :port).
app_port = 80

# Who may call the API. While testing, use ONLY your own IP.
# Find it with:  curl -s https://checkip.amazonaws.com    then add /32
allowed_cidrs = ["203.0.113.7/32"]

# Optional: open SSH from your IP (leave "" to keep SSH closed)
ssh_cidr = ""

# Optional: pick a specific default subnet (leave "" to use the first one)
subnet_id = ""

jwt_expires_in = "1h"

tags = {
  Owner       = "your-name"
  Environment = "learning"
}

# Secrets. "CHANGE_ME" is shorter than 32 characters on purpose, so Terraform
# stops with an error if you forget to replace it (openssl rand -base64 48).
mongodb_uri = "mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/blogdb?retryWrites=true&w=majority"
jwt_secret  = "CHANGE_ME"
```

If you would rather not put secrets in a file, delete the last two lines (and `repo_token`) and export `TF_VAR_mongodb_uri`, `TF_VAR_jwt_secret` and `TF_VAR_repo_token` instead. Remember that **a value in `terraform.tfvars` overrides the same variable set with `TF_VAR_`**.

---

## 9. Deploy it

### 9.1 Before you start

```bash
terraform version          # 1.5.0 or newer
aws --version
aws sts get-caller-identity
export AWS_REGION=ap-south-1
```

`get-caller-identity` must print your account. If not, run `aws configure` (or `aws sso login`).

Check that your repository is reachable and has the files the server needs (for a public repository):

```bash
git ls-remote https://github.com/your-user/blog-api.git main     # prints a commit hash
```

### 9.2 Make sure the default VPC exists

```bash
aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[].VpcId' --output text
```

If it prints a VPC ID, continue. If it prints nothing, create the default VPC (it is free):

```bash
aws ec2 create-default-vpc
```

### 9.3 Set your secrets

Either fill them in `terraform.tfvars` (section 8), or export them in this terminal:

```bash
export TF_VAR_mongodb_uri='mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/blogdb?retryWrites=true&w=majority'
export TF_VAR_jwt_secret="$(openssl rand -base64 48)"
echo "$TF_VAR_jwt_secret" > jwt.secret && chmod 600 jwt.secret
```

Keep the JWT secret stable. Changing it changes the boot script, which **replaces the server** and logs every user out.

### 9.4 Initialize, check, plan and apply

```bash
terraform init
terraform fmt
terraform validate
terraform plan
```

The plan should end with `Plan: 4 to add, 0 to change, 0 to destroy.` and show `user_data = (sensitive value)`. Then:

```bash
terraform apply
```

Type `yes`. This takes about **1 minute**, because there is no NAT gateway or load balancer to wait for. The outputs appear at the end.

### 9.5 Allow the Elastic IP in Atlas

```bash
terraform output -raw elastic_ip
```

1. In Atlas open **Network Access, Add IP Address**.
2. Enter the IP followed by `/32` (for example `13.201.10.20/32`), add the comment `blog-server`, and confirm.
3. Wait for the status **Active**.

There is no rush: the server keeps retrying the database connection every 5 seconds and connects by itself once the IP is active.

### 9.6 Wait for the server to boot

After `apply`, the boot script still needs **3 to 5 minutes** to install Node.js, clone the repository and install the packages. Watch the boot log if you want to see it (it ends with a `Deployed commit: ...` line once the clone has worked):

```bash
eval "$(terraform output -raw boot_log_command)"
```

The console log can lag a few minutes behind. The quickest test is to ask the API:

```bash
API=$(terraform output -raw api_url)
curl -m 5 $API/health
```

Until the server is up, this times out or is refused. When it answers `{"status":"ok", ...}`, the API is running.

### 9.7 Deploy a new version of the code

1. Change the code, commit and push it (optionally tag it: `git tag v1.1.0 && git push --tags`).
2. Tell Terraform which version to run, using one of the three ways in the table in section 7. The cleanest is to set `repo_ref = "v1.1.0"` in `terraform.tfvars` and run `terraform apply`. The plan shows `-/+ aws_instance.app (replaced)`, and the new server comes up with the same Elastic IP.

---

## 10. Test the API

```bash
API=$(terraform output -raw api_url)
curl $API/health
curl $API/ready          # {"db":"connected"} once Atlas accepts the Elastic IP
```

### Register, log in, and use the token

```bash
curl -s -X POST $API/api/auth/register -H "Content-Type: application/json" \
  -d '{"name":"Ada","email":"ada@example.com","password":"correct-horse-battery"}'

TOKEN=$(curl -s -X POST $API/api/auth/login -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"correct-horse-battery"}' | jq -r .token)

curl -s $API/api/auth/me -H "Authorization: Bearer $TOKEN"
```

### Blog posts

```bash
curl -s -X POST $API/api/posts -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"My first post","content":"Deployed in the default VPC","tags":["aws","terraform"]}'

curl -s "$API/api/posts?page=1&limit=5"
curl -s "$API/api/posts?tag=terraform"
curl -s $API/api/posts/mine -H "Authorization: Bearer $TOKEN"

ID=<paste a post id here>
curl -s -X PUT $API/api/posts/$ID -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"title":"Edited"}'
curl -i -X DELETE $API/api/posts/$ID -H "Authorization: Bearer $TOKEN"     # 204
```

### Check that security works

```bash
curl -i $API/api/posts/mine                                    # 401: no token
curl -i $API/api/auth/me -H "Authorization: Bearer abc.def"    # 401: invalid token
```

If you set `allowed_cidrs` to your own IP, a request from any other network times out. That is the security group working.

---

## 11. Get a shell on the server (optional)

This server is in a public subnet, so you do not need a bastion host, a private network trick or a key pair.

1. Open SSH **from your IP only**. In `terraform.tfvars`:

   ```hcl
   ssh_cidr = "203.0.113.7/32"     # your IP, from: curl -s https://checkip.amazonaws.com
   ```

   Run `terraform apply`. It only edits the security group, which is an in-place change (`~`), so the server is not replaced.
2. Connect with EC2 Instance Connect, which pushes a temporary key to the server and opens an SSH session (AWS CLI v2.12 or newer):

   ```bash
   eval "$(terraform output -raw ssh_command)"
   ```

   That runs `aws ec2-instance-connect ssh --instance-id i-... --os-user ubuntu`.
3. Useful commands on the server:

   ```bash
   sudo journalctl -u blog-api -n 50 --no-pager     # the API's own logs
   sudo systemctl status blog-api
   sudo ls -l /opt/blog-api/.env                    # -rw------- root root
   sudo git -C /opt/blog-api log -1 --oneline       # which commit is running
   curl -s localhost/ready                          # use :3000 here if app_port is not 80
   ```

4. When you are done, set `ssh_cidr = ""` and apply again to close SSH.

Your IP can change (home networks, VPNs), so if the connection times out, check that `ssh_cidr` still matches `curl -s https://checkip.amazonaws.com`.

---

## 12. Load test it

Terraform printed a ready-made command:

```bash
$(terraform output -raw load_test_command)
```

That is `autocannon` with 10 connections for 120 seconds against `/load?ms=100`. Each request burns about 100 ms of one CPU core, and Node runs your code on one thread, so expect roughly 10 requests per second and latency of about a second while the connections queue. In the EC2 console (instance, **Monitoring**) the CPU climbs toward about 50% on a `t3.micro`, because it has two vCPUs and Node uses one. Basic monitoring updates every 5 minutes, so give the graph time.

A heavier and a lighter run:

```bash
npx autocannon -c 5  -d 60 "$API/load?ms=20"
npx autocannon -c 30 -d 60 -t 30 "$API/load?ms=300"
```

If you restricted `allowed_cidrs` to your IP, run the test from that same machine. There is only one server, so nothing scales. For automatic scaling, use the Auto Scaling layout from the previous guide.

---

## 13. Security notes

This layout is quick, but it is **directly exposed**. Know the trade-offs:

| Topic | What it means here | What to do |
|---|---|---|
| **The server is on the internet** | Anyone in `allowed_cidrs` can reach the API port. The default is the whole internet | While testing, set `allowed_cidrs` to your own `/32` |
| **No HTTPS** | Passwords and JWTs travel as plain text over HTTP | Do not use real passwords. For real use, put the API behind a load balancer or CloudFront with a certificate, or run a reverse proxy such as Caddy with a domain name |
| **The API runs as root** | It needs root to listen on port 80. A bug in the API would give an attacker root | Use a port above 1024 (for example `app_port = 3000`) and run the service as an unprivileged user |
| **No rate limiting** | The login route can be hammered | Add rate limiting in the API, or a WAF in front |
| **Secrets in user data and state** | Anyone who can view the instance's user data, or read `terraform.tfstate`, can read the MongoDB URI and JWT secret (and `repo_token`, if used) | Keep state private, restrict IAM access, rotate secrets if exposed |
| **The code is cloned from the internet** | A branch name such as `main` means "whatever is there at boot". Whoever can push to that branch controls what runs on your server, as root | Deploy a **tag or a full commit hash**, protect the branch, and use a read-only token for private repositories |
| **Never commit secrets to the repository** | The MongoDB URI and JWT secret reach the server through Terraform, not through Git | Keep `.env` in the repository's `.gitignore` |
| **Atlas allows the Elastic IP** | Only this server's IP can reach your database | Remove the entry from Atlas when you destroy the stack |
| **Cost** | No NAT gateway or load balancer, but AWS charges hourly for every public IPv4 address, including an Elastic IP | Check current pricing, and run `terraform destroy` when you are done |

---

## 14. Experiments

`plan` never changes anything, and `apply` always asks first.

| Try this | What you will see | What it teaches |
|---|---|---|
| `terraform plan -var 'allowed_cidrs=["1.2.3.4/32"]'` | `~` on the security group only | A rule change is in place, the server stays |
| `terraform plan -var 'allowed_cidrs=[]'` | An error from your `error_message` | `alltrue` and `length` in a validation |
| `terraform plan -var 'allowed_cidrs=["not-a-cidr"]'` | The same error | `can(cidrhost(...))` catching bad input |
| `terraform plan -var 'ssh_cidr=203.0.113.7/32'` | `~` on the security group, a new SSH rule | The `dynamic` block appearing |
| `terraform plan -var 'app_port=8080'` | `~` on the security group and `-/+` on the instance | The new port also changes the boot script, which replaces the server. The Elastic IP stays |
| `terraform plan -var 'instance_type=t3.small'` | `~` on the instance | Some changes do not need a new server |
| `terraform plan -var 'jwt_expires_in=2h'` | `-/+` on the instance | `user_data_replace_on_change` |
| `terraform plan -var 'repo_ref=v1.1.0'` | `-/+` on the instance | A new Git reference changes the boot script, so the server is rebuilt from that version of the code |
| `terraform plan -var 'repo_ref=bad ref'` | An error from your `error_message` | `can(regex(...))` protecting the shell script from unsafe text |
| Push a commit to `main`, then `terraform plan` | `No changes` | The code is not part of the Terraform configuration any more |
| `terraform apply -replace=aws_instance.app` | `-/+` on the instance only | Forcing a rebuild so the server clones the newest commit |
| `terraform plan -destroy` | Everything marked `-` | What `destroy` would do |

Explore afterwards:

```bash
terraform state list                       # the four resources
terraform state show aws_eip.app           # the Elastic IP and what it is attached to
terraform graph | head -30
```

And in `terraform console` (type `exit` to leave):

```bash
terraform console
> data.aws_vpc.default.id
> data.aws_subnets.default.ids
> sort(data.aws_subnets.default.ids)[0]
> local.api_url
> local.clone_url
```

---

## 15. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `No valid credential sources found` | AWS credentials are missing in this terminal. Run `aws configure` or `aws sso login` |
| `Resource precondition failed: No default subnet was found` | The account has no default VPC. Run `aws ec2 create-default-vpc`, or set `subnet_id` |
| Terraform asks you to type a value for `repo_url`, `mongodb_uri` or `jwt_secret` | These have no default. Put them in `terraform.tfvars`, or export the matching `TF_VAR_` variables in this terminal |
| `repo_url must be an https:// address ...` | Use the HTTPS clone address (`https://github.com/user/repo.git`), not the `git@github.com:` SSH form, and remove spaces and quotes |
| `jwt_secret must be at least 32 characters long` | The `CHANGE_ME` placeholder is still there. Use `openssl rand -base64 48` |
| `InvalidGroup.Duplicate` (security group `blog-sg` already exists) | Another stack in the default VPC uses the same `project_name`. Change `project_name` or delete the old group |
| `Unsupported instance type` for that zone | The chosen zone does not offer the type. Set `subnet_id` to a default subnet in another zone, or change `instance_type` |
| `AddressLimitExceeded` | Too many Elastic IPs in this region. Release unused ones |
| `curl` to the API times out | The server is still booting (wait 3 to 5 minutes), or your current IP is not in `allowed_cidrs`, or the port in the URL does not match `app_port` |
| Boot log shows `fatal: could not read Username` or `Repository not found` | The repository is private (or the URL is wrong). Make it public, or set `repo_token` to a read-only token with access to that repository |
| Boot log shows `error: pathspec '...' did not match` | `repo_ref` is not a branch, tag or commit that exists in the repository. Push it, or fix the name |
| Boot log shows `npm error` or `ENOENT ... package.json` | The repository must contain `package.json` (and `server.js`) at its top level. Commit them and push |
| The API keeps restarting (`journalctl -u blog-api`) | Often `Cannot find module` (a dependency missing from `package.json`) or a syntax error in the pushed code |
| `/ready` stays `503` | Atlas is refusing the connection. Check that the Elastic IP is in Network Access and **Active**, the password and `/blogdb` in the URI are right, and the password is URL-encoded |
| SSH times out | `ssh_cidr` must be your **current** public IP with `/32`, and you must have applied after setting it |
| The boot log shows `apt-get`, `curl` or `git clone` errors about the network | The server could not reach the internet. Check that the subnet really is public (route to an internet gateway) and that outbound traffic is allowed |
| `Error acquiring the state lock` | Another Terraform command is running, or one was interrupted. Wait, or use `terraform force-unlock` with the ID shown |

---

## 16. Destroy everything

```bash
terraform destroy
```

Type `yes`. Terraform deletes the instance, the Elastic IP, the network interface and the security group in the right order, and it takes about a minute. Your **default VPC is never touched**, because it was only looked up. Your **Git repository is not touched either**.

Then clean up what Terraform does not manage:

- **Atlas:** remove the Elastic IP from Network Access, and delete the `blog_app` user or the cluster if you no longer need them.
- **GitHub:** revoke the access token if you created one for a private repository.
- **Local files:** delete `jwt.secret` if you will not use it again.
- **Check nothing is left billing:**

```bash
aws ec2 describe-addresses --query 'Addresses[].[PublicIp,AllocationId,AssociationId]'
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running \
  --query 'Reservations[].Instances[].InstanceId'
aws ec2 describe-network-interfaces --filters "Name=description,Values=*API network interface*" \
  --query 'NetworkInterfaces[].NetworkInterfaceId'
```

Each should print an empty list, or only things that belong to other projects. The state file `terraform.tfstate` stays on disk after destroy and may still hold old secrets, so delete it or keep it private.

---

## 17. Which layout should I use?

| | Default VPC, one public server (this guide) | Custom VPC, private server, load balancer (previous guide) |
|---|---|---|
| Resources to create | 4 | 23 |
| Time to deploy | about 1 minute | about 5 minutes |
| Hourly cost | Lowest | Higher (NAT gateway and load balancer) |
| Server reachable from the internet | Yes, directly | No, only through the load balancer |
| Shell access | Easy (SSH from your IP) | Needs an extra service |
| Fixed IP for the database allow-list | The Elastic IP | The NAT gateway's Elastic IP |
| Grows into Auto Scaling | Needs a redesign | Natural next step |
| Teaches | Data sources, `dynamic`, conditionals, ENI and Elastic IP, deploying from Git | VPC, subnets, route tables, NAT, load balancers |
| Best for | Demos, tests, personal projects | Anything you want to look like production |

A sensible path: start here to see the API working in a minute, then move to the custom VPC when you want a production-style network, private servers and scaling. The same infrastructure written with Pulumi instead of Terraform is in the companion guide, `blog-api-default-vpc-pulumi.md`.