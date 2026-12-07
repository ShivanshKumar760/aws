# Deploy the blog API in the default VPC: one public instance, with Pulumi (TypeScript)

This guide builds **exactly the same infrastructure** as the Terraform guide (`blog-api-default-vpc-terraform.md`), but written with **Pulumi** in **TypeScript**:

- it uses the **default VPC** that every AWS account already has, so Pulumi creates **no network at all**,
- the server sits in a **public (default) subnet** with a **fixed public IP** (an Elastic IP),
- there is **one EC2 instance**, no load balancer and no NAT gateway,
- the server gets its code by **cloning a Git repository** when it boots. The code is not embedded in the infrastructure program.

Pulumi creates only **four resources**: a security group, a network interface, an Elastic IP and the instance (plus the Pulumi stack itself, which is not an AWS resource). It looks up the default VPC, its subnets and the Ubuntu image instead of building them.

You do not need to know Terraform to follow this guide. If you do, section 5 maps every Terraform idea to its Pulumi equivalent.

## Contents

1. [What you will build](#1-what-you-will-build)
2. [Project layout](#2-project-layout)
3. [The API and its Git repository](#3-the-api-and-its-git-repository)
4. [MongoDB Atlas setup](#4-mongodb-atlas-setup)
5. [Pulumi concepts used in this project](#5-pulumi-concepts-used-in-this-project)
6. [The complete Pulumi files](#6-the-complete-pulumi-files)
7. [Walkthrough of `index.ts`](#7-walkthrough-of-indexts)
8. [Stack configuration](#8-stack-configuration)
9. [Deploy it](#9-deploy-it)
10. [Test the API](#10-test-the-api)
11. [Get a shell on the server (optional)](#11-get-a-shell-on-the-server-optional)
12. [Load test it](#12-load-test-it)
13. [Security notes](#13-security-notes)
14. [Experiments](#14-experiments)
15. [Troubleshooting](#15-troubleshooting)
16. [Destroy everything](#16-destroy-everything)
17. [Pulumi or Terraform?](#17-pulumi-or-terraform)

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
│  │        │  security group: app port from allowedCidrs,          │   │
│  │        │                  SSH from sshCidr (optional)          │   │
│  │        ▼                                                       │   │
│  │  EC2 instance (Ubuntu 24.04 + Node.js API under systemd)       │   │
│  └───────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────────┘
        │ outbound: apt, npm, git clone (GitHub), MongoDB Atlas (from the Elastic IP)
        ▼
  GitHub (your repo)            MongoDB Atlas (allows only the Elastic IP)
```

The result is identical to the Terraform version: same four AWS resources, same boot script, same API, same Elastic IP trick (the IP is attached to the network card **before** the server exists, so the server has its final address from its first second).

---

## 2. Project layout

There are two separate things: the application repository (the code) and the Pulumi project (the infrastructure).

```
blog-api/                          # 1) Git repository with the code (section 3), pushed to GitHub
├── server.js                      #    the API
└── package.json                   #    its dependencies

blog-api-pulumi/                   # 2) Pulumi project (this guide)
├── Pulumi.yaml                    #    project definition (section 6)
├── package.json                   #    the program's own dependencies (section 6)
├── tsconfig.json                  #    TypeScript settings (section 6)
├── index.ts                       #    the infrastructure (section 6)
└── Pulumi.dev.yaml                #    your stack configuration, created by `pulumi config set` (section 8)
```

```bash
mkdir blog-api-pulumi && cd blog-api-pulumi
```

Use a **new, separate folder** so this stack has its own state and cannot interfere with the Terraform one. A `.gitignore` for the Pulumi folder:

```gitignore
node_modules/
bin/
Pulumi.*.yaml
jwt.secret
```

`Pulumi.dev.yaml` holds your configuration. Secrets in it are encrypted, but it is still safest to keep it out of Git unless you know how your team manages encryption keys.

---

## 3. The API and its Git repository

The server clones this repository when it boots, so the repository is the same one you use for the Terraform guide. If you already created it there, skip to the checklist at the end of this section.

### 3.1 Create the repository

In a **different folder** from the Pulumi one:

```bash
mkdir blog-api && cd blog-api
git init -b main
```

Create `package.json`:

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

Run `npm install` once to create `package-lock.json`, and commit it, so the server installs the exact versions with `npm ci`. Add a `.gitignore` containing `node_modules/` and `.env`.

### 3.2 `server.js`

Use the same `server.js` as in section 3.2 of the Terraform guide (the JWT blog API with `/health`, `/ready`, `/load`, `/api/auth/*` and `/api/posts`). Nothing in it changes between Terraform and Pulumi: it reads `PORT`, `MONGODB_URI`, `JWT_SECRET` and `JWT_EXPIRES_IN` from environment variables, and the boot script provides them.

### 3.3 Push it to GitHub

```bash
git add .
git commit -m "Blog API"
git remote add origin https://github.com/your-user/blog-api.git
git push -u origin main
```

### Checklist before you continue

| Item | Check |
|---|---|
| `server.js` and `package.json` are at the **top level** of the repository | The boot script runs `node server.js` from the repository root |
| `package-lock.json` is committed | Optional, but gives reproducible installs |
| The repository is public, or you have a read-only token | A private repository needs the optional `repoToken` setting (section 8) |
| You know the clone address and the reference | `repoUrl = https://github.com/your-user/blog-api.git`, `repoRef = main` (a branch, a tag or a full commit hash) |

---

## 4. MongoDB Atlas setup

1. In Atlas, create a cluster (the free **M0** tier is enough), ideally in a region near your AWS region.
2. **Database Access, Add New Database User.** Username `blog_app`, a long random password (letters and digits avoid escaping problems), and the privilege **Read and write to any database**.
3. **Connect, Drivers**, copy the connection string, replace `<password>`, and add the database name `blogdb` before the `?`:

   ```
   mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/blogdb?retryWrites=true&w=majority
   ```

   URL-encode special characters in the password (`@` is `%40`, `/` is `%2F`, `#` is `%23`).
4. **Leave Network Access for after `pulumi up`.** The server's fixed IP (the Elastic IP) is printed at the end, and you add it to Atlas then (section 9.5).

---

## 5. Pulumi concepts used in this project

### 5.1 Programs, projects and stacks

| Word | Meaning |
|---|---|
| **Project** | The folder with `Pulumi.yaml` and your program (`index.ts`) |
| **Program** | Ordinary TypeScript that creates resources by calling `new aws.ec2.Something(...)` |
| **Stack** | One deployment of the project, with its own configuration and state (here `dev`). You could have a `dev` and a `prod` stack of the same program |
| **State** | Pulumi's record of what it created. It is stored in **Pulumi Cloud** (free for individuals) or in a **local file** (section 9.1) |
| **Config** | Per-stack settings, read in the program with `new pulumi.Config()` |

### 5.2 Terraform to Pulumi, side by side

| Terraform | Pulumi (this project) |
|---|---|
| `variable "x" { default = ... }` | `cfg.get("x") ?? default` (stack config, set with `pulumi config set`) |
| `variable ... sensitive = true` | `cfg.requireSecret("x")`, set with `pulumi config set --secret` |
| `validation { condition ... }` | Plain `if (...) throw new Error(...)` in the program |
| `data "aws_vpc" "default"` | `await aws.ec2.getVpc({ default: true })` |
| `data "aws_subnets"` with `filter {}` | `await aws.ec2.getSubnets({ filters: [...] })` |
| `data "aws_ami"` | `await aws.ec2.getAmi({ ... })` |
| `locals { ... }` | Ordinary `const` values and functions |
| `cond ? a : b`, `try()`, `sort()` | The same `? :`, optional chaining `?.` and `.sort()` of TypeScript |
| `dynamic "ingress" { for_each ... }` | Build an array and `push()` into it only when needed |
| `can(regex(...))`, `replace(...)` | `RegExp.test(...)`, `String.replace(...)` |
| `resource "aws_eip" "app" {}` | `new aws.ec2.Eip("app", {})` |
| `aws_eip.app.id` | `eip.id` |
| `depends_on = [aws_eip.app]` | `{ dependsOn: [eip] }` (the second argument of the constructor) |
| `lifecycle { precondition }` | `throw new Error(...)` before creating the resource |
| `default_tags {}` on the provider | A `commonTags` object merged into each resource's `tags` |
| `output "x" { value = ... }` | A key in the object returned from the program |
| `terraform plan` / `apply` / `destroy` | `pulumi preview` / `up` / `destroy` |
| `terraform apply -replace=ADDR` | `pulumi up --replace URN` |

### 5.3 The one idea that is truly new: `Output<T>`

Some values only exist **after** AWS creates the resource, such as an Elastic IP's address. Pulumi wraps these in an `Output<T>`. You cannot use an `Output<string>` as a plain string, because the string does not exist yet when the program runs. Instead you transform it with `apply`:

```ts
const apiUrl = eip.publicIp.apply((ip) => `http://${ip}`);   // Output<string>
```

Or combine several with `pulumi.all`:

```ts
const userData = pulumi.all([mongodbUri, jwtSecret]).apply(([mongo, jwt]) => buildUserData(mongo, jwt));
```

Two facts make `Output` friendly here:

- Any `Output` derived from a **secret** is also a secret. The boot script contains the MongoDB URI and the JWT secret, so Pulumi stores the whole `userData` value encrypted in its state and hides it in `preview`.
- Resource arguments accept an `Output` directly. You can pass `eni.id` into another resource without calling `apply`.

### 5.4 An async program for data lookups

The data lookups (`getVpc`, `getSubnets`, `getAmi`) return normal promises. So the program is written as an **async function**, which lets you use `await` and plain TypeScript logic:

```ts
export = async () => {
  const vpc = await aws.ec2.getVpc({ default: true });
  // ... create resources ...
  return { apiUrl, elasticIp };   // these become the stack outputs
};
```

### 5.5 Names and logical IDs

`new aws.ec2.Eip("app", ...)` uses `"app"` as the **logical name**: Pulumi's own handle for the resource. Pulumi also adds a random suffix to the physical AWS name where AWS requires unique names. The visible AWS name in the console comes from the `Name` tag, which this program sets explicitly (`blog-sg`, `blog-eni`, `blog-eip`, `blog-api`). The security group is given an explicit `name` so it matches the Terraform version; use only one of the two guides in the same account and region at once, or change `projectName`.

---

## 6. The complete Pulumi files

Create these four files in the Pulumi folder (`blog-api-pulumi/`).

### File 1: `Pulumi.yaml`

```yaml
name: blog-api-default-vpc
description: JWT blog API on one public EC2 instance in the default VPC, code cloned from Git
runtime:
  name: nodejs
  options:
    typescript: true
```

### File 2: `package.json`

```json
{
  "name": "blog-api-default-vpc",
  "version": "1.0.0",
  "private": true,
  "devDependencies": {
    "@types/node": "^22.0.0",
    "typescript": "^5.6.0"
  },
  "dependencies": {
    "@pulumi/aws": "^6.0.0",
    "@pulumi/pulumi": "^3.0.0"
  }
}
```

Do not add `"type": "module"` here: this Pulumi program is CommonJS.

### File 3: `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "es2020",
    "module": "commonjs",
    "moduleResolution": "node",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "bin",
    "sourceMap": true
  },
  "include": ["index.ts"]
}
```

### File 4: `index.ts`

```ts
import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

// ---------------------------------------------------------------------------
// 1. Configuration (the Pulumi equivalent of Terraform variables)
// ---------------------------------------------------------------------------

const cfg = new pulumi.Config();
const awsCfg = new pulumi.Config("aws");

const region = awsCfg.require("region"); // set with: pulumi config set aws:region ap-south-1
const projectName = cfg.get("projectName") ?? "blog";
const instanceType = cfg.get("instanceType") ?? "t3.micro";
const appPort = cfg.getNumber("appPort") ?? 80;
const allowedCidrs = cfg.getObject<string[]>("allowedCidrs") ?? ["0.0.0.0/0"];
const sshCidr = cfg.get("sshCidr") ?? "";
const subnetIdSetting = cfg.get("subnetId") ?? "";
const jwtExpiresIn = cfg.get("jwtExpiresIn") ?? "1h";
const extraTags = cfg.getObject<Record<string, string>>("tags") ?? {};

const repoUrl = cfg.require("repoUrl");
const repoRef = cfg.get("repoRef") ?? "main";
const repoToken = cfg.getSecret("repoToken") ?? pulumi.output(""); // only for a private repository

const mongodbUri = cfg.requireSecret("mongodbUri");
const jwtSecret = cfg.requireSecret("jwtSecret");

// ---------------------------------------------------------------------------
// 2. Validation (the Pulumi equivalent of Terraform validation blocks)
// ---------------------------------------------------------------------------

function isCidr(value: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value);
  if (!m) return false;
  const octets = m.slice(1, 5).map(Number);
  return octets.every((o) => o <= 255) && Number(m[5]) <= 32;
}

if (!(appPort === 80 || (appPort >= 1024 && appPort <= 65535))) {
  throw new Error("appPort must be 80, or a number between 1024 and 65535.");
}
if (allowedCidrs.length === 0 || !allowedCidrs.every(isCidr)) {
  throw new Error('allowedCidrs must be a non-empty list of valid CIDR ranges, for example ["203.0.113.7/32"].');
}
if (sshCidr !== "" && !isCidr(sshCidr)) {
  throw new Error("sshCidr must be empty, or a valid CIDR range such as 203.0.113.7/32.");
}
// These values are pasted into a shell script, so they must not contain quotes, spaces or other shell characters.
if (!/^https:\/\/[A-Za-z0-9._/~%+-]+$/.test(repoUrl)) {
  throw new Error("repoUrl must be an https:// address without spaces or quotes, for example https://github.com/your-user/blog-api.git.");
}
if (!/^[A-Za-z0-9._/-]+$/.test(repoRef)) {
  throw new Error("repoRef may contain only letters, digits, dots, underscores, slashes and hyphens.");
}

const checkedMongodbUri = mongodbUri.apply((v) => {
  if (!v.startsWith("mongodb")) throw new Error("mongodbUri must start with mongodb:// or mongodb+srv://.");
  return v;
});
const checkedJwtSecret = jwtSecret.apply((v) => {
  if (v.length < 32) throw new Error("jwtSecret must be at least 32 characters long.");
  return v;
});
const checkedRepoToken = repoToken.apply((v) => {
  if (!/^[A-Za-z0-9_-]*$/.test(v)) throw new Error("repoToken may contain only letters, digits, underscores and hyphens.");
  return v;
});

// ---------------------------------------------------------------------------
// 3. The boot script (runs once, as root, on the server's first boot)
// ---------------------------------------------------------------------------

// The text starts at the left margin on purpose: heredoc terminators (EOF) must be at column 0.
function buildUserData(mongo: string, jwt: string, token: string): string {
  // With a token, the clone address carries it; without one, the plain address is used.
  const cloneUrl = token === "" ? repoUrl : repoUrl.replace("https://", `https://x-access-token:${token}@`);

  return `#!/bin/bash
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
git clone --quiet '${cloneUrl}' .
git checkout --quiet '${repoRef}'
git remote set-url origin '${repoUrl}'
echo "Deployed commit: $(git rev-parse HEAD)"

# Install the dependencies (exact versions when the repository has a package-lock.json)
if [ -f package-lock.json ]; then
  npm ci --omit=dev
else
  npm install --omit=dev
fi

# 3) Settings and secrets (the quoted 'EOF' stops bash from expanding a $ inside the values)
cat > .env <<'EOF'
PORT=${appPort}
NODE_ENV=production
MONGODB_URI=${mongo}
JWT_SECRET=${jwt}
JWT_EXPIRES_IN=${jwtExpiresIn}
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
`;
}

// Secret inputs make this whole Output a secret, so Pulumi encrypts it in the state and hides it in previews.
const userData = pulumi
  .all([checkedMongodbUri, checkedJwtSecret, checkedRepoToken])
  .apply(([mongo, jwt, token]) => buildUserData(mongo, jwt, token));

// ---------------------------------------------------------------------------
// 4. The program: look up the network, then create the four resources
// ---------------------------------------------------------------------------

export = async () => {
  const name = projectName;
  const commonTags = { Project: projectName, ManagedBy: "pulumi", ...extraTags };

  // ---- Data lookups (nothing is created) ----

  // The default VPC that every AWS account has in every region
  const vpc = await aws.ec2.getVpc({ default: true });

  // Its default subnets: one per Availability Zone. They are PUBLIC: their route table sends
  // internet traffic to the internet gateway, and servers get a public IP.
  const subnets = await aws.ec2.getSubnets({
    filters: [
      { name: "vpc-id", values: [vpc.id] },
      { name: "default-for-az", values: ["true"] },
    ],
  });

  // The newest official Ubuntu 24.04 image published by Canonical (account 099720109477)
  const ami = await aws.ec2.getAmi({
    mostRecent: true,
    owners: ["099720109477"],
    filters: [
      { name: "name", values: ["ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*"] },
      { name: "virtualization-type", values: ["hvm"] },
    ],
  });

  // Use the subnet you asked for, otherwise the first default subnet. The lookup does not promise an
  // order, so the IDs are sorted to make the choice the same on every run.
  const subnetId = subnetIdSetting !== "" ? subnetIdSetting : [...subnets.ids].sort()[0];
  if (!subnetId) {
    // The equivalent of the Terraform precondition on the network interface
    throw new Error("No default subnet was found. Run 'aws ec2 create-default-vpc', or set subnetId to a public subnet.");
  }

  // ---- 1) Security group: the firewall ----

  const ingress: aws.types.input.ec2.SecurityGroupIngress[] = [
    { description: "The API", fromPort: appPort, toPort: appPort, protocol: "tcp", cidrBlocks: allowedCidrs },
  ];
  // The SSH rule exists ONLY when sshCidr is set (Terraform used a dynamic block for this)
  if (sshCidr !== "") {
    ingress.push({ description: "SSH from my IP", fromPort: 22, toPort: 22, protocol: "tcp", cidrBlocks: [sshCidr] });
  }

  const sg = new aws.ec2.SecurityGroup("app", {
    name: `${name}-sg`,
    description: "Blog API: the app port from allowedCidrs, optional SSH from sshCidr",
    vpcId: vpc.id,
    ingress,
    egress: [
      {
        description: "All outbound (package downloads, git clone and MongoDB Atlas)",
        fromPort: 0,
        toPort: 0,
        protocol: "-1",
        cidrBlocks: ["0.0.0.0/0"],
      },
    ],
    tags: { ...commonTags, Name: `${name}-sg` },
  });

  // ---- 2) A network interface (a virtual network card) in the chosen public subnet ----

  const eni = new aws.ec2.NetworkInterface("app", {
    subnetId,
    securityGroups: [sg.id],
    description: `${name} API network interface`,
    tags: { ...commonTags, Name: `${name}-eni` },
  });

  // ---- 3) The Elastic IP, attached to the network interface BEFORE the server exists ----
  // The server has its final public IP from its very first second, and the same IP survives
  // replacing or restarting the server.

  const eip = new aws.ec2.Eip("app", {
    domain: "vpc",
    networkInterface: eni.id,
    tags: { ...commonTags, Name: `${name}-eip` },
  });

  // ---- 4) The EC2 instance, in a PUBLIC (default) subnet ----

  const instance = new aws.ec2.Instance(
    "app",
    {
      ami: ami.id,
      instanceType,
      userData,
      userDataReplaceOnChange: true, // a new user data (new repoRef, repoUrl, port, secret...) replaces the instance

      // Use the network interface created above (its subnet, security group and Elastic IP)
      networkInterfaces: [{ networkInterfaceId: eni.id, deviceIndex: 0 }],

      // IMDSv2 only
      metadataOptions: { httpTokens: "required" },

      rootBlockDevice: { volumeType: "gp3", volumeSize: 12, encrypted: true },

      tags: { ...commonTags, Name: `${name}-api` },
    },
    // Make sure the Elastic IP is attached to the interface before the server boots
    { dependsOn: [eip] },
  );

  // ---- Stack outputs (the equivalent of Terraform outputs) ----

  const apiUrl = eip.publicIp.apply((ip) => (appPort === 80 ? `http://${ip}` : `http://${ip}:${appPort}`));

  return {
    apiUrl,
    elasticIp: eip.publicIp,
    instanceId: instance.id,
    instanceUrn: instance.urn,
    defaultVpcId: vpc.id,
    subnetId,
    deployedRef: `${repoUrl} @ ${repoRef}`,
    bootLogCommand: instance.id.apply(
      (id) => `aws ec2 get-console-output --instance-id ${id} --latest --output text --region ${region}`,
    ),
    sshCommand:
      sshCidr === ""
        ? "SSH is closed. Set sshCidr to your IP (for example 203.0.113.7/32), run pulumi up, then use this output again."
        : instance.id.apply((id) => `aws ec2-instance-connect ssh --instance-id ${id} --os-user ubuntu --region ${region}`),
    loadTestCommand: apiUrl.apply((url) => `npx autocannon -c 10 -d 120 -t 30 "${url}/load?ms=100"`),
  };
};
```

### Check that you pasted everything correctly

```bash
ls
# Pulumi.yaml  index.ts  package.json  tsconfig.json

npm install                 # installs @pulumi/pulumi, @pulumi/aws and TypeScript
npx tsc --noEmit            # prints nothing when the TypeScript is valid
```

If `tsc` reports an error it names the file and line. Common copy-paste slips are a missing closing `}` or `)`, and curly quotes or backticks that were changed when copying from a document.

---

## 7. Walkthrough of `index.ts`

| Part | What it does |
|---|---|
| **1. Configuration** | Reads the stack settings. `cfg.get("x") ?? default` is an optional setting with a default, `cfg.require("x")` stops with a clear error if it is missing, and `cfg.requireSecret("x")` returns the value as a secret `Output` |
| **2. Validation** | The same rules as the Terraform `validation` blocks: port range, CIDR format, repository address and reference, MongoDB URI prefix, JWT secret length. Rules on plain values throw immediately. Rules on secrets run inside `apply`, so the error appears when Pulumi evaluates the program |
| **3. The boot script** | `buildUserData` returns the script as one string. It is wrapped in `pulumi.all([...]).apply(...)` because it contains secrets, which are only available as `Output`s |
| **4. The program** | An async function. It looks up the VPC, subnets and AMI, picks a subnet (and throws a helpful error when there is none), then creates the four resources in dependency order |
| **Stack outputs** | The object returned from the program. Each key becomes a stack output you can read with `pulumi stack output` |

### The four resources

| Resource | Logical name | What it does |
|---|---|---|
| `aws.ec2.SecurityGroup` | `app` | The firewall: the app port open to `allowedCidrs`, SSH open to `sshCidr` if set, all outbound allowed |
| `aws.ec2.NetworkInterface` | `app` | A network card in the chosen public subnet, wearing the security group |
| `aws.ec2.Eip` | `app` | The fixed public IP, attached to the network card |
| `aws.ec2.Instance` | `app` | The server: boots from the network card, runs the boot script, IMDSv2 only, 12 GB encrypted disk. `userDataReplaceOnChange` replaces it when the script changes |

Pulumi works out the order from the references (`sg.id` inside the network interface, `eni.id` inside the Elastic IP and the instance). The explicit `dependsOn: [eip]` covers the one dependency that is not visible in a reference: the Elastic IP must be attached **before** the instance boots.

### The boot script

Identical to the Terraform version:

| Step | What it does |
|---|---|
| 1 | Installs `git` and Node.js 22 from NodeSource |
| 2 | Clones `repoUrl` into `/opt/blog-api`, checks out `repoRef`, resets the saved remote address (so a token is not kept on disk), prints the deployed commit hash, and installs the dependencies with `npm ci` (or `npm install` when there is no lock file) |
| 3 | Writes `/opt/blog-api/.env` with the port, the MongoDB URI and the JWT secret, readable only by root |
| 4 | Creates a systemd service that loads the `.env`, restarts the app after a crash, and starts it on every boot |

In a TypeScript template string, `${...}` is filled in by TypeScript, while `$APP_DIR` and `$(git rev-parse HEAD)` are left for the shell. The quoted `<<'EOF'` stops the shell from expanding a `$` inside your secrets.

### Code changes versus infrastructure changes

As with Terraform, the code lives in Git, so **pushing a commit does not change the preview** when `repoRef` is `main`. To deploy new code:

| Way | Command | What happens |
|---|---|---|
| Pin a tag or commit | `pulumi config set repoRef v1.1.0` then `pulumi up` | The boot script changes, so the instance is **replaced** with a clean server. The Elastic IP stays. Best for repeatable deployments |
| Rebuild from the same branch | `pulumi up --replace "$(pulumi stack output instanceUrn)"` | The instance is replaced and clones the current head of the branch |
| Update in place | SSH in and run `cd /opt/blog-api && sudo git pull && sudo npm ci --omit=dev && sudo systemctl restart blog-api` | No replacement, but the server drifts away from what Pulumi describes |

### Stack outputs

| Output | Use |
|---|---|
| `apiUrl` | The address of the API (`http://IP`, or `http://IP:port` for a port other than 80) |
| `elasticIp` | **The IP to allow-list in MongoDB Atlas** |
| `instanceId`, `instanceUrn`, `defaultVpcId`, `subnetId` | Which server, VPC and subnet were used (the URN is what `--replace` needs) |
| `deployedRef` | Which repository and reference the server clones |
| `bootLogCommand` | A ready-made command that prints the server's boot log |
| `sshCommand` | How to get a shell (or how to enable SSH) |
| `loadTestCommand` | A ready-made autocannon command for section 12 |

---

## 8. Stack configuration

Every setting except the repository address and the two secrets has a default, so only a few commands are required. Run them inside the Pulumi folder after creating the stack (section 9.2):

```bash
# Required
pulumi config set aws:region ap-south-1
pulumi config set repoUrl https://github.com/your-user/blog-api.git
pulumi config set --secret mongodbUri 'mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/blogdb?retryWrites=true&w=majority'
pulumi config set --secret jwtSecret "$(openssl rand -base64 48)"

# Strongly recommended while testing: only your own IP may call the API
#   (find it with: curl -s https://checkip.amazonaws.com    then add /32)
pulumi config set allowedCidrs '["203.0.113.7/32"]'
```

Optional settings:

```bash
pulumi config set repoRef main                 # a branch, a tag such as v1.0.0, or a full commit hash
pulumi config set --secret repoToken github_pat_xxxxx   # only for a PRIVATE repository (read-only token)
pulumi config set projectName blog
pulumi config set instanceType t3.micro
pulumi config set appPort 80                   # 80 gives http://IP, or any port from 1024 up
pulumi config set sshCidr 203.0.113.7/32       # open SSH from your IP (default: closed)
pulumi config set subnetId subnet-0123456789abcdef0   # a specific default subnet (default: the first one)
pulumi config set jwtExpiresIn 1h
pulumi config set tags '{"Owner":"your-name","Environment":"learning"}'
```

| Setting | Terraform name | Default | Notes |
|---|---|---|---|
| `aws:region` | `aws_region` | none (required) | The region the provider uses |
| `repoUrl` | `repo_url` | none (required) | HTTPS clone address |
| `repoRef` | `repo_ref` | `main` | Branch, tag or full commit hash |
| `repoToken` | `repo_token` | none | Secret. Only for private repositories |
| `mongodbUri` | `mongodb_uri` | none (required) | Secret |
| `jwtSecret` | `jwt_secret` | none (required) | Secret, at least 32 characters |
| `jwtExpiresIn` | `jwt_expires_in` | `1h` | |
| `projectName` | `project_name` | `blog` | Prefix of the resource names |
| `instanceType` | `instance_type` | `t3.micro` | |
| `appPort` | `app_port` | `80` | 80, or 1024 to 65535 |
| `allowedCidrs` | `allowed_cidrs` | `["0.0.0.0/0"]` | JSON list of CIDRs |
| `sshCidr` | `ssh_cidr` | empty (SSH closed) | |
| `subnetId` | `subnet_id` | empty (first default subnet) | |
| `tags` | `tags` | none | JSON object of extra tags |

Secrets are encrypted in `Pulumi.dev.yaml`, which looks like this:

```yaml
config:
  aws:region: ap-south-1
  blog-api-default-vpc:repoUrl: https://github.com/your-user/blog-api.git
  blog-api-default-vpc:allowedCidrs: '["203.0.113.7/32"]'
  blog-api-default-vpc:mongodbUri:
    secure: AAABA...        # encrypted
  blog-api-default-vpc:jwtSecret:
    secure: AAABA...        # encrypted
```

Keep the JWT secret stable. Changing it changes the boot script, which **replaces the server** and logs every user out. To keep a copy: `pulumi config get jwtSecret > jwt.secret && chmod 600 jwt.secret`.

---

## 9. Deploy it

### 9.1 Before you start

```bash
node --version             # 20 or newer
pulumi version             # 3.x
aws --version
aws sts get-caller-identity
```

Pulumi uses the same AWS credentials as the AWS CLI, so `get-caller-identity` must print your account. If not, run `aws configure` (or `aws sso login`).

Install Pulumi if you do not have it (see pulumi.com/docs/install), then choose where its **state** is stored:

```bash
pulumi login                         # Pulumi Cloud (free for individuals): opens a browser
# or, to keep everything on your own machine:
pulumi login --local                 # state in ~/.pulumi
export PULUMI_CONFIG_PASSPHRASE='choose-a-passphrase'   # needed to encrypt secrets with the local backend
```

With the local backend you must set `PULUMI_CONFIG_PASSPHRASE` in every terminal where you run `pulumi`, and you must not lose it.

Check that your repository is reachable (for a public repository):

```bash
git ls-remote https://github.com/your-user/blog-api.git main     # prints a commit hash
```

### 9.2 Create the stack and install the dependencies

```bash
npm install
pulumi stack init dev
```

Then set the configuration from section 8.

### 9.3 Make sure the default VPC exists

```bash
aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[].VpcId' --output text
```

If it prints a VPC ID, continue. If it prints nothing, create the default VPC (it is free):

```bash
aws ec2 create-default-vpc
```

### 9.4 Preview and deploy

```bash
pulumi preview
```

The preview should list `+ 4 to create` (plus the stack itself) and show `userData: [secret]`. Then:

```bash
pulumi up
```

Pulumi shows the plan again. Choose `yes`. This takes about **1 minute**, because there is no NAT gateway or load balancer to wait for. The stack outputs appear at the end.

### 9.5 Allow the Elastic IP in Atlas

```bash
pulumi stack output elasticIp
```

1. In Atlas open **Network Access, Add IP Address**.
2. Enter the IP followed by `/32` (for example `13.201.10.20/32`), add the comment `blog-server`, and confirm.
3. Wait for the status **Active**.

There is no rush: the server keeps retrying the database connection every 5 seconds and connects by itself once the IP is active.

### 9.6 Wait for the server to boot

After `pulumi up`, the boot script still needs **3 to 5 minutes** to install Node.js, clone the repository and install the packages. Watch the boot log if you want to see it (it ends with a `Deployed commit: ...` line once the clone has worked):

```bash
eval "$(pulumi stack output bootLogCommand)"
```

The console log can lag a few minutes behind. The quickest test is to ask the API:

```bash
API=$(pulumi stack output apiUrl)
curl -m 5 $API/health
```

Until the server is up, this times out or is refused. When it answers `{"status":"ok", ...}`, the API is running.

### 9.7 Deploy a new version of the code

1. Change the code, commit and push it (optionally tag it: `git tag v1.1.0 && git push --tags`).
2. Tell Pulumi which version to run, using one of the three ways in the table in section 7. The cleanest is `pulumi config set repoRef v1.1.0` followed by `pulumi up`. The preview shows `+-replace` for the instance, and the new server comes up with the same Elastic IP.

---

## 10. Test the API

```bash
API=$(pulumi stack output apiUrl)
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
  -d '{"title":"My first post","content":"Deployed with Pulumi","tags":["aws","pulumi"]}'

curl -s "$API/api/posts?page=1&limit=5"
curl -s "$API/api/posts?tag=pulumi"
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

If you set `allowedCidrs` to your own IP, a request from any other network times out. That is the security group working.

---

## 11. Get a shell on the server (optional)

This server is in a public subnet, so you do not need a bastion host, a private network trick or a key pair.

1. Open SSH **from your IP only**:

   ```bash
   pulumi config set sshCidr 203.0.113.7/32      # your IP, from: curl -s https://checkip.amazonaws.com
   pulumi up
   ```

   The preview shows `~ update` on the security group only, so the server is not replaced.
2. Connect with EC2 Instance Connect, which pushes a temporary key to the server and opens an SSH session (AWS CLI v2.12 or newer):

   ```bash
   eval "$(pulumi stack output sshCommand)"
   ```

   That runs `aws ec2-instance-connect ssh --instance-id i-... --os-user ubuntu`.
3. Useful commands on the server:

   ```bash
   sudo journalctl -u blog-api -n 50 --no-pager     # the API's own logs
   sudo systemctl status blog-api
   sudo ls -l /opt/blog-api/.env                    # -rw------- root root
   sudo git -C /opt/blog-api log -1 --oneline       # which commit is running
   curl -s localhost/ready                          # use :3000 here if appPort is not 80
   ```

4. When you are done, run `pulumi config rm sshCidr` and `pulumi up` again to close SSH.

Your IP can change (home networks, VPNs), so if the connection times out, check that `sshCidr` still matches `curl -s https://checkip.amazonaws.com`.

---

## 12. Load test it

Pulumi printed a ready-made command:

```bash
eval "$(pulumi stack output loadTestCommand)"
```

That is `autocannon` with 10 connections for 120 seconds against `/load?ms=100`. Each request burns about 100 ms of one CPU core, and Node runs your code on one thread, so expect roughly 10 requests per second and latency of about a second while the connections queue. In the EC2 console (instance, **Monitoring**) the CPU climbs toward about 50% on a `t3.micro`, because it has two vCPUs and Node uses one. Basic monitoring updates every 5 minutes, so give the graph time.

A heavier and a lighter run:

```bash
npx autocannon -c 5  -d 60 "$API/load?ms=20"
npx autocannon -c 30 -d 60 -t 30 "$API/load?ms=300"
```

If you restricted `allowedCidrs` to your IP, run the test from that same machine. There is only one server, so nothing scales.

---

## 13. Security notes

This layout is quick, but it is **directly exposed**. Know the trade-offs:

| Topic | What it means here | What to do |
|---|---|---|
| **The server is on the internet** | Anyone in `allowedCidrs` can reach the API port. The default is the whole internet | While testing, set `allowedCidrs` to your own `/32` |
| **No HTTPS** | Passwords and JWTs travel as plain text over HTTP | Do not use real passwords. For real use, put the API behind a load balancer or CloudFront with a certificate, or run a reverse proxy such as Caddy with a domain name |
| **The API runs as root** | It needs root to listen on port 80. A bug in the API would give an attacker root | Use a port above 1024 (for example `pulumi config set appPort 3000`) and run the service as an unprivileged user |
| **No rate limiting** | The login route can be hammered | Add rate limiting in the API, or a WAF in front |
| **Secrets in user data and state** | Anyone who can view the instance's user data, or read the Pulumi state with its encryption key or passphrase, can read the MongoDB URI and JWT secret (and `repoToken`, if used). Pulumi encrypts secrets in state and config, but the server's user data is readable on the instance's metadata and in the AWS console to anyone with the right IAM permission | Restrict IAM access, protect your Pulumi account or passphrase, rotate secrets if exposed |
| **The code is cloned from the internet** | A branch name such as `main` means "whatever is there at boot". Whoever can push to that branch controls what runs on your server, as root | Deploy a **tag or a full commit hash**, protect the branch, and use a read-only token for private repositories |
| **Never commit secrets to the repository** | The MongoDB URI and JWT secret reach the server through Pulumi config, not through Git | Keep `.env` in the repository's `.gitignore` |
| **Atlas allows the Elastic IP** | Only this server's IP can reach your database | Remove the entry from Atlas when you destroy the stack |
| **Cost** | No NAT gateway or load balancer, but AWS charges hourly for every public IPv4 address, including an Elastic IP | Check current pricing, and run `pulumi destroy` when you are done |

---

## 14. Experiments

`pulumi preview` never changes anything, and `pulumi up` always asks first. To try a setting without keeping it, set it, preview, then undo it with `pulumi config rm`.

| Try this | What you will see | What it teaches |
|---|---|---|
| `pulumi config set allowedCidrs '["1.2.3.4/32"]'` then `pulumi preview` | `~` on the security group only | A rule change is in place, the server stays |
| `pulumi config set allowedCidrs '[]'` then `pulumi preview` | The error thrown by your validation | Plain TypeScript validation |
| `pulumi config set allowedCidrs '["not-a-cidr"]'` then `pulumi preview` | The same error | The `isCidr` helper catching bad input |
| `pulumi config set sshCidr 203.0.113.7/32` then `pulumi preview` | `~` on the security group, a new SSH rule | The conditional `ingress.push(...)` |
| `pulumi config set appPort 8080` then `pulumi preview` | `~` on the security group and `+-replace` on the instance | The new port also changes the boot script, which replaces the server. The Elastic IP stays |
| `pulumi config set instanceType t3.small` then `pulumi preview` | `~` on the instance | Some changes do not need a new server |
| `pulumi config set jwtExpiresIn 2h` then `pulumi preview` | `+-replace` on the instance | `userDataReplaceOnChange` |
| `pulumi config set repoRef v1.1.0` then `pulumi preview` | `+-replace` on the instance | A new Git reference changes the boot script, so the server is rebuilt from that version of the code |
| `pulumi config set repoRef "bad ref"` then `pulumi preview` | The error thrown by your validation | A regular expression protecting the shell script from unsafe text |
| Push a commit to `main`, then `pulumi preview` | `no changes` | The code is not part of the Pulumi program |
| `pulumi up --replace "$(pulumi stack output instanceUrn)"` | `+-replace` on the instance only | Forcing a rebuild so the server clones the newest commit |
| `pulumi preview --diff` | Property-level differences | What exactly would change |
| `pulumi destroy --preview-only` (or `pulumi preview --diff` after removing code) | Everything marked `-` | What `destroy` would do |

Explore afterwards:

```bash
pulumi stack                                # resources in the stack and its outputs
pulumi stack --show-urns                    # each resource with its URN
pulumi stack output                         # all outputs (secrets are hidden)
pulumi stack graph graph.dot                # the dependency graph in Graphviz format
pulumi config                               # all settings (secrets shown as [secret])
pulumi config get jwtSecret                 # reveals one secret (be careful where you run this)
```

---

## 15. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `error: no stack selected` | Run `pulumi stack select dev`, or create it with `pulumi stack init dev` |
| `error: failed to load language plugin nodejs` or `Cannot find module '@pulumi/pulumi'` | Run `npm install` in the Pulumi folder |
| `No valid credential sources found` or `failed to get shared config profile` | AWS credentials are missing in this terminal. Run `aws configure` or `aws sso login` |
| `missing required configuration variable 'blog-api-default-vpc:repoUrl'` (or `mongodbUri`, `jwtSecret`) | These have no default. Set them with `pulumi config set` (add `--secret` for the secrets, section 8) |
| `Missing required configuration variable 'aws:region'` | Run `pulumi config set aws:region ap-south-1` |
| `passphrase must be set` (local backend) | Export `PULUMI_CONFIG_PASSPHRASE` in this terminal. It must be the same value you used when creating the stack |
| `No default subnet was found` | The account has no default VPC. Run `aws ec2 create-default-vpc`, or set `subnetId` |
| `repoUrl must be an https:// address ...` | Use the HTTPS clone address (`https://github.com/user/repo.git`), not the `git@github.com:` SSH form, and remove spaces and quotes |
| `jwtSecret must be at least 32 characters long` | Use `pulumi config set --secret jwtSecret "$(openssl rand -base64 48)"` |
| `InvalidGroup.Duplicate` (security group `blog-sg` already exists) | Another stack (or the Terraform version of this guide) in the default VPC uses the same `projectName`. Change `projectName` or delete the old group |
| `Unsupported instance type` for that zone | The chosen zone does not offer the type. Set `subnetId` to a default subnet in another zone, or change `instanceType` |
| `AddressLimitExceeded` | Too many Elastic IPs in this region. Release unused ones |
| TypeScript error `Property '...' does not exist` after upgrading `@pulumi/aws` | Property names changed between major versions. This guide uses `@pulumi/aws` v6 |
| `curl` to the API times out | The server is still booting (wait 3 to 5 minutes), or your current IP is not in `allowedCidrs`, or the port in the URL does not match `appPort` |
| Boot log shows `fatal: could not read Username` or `Repository not found` | The repository is private (or the URL is wrong). Make it public, or set `repoToken` to a read-only token with access to that repository |
| Boot log shows `error: pathspec '...' did not match` | `repoRef` is not a branch, tag or commit that exists in the repository. Push it, or fix the name |
| Boot log shows `npm error` or `ENOENT ... package.json` | The repository must contain `package.json` (and `server.js`) at its top level. Commit them and push |
| The API keeps restarting (`journalctl -u blog-api`) | Often `Cannot find module` (a dependency missing from `package.json`) or a syntax error in the pushed code |
| `/ready` stays `503` | Atlas is refusing the connection. Check that the Elastic IP is in Network Access and **Active**, the password and `/blogdb` in the URI are right, and the password is URL-encoded |
| SSH times out | `sshCidr` must be your **current** public IP with `/32`, and you must have run `pulumi up` after setting it |
| `the stack is currently locked by 1 lock(s)` | A previous `pulumi up` was interrupted. Wait, or run `pulumi cancel` in the project folder |
| `pulumi up` left resources in a half-finished state | Run `pulumi refresh` to compare the state with AWS, then `pulumi up` again |

---

## 16. Destroy everything

```bash
pulumi destroy
```

Choose `yes`. Pulumi deletes the instance, the Elastic IP, the network interface and the security group in the right order, and it takes about a minute. Your **default VPC is never touched**, because it was only looked up. Your **Git repository is not touched either**.

Optionally remove the now-empty stack and its configuration from Pulumi's state:

```bash
pulumi stack rm dev
```

Then clean up what Pulumi does not manage:

- **Atlas:** remove the Elastic IP from Network Access, and delete the `blog_app` user or the cluster if you no longer need them.
- **GitHub:** revoke the access token if you created one for a private repository.
- **Local files:** delete `jwt.secret` if you will not use it again, and `Pulumi.dev.yaml` if you removed the stack.
- **Check nothing is left billing:**

```bash
aws ec2 describe-addresses --query 'Addresses[].[PublicIp,AllocationId,AssociationId]'
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running \
  --query 'Reservations[].Instances[].InstanceId'
aws ec2 describe-network-interfaces --filters "Name=description,Values=*API network interface*" \
  --query 'NetworkInterfaces[].NetworkInterfaceId'
```

Each should print an empty list, or only things that belong to other projects.

---

## 17. Pulumi or Terraform?

Both guides create the same four resources, the same boot script and the same running API. The difference is the language and the tooling around it.

| | Pulumi (this guide) | Terraform (companion guide) |
|---|---|---|
| Language | TypeScript (also Python, Go, C#, Java, YAML) | HCL, a purpose-built configuration language |
| Conditions and loops | Ordinary `if`, `for`, arrays, functions | `? :`, `for_each`, `dynamic` blocks, built-in functions |
| Validation | Normal code that throws errors | `validation` and `precondition` blocks |
| Values known only after creation | `Output<T>` with `.apply()` | Plain references like `aws_eip.app.public_ip` |
| Secrets | Encrypted in config and state by default | Marked `sensitive`, but stored in plain text in the state file |
| State | Pulumi Cloud (free tier) or a local or cloud-storage backend | A local file, or a remote backend such as S3 |
| Files | `Pulumi.yaml`, `index.ts`, `package.json`, `tsconfig.json`, `Pulumi.dev.yaml` | `main.tf`, `variables.tf`, `outputs.tf`, `terraform.tfvars` |
| Extra tooling | Node.js and npm | A single `terraform` binary |
| Preview and apply | `pulumi preview` / `pulumi up` | `terraform plan` / `terraform apply` |
| Best for | Teams that already write TypeScript or Python, and want real code, tests and shared libraries | Teams that want a widely used, declarative format with a very large community |

A sensible path: use whichever matches the language your team already knows. The concepts you learned here (the default VPC lookup, the network interface plus Elastic IP, cloning the code from Git at boot, replacing the server when the boot script changes) carry over unchanged to either tool.