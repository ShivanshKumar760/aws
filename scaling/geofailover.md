# Multi-Region Geo Routing and Failover Demo (US + Bangalore)

A hands-on project that shows **geo-DNS routing** and **automatic failover** using:

- A Node.js API with a CPU-crashing load route (`/cpu/crash`) and an `/info` route
- Two VPS servers: **R1 = US**, **R2 = Bangalore (BLR)**
- **AWS Route 53** geolocation routing and health checks (Europe goes to US, Asia goes to BLR)
- A **React** frontend with **US Load**, **India Load** and **Info** buttons and a map diagram
- **Let's Encrypt (certbot)** certificates on both servers
- A **SOCKS proxy through a US bastion** so you can test "as a US user" from India

> ⚠️ `/cpu/crash` is intentionally destructive. It will freeze the server it hits. Only run it on demo VPS machines, and remove the route (or set `ENABLE_CRASH=false`) when you are done.

---

## 1. Architecture

```
                     ┌────────────────────────────┐
   Browser (React) ──►  api.yourdomain.com        │
   hosted on         │  Route 53 geolocation      │
   Cloudflare Pages  └──────┬──────────────┬──────┘
                            │              │
              Europe/NA/Default          Asia
                            │              │
                  ┌─────────▼───┐    ┌─────▼────────┐
                  │ us-pool     │    │ blr-pool     │   (failover records
                  │ PRIMARY: US │    │ PRIMARY: BLR │    + health checks)
                  │ SECOND.: BLR│    │ SECOND.: US  │
                  └─────┬───────┘    └──────┬───────┘
                        │                   │
                 ┌──────▼──────┐     ┌──────▼──────┐
                 │  US VPS     │     │  BLR VPS    │
                 │ nginx :443  │     │ nginx :443  │
                 │ node  :3000 │     │ node  :3000 │
                 └─────────────┘     └─────────────┘
```

**Why two layers of records?** Route 53 geolocation routing alone does not fail over to a *specific* other region when the target is unhealthy. It just falls back to a broader geo match. So each geolocation record is an **alias to a failover record set** (`us-pool`, `blr-pool`). That gives you: "Europe goes to US, and if US is down, to BLR".

### Hostnames used

| Hostname | Purpose |
|---|---|
| `app.yourdomain.com` | React frontend (Cloudflare Pages) |
| `api.yourdomain.com` | Geo-routed API entry point (Route 53) |
| `us-origin.api.yourdomain.com` | Direct to US VPS (used by "US Load" and health checks) |
| `blr-origin.api.yourdomain.com` | Direct to BLR VPS (used by "India Load" and health checks) |
| `us-pool.api.yourdomain.com` | Failover pool: US first, BLR second |
| `blr-pool.api.yourdomain.com` | Failover pool: BLR first, US second |

Replace `yourdomain.com` everywhere with your real domain.

**What changed from the first draft:** code now goes through GitHub instead of `rsync`, the frontend deploys via Wrangler/Cloudflare Pages Git integration, the API runs under PM2 in cluster mode instead of a single `node` process under systemd, there's a parallel Kubernetes (k3s) version of the same two-region test, and a dedicated section explains how certificates are kept in sync across servers and clusters.

---

## 2. Project structure

```
geo-demo/
├── backend/
│   ├── package.json
│   └── server.js
└── frontend/
    ├── package.json
    ├── vite.config.js
    ├── index.html
    ├── .env
    └── src/
        ├── main.jsx
        ├── App.jsx
        └── App.css
```

---

## 3. Backend (Node.js + Express)

### `backend/package.json`

```json
{
  "name": "geo-api",
  "version": "1.0.0",
  "main": "server.js",
  "scripts": {
    "start": "node server.js"
  },
  "dependencies": {
    "cors": "^2.8.5",
    "express": "^4.21.0"
  }
}
```

### `backend/server.js`

```js
const express = require('express');
const cors = require('cors');
const os = require('os');
const { Worker } = require('worker_threads');

const app = express();

const PORT = process.env.PORT || 3000;
const REGION = (process.env.REGION || 'unknown').toLowerCase(); // "us" or "blr"
const REGION_LABELS = { us: 'United States (R1)', blr: 'India - Bangalore (R2)' };
const ENABLE_CRASH = process.env.ENABLE_CRASH === 'true';
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || '*';

app.set('trust proxy', true); // we sit behind nginx
app.use(cors({ origin: FRONTEND_ORIGIN }));

// ---------- /health : used by Route 53 + the frontend status lights ----------
app.get('/health', (req, res) => {
  res.json({ ok: true, region: REGION });
});

// ---------- /info : who am I, where am I ----------
app.get('/info', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    hostname: os.hostname(),
    region: REGION,
    regionLabel: REGION_LABELS[REGION] || REGION,
    servedAt: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    clientIp: req.ip,
    cpus: os.cpus().length,
    loadAvg: os.loadavg(),
  });
});

// ---------- /cpu/crash : intentionally burns every CPU core ----------
let burning = false;

function burnCpu(seconds) {
  const workers = [];
  const spinner = `while (true) { Math.sqrt(Math.random() * Math.random()); }`;

  // one busy worker thread per core
  for (let i = 0; i < os.cpus().length; i++) {
    workers.push(new Worker(spinner, { eval: true }));
  }

  // ALSO block the main event loop so the HTTP server stops answering
  // (this is what makes the Route 53 health check fail)
  const end = seconds > 0 ? Date.now() + seconds * 1000 : Infinity;
  while (Date.now() < end) {
    Math.sqrt(Math.random() * Math.random());
  }

  // only reached when a finite duration was requested
  workers.forEach((w) => w.terminate());
  burning = false;
  console.log('CPU burn finished, server recovering');
}

app.get('/cpu/crash', (req, res) => {
  if (!ENABLE_CRASH) {
    return res.status(403).json({ ok: false, message: 'ENABLE_CRASH is not true on this server' });
  }
  if (burning) {
    return res.json({ ok: true, message: 'Already burning CPU' });
  }

  // seconds=0 (default) means "until the server is rebooted / restarted"
  const seconds = Number(req.query.seconds) || 0;
  burning = true;

  res.json({
    ok: true,
    region: REGION,
    hostname: os.hostname(),
    message: `CPU burn started on ${REGION.toUpperCase()} (${seconds ? seconds + 's' : 'until restart'}). Goodbye!`,
  });

  // give the response time to flush before we freeze the event loop
  setTimeout(() => burnCpu(seconds), 200);
});

// bind to localhost only: nginx is the public face
app.listen(PORT, '127.0.0.1', () => {
  console.log(`geo-api [${REGION}] listening on 127.0.0.1:${PORT} (crash route ${ENABLE_CRASH ? 'ENABLED' : 'disabled'})`);
});
```

Test locally:

```bash
cd backend
npm install
REGION=us ENABLE_CRASH=true node server.js
curl localhost:3000/info
curl localhost:3000/cpu/crash?seconds=15   # self-recovering test
```

---

## 4. Frontend (React + Vite)

Create it:

```bash
npm create vite@latest frontend -- --template react
cd frontend && npm install
```

### `frontend/.env`

```env
VITE_API_GEO=https://api.yourdomain.com
VITE_US_ORIGIN=https://us-origin.api.yourdomain.com
VITE_BLR_ORIGIN=https://blr-origin.api.yourdomain.com
```

### `frontend/src/main.jsx`

```jsx
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(<App />);
```

### `frontend/src/App.jsx`

```jsx
import { useEffect, useState } from 'react';
import './App.css';

const GEO = import.meta.env.VITE_API_GEO;
const ORIGINS = {
  us: import.meta.env.VITE_US_ORIGIN,
  blr: import.meta.env.VITE_BLR_ORIGIN,
};

async function getJson(url, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = performance.now();
  try {
    const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    const data = await r.json();
    return { ok: r.ok, data, ms: Math.round(performance.now() - started) };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

function MapDiagram({ status, active }) {
  const us = { x: 170, y: 170 };
  const blr = { x: 590, y: 260 };
  const europe = { x: 430, y: 115 };
  const asia = { x: 590, y: 170 };
  const color = (s) => (s === 'up' ? '#22c55e' : s === 'down' ? '#ef4444' : '#94a3b8');

  const dots = [];
  for (let x = 20; x < 800; x += 24) {
    for (let y = 20; y < 400; y += 24) {
      dots.push(<circle key={`${x}-${y}`} cx={x} cy={y} r="1.2" fill="#1e293b" />);
    }
  }

  return (
    <svg viewBox="0 0 800 400" className="map">
      <rect width="800" height="400" rx="16" fill="#0f172a" />
      {dots}

      {/* rough continents */}
      <ellipse cx="170" cy="150" rx="115" ry="85" fill="#1e293b" opacity="0.8" />
      <ellipse cx="430" cy="115" rx="65" ry="45" fill="#1e293b" opacity="0.8" />
      <ellipse cx="580" cy="190" rx="135" ry="95" fill="#1e293b" opacity="0.8" />

      {/* static geo rules */}
      <path d={`M${europe.x},${europe.y} Q300,60 ${us.x},${us.y}`} stroke="#475569" strokeDasharray="6 6" fill="none" />
      <path d={`M${asia.x},${asia.y} L${blr.x},${blr.y}`} stroke="#475569" strokeDasharray="6 6" fill="none" />
      <text x="300" y="70" fill="#94a3b8" fontSize="12">Europe → US</text>
      <text x="610" y="215" fill="#94a3b8" fontSize="12">Asia → BLR</text>

      {/* failover arrows */}
      {status.us === 'down' && status.blr !== 'down' && (
        <path d={`M${us.x},${us.y} Q380,330 ${blr.x},${blr.y}`} stroke="#f59e0b" strokeWidth="3" strokeDasharray="8 6" fill="none">
          <animate attributeName="stroke-dashoffset" from="28" to="0" dur="1s" repeatCount="indefinite" />
        </path>
      )}
      {status.blr === 'down' && status.us !== 'down' && (
        <path d={`M${blr.x},${blr.y} Q380,330 ${us.x},${us.y}`} stroke="#f59e0b" strokeWidth="3" strokeDasharray="8 6" fill="none">
          <animate attributeName="stroke-dashoffset" from="28" to="0" dur="1s" repeatCount="indefinite" />
        </path>
      )}

      {/* regions */}
      {[['us', us, 'US VPS (R1)'], ['blr', blr, 'Bangalore VPS (R2)']].map(([key, p, label]) => (
        <g key={key}>
          {active === key && (
            <circle cx={p.x} cy={p.y} r="16" fill="none" stroke="#38bdf8" strokeWidth="3">
              <animate attributeName="r" from="16" to="34" dur="1.4s" repeatCount="indefinite" />
              <animate attributeName="opacity" from="1" to="0" dur="1.4s" repeatCount="indefinite" />
            </circle>
          )}
          <circle cx={p.x} cy={p.y} r="14" fill={color(status[key])} stroke="#0f172a" strokeWidth="3" />
          <text x={p.x} y={p.y + 36} fill="#e2e8f0" fontSize="14" textAnchor="middle">{label}</text>
          <text x={p.x} y={p.y + 52} fill={color(status[key])} fontSize="12" textAnchor="middle">
            {status[key].toUpperCase()}
          </text>
        </g>
      ))}
    </svg>
  );
}

export default function App() {
  const [status, setStatus] = useState({ us: 'checking', blr: 'checking' });
  const [info, setInfo] = useState(null);
  const [log, setLog] = useState([]);

  const addLog = (msg) =>
    setLog((l) => [`${new Date().toLocaleTimeString()}  ${msg}`, ...l].slice(0, 50));

  // poll both origins every 3s to colour the map
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      const [us, blr] = await Promise.all([
        getJson(`${ORIGINS.us}/health`, 2500),
        getJson(`${ORIGINS.blr}/health`, 2500),
      ]);
      if (!stop) setStatus({ us: us.ok ? 'up' : 'down', blr: blr.ok ? 'up' : 'down' });
    };
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);

  const bombard = async (region) => {
    addLog(`Sending /cpu/crash to ${region.toUpperCase()} origin…`);
    const res = await getJson(`${ORIGINS[region]}/cpu/crash`, 5000);
    addLog(res.ok ? res.data.message : `No response (${res.error}). Server is probably melting 🔥`);
  };

  const fetchInfo = async () => {
    addLog('GET /info via geo-routed domain…');
    const res = await getJson(`${GEO}/info`, 5000);
    if (res.ok) {
      setInfo({ ...res.data, ms: res.ms });
      addLog(`Served by ${res.data.regionLabel} (${res.data.hostname}) in ${res.ms}ms`);
    } else {
      setInfo(null);
      addLog(`Info failed: ${res.error}`);
    }
  };

  return (
    <div className="page">
      <h1>Geo Routing &amp; Failover Demo</h1>

      <MapDiagram status={status} active={info?.region} />

      <div className="buttons">
        <button className="us" onClick={() => bombard('us')}>🇺🇸 US Load</button>
        <button className="in" onClick={() => bombard('blr')}>🇮🇳 India Load</button>
        <button className="info" onClick={fetchInfo}>ℹ️ Info</button>
      </div>

      {info && (
        <div className="card">
          <h3>Response from {info.regionLabel}</h3>
          <p><b>Hostname:</b> {info.hostname}</p>
          <p><b>Region:</b> {info.region}</p>
          <p><b>Your IP (as seen by server):</b> {info.clientIp}</p>
          <p><b>Uptime:</b> {info.uptimeSeconds}s &nbsp; <b>Latency:</b> {info.ms}ms</p>
        </div>
      )}

      <pre className="log">{log.join('\n') || 'Event log…'}</pre>
    </div>
  );
}
```

### `frontend/src/App.css`

```css
body { margin: 0; background: #020617; color: #e2e8f0; font-family: system-ui, sans-serif; }
.page { max-width: 860px; margin: 0 auto; padding: 24px 16px 60px; }
h1 { font-size: 1.5rem; }
.map { width: 100%; height: auto; }
.buttons { display: flex; gap: 12px; margin: 20px 0; flex-wrap: wrap; }
button { flex: 1; min-width: 140px; padding: 14px; border: 0; border-radius: 10px;
         font-size: 1rem; font-weight: 600; color: #fff; cursor: pointer; }
button:hover { filter: brightness(1.15); }
.us { background: #dc2626; } .in { background: #ea580c; } .info { background: #0284c7; }
.card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 4px 18px; }
.log { background: #0f172a; border-radius: 12px; padding: 14px; min-height: 120px;
       font-size: 0.8rem; white-space: pre-wrap; color: #94a3b8; }
```

### `frontend/index.html` and `vite.config.js`

Use the Vite template defaults. Make sure `index.html` has `<div id="root"></div>` and loads `/src/main.jsx`.

---

## 4.5 Push the code to GitHub

Create one repo with both apps (or two repos, your call — this guide assumes one repo with `backend/` and `frontend/` folders).

```bash
cd geo-demo
git init
cat > .gitignore <<'EOF'
node_modules/
dist/
.env
EOF
git add -A
git commit -m "Initial commit: geo demo backend + frontend"
gh repo create geo-demo --private --source=. --remote=origin --push
# or, without gh CLI:
# git remote add origin git@github.com:YOUR_USER/geo-demo.git
# git push -u origin main
```

Everything from here (Pages, the droplets, k8s) pulls from this repo instead of copying files by hand.

---

## 5. Deploy the frontend to Cloudflare Pages (Wrangler + GitHub)

There are two ways to do this. Use **Git integration** for normal day-to-day deploys (push to `main` → it builds and deploys automatically); use **Wrangler CLI** for one-off deploys, local testing, or a GitHub Actions pipeline if you want deploys triggered by CI instead of Cloudflare's own build step.

### 5.1 Install and authenticate Wrangler

```bash
cd frontend
npm install -D wrangler
npx wrangler --version
npx wrangler login       # opens a browser, authorizes your Cloudflare account
```

`wrangler whoami` confirms which account/zone you're authenticated against.

### 5.2 Option A — Git integration (recommended: push to GitHub, Cloudflare builds it)

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Pick the `geo-demo` GitHub repo (authorize the Cloudflare GitHub App if asked) and the `main` branch.
3. Build settings:
   - **Root directory:** `frontend`
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
4. **Environment variables** (Settings → Environment variables), set for both Production and Preview:
   - `VITE_API_GEO=https://api.yourdomain.com`
   - `VITE_US_ORIGIN=https://us-origin.api.yourdomain.com`
   - `VITE_BLR_ORIGIN=https://blr-origin.api.yourdomain.com`
5. Save and deploy. From now on, every `git push` to `main` triggers a new build; every PR gets its own preview URL.
6. Pages project → **Custom domains** → add `app.yourdomain.com`. Since your zone is on Cloudflare already, the CNAME is created for you automatically.

### 5.3 Option B — Wrangler CLI (manual or CI-driven)

`frontend/wrangler.toml`:

```toml
name = "geo-demo"
pages_build_output_dir = "dist"
```

Manual deploy from your laptop:

```bash
npm run build
npx wrangler pages deploy dist --project-name geo-demo
```

GitHub Actions (`.github/workflows/deploy-frontend.yml`), triggered on push, if you want CI instead of Cloudflare's own builder:

```yaml
name: Deploy frontend to Cloudflare Pages
on:
  push:
    branches: [main]
    paths: ["frontend/**"]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "22" }
      - run: npm ci
        working-directory: frontend
      - run: npm run build
        working-directory: frontend
        env:
          VITE_API_GEO: https://api.yourdomain.com
          VITE_US_ORIGIN: https://us-origin.api.yourdomain.com
          VITE_BLR_ORIGIN: https://blr-origin.api.yourdomain.com
      - uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          workingDirectory: frontend
          command: pages deploy dist --project-name=geo-demo
```

Create the `CLOUDFLARE_API_TOKEN` (My Profile → API Tokens → **Edit Cloudflare Workers** template, scoped to the account) and `CLOUDFLARE_ACCOUNT_ID` as GitHub repo secrets. Don't run both Option A and the Actions workflow against the same Pages project — pick one trigger mechanism so you don't get duplicate builds.

---

## 6. DigitalOcean droplet setup (both regions)

You need two droplets: one in a US datacenter region (e.g. `nyc1` or `sfo3`), one in `blr1` (Bangalore). Repeat everything in this section once per droplet.

### 6.1 Create the droplet

**Dashboard:** Create → Droplets → pick the region (`San Francisco`/`New York` for US, `Bangalore` for BLR) → Image: **Ubuntu 24.04 LTS** → Size: Basic, Regular, at least **2 vCPUs** (cluster mode needs more than 1 CPU to show anything) → add your SSH key → Hostname: `geo-us-01` / `geo-blr-01`.

**Or with `doctl` CLI** (install from `snap install doctl`, then `doctl auth init`):

```bash
# list regions/sizes/images if you want to double check slugs
doctl compute region list
doctl compute size list

doctl compute droplet create geo-us-01 \
  --region sfo3 --size s-2vcpu-4gb --image ubuntu-24-04-x64 \
  --ssh-keys YOUR_SSH_KEY_FINGERPRINT --tag-names geo-demo,us

doctl compute droplet create geo-blr-01 \
  --region blr1 --size s-2vcpu-4gb --image ubuntu-24-04-x64 \
  --ssh-keys YOUR_SSH_KEY_FINGERPRINT --tag-names geo-demo,blr

doctl compute droplet list
```

Get your SSH key fingerprint with `doctl compute ssh-key list`, or upload one first with `doctl compute ssh-key import mykey --public-key-file ~/.ssh/id_ed25519.pub`.

### 6.2 First login and a non-root user

```bash
ssh root@US_DROPLET_IP
adduser deploy
usermod -aG sudo deploy
rsync --archive --chown=deploy:deploy ~/.ssh /home/deploy   # copy your key over
exit
ssh deploy@US_DROPLET_IP
```

From here on, all commands run as `deploy` (replace `ubuntu` with `deploy` anywhere earlier in this guide said `ubuntu`).

### 6.3 Add a Deploy Key for the private GitHub repo

On each droplet:

```bash
ssh-keygen -t ed25519 -C "geo-us-01-deploy-key" -f ~/.ssh/github_deploy -N ""
cat ~/.ssh/github_deploy.pub
```

GitHub → your repo → **Settings → Deploy keys → Add deploy key** → paste it, leave **read-only** checked (no write access needed on the server). Then on the droplet:

```bash
cat >> ~/.ssh/config <<'EOF'
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/github_deploy
  IdentitiesOnly yes
EOF
ssh -T git@github.com   # should say "Hi YOUR_USER/geo-demo! ... but does not provide shell access"
```

A single droplet can hold a deploy key per repo; if you reuse the same key on both droplets that's fine too, you only need to add it to GitHub once.

### 6.4 Reserved (static) IP

By default a droplet's public IP changes if you ever recreate it. Assign a **Reserved IP** to each droplet (Networking → Reserved IPs → Assign) so your Route 53 A records don't need updating if you rebuild a box. Use the reserved IP, not the ephemeral one, in all the DNS records in section 8.

---

## 7. Server setup (run on BOTH droplets)

Assume Ubuntu 22.04/24.04, logged in as the `deploy` user created above. Change `REGION` per server (`us` on the US box, `blr` on the Bangalore box).

### 7.1 Packages, Node.js, and firewall

```bash
sudo apt update && sudo apt install -y nginx certbot python3-certbot-dns-route53 git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2

sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw --force enable
```

### 7.2 Clone the repo from GitHub (no more rsync)

```bash
sudo mkdir -p /opt/geo-api && sudo chown deploy:deploy /opt/geo-api
git clone git@github.com:YOUR_USER/geo-demo.git /opt/geo-api-repo
ln -s /opt/geo-api-repo/backend /opt/geo-api
cd /opt/geo-api && npm install --omit=dev
```

To update later:

```bash
cd /opt/geo-api-repo && git pull
cd backend && npm install --omit=dev
pm2 reload geo-api   # zero-downtime reload, see 7.4
```

Wrap those three lines in a `deploy.sh` script, or wire them into a GitHub Actions **self-hosted runner** / an `appleboy/ssh-action` step if you want `git push` to auto-deploy. For a demo, running them by hand over SSH is simpler and easier to reason about while you're also crashing the box on purpose.

### 7.3 Environment file: `/etc/geo-api.env`

```env
PORT=3000
REGION=us            # use "blr" on the Bangalore server
ENABLE_CRASH=true
FRONTEND_ORIGIN=https://app.yourdomain.com
```

### 7.4 Process management with PM2, cluster mode

Cluster mode runs one worker process per CPU core, with PM2 transparently load-balancing incoming connections across them (it patches Node so every worker can bind the same port — you don't change `server.js` at all). This also makes the "load test" more realistic: a single curl to `/cpu/crash` only freezes the worker that request lands on, not the whole box.

`/opt/geo-api/ecosystem.config.js`:

```js
module.exports = {
  apps: [
    {
      name: 'geo-api',
      script: 'server.js',
      cwd: '/opt/geo-api',
      exec_mode: 'cluster',
      instances: 'max',       // one worker per vCPU; use a number (e.g. 2) to pin it
      env_file: '/etc/geo-api.env',
      max_memory_restart: '400M',
      // PM2's own restart-on-crash does NOT help against a frozen (not exited)
      // event loop. See the note below about demoing a full region outage.
    },
  ],
};
```

```bash
cd /opt/geo-api
pm2 start ecosystem.config.js
pm2 save                       # remember this process list across reboots
pm2 startup                    # prints a systemd command — run the one it prints, once, with sudo
pm2 status
pm2 logs geo-api
curl localhost:3000/info
```

> **Demoing a real region outage with cluster mode:** a single `/cpu/crash` request only burns one worker; the others keep answering `/health`, so Route 53 would still see the node as healthy. For the "whole region goes down" demo, either:
> - fire `instances` concurrent requests at `/cpu/crash` at once (e.g. `for i in $(seq 1 4); do curl -s URL/cpu/crash & done`), or
> - temporarily drop to `instances: 1` (`pm2 scale geo-api 1`) before the demo so one request really does take the node offline, matching the "single VPS" story from section 1.
>
> `pm2 restart geo-api` recovers it; `pm2 reload geo-api` would normally be zero-downtime, but a frozen worker needs a hard `restart`, not a `reload`.

### 7.5 nginx: `/etc/nginx/sites-available/geo-api`

Do this **after** the certificate exists (section 9). Until then, skip it.

```nginx
server {
    listen 80;
    server_name api.yourdomain.com *.api.yourdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name api.yourdomain.com us-origin.api.yourdomain.com blr-origin.api.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/api.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 3s;
        proxy_read_timeout 5s;   # fail fast when node is frozen
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/geo-api /etc/nginx/sites-enabled/geo-api
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

---

## 8. DNS: Cloudflare + Route 53

### 8.1 The important catch

Your domain is on Cloudflare, but **Route 53 geolocation routing only works if Route 53 answers the DNS queries**. The clean solution is to **delegate just the `api` subdomain** to Route 53. Everything else (like `app.yourdomain.com`) stays on Cloudflare.

### 8.2 Create the hosted zone

1. AWS Console → Route 53 → **Create hosted zone**
2. Domain name: `api.yourdomain.com`, type **Public hosted zone**
3. Note the **4 NS values** (like `ns-123.awsdns-45.com`) and the **hosted zone ID**.

### 8.3 Delegate from Cloudflare

In Cloudflare DNS for `yourdomain.com`, add **4 NS records**:

| Type | Name | Value |
|---|---|---|
| NS | `api` | `ns-xxx.awsdns-xx.org` |
| NS | `api` | `ns-xxx.awsdns-xx.com` |
| NS | `api` | `ns-xxx.awsdns-xx.net` |
| NS | `api` | `ns-xxx.awsdns-xx.co.uk` |

NS records cannot be proxied, so there is no orange-cloud to worry about. Check with `dig NS api.yourdomain.com +short`.

### 8.4 Records inside the Route 53 zone

Create them in this order. Use **TTL 20** on everything for fast failover.

**Step 1: plain origin records (used for direct access and health checks)**

| Name | Type | Value |
|---|---|---|
| `us-origin.api.yourdomain.com` | A | US_VPS_IP |
| `blr-origin.api.yourdomain.com` | A | BLR_VPS_IP |

**Step 2: health checks** (Route 53 → Health checks → Create)

| Setting | HC-US | HC-BLR |
|---|---|---|
| Monitor | Endpoint | Endpoint |
| Protocol | HTTPS, port 443 | HTTPS, port 443 |
| Domain name | `us-origin.api.yourdomain.com` | `blr-origin.api.yourdomain.com` |
| Path | `/health` | `/health` |
| Advanced → Request interval | **Fast (10s)** | **Fast (10s)** |
| Failure threshold | **2** | **2** |
| Enable SNI | ✅ | ✅ |

**Step 3: failover pools**

| Name | Type | Policy | Failover | Value | Health check | Set ID |
|---|---|---|---|---|---|---|
| `us-pool.api.yourdomain.com` | A | Failover | Primary | US_VPS_IP | HC-US | us-pool-primary |
| `us-pool.api.yourdomain.com` | A | Failover | Secondary | BLR_VPS_IP | HC-BLR | us-pool-secondary |
| `blr-pool.api.yourdomain.com` | A | Failover | Primary | BLR_VPS_IP | HC-BLR | blr-pool-primary |
| `blr-pool.api.yourdomain.com` | A | Failover | Secondary | US_VPS_IP | HC-US | blr-pool-secondary |

**Step 4: geolocation records for the public name**

All are **A, Alias** records for `api.yourdomain.com`, targeting another record in the same hosted zone, with **Evaluate target health = Yes**.

| Location | Alias target | Set ID |
|---|---|---|
| Europe | `us-pool.api.yourdomain.com` | geo-europe |
| North America | `us-pool.api.yourdomain.com` | geo-na |
| Asia | `blr-pool.api.yourdomain.com` | geo-asia |
| Default | `us-pool.api.yourdomain.com` | geo-default |

Result:

- Europe / North America / everyone else → US, with BLR as backup
- Asia → BLR, with US as backup

### 8.5 Verify DNS without leaving India

Query Route 53 directly and pretend to be a client from a given subnet (EDNS client subnet):

```bash
NS=$(dig NS api.yourdomain.com +short | head -1)

# pretend to be in the US (Google's 8.8.8.0/24 is US)
dig @$NS api.yourdomain.com +subnet=8.8.8.0/24 +short

# pretend to be in India (use any Indian ISP /24)
dig @$NS api.yourdomain.com +subnet=49.36.0.0/24 +short
```

You should get the US IP for the first and the BLR IP for the second.

---

## 9. Let's Encrypt certificates with certbot (both servers)

### Why DNS-01 (not HTTP-01)?

`api.yourdomain.com` is geo-routed. Let's Encrypt's HTTP-01 check would land on *whichever* server DNS picks, so one server could never prove it owns the name. **DNS-01** validates through a TXT record in Route 53, so both servers can request certificates independently, and wildcard names work too.

### About "certbot can only issue one certificate for the domain"

This is a common worry but it isn't actually a hard limit — read section 13 ("Keeping certificates in sync") for the full picture before you decide. Short version: Let's Encrypt doesn't stop you from issuing **separate, independent certificates for the same name** from two different machines; it only rate-limits how many you request per week (50 certs/week per registered domain, 5 *identical* duplicates/week). So the straightforward approach below — **each server runs its own DNS-01 request and gets its own cert/key pair** — works fine and needs no syncing at all. Section 13 covers that plus the alternative (issue once, sync the files) for cases where you specifically want one shared cert, such as the Kubernetes setup in section 12.

### 9.1 Create an IAM user for certbot

IAM → Users → create `certbot-dns01` → attach this inline policy (replace `YOUR_ZONE_ID`) → create an access key:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["route53:ListHostedZones", "route53:GetChange"],
      "Resource": ["*"]
    },
    {
      "Effect": "Allow",
      "Action": ["route53:ChangeResourceRecordSets"],
      "Resource": ["arn:aws:route53:::hostedzone/YOUR_ZONE_ID"]
    }
  ]
}
```

### 9.2 Put the credentials on each server

```bash
sudo mkdir -p /root/.aws
sudo tee /root/.aws/credentials > /dev/null <<'EOF'
[default]
aws_access_key_id = AKIA................
aws_secret_access_key = ........................................
EOF
sudo chmod 600 /root/.aws/credentials
```

### 9.3 Issue the certificate (run on EACH server)

The NS delegation from section 8.3 must already be live. Let's Encrypt checks public DNS.

```bash
sudo certbot certonly --dns-route53 \
  -d api.yourdomain.com \
  -d '*.api.yourdomain.com' \
  -m you@example.com --agree-tos --no-eff-email
```

This single certificate covers `api.`, `us-origin.api.`, `blr-origin.api.` and the pool names.

### 9.4 Auto-renewal and nginx reload

```bash
sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh > /dev/null <<'EOF'
#!/bin/sh
systemctl reload nginx
EOF
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh

sudo certbot renew --dry-run
systemctl list-timers | grep certbot
```

Now create the nginx config from section 7.5 and reload. Then test:

```bash
curl https://us-origin.api.yourdomain.com/info
curl https://blr-origin.api.yourdomain.com/info
```

---

## 10. Testing "as a US user" from India with a SOCKS proxy via a US bastion

Route 53 decides based on **where the DNS query comes from**. Sending your browser's traffic *and* its DNS lookups through a US server makes you look like a US user.

Your US VPS can be the bastion, or use a separate small US box.

### 10.1 Open the tunnel

```bash
ssh -D 1080 -N -f -C ubuntu@US_BASTION_IP
```

- `-D 1080` opens a local SOCKS5 proxy on `127.0.0.1:1080`
- `-N` means no remote shell, `-f` backgrounds it

Check it works:

```bash
curl --socks5-hostname 127.0.0.1:1080 https://ipinfo.io/country    # → US
curl https://ipinfo.io/country                                      # → IN
```

### 10.2 Browser setup

**Firefox (easiest):** Settings → Network Settings → Manual proxy configuration
- SOCKS Host `127.0.0.1`, Port `1080`, **SOCKS v5**
- ✅ **Proxy DNS when using SOCKS v5** (critical: this makes DNS resolve on the bastion)

**Chrome in a separate profile:**

```bash
# Linux
google-chrome --user-data-dir=/tmp/chrome-us --proxy-server="socks5://127.0.0.1:1080"

# macOS
open -na "Google Chrome" --args --user-data-dir=/tmp/chrome-us --proxy-server="socks5://127.0.0.1:1080"
```

Run two browsers side by side: a **normal one (India)** and the **proxied one (US)**.

### 10.3 CLI check

```bash
curl --socks5-hostname 127.0.0.1:1080 https://api.yourdomain.com/info   # → region "us"
curl https://api.yourdomain.com/info                                    # → region "blr"
```

Always use `--socks5-hostname` (not `--socks5`) so DNS is resolved by the bastion.

> Stop the tunnel with `pkill -f "ssh -D 1080"`.

---

## 11. Demo script

1. Open `https://app.yourdomain.com` in **both** browsers (normal = India, proxied = US). The map should show both servers green.
2. Click **Info** in each browser:
   - India browser shows `region: blr`
   - Proxied US browser shows `region: us`
3. In the US browser, click **🇺🇸 US Load**. This hits `us-origin.api…/cpu/crash`, so the US VPS pegs every core and freezes. Within seconds the US node on the map turns **red**.
4. Wait about 30 to 40 seconds (health check 10s × 2 failures, plus 20s DNS TTL).
5. Click **Info** in the US browser again. It now returns **`region: blr`**, and the map shows the amber failover arrow from US to BLR.
6. Optional: click **🇮🇳 India Load** to take down BLR as well, then watch both go red.
7. **Recover** by restarting the process, or rebooting from your VPS panel:

```bash
pm2 restart geo-api
```

Within about 30 seconds the health checks go green and US traffic returns to the US VPS.

Use `/cpu/crash?seconds=60` if you want a burn that ends by itself.

---

## 12. Kubernetes: the same test on two single-node clusters

This repeats the whole exercise, but instead of PM2 on bare Ubuntu, each region runs a one-node Kubernetes cluster (via **k3s**, a lightweight distribution that's a single binary and is fine for a demo on one droplet each). You still use the same two droplets, the same Route 53 setup from section 8, and the same container image.

### 12.1 Install k3s (run on each droplet separately — they do NOT join each other)

```bash
curl -sfL https://get.k3s.io | sh -
sudo k3s kubectl get nodes          # should show one Ready node
sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config
sudo chown $(id -u):$(id -g) ~/.kube/config
kubectl get nodes
```

These are two **independent, unrelated** single-node clusters — "US cluster" and "BLR cluster" — not one cluster stretched across regions. That matches the "R1 US / R2 BLR" story from section 1: Route 53 still decides which cluster's ingress IP a visitor's DNS resolves to.

k3s ships with **Traefik** as its ingress controller and local-path storage out of the box, so there's nothing else to install for routing.

### 12.2 Containerize the backend

`backend/Dockerfile`:

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js ./
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
```

Build and push to GitHub Container Registry (so both clusters can pull the same image without you copying files around):

```bash
cd backend
docker build -t ghcr.io/YOUR_USER/geo-api:latest .
echo $GHCR_TOKEN | docker login ghcr.io -u YOUR_USER --password-stdin
docker push ghcr.io/YOUR_USER/geo-api:latest
```

Or wire this into `.github/workflows/build-image.yml` with `docker/build-push-action` so every push to `main` rebuilds and pushes the image — then `kubectl rollout restart` on each cluster to pick it up.

### 12.3 Kubernetes manifests (apply once per cluster, changing `REGION`)

`k8s/deployment.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: geo-api
spec:
  replicas: 1   # keep at 1 so one /cpu/crash request really takes the region down, matching section 1
  selector:
    matchLabels: { app: geo-api }
  template:
    metadata:
      labels: { app: geo-api }
    spec:
      containers:
        - name: geo-api
          image: ghcr.io/YOUR_USER/geo-api:latest
          ports: [{ containerPort: 3000 }]
          envFrom:
            - configMapRef: { name: geo-api-env }
          readinessProbe:
            httpGet: { path: /health, port: 3000 }
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet: { path: /health, port: 3000 }
            periodSeconds: 10
            failureThreshold: 3
            timeoutSeconds: 3
---
apiVersion: v1
kind: Service
metadata:
  name: geo-api
spec:
  selector: { app: geo-api }
  ports: [{ port: 80, targetPort: 3000 }]
```

`k8s/configmap-us.yaml` (use `configmap-blr.yaml` with `REGION: "blr"` on the other cluster):

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: geo-api-env
data:
  REGION: "us"
  ENABLE_CRASH: "true"
  FRONTEND_ORIGIN: "https://app.yourdomain.com"
```

`k8s/ingress.yaml` — fill in `tls.secretName` once section 13 has created it:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: geo-api
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: websecure
spec:
  tls:
    - hosts: ["us-origin.api.yourdomain.com"]   # blr-origin... on the other cluster
      secretName: geo-api-tls
  rules:
    - host: us-origin.api.yourdomain.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: { name: geo-api, port: { number: 80 } }
```

Apply, on each cluster:

```bash
kubectl apply -f k8s/configmap-us.yaml   # or configmap-blr.yaml
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/ingress.yaml
kubectl get pods,svc,ingress
```

### 12.4 Point DNS at the clusters

Each droplet's public IP (the same reserved IPs from 6.4) is now k3s/Traefik's entry point on ports 80/443 instead of nginx's. The **existing Route 53 records from section 8 don't need to change** — `us-origin.api.yourdomain.com` and `blr-origin.api.yourdomain.com` still point at the same droplet IPs, Traefik is just answering there now instead of nginx. If you want nginx and k3s on the same box at the same time for comparison, either run k3s on two new droplets, or move nginx to a different port and adjust the health checks.

### 12.5 Run the same crash/failover test

```bash
curl https://us-origin.api.yourdomain.com/cpu/crash
kubectl get pods -w      # watch the pod go NotReady, then get killed and restarted by the liveness probe
```

What's different from the PM2 version: Kubernetes's own liveness probe will eventually `kubectl delete` and recreate the frozen pod on its own (self-healing at the pod level), on top of Route 53 failing the region over to the other cluster (self-healing at the region level) — so you're watching two layers of automatic recovery at once. If you want the pod-level self-healing to not mask the region-level failover during the demo, bump `livenessProbe.failureThreshold`/`periodSeconds` up, or just watch the Route 53 health check and the `kubectl get pods -w` output side by side and narrate both.

---

## 13. Keeping certificates in sync across servers and clusters

You now have up to **four** places that want a TLS certificate for `api.yourdomain.com` / `*.api.yourdomain.com`: the US droplet's nginx, the BLR droplet's nginx (or, if you did section 12, the US k3s cluster and the BLR k3s cluster). Here's how to think about it.

### 13.1 You usually don't need to sync anything

Let's Encrypt doesn't enforce "one certificate per domain, ever." Its rate limits (as of this writing) are roughly **50 new certificates per registered domain per week** and **5 *identical* duplicate certificates per week** — issuing the same name from two different servers with DNS-01 counts fine against the 50/week budget, it just can't be the *exact* same request 5+ times in a row. So **Option A — each place issues and renews its own independent certificate via DNS-01** (exactly what section 9 already walks through) is the normal, recommended approach, and it needs zero syncing: both droplets already each have `/root/.aws/credentials` and can each run `certbot renew` on their own schedule.

Use Option A unless you have a specific reason not to (an auditor who wants exactly one cert serial number in use, or a cert-issuing process you're not allowed to run on every box).

### 13.2 Option B — issue once, push the files to the others

If you do want a single certificate/key pair used everywhere, issue it in one place and distribute the files with a renewal hook. Pick one server as the "issuer" (say, the US droplet).

**Generate a push-only SSH key on the issuer, for reaching the other boxes:**

```bash
# on the US droplet (the issuer)
ssh-keygen -t ed25519 -f ~/.ssh/cert_sync -N ""
ssh-copy-id -i ~/.ssh/cert_sync.pub deploy@BLR_DROPLET_IP
```

**Sync script**, `/usr/local/bin/sync-cert.sh` on the issuer:

```bash
#!/bin/bash
set -euo pipefail
DOMAIN=api.yourdomain.com
TARGETS=("deploy@BLR_DROPLET_IP")   # add more hosts if you also run the k3s clusters

for host in "${TARGETS[@]}"; do
  rsync -az -e "ssh -i /home/deploy/.ssh/cert_sync" \
    "/etc/letsencrypt/live/$DOMAIN/" "$host:/tmp/geo-cert/"
  ssh -i /home/deploy/.ssh/cert_sync "$host" \
    "sudo mkdir -p /etc/letsencrypt/live/$DOMAIN && \
     sudo rsync -a /tmp/geo-cert/ /etc/letsencrypt/live/$DOMAIN/ && \
     sudo systemctl reload nginx"
done
```

```bash
sudo chmod +x /usr/local/bin/sync-cert.sh
```

**Wire it into certbot's renewal hook** so it runs automatically every time the cert actually renews, on the issuer:

```bash
sudo tee /etc/letsencrypt/renewal-hooks/deploy/sync-to-peers.sh > /dev/null <<'EOF'
#!/bin/sh
/usr/local/bin/sync-cert.sh
EOF
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/sync-to-peers.sh
```

On the **BLR droplet**, do *not* run `certbot certonly` for this domain at all — it only ever receives files from the issuer. Disable/skip certbot's own renewal there for this cert (or just never set up DNS-01 credentials on it).

### 13.3 Syncing into the Kubernetes clusters too

Kubernetes wants the certificate as a `Secret`, and a `Secret` doesn't cross clusters on its own. Two options, cleanest first:

**Preferred: run `cert-manager` independently in each cluster**, same idea as "don't sync, each place gets its own" from 13.1 — each cluster has its own `ClusterIssuer` using the DNS-01 Route 53 solver, and manages/renews its own `Secret` with no syncing at all:

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-route53
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef: { name: letsencrypt-route53-key }
    solvers:
      - dns01:
          route53:
            region: us-east-1
            accessKeyIDSecretRef: { name: route53-creds, key: access-key-id }
            secretAccessKeySecretRef: { name: route53-creds, key: secret-access-key }
```

(Install cert-manager with `kubectl apply -f https://github.com/cert-manager/cert-manager/releases/latest/download/cert-manager.yaml`, create the `route53-creds` Secret from the same IAM user as section 9.1, then reference `issuerRef: { name: letsencrypt-route53, kind: ClusterIssuer }` and `secretName: geo-api-tls` on a `Certificate` resource or directly on the Ingress's `tls` block from 12.3.)

**If you insist on one shared cert reused in the clusters too**, extend the `sync-cert.sh` script from 13.2 to also push into each cluster's API via `kubectl`, run from the issuer host with a kubeconfig for each cluster:

```bash
kubectl --kubeconfig ~/.kube/us-config create secret tls geo-api-tls \
  --cert=/etc/letsencrypt/live/api.yourdomain.com/fullchain.pem \
  --key=/etc/letsencrypt/live/api.yourdomain.com/privkey.pem \
  --dry-run=client -o yaml | kubectl --kubeconfig ~/.kube/us-config apply -f -

kubectl --kubeconfig ~/.kube/blr-config create secret tls geo-api-tls \
  --cert=/etc/letsencrypt/live/api.yourdomain.com/fullchain.pem \
  --key=/etc/letsencrypt/live/api.yourdomain.com/privkey.pem \
  --dry-run=client -o yaml | kubectl --kubeconfig ~/.kube/blr-config apply -f -
```

Add those two commands to the end of `sync-cert.sh` and copy each cluster's kubeconfig onto the issuer host (`scp` it once from each k3s node's `/etc/rancher/k3s/k3s.yaml`, editing the `server:` field to the node's public IP). Traefik picks up the updated Secret automatically; no pod restart needed.

### 13.4 Recommendation

For this demo: use **Option A** (13.1) for the two droplets, and **cert-manager per-cluster** (13.3, first option) if you build the Kubernetes version — both are "no syncing, each node proves DNS ownership and gets its own cert", which is simpler to operate and matches how Let's Encrypt is meant to be used. Reach for the sync script in 13.2/13.3 only if something external to this project genuinely requires one identical certificate everywhere.

---

## 14. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Proxied browser still shows `blr` | "Proxy DNS when using SOCKS v5" is off, or the browser already cached DNS. Restart the browser. |
| Failover takes too long | Check TTL is 20, health check interval is Fast (10s), and failure threshold is 2. Browsers also cache DNS and keep-alive connections, so hard-refresh or open a new tab. |
| Certbot fails with "NXDOMAIN" or "no TXT" | NS delegation (8.3) is not live yet. Verify with `dig NS api.yourdomain.com`. |
| Certbot "AccessDenied" | IAM policy zone ID is wrong, or credentials are not in `/root/.aws/credentials` (certbot runs as root). |
| Health check stuck "unhealthy" from the start | `/health` not reachable on 443, firewall blocking, or SNI unchecked. Test `curl https://us-origin.api.yourdomain.com/health`. |
| Browser CORS error | `FRONTEND_ORIGIN` in `/etc/geo-api.env` must exactly match `https://app.yourdomain.com`. Restart the service after editing. |
| `/cpu/crash` returns 403 | `ENABLE_CRASH=true` missing in the env file. |
| Can't SSH after the crash | A pegged tiny VPS can be unresponsive. Use the provider's console or power-cycle it. |
| `/cpu/crash` doesn't take the whole node down under PM2 | Cluster mode only freezes one worker per request. Send one concurrent request per instance, or `pm2 scale geo-api 1` before the demo (see section 7.4). |
| `git clone` / `ssh -T git@github.com` fails on a droplet | Deploy key not added to the repo, or `~/.ssh/config` `IdentityFile` path is wrong (section 6.3). Check with `ssh -vT git@github.com`. |
| k3s pod stuck `Pending` or `ImagePullBackOff` | Image isn't public (or the cluster has no pull secret for a private `ghcr.io` image) — either make the GHCR package public or `kubectl create secret docker-registry`. |
| cert-manager `Certificate` stuck `False` / not issuing | `kubectl describe certificaterequest` and `kubectl describe order` in the cluster; usually a wrong IAM policy/zone ID on the `route53-creds` Secret (section 13.3). |

---

## 15. Costs and cleanup

- Route 53: about $0.50/month per hosted zone, about $0.50 per health check (fast interval adds about $1 each).
- Two small VPS machines.
- Check your VPS provider's fair-use policy on sustained 100% CPU, since a short demo is fine.

When finished:

```bash
# on each droplet
pm2 delete geo-api
pm2 unstartup   # prints a command to remove the boot-time systemd unit pm2 installed — run it

# on each k3s node, if you built section 12
sudo /usr/local/bin/k3s-uninstall.sh
```

Delete the Route 53 health checks and hosted zone, the 4 `api` NS records in Cloudflare, and the IAM user `certbot-dns01`.