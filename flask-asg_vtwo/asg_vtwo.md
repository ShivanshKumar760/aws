# Flask Quotes API on AWS: VPC, Auto Scaling, RDS and SSM, with IAM and Networking Explained

A small Flask API that returns motivational quotes from a **pre-seeded PostgreSQL database on RDS**. It runs on EC2 instances in an **Auto Scaling Group** in **private subnets**, behind a load balancer in **public subnets**, inside a **custom VPC** with an internet gateway, a NAT gateway and route tables. The database login is stored in **SSM Parameter Store** and read by the instances through an **IAM role**, so no password is ever in the code.

You can build it **four ways**: by clicking in the AWS Console, with a GitHub Actions pipeline that ships updates, with the AWS CLI, or as code with Pulumi.

The guide also explains, in depth, the two things this setup depends on: **AWS networking** (VPC, CIDR, subnetting, IP classes, route tables, IGW, NAT) and **IAM** (who can do what: the developer, the instances, the services).

**Running example:** the organization is `infraX`, the developer is **Sam**, the account is `infrax-prod` (ID `111122223333`), region `ap-south-1` (Mumbai).

## Contents

1. What you are building
2. AWS networking from scratch
3. IAM explained in detail
4. The Flask app
5. Deploy with the AWS Console (GUI)
6. Put the code on GitHub and deploy on every push
7. Deploy with the AWS CLI
8. Infrastructure as code with Pulumi
9. Verify, operate and update
10. Troubleshooting
11. Clean up
12. Where to go next

---

## 1. What you are building

```
                              Internet
                                 |
                       +---------+---------+
                       |  Internet Gateway |
                       +---------+---------+
+--------------------------------+-------------------------- VPC 10.0.0.0/16 ---+
|                                |                                              |
|   PUBLIC subnets   route table: 0.0.0.0/0 -> Internet Gateway                 |
|   +-----------------------------+      +-----------------------------+        |
|   | public-a   10.0.1.0/24 (AZ a)|      | public-b   10.0.2.0/24 (AZ b)|       |
|   |  load balancer node          |      |  load balancer node          |       |
|   |  NAT gateway                 |      |                              |       |
|   +--------------+--------------+      +--------------+--------------+        |
|                  | port 8000                           | port 8000             |
|   PRIVATE subnets  route table: 0.0.0.0/0 -> NAT gateway                       |
|   +--------------v--------------+      +--------------v--------------+        |
|   | private-a  10.0.11.0/24 (AZ a)|     | private-b  10.0.12.0/24 (AZ b)|      |
|   |  EC2 Flask instance          |      |  EC2 Flask instance          |       |
|   |  RDS PostgreSQL (primary)    |      |  (spare AZ for the DB subnet group)  |
|   +------------------------------+      +------------------------------+      |
+--------------------------------------------------------------------------------+

 Outside the VPC (AWS services):  SSM Parameter Store (the DB login)   IAM (who may read it)
```

| Piece | Where it lives | Its job |
|-------|----------------|---------|
| **Application Load Balancer** | public subnets | Accepts traffic from the internet, checks instance health, spreads requests |
| **EC2 instances** running Flask and gunicorn | private subnets, launched by the ASG | Run the API. **No public IP**, not reachable from the internet. |
| **Auto Scaling Group** | spans both private subnets | Keeps 2 instances running, replaces failed ones, adds more when CPU is high |
| **RDS PostgreSQL** | private subnets (through a DB subnet group) | Stores the quotes |
| **SSM Parameter Store** | AWS service | Holds the DB host, user and password as an encrypted SecureString |
| **Instance role** | IAM | Lets the instances read that one parameter, nothing else |
| **Internet gateway** | VPC edge | Two-way door between the public subnets and the internet |
| **NAT gateway** | public-a | One-way door: lets private instances reach out (install packages, call AWS APIs) but nobody reach in |
| **Route tables** | VPC | Decide where each subnet's traffic goes |
| **Security groups** | VPC | Firewalls: internet to ALB on 80, ALB to app on 8000, app to RDS on 5432 |

### The API

| Request | Returns |
|---------|---------|
| `GET /quote` | One random quote, plus `served_by` (which instance answered) |
| `GET /quotes` | All quotes |
| `GET /quotes/<id>` | One quote by id, or `404` |
| `GET /health` | `{"status":"ok"}`. Used by the load balancer. Does not touch the database. |
| `GET /ready` | Checks that the instance can reach the database |

### What happens when an instance boots

1. The ASG launches an EC2 instance in a private subnet from the launch template.
2. EC2 runs the **user data** script: installs Python, unpacks the app, creates a virtual environment, installs dependencies and starts the app as a systemd service.
3. The app asks SSM for the DB login. EC2 hands the instance temporary credentials from its **instance role**, and SSM decrypts and returns the parameter.
4. The app connects to RDS over TLS, **creates the table and inserts the quotes if they are missing** (this is the "pre-seeded" database), and starts answering requests.
5. The load balancer health check passes on `/health` and traffic starts flowing to the instance.

### Four ways to build it

| Section | Method | Best for |
|---------|--------|----------|
| 5 | **AWS Console** (clicking) | Seeing every piece and setting. Easiest first time. |
| 6 | **GitHub + GitHub Actions** | Pushing code and having every change deployed automatically. Updates a stack from section 5 or 7. |
| 7 | **AWS CLI** | Understanding the exact API calls. Scriptable. |
| 8 | **Pulumi** (Python) | Keeping the whole stack as code. One command to build, change or delete. |

Pick **one** of sections 5, 7 or 8 to create the stack. They all use the same resource names, so do not run two of them in the same account and region at once. Section 6 sits on top of 5 or 7.

### Requirements and cost

- A **GitHub account** (section 6) and **Git**
- **AWS CLI v2** logged in (`aws sts get-caller-identity` works), **jq** and **openssl** for the CLI section, **Pulumi and Python** for section 8, and **Docker** only if you want to test locally
- Permission to create all of this. If you are following in your own sandbox account, administrator access is simplest. In a company, see section 3 for what Sam actually needs.
- **This costs money while it runs**: a NAT gateway, an RDS instance, a load balancer and two EC2 instances. Run section 11 when you are done.

---

## 2. AWS networking from scratch

### 2.1 Regions and Availability Zones

- A **Region** is a geographic area (`ap-south-1` is Mumbai).
- An **Availability Zone (AZ)** is one or more separate data centers inside a region (`ap-south-1a`, `ap-south-1b`). They are close together but fail independently.
- A **VPC** (Virtual Private Cloud) is your private network. It lives in **one region** and spans **all its AZs**.
- A **subnet** lives in **exactly one AZ**. To survive an AZ outage you put resources in subnets in two AZs, which is why we use two of each kind.

### 2.2 IP addresses and binary

An IPv4 address is a 32-bit number, written as four 8-bit pieces (octets) in decimal:

```
10.0.1.5   =   00001010 . 00000000 . 00000001 . 00000101
```

Each octet is 0 to 255 because 8 bits give 256 values.

### 2.3 CIDR notation

**CIDR** (Classless Inter-Domain Routing) writes a network as an address plus a **prefix length**: `10.0.1.0/24`. The `/24` means **the first 24 bits are the network part and are fixed; the remaining bits are for hosts**.

```
address        10.0.1.5     00001010.00000000.00000001.00000101
mask /24       255.255.255.0  11111111.11111111.11111111.00000000
               (AND them)
network        10.0.1.0     00001010.00000000.00000001.00000000
                            |------ 24 network bits ------|8 host bits|
```

The number of addresses in a block is **2 to the power of (32 minus prefix)**:

| Prefix | Addresses | Usable in an AWS subnet (minus 5) | Typical use |
|--------|-----------|-----------------------------------|-------------|
| `/8` | 16,777,216 | not allowed for a VPC | the whole 10.x.x.x private range |
| `/16` | 65,536 | 65,531 | a whole VPC (the largest AWS allows) |
| `/20` | 4,096 | 4,091 | a big subnet |
| `/24` | 256 | **251** | a normal subnet |
| `/26` | 64 | 59 | a small subnet |
| `/28` | 16 | 11 | the smallest AWS allows |

Rule of thumb: **a bigger prefix number means a smaller network.**

**AWS reserves 5 addresses in every subnet.** In `10.0.1.0/24` they are:

| Address | Reserved for |
|---------|--------------|
| `10.0.1.0` | the network address |
| `10.0.1.1` | the VPC router |
| `10.0.1.2` | the DNS server |
| `10.0.1.3` | reserved for future use |
| `10.0.1.255` | the broadcast address (unused, but reserved) |

A VPC's CIDR block must be between `/16` and `/28`.

### 2.4 IP address classes (the old system) and private ranges

Before CIDR (introduced in 1993), the internet used **classful addressing**: the first bits of an address decided how big its network was, with a fixed mask.

| Class | First octet | Leading bits | Default mask | Hosts per network | Meant for |
|-------|-------------|--------------|--------------|-------------------|-----------|
| **A** | 1 to 126 | `0` | `/8` (255.0.0.0) | 16,777,214 | very large networks |
| **B** | 128 to 191 | `10` | `/16` (255.255.0.0) | 65,534 | medium networks |
| **C** | 192 to 223 | `110` | `/24` (255.255.255.0) | 254 | small networks |
| **D** | 224 to 239 | `1110` | none | n/a | multicast |
| **E** | 240 to 255 | `1111` | none | n/a | reserved, experimental |

`127.x.x.x` is loopback (`localhost`). The fixed sizes wasted huge numbers of addresses (a company needing 300 hosts had to take a 65,534-host class B), so classes were replaced by **CIDR**, where the prefix can be any length. Today nobody allocates by class, but the names live on in how people describe private ranges.

**Private ranges (RFC 1918)** are never routed on the public internet, so anyone can reuse them inside their own network:

| Range | Size | Class it came from |
|-------|------|--------------------|
| `10.0.0.0/8` | 16,777,216 | A |
| `172.16.0.0/12` | 1,048,576 | B (16 of them) |
| `192.168.0.0/16` | 65,536 | C (256 of them) |

We use a slice of `10.0.0.0/8`: **`10.0.0.0/16`**. Things to think about when picking:

- **Don't overlap** with another VPC you may peer with, your office network, or a VPN. Overlapping ranges cannot be routed together.
- **Avoid `172.17.0.0/16`**, which Docker uses by default.
- **Leave room.** A `/16` holds 256 subnets of `/24`, and you are using four.

### 2.5 Our VPC and subnet plan

| Subnet | CIDR | AZ | Type | Holds |
|--------|------|----|------|-------|
| public-a | `10.0.1.0/24` | `ap-south-1a` | public | load balancer node, **NAT gateway** |
| public-b | `10.0.2.0/24` | `ap-south-1b` | public | load balancer node |
| private-a | `10.0.11.0/24` | `ap-south-1a` | private | Flask instances, RDS |
| private-b | `10.0.12.0/24` | `ap-south-1b` | private | Flask instances, RDS standby slot |

Numbering the public subnets `1, 2` and the private ones `11, 12` makes them easy to tell apart at a glance.

You can check the maths yourself with Python's built-in `ipaddress` module:

```python
import ipaddress as ip
vpc = ip.ip_network("10.0.0.0/16")
print(vpc.num_addresses)                       # 65536
for c in ["10.0.1.0/24", "10.0.2.0/24", "10.0.11.0/24", "10.0.12.0/24"]:
    n = ip.ip_network(c)
    print(c, n[0], n[-1], n.netmask, n.num_addresses - 5, n.subnet_of(vpc))
print(ip.ip_address("10.0.11.200") in ip.ip_network("10.0.11.0/24"))   # True
```

Real output:

```
65536
10.0.1.0/24 10.0.1.0 10.0.1.255 255.255.255.0 251 True
10.0.2.0/24 10.0.2.0 10.0.2.255 255.255.255.0 251 True
10.0.11.0/24 10.0.11.0 10.0.11.255 255.255.255.0 251 True
10.0.12.0/24 10.0.12.0 10.0.12.255 255.255.255.0 251 True
True
```

The four subnets do not overlap, and all sit inside the VPC range.

### 2.6 Route tables

A **route table** is a list of rules: "traffic going to **this destination range** goes to **this target**". Every subnet is associated with exactly one route table.

- Every route table automatically contains a **`local` route** for the VPC's own range (`10.0.0.0/16 -> local`). This is why everything inside a VPC can reach everything else by default, subject to security groups.
- When several routes match, the **most specific one wins** (the longest prefix). `10.0.5.9` matches both `10.0.0.0/16` (local) and `0.0.0.0/0`, and the `/16` wins.
- `0.0.0.0/0` means "every address", the **default route**. It catches anything not matched by a more specific rule.

Our two route tables:

| Route table | Associated subnets | Destination | Target | Meaning |
|-------------|--------------------|-------------|--------|---------|
| **public-rt** | public-a, public-b | `10.0.0.0/16` | local | inside the VPC |
| | | `0.0.0.0/0` | **igw-...** | everything else goes to the internet gateway |
| **private-rt** | private-a, private-b | `10.0.0.0/16` | local | inside the VPC |
| | | `0.0.0.0/0` | **nat-...** | everything else goes to the NAT gateway |

**A subnet is "public" or "private" only because of its route table.** If its default route points at an internet gateway, it is public. If not, it is private. There is no "public" checkbox on the subnet itself.

Gotcha: subnets you do not explicitly associate fall back to the VPC's **main** route table. Never put an internet route in the main table, or new subnets silently become public.

### 2.7 Internet gateway (IGW)

An **internet gateway** is attached to the VPC and connects it to the internet.

- It does the translation between a resource's **private IP** and its **public IP** (a one-to-one NAT).
- For a resource to be reachable from the internet it needs **all three**: a route to the IGW, a **public IPv4 address** (or Elastic IP), and security group rules that allow the traffic.
- It is managed, redundant and has no hourly charge.

In our design the only things that use the IGW are the load balancer nodes (they have public IPs) and the NAT gateway (it has an Elastic IP).

### 2.8 NAT gateway

Our instances live in private subnets, so they have no public IP and no route to the IGW. But they must still reach out: `dnf` and `pip` download packages, and the app calls the SSM API. A **NAT gateway** solves this.

- It sits in a **public** subnet and has an **Elastic IP**.
- Private instances send their internet-bound traffic to it (the private route table's `0.0.0.0/0 -> nat-...`).
- The NAT gateway **swaps the instance's private source address for its own public one**, forwards the traffic through the IGW, and sends the replies back to the right instance.
- It is **one-way**. Connections started from inside work. Connections started from the internet toward the instances have nowhere to go.

Things to know:

- **Why it must be in a public subnet:** the NAT gateway itself needs a route to the IGW to reach the internet.
- **Cost:** NAT gateways bill per hour plus per GB processed. They are usually the biggest line item in a small VPC. Check the current price for your region.
- **High availability:** a NAT gateway lives in one AZ. If that AZ fails, instances in the other AZ lose outbound access. Production setups use **one NAT gateway per AZ**, each with its own private route table. We use one to keep costs down.
- **Cheaper alternatives:** a free **S3 gateway endpoint** keeps S3 traffic off the NAT. **Interface VPC endpoints** for `ssm`, `ssmmessages` and `ec2messages` keep SSM traffic private (they have their own hourly cost).

### 2.9 Security groups and network ACLs

| | Security group | Network ACL |
|--|----------------|-------------|
| Attached to | an instance, load balancer or database (its network interface) | a subnet |
| State | **Stateful**: replies are allowed automatically | **Stateless**: you must allow replies yourself |
| Rules | allow only | allow and deny, evaluated in number order |
| Default | deny all inbound, allow all outbound | allow everything |

We rely on security groups and leave the default network ACL alone. The key idea is **chaining**: a rule can name another security group as its source, so only members of that group get in.

| Security group | Inbound rule | Meaning |
|----------------|--------------|---------|
| `quotes-alb-sg` | TCP 80 from `0.0.0.0/0` | anyone on the internet can reach the load balancer |
| `quotes-app-sg` | TCP 8000 from **`quotes-alb-sg`** | only the load balancer can reach the app |
| `quotes-rds-sg` | TCP 5432 from **`quotes-app-sg`** | only the app can reach the database |

There is no rule allowing SSH. We use **SSM Session Manager** to get a shell instead.

### 2.10 Following the packets

**A request from a user:**

```
browser -> internet -> IGW -> load balancer node (public subnet, public IP)
        -> instance in a private subnet, port 8000   (private IP, "local" route)
        -> RDS in a private subnet, port 5432        (private IP, "local" route)
the replies travel back the same way
```

**An instance downloading a package:**

```
instance 10.0.11.23 -> private-rt: 0.0.0.0/0 -> NAT gateway (10.0.1.x)
   NAT replaces source 10.0.11.23 with its Elastic IP
   -> public-rt: 0.0.0.0/0 -> IGW -> internet
reply -> IGW -> NAT -> instance 10.0.11.23
```

**Someone on the internet trying to reach 10.0.11.23 directly:** there is no route and no public IP, so it is unreachable.

### 2.11 DNS inside the VPC

The RDS endpoint is a DNS name (`quotes-db.xxxx.ap-south-1.rds.amazonaws.com`). Inside the VPC it resolves to the database's **private IP**. This works because **DNS resolution is enabled on the VPC**, which is the default for a VPC created from the CLI.

### 2.12 What changes in production

- Put the database in its own **data subnets** (two more, with no route to the NAT) instead of sharing the app subnets.
- One **NAT gateway per AZ**.
- A second RDS **Multi-AZ** standby.
- VPC endpoints to reduce NAT cost and keep AWS API traffic off the internet.

---

## 3. IAM explained in detail

### 3.1 The mental model

**IAM** (Identity and Access Management) answers: **may this principal perform this action on this resource?**

- **Authentication**: proving who you are (a password and MFA through SSO, or the instance's identity).
- **Authorization**: deciding what that identity may do (policies).

There are several kinds of policy, and they have different jobs:

| Policy type | Attached to | Answers |
|-------------|-------------|---------|
| **Identity-based** (permissions policy) | a user, group or role | "what can this identity do?" |
| **Trust policy** | a role | "who may **become** this role?" |
| **Resource-based** | a resource (S3 bucket, KMS key) | "who may use this resource?" |
| **Service control policy (SCP)** | an organization, OU or account | "what is the **maximum** anyone here can ever do?" |
| **Permissions boundary** | a user or role | "what is the maximum this one identity can ever get?" |

Every statement in a policy has the same shape:

```json
{
  "Effect": "Allow",
  "Action": "ssm:GetParameter",
  "Resource": "arn:aws:ssm:ap-south-1:111122223333:parameter/infrax/quotes/prod/db"
}
```

**Roles and temporary credentials.** A **role** is an identity with no password and no long-term keys. A principal that is allowed to **assume** the role asks the Security Token Service (STS) and receives **temporary credentials** (an access key, a secret and a session token) that expire. This is what makes the setup keyless.

### 3.2 The cast

| Identity | Who or what | What it is for |
|----------|-------------|----------------|
| **Sam's role** | A human, signed in through IAM Identity Center (SSO) | Builds and updates the stack |
| **Instance role** (inside an instance profile) | The EC2 instances in the ASG | Reads the DB login from SSM |
| **Service-linked roles** | EC2 Auto Scaling, RDS, load balancing | AWS creates and manages these for you |
| **Organization guardrails (SCPs)** | The `infraX` organization | Caps what anyone in the account can do |

```
Sam (SSO) --assumes--> Developer role in infrax-prod
    creates launch template + ASG + RDS + SSM parameter
    and hands the instance role to the launch template   (needs iam:PassRole)

ASG launches EC2 --> instance profile --> instance role
    app starts --> SDK gets temporary credentials from the instance metadata service
    app --> ssm:GetParameter /infrax/quotes/prod/db --> connects to RDS
```

**The important separation:** Sam builds things. The instances run things. An instance never uses Sam's permissions, and Sam never puts his credentials on an instance.

### 3.3 Sam: the human

Sam signs in with **IAM Identity Center**. An administrator assigns him a **permission set** (say `Developer`) for the account `infrax-prod`. Behind the scenes Identity Center creates a role in that account named like `AWSReservedSSO_Developer_<hash>`, and Sam assumes it when he signs in:

```bash
aws configure sso          # one time: choose the account and the Developer permission set
aws sso login              # opens the browser, gives the CLI temporary credentials
aws sts get-caller-identity
```

`get-caller-identity` prints an ARN like `arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_Developer_abc123/sam@infrax.com`. That is the identity every API call is made as.

The permission set for building this stack:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BuildTheStack",
      "Effect": "Allow",
      "Action": ["ec2:*", "autoscaling:*", "elasticloadbalancing:*", "rds:*",
                 "logs:*", "cloudwatch:*"],
      "Resource": "*"
    },
    {
      "Sid": "ManageAppParameters",
      "Effect": "Allow",
      "Action": ["ssm:PutParameter", "ssm:GetParameter", "ssm:GetParameters",
                 "ssm:GetParametersByPath", "ssm:DeleteParameter",
                 "ssm:AddTagsToResource", "ssm:DescribeParameters"],
      "Resource": "arn:aws:ssm:ap-south-1:111122223333:parameter/infrax/quotes/*"
    },
    {
      "Sid": "ReadLatestAmiId",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:ap-south-1::parameter/aws/service/ami-amazon-linux-latest/*"
    },
    {
      "Sid": "OpenAShellOnInstances",
      "Effect": "Allow",
      "Action": ["ssm:StartSession", "ssm:TerminateSession"],
      "Resource": ["arn:aws:ec2:ap-south-1:111122223333:instance/*",
                   "arn:aws:ssm:*:*:document/AWS-StartSSMSession",
                   "arn:aws:ssm:*:*:session/${aws:username}-*"]
    },
    {
      "Sid": "PassOnlyTheInstanceRole",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::111122223333:role/quotes-instance-role",
      "Condition": { "StringEquals": { "iam:PassedToService": "ec2.amazonaws.com" } }
    },
    {
      "Sid": "LookAtRoles",
      "Effect": "Allow",
      "Action": ["iam:GetRole", "iam:GetInstanceProfile", "iam:ListInstanceProfiles",
                 "iam:ListRoles"],
      "Resource": "*"
    },
    {
      "Sid": "DecodeDeniedMessages",
      "Effect": "Allow",
      "Action": "sts:DecodeAuthorizationMessage",
      "Resource": "*"
    }
  ]
}
```

Statement by statement:

| Statement | Why it is there |
|-----------|-----------------|
| **BuildTheStack** | Create the VPC, subnets, gateways, security groups, ALB, ASG, launch template and RDS. `ec2:*` and `rds:*` are broad, which is fine for learning. Tighten later. |
| **ManageAppParameters** | Create and read the DB-login parameter, but **only under `/infrax/quotes/`**. Sam cannot touch other teams' parameters. |
| **ReadLatestAmiId** | The CLI looks up the newest Amazon Linux AMI through a public SSM parameter. That is also an `ssm:GetParameter` call, on a different path. |
| **OpenAShellOnInstances** | Session Manager gives a shell without SSH. Sam may start sessions to instances in this account. |
| **PassOnlyTheInstanceRole** | The key one, explained next. |
| **LookAtRoles** | Read-only visibility into roles and profiles. |
| **DecodeDeniedMessages** | Turns the unreadable "encoded authorization failure message" into a readable explanation (section 3.9). |

**`iam:PassRole`, in depth.** `PassRole` is not an API you call. It is a permission AWS checks whenever you **hand a role to a service**, here "run my instances with this role". AWS checks it when the instance profile is used, that is when the ASG is created or an instance is launched. Without it you get:

```
An error occurred (AccessDenied) ... is not authorized to perform: iam:PassRole on resource: arn:aws:iam::111122223333:role/quotes-instance-role
```

Why it exists: imagine Sam could launch an instance with *any* role. He could pick an administrator role, log into the instance, read its credentials, and become an administrator himself. That is **privilege escalation**. `PassRole` restricted to **one role ARN**, plus the `iam:PassedToService` condition (only to EC2), closes that hole.

In many companies a platform team creates the instance role and Sam only passes it. If Sam must create roles himself, he also needs `iam:CreateRole` and friends, but **only together with a permissions boundary** (3.8) that limits what any role he creates can do.

### 3.4 The instance role

This role is what the Flask process runs as. It has two parts.

**Part 1: the trust policy** says who may assume the role. Here, the EC2 service:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ec2.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
```

**Part 2: the permissions policy** says what the role may do, scoped to **exactly one parameter**:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadTheDatabaseLogin",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:ap-south-1:111122223333:parameter/infrax/quotes/prod/db"
    }
  ]
}
```

If you encrypt the parameter with **your own KMS key** instead of the default, also add `kms:Decrypt` on that key (and allow the role in the key's policy). With the default AWS-managed key (`aws/ssm`) no extra KMS permission is needed.

Also attach the AWS-managed policy **`AmazonSSMManagedInstanceCore`**, which lets the instance register with Systems Manager so that Session Manager can open a shell.

**The instance profile.** An EC2 instance cannot be given a role directly. It is given an **instance profile**, which is a container that holds one role. The console creates the profile for you with the same name as the role. With the CLI you create both yourself (section 7.6).

**How the app gets credentials, with no keys anywhere:**

```
1. The instance profile on the instance names the role.
2. EC2 assumes that role on the instance's behalf and keeps the temporary credentials
   in the instance metadata service, a local address only the instance can reach:
   http://169.254.169.254
3. The AWS SDK (boto3) checks its credential sources in order:
      environment variables -> shared config files -> ... -> the instance metadata service
   It finds the credentials there automatically.
4. The credentials last for hours and are renewed automatically before they expire.
```

We require **IMDSv2** on the launch template (`HttpTokens=required`). It is the more secure version of the metadata service: a client first requests a session token with a `PUT`, then sends it with each request. That blocks a common attack where a bug in the app (server-side request forgery) tricks it into fetching the credentials.

### 3.5 SSM Parameter Store and the secret

The DB login is stored as one **SecureString** parameter, a JSON document:

```json
{"host":"quotes-db.xxxx.ap-south-1.rds.amazonaws.com","port":5432,
 "dbname":"quotes","username":"quotes_admin","password":"..."}
```

- SecureString values are encrypted at rest with **KMS** and decrypted only when the caller asks for it (`WithDecryption=True`) **and** is allowed to.
- Parameters have **path-style names**, such as `/infrax/quotes/prod/db`. That lets IAM policies target a whole subtree with a wildcard (`/infrax/quotes/*`).
- In an ARN the leading slash of the name is not repeated: the name `/infrax/quotes/prod/db` becomes `arn:aws:ssm:ap-south-1:111122223333:parameter/infrax/quotes/prod/db`.
- Standard parameters are free and hold up to 4 KB, plenty for this.

**SSM Parameter Store versus Secrets Manager:** both store secrets. Secrets Manager has a per-secret monthly charge but adds built-in **automatic rotation** (including for RDS). Parameter Store is simpler and cheaper. For a learning project or a secret you rotate by hand, Parameter Store is fine. For production database passwords, consider Secrets Manager.

### 3.6 How the app gets into RDS

Reaching the database needs two things, and only one of them is IAM:

1. **Network path**: the RDS security group allows port 5432 only from the app security group (section 2.9).
2. **Credentials**: the username and password, read from SSM by the instance role.

There is an IAM-only alternative called **RDS IAM database authentication**. The instance role is given `rds-db:connect` on `arn:aws:rds-db:ap-south-1:111122223333:dbuser:<db-resource-id>/<db-user>`, and the app requests a short-lived login token instead of storing a password. It is more secure and more work to set up, so most teams start with a stored password.

### 3.7 Service-linked roles

Some AWS services need permissions to act in your account, for example Auto Scaling must launch and terminate EC2 instances. AWS defines these roles for you: `AWSServiceRoleForAutoScaling`, `AWSServiceRoleForRDS` and one for load balancing. They are created automatically the first time you use the service, **provided the caller has `iam:CreateServiceLinkedRole`**. You never edit them.

### 3.8 Organization guardrails: SCPs and permissions boundaries

`infraX` can set **Service Control Policies** on the account or its OU. An SCP **never grants** permission, it only sets a ceiling. Typical rules: only allow `ap-south-1`, forbid turning off CloudTrail, forbid leaving the organization.

A **permissions boundary** is the same idea attached to a single role or user: the identity can only do what its permissions policy **and** its boundary both allow.

How AWS decides, in short:

```
1. Any explicit Deny anywhere?                       -> DENIED
2. Does an SCP allow it?        (if the account is in an organization)  no -> DENIED
3. Does the permissions boundary allow it? (if one is set)               no -> DENIED
4. Does an identity or resource policy Allow it?     yes -> ALLOWED
5. Otherwise                                         -> DENIED (the default)
```

So "my policy allows it but I am still denied" usually means an SCP, a boundary, or an explicit deny is in the way.

### 3.9 Debugging IAM

| Question | Command |
|----------|---------|
| Who am I right now? | `aws sts get-caller-identity` |
| What identity does this **instance** have? (run inside it) | `aws sts get-caller-identity` |
| Would this action be allowed? | `aws iam simulate-principal-policy --policy-source-arn <role-arn> --action-names ssm:GetParameter --resource-arns <param-arn>` |
| The error message is an unreadable blob | `aws sts decode-authorization-message --encoded-message <blob>` (needs `sts:DecodeAuthorizationMessage`) |
| Who did what, and when? | CloudTrail event history in the console |
| Which policies are attached to a role? | `aws iam list-attached-role-policies --role-name ...` and `aws iam list-role-policies --role-name ...` |

### 3.10 Common mistakes

- Putting access keys in the AMI, user data or environment variables. The instance role removes the need.
- Giving the instance role `ssm:*` on `*`. If the API is compromised, it could read every secret in the account.
- Forgetting `iam:PassRole`, then wondering why the ASG will not create.
- Allowing the database from `0.0.0.0/0` instead of only from the app security group.
- Not requiring IMDSv2 on the launch template.
- Reading the secret on every request. This app reads it once at startup, which is cheaper and faster but means a password change needs a restart or instance refresh.

### 3.11 The same ideas in GCP

| AWS | GCP |
|-----|-----|
| Instance role and instance profile | A service account attached to the VM |
| `iam:PassRole` | Service Account User |
| Sam's permission set | Sam's roles on the project or folder |
| SSM Parameter Store | Secret Manager |
| SCP | Organization Policy |
| Account | Project |

---

## 4. The Flask app

Create this layout:

```
quotes-api/
├── app/
│   ├── app.py
│   ├── schema.sql
│   └── requirements.txt
└── infra/
    ├── userdata.tpl.sh
    └── build-userdata.sh
```

```bash
mkdir -p quotes-api/app quotes-api/infra
cd quotes-api
```

### `app/requirements.txt`

```text
flask==3.0.3
gunicorn==22.0.0
psycopg2-binary==2.9.10
boto3==1.35.36
```

### `app/schema.sql`: the table and the seed quotes

This is the "pre-seeded database". It runs every time an instance starts and is safe to repeat: `CREATE TABLE IF NOT EXISTS` skips an existing table, and `ON CONFLICT (text) DO NOTHING` skips quotes that are already there. Quotes by `infraX` are original examples, so replace them with your own.

```sql
-- Runs every time an instance starts. It is safe to run again and again:
-- the table is only created if missing, and each quote is only added if it is not there yet.

CREATE TABLE IF NOT EXISTS quotes (
  id     SERIAL PRIMARY KEY,
  text   TEXT NOT NULL UNIQUE,
  author TEXT NOT NULL
);

INSERT INTO quotes (text, author) VALUES
  ('The only way to do great work is to love what you do.', 'Steve Jobs'),
  ('The best way to predict the future is to invent it.', 'Alan Kay'),
  ('Well done is better than well said.', 'Benjamin Franklin'),
  ('A journey of a thousand miles begins with a single step.', 'Lao Tzu'),
  ('Fall seven times, stand up eight.', 'Japanese proverb'),
  ('Perseverance is not a long race; it is many short races one after the other.', 'Walter Elliot'),
  ('Small steps every day add up to big results.', 'infraX'),
  ('Ship it, learn from it, make the next one better.', 'infraX'),
  ('Every expert was once a beginner.', 'infraX'),
  ('Progress, not perfection.', 'infraX'),
  ('Today is a good day to deploy something small.', 'infraX'),
  ('Your future self is watching. Make them proud.', 'infraX')
ON CONFLICT (text) DO NOTHING;
```

### `app/app.py`

```python
"""Motivational quotes API.

Flask + PostgreSQL (RDS). The database login is read from SSM Parameter Store, using the
permissions of the EC2 instance role, so there are no passwords in the code or on disk.
"""

import json
import os
import socket
import threading

import boto3
import psycopg2
import psycopg2.extras
from flask import Flask, jsonify
from werkzeug.exceptions import HTTPException

app = Flask(__name__)

REGION = os.environ.get("AWS_REGION", "ap-south-1")
PARAMETER_NAME = os.environ.get("DB_PARAMETER_NAME", "/infrax/quotes/prod/db")
SSL_MODE = os.environ.get("DB_SSLMODE", "require")  # RDS needs TLS; "disable" for local dev
SCHEMA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema.sql")

_config = None
_schema_ready = False
_lock = threading.Lock()


def db_config():
    """Database settings, read once. DB_CONFIG_JSON is a shortcut for local development."""
    global _config
    if _config is None:
        local = os.environ.get("DB_CONFIG_JSON")
        if local:
            _config = json.loads(local)
        else:
            ssm = boto3.client("ssm", region_name=REGION)
            reply = ssm.get_parameter(Name=PARAMETER_NAME, WithDecryption=True)
            _config = json.loads(reply["Parameter"]["Value"])
    return _config


def connect():
    cfg = db_config()
    return psycopg2.connect(
        host=cfg["host"],
        port=cfg.get("port", 5432),
        dbname=cfg["dbname"],
        user=cfg["username"],
        password=cfg["password"],
        sslmode=SSL_MODE,
        connect_timeout=5,
    )


def ensure_schema():
    """Create the table and seed the quotes. Safe to call from many instances at once."""
    global _schema_ready
    if _schema_ready:
        return
    with _lock:
        if _schema_ready:
            return
        with open(SCHEMA_FILE, encoding="utf-8") as f:
            sql = f.read()
        conn = connect()
        try:
            with conn, conn.cursor() as cur:
                # one instance at a time: other instances wait here until this one commits
                cur.execute("SELECT pg_advisory_xact_lock(727274)")
                cur.execute(sql)
        finally:
            conn.close()
        _schema_ready = True


def query(sql, params=()):
    ensure_schema()
    conn = connect()
    try:
        with conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(sql, params)
            return cur.fetchall()
    finally:
        conn.close()


@app.get("/health")
def health():
    """Shallow check for the load balancer: the process is up. Does not touch the database,
    so a database outage does not make the load balancer kill every healthy instance."""
    return jsonify(status="ok", served_by=socket.gethostname())


@app.get("/ready")
def ready():
    """Deep check: can this instance reach the database?"""
    query("SELECT 1")
    return jsonify(status="ready", served_by=socket.gethostname())


@app.get("/quote")
def random_quote():
    rows = query("SELECT id, text, author FROM quotes ORDER BY random() LIMIT 1")
    return jsonify({**rows[0], "served_by": socket.gethostname()})


@app.get("/quotes")
def all_quotes():
    return jsonify(query("SELECT id, text, author FROM quotes ORDER BY id"))


@app.get("/quotes/<int:quote_id>")
def one_quote(quote_id):
    rows = query("SELECT id, text, author FROM quotes WHERE id = %s", (quote_id,))
    if not rows:
        return jsonify(error="not found"), 404
    return jsonify(rows[0])


@app.errorhandler(Exception)
def handle_error(error):
    if isinstance(error, HTTPException):
        return jsonify(error=error.name.lower()), error.code
    app.logger.exception("request failed")
    return jsonify(error="service unavailable"), 503


# Seed the database as soon as the app starts. If the database is not reachable yet,
# the first request that needs it will try again.
try:
    ensure_schema()
except Exception:  # noqa: BLE001
    app.logger.warning("database not ready at startup, will retry on first request")
```

How it works:

| Part | What it does |
|------|--------------|
| `db_config()` | Reads the JSON login from SSM **once** using the instance role, and caches it. `DB_CONFIG_JSON` lets you skip SSM for local development. |
| `connect()` | Opens a PostgreSQL connection with `sslmode=require`. RDS PostgreSQL 15 and newer insists on TLS. |
| `ensure_schema()` | Runs `schema.sql`. It first takes a **PostgreSQL advisory lock**, so if two instances boot at the same moment they take turns instead of colliding while creating the table. |
| the `try` at the bottom | Seeds the database when the app starts. If the database is not reachable yet, the app still starts and the first request that needs the database tries again. |
| `/health` | Deliberately **does not touch the database**. If it did, a database outage would make the load balancer mark every instance unhealthy and the ASG would terminate all of them, turning a database problem into a total outage. |
| `/ready` | The deep check. Use it by hand to test the database connection. |
| `served_by` | The instance's hostname, so you can see the load balancer spreading requests. |
| `handle_error` | Returns JSON errors. Unexpected failures (such as the database being down) become a `503`. |

### Try it locally first (optional)

```bash
docker run --name quotes-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=quotes \
  -p 5432:5432 -d postgres:16

cd app
python3 -m venv venv && source venv/bin/activate
pip install -r requirements.txt

export DB_CONFIG_JSON='{"host":"localhost","port":5432,"dbname":"quotes","username":"postgres","password":"dev"}'
export DB_SSLMODE=disable          # the local database has no TLS

gunicorn --workers 2 --bind 127.0.0.1:8000 app:app
```

In another terminal:

```bash
curl -s localhost:8000/health
curl -s localhost:8000/quote
curl -s localhost:8000/quotes | jq length      # 12
```

Clean up with `docker rm -f quotes-pg`.

### `infra/userdata.tpl.sh`: the boot script

EC2 runs **user data** as root the first time an instance starts. This script installs Python, unpacks the app, builds a virtual environment, and runs the app under **systemd** (so it starts on boot and restarts if it crashes). The three `__PLACEHOLDERS__` are filled in by the build script below.

```bash
#!/bin/bash
# Runs once as root when an instance first boots (EC2 "user data").
# __REGION__, __PARAMETER__ and __PAYLOAD__ are filled in by build-userdata.sh.
set -euxo pipefail

dnf install -y python3 python3-pip

# unpack the app (a tar.gz that build-userdata.sh embedded as base64)
useradd --system --home-dir /opt/quotes quotes || true
mkdir -p /opt/quotes
echo "__PAYLOAD__" | base64 -d | tar xz -C /opt/quotes

# install the dependencies into a virtual environment
python3 -m venv /opt/quotes/venv
/opt/quotes/venv/bin/pip install --no-cache-dir -r /opt/quotes/requirements.txt
chown -R quotes:quotes /opt/quotes

# run the app with gunicorn, managed by systemd (starts on boot, restarts if it crashes)
cat > /etc/systemd/system/quotes.service <<'UNIT'
[Unit]
Description=Quotes API
After=network-online.target
Wants=network-online.target

[Service]
User=quotes
WorkingDirectory=/opt/quotes
Environment=AWS_REGION=__REGION__
Environment=DB_PARAMETER_NAME=__PARAMETER__
ExecStart=/opt/quotes/venv/bin/gunicorn --workers 2 --bind 0.0.0.0:8000 app:app
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now quotes
```

### `infra/build-userdata.sh`

The app code is packed into the boot script itself (tar, gzip, base64), so you need no S3 bucket or git server. The result is about 8 KB, well under EC2's 16 KB user-data limit.

```bash
#!/bin/bash
# Builds userdata.sh: the boot script from userdata.tpl.sh with the app code packed inside.
# Run from the quotes-api folder:  REGION=ap-south-1 ./infra/build-userdata.sh
set -euo pipefail

REGION="${REGION:-ap-south-1}"
PARAMETER="${PARAMETER:-/infrax/quotes/prod/db}"

# tar the three app files, compress, and turn them into one line of text
PAYLOAD="$(tar czf - -C app app.py schema.sql requirements.txt | base64 | tr -d '\n')"

sed -e "s|__REGION__|${REGION}|" \
    -e "s|__PARAMETER__|${PARAMETER}|" \
    -e "s|__PAYLOAD__|${PAYLOAD}|" \
    infra/userdata.tpl.sh > userdata.sh

# EC2 allows at most 16 KB of user data
SIZE="$(wc -c < userdata.sh)"
echo "wrote userdata.sh (${SIZE} bytes, limit 16384)"
```

---

## 5. Deploy with the AWS Console (GUI)

This section builds the same stack by clicking through the console. Follow it in order. Each step needs the one before it.

Before you start:

- Sign in and set the region (top right of the console) to **Asia Pacific (Mumbai) ap-south-1**. Every service below must be opened in this region.
- AWS changes console labels and layouts from time to time. If a button has moved, look for the **name** of the thing, which stays the same.
- **Make the boot script first.** Run this on your own computer, from the `quotes-api` folder (it only reads local files, it does not call AWS):

  ```bash
  REGION=ap-south-1 PARAMETER=/infrax/quotes/prod/db ./infra/build-userdata.sh
  ```

  It creates `userdata.sh`. You will paste its contents into the launch template in step 5.6.
- Use **only one** of the deployment sections (console, CLI or Pulumi) in the same account and region at a time. They all create `quotes-db`, `quotes-instance-role` and `/infrax/quotes/prod/db`, so the names would collide.

### 5.1 The VPC, subnets, gateways and route tables

1. Open **VPC** and choose **Create VPC**.
2. Under **Resources to create** choose **VPC and more**. This wizard builds the VPC, subnets, internet gateway, NAT gateway and route tables together.
3. Fill in:

   | Setting | Value |
   |---------|-------|
   | Name tag auto-generation | tick it, type `quotes` |
   | IPv4 CIDR block | `10.0.0.0/16` |
   | IPv6 CIDR block | No IPv6 |
   | Tenancy | Default |
   | Number of Availability Zones | 2 (expand **Customize AZs** and pick `ap-south-1a` and `ap-south-1b`) |
   | Number of public subnets | 2 |
   | Number of private subnets | 2 |
   | Customize subnets CIDR blocks | public: `10.0.1.0/24` and `10.0.2.0/24`. private: `10.0.11.0/24` and `10.0.12.0/24` |
   | NAT gateways | **In 1 AZ** (cheaper. Use "1 per AZ" in production, section 2.12) |
   | VPC endpoints | None |
   | DNS options | tick both **Enable DNS hostnames** and **Enable DNS resolution** |

4. Choose **Create VPC** and wait. The NAT gateway takes a minute or two. The wizard shows a **Preview** diagram while you fill the form, and a list of what it created when done.

**Check it.** Open the VPC, then the **Resource map** tab: you should see two public and two private subnets. Then open **Route tables**:

| Route table | What to look for |
|-------------|------------------|
| the public one (associated with the two public subnets) | `0.0.0.0/0` goes to a target starting with `igw-` |
| the private ones (associated with the private subnets) | `0.0.0.0/0` goes to a target starting with `nat-` |

That is exactly section 2.6. The wizard names things like `quotes-subnet-public1-ap-south-1a`. The names differ from the CLI section, which does not matter.

### 5.2 Security groups

Open **EC2**, then **Security Groups**, then **Create security group**. Create three, always choosing the VPC **`quotes-vpc`**. Create them in this order, because each rule refers to the one before.

| Name | Description | Inbound rule |
|------|-------------|--------------|
| `quotes-alb-sg` | load balancer | Type **HTTP**, port 80, Source **Anywhere-IPv4** (`0.0.0.0/0`) |
| `quotes-app-sg` | flask instances | Type **Custom TCP**, port `8000`, Source **Custom**: click the box, type `quotes-alb-sg`, and choose that group from the list |
| `quotes-rds-sg` | postgres database | Type **PostgreSQL** (port 5432), Source **Custom**: `quotes-app-sg` |

Leave the **outbound** rules at their default (all traffic). Choose **Create security group** each time.

### 5.3 The database (RDS)

**First, the DB subnet group.** Open **RDS**, then **Subnet groups**, then **Create DB subnet group**:

- Name `quotes-db-subnets`, description `private subnets for the quotes database`
- VPC `quotes-vpc`
- Availability Zones: `ap-south-1a` and `ap-south-1b`
- Subnets: choose the **private** ones (`10.0.11.0/24` and `10.0.12.0/24`)

Choose **Create**.

**Then the database.** Open **Databases**, then **Create database**:

| Setting | Value |
|---------|-------|
| Creation method | Standard create |
| Engine | PostgreSQL, version 16.x |
| Templates | Dev/Test (or Free tier if your account offers it) |
| Availability and durability | Single-DB instance (no standby) |
| DB instance identifier | `quotes-db` |
| Master username | `quotes_admin` |
| Credentials management | **Self managed**. Type a password of **letters and digits only** and write it down for step 5.4. |
| Instance class | Burstable classes, `db.t3.micro` |
| Storage | gp3, 20 GiB. Untick storage autoscaling to avoid surprises. |
| Compute resource | Don't connect to an EC2 compute resource |
| VPC | `quotes-vpc` |
| DB subnet group | `quotes-db-subnets` |
| Public access | **No** |
| VPC security group | **Choose existing**. Remove `default` and add `quotes-rds-sg`. |
| Additional configuration, **Initial database name** | `quotes` (do not skip this) |
| Backup retention | 1 day |
| Encryption | leave it enabled |

Choose **Create database**. It takes about 5 to 10 minutes. When the status is **Available**, open the database, and on the **Connectivity & security** tab copy the **Endpoint** (like `quotes-db.abc123.ap-south-1.rds.amazonaws.com`).

### 5.4 Store the database login in Parameter Store

Open **Systems Manager**, then **Parameter Store**, then **Create parameter**:

| Setting | Value |
|---------|-------|
| Name | `/infrax/quotes/prod/db` |
| Tier | Standard |
| Type | **SecureString** |
| KMS key source | My current account, key `alias/aws/ssm` (the default) |
| Value | the JSON below, with your endpoint and password filled in |

```json
{"host":"quotes-db.abc123.ap-south-1.rds.amazonaws.com","port":5432,"dbname":"quotes","username":"quotes_admin","password":"YOUR_PASSWORD"}
```

Keep it on one line, and do not use `"` or `\` in the password. Choose **Create parameter**.

### 5.5 The instance role

Open **IAM**, then **Roles**, then **Create role**:

1. **Trusted entity type:** AWS service. **Use case:** EC2 (the first choice, "Allows EC2 instances to call AWS services on your behalf"). Choose **Next**. This writes the trust policy from section 3.4 for you.
2. **Add permissions:** search for `AmazonSSMManagedInstanceCore` and tick it. Choose **Next**.
3. **Role name:** `quotes-instance-role`. Choose **Create role**.

The console also creates an **instance profile** with the same name automatically. You never see it, but it is what the launch template uses.

Now add the permission to read the one parameter. Open the role, then **Add permissions**, then **Create inline policy**, switch to the **JSON** tab, and paste this (replace `111122223333` with your account ID, shown in the top-right account menu):

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "ReadTheDatabaseLogin",
    "Effect": "Allow",
    "Action": "ssm:GetParameter",
    "Resource": "arn:aws:ssm:ap-south-1:111122223333:parameter/infrax/quotes/prod/db"
  }]
}
```

Name it `read-db-login` and choose **Create policy**.

### 5.6 The launch template

Open **EC2**, then **Launch Templates**, then **Create launch template**:

| Setting | Value |
|---------|-------|
| Launch template name | `quotes-lt` |
| Template version description | `v1` |
| Auto Scaling guidance | tick **Provide guidance to help me set up a template that I can use with EC2 Auto Scaling** |
| AMI | Quick Start, **Amazon Linux**, **Amazon Linux 2023 AMI** (64-bit x86) |
| Instance type | `t3.micro` |
| Key pair | **Don't include in launch template** (we use Session Manager, not SSH) |
| Subnet | **Don't include in launch template** (the Auto Scaling group chooses) |
| Security groups | `quotes-app-sg` |
| Resource tags | key `Name`, value `quotes-api`, resource type **Instances** |

Expand **Advanced details** and set:

| Setting | Value |
|---------|-------|
| IAM instance profile | `quotes-instance-role` |
| Metadata accessible | Enabled |
| Metadata version | **V2 only (token required)** |
| Metadata response hop limit | `1` |
| User data | open `userdata.sh` in a text editor, copy **all** of it, and paste it in. The console encodes it for you. |

Choose **Create launch template**.

### 5.7 Target group and load balancer

**Target group** (open **EC2**, then **Target Groups**, then **Create target group**):

| Setting | Value |
|---------|-------|
| Target type | Instances |
| Name | `quotes-tg` |
| Protocol and port | HTTP, `8000` |
| VPC | `quotes-vpc` |
| Health check path | `/health` |
| Advanced health check settings | Healthy threshold `2`, Unhealthy threshold `3`, Interval `15` seconds |

Choose **Next**. On **Register targets** do not select anything: the Auto Scaling group registers instances itself. Choose **Create target group**. Optionally open it, then **Attributes**, then **Edit**, and set **Deregistration delay** to `30` seconds.

**Load balancer** (**EC2**, then **Load Balancers**, then **Create load balancer**, then **Application Load Balancer**):

| Setting | Value |
|---------|-------|
| Name | `quotes-alb` |
| Scheme | Internet-facing |
| IP address type | IPv4 |
| VPC | `quotes-vpc` |
| Mappings | tick `ap-south-1a` and `ap-south-1b`, and for each choose the **public** subnet |
| Security groups | remove `default`, add `quotes-alb-sg` |
| Listener | HTTP, port 80, **Default action: forward to `quotes-tg`** |

Choose **Create load balancer**. Open it and copy its **DNS name**. It becomes active after a minute or two.

### 5.8 The Auto Scaling group

Open **EC2**, then **Auto Scaling Groups**, then **Create Auto Scaling group**. The wizard has several pages:

1. **Name and template:** name `quotes-asg`, launch template `quotes-lt`, version **Latest**.
2. **Instance launch options:** VPC `quotes-vpc`. Under **Availability Zones and subnets** choose the two **private** subnets (`10.0.11.0/24` and `10.0.12.0/24`). Do **not** choose the public ones.
3. **Integrate with other services:** under **Load balancing** choose **Attach to an existing load balancer**, then **Choose from your load balancer target groups**, and pick `quotes-tg`. Under **Health checks** tick **Turn on Elastic Load Balancing health checks**, and set **Health check grace period** to `180` seconds.
4. **Group size and scaling:** desired capacity `2`, minimum `2`, maximum `4`. Under **Scaling policies** choose **Target tracking scaling policy**, metric **Average CPU utilization**, target value `50`.
5. **Notifications:** skip. **Tags:** add key `Name`, value `quotes-api`, and tick **Tag new instances**.
6. **Review**, then **Create Auto Scaling group**.

### 5.9 Test it

1. Open the ASG, then the **Instance management** tab. Two instances appear and go to `InService`.
2. Open the target group `quotes-tg`, then the **Targets** tab. After about 4 to 6 minutes both targets show **Healthy**. While they say `Unhealthy` or `initial`, the boot script is still running.
3. Open `http://<the load balancer DNS name>/quote` in your browser. Refresh a few times: `served_by` changes between the two instances.
4. To get a shell, open **EC2**, then **Instances**, choose one, then **Connect**, then the **Session Manager** tab, then **Connect**. No SSH key or open port needed. Section 9.3 lists what to check inside.

If something fails, see the troubleshooting table in section 10.

---

## 6. Put the code on GitHub and deploy on every push

Here the code goes to GitHub, and a **GitHub Actions** workflow ships every change to the running stack automatically. This section **updates a stack that already exists**, so first finish section 5 (console) or section 7 (CLI). It does not create the VPC, database or Auto Scaling group.

### 6.1 The project layout

```
quotes-api/
├── .github/workflows/deploy.yml
├── .gitignore
├── app/
│   ├── app.py
│   ├── schema.sql
│   └── requirements.txt
├── infra/
│   ├── userdata.tpl.sh
│   └── build-userdata.sh
└── pulumi/                      (used in section 8)
    ├── Pulumi.yaml
    ├── requirements.txt
    └── __main__.py
```

### 6.2 `.gitignore`

It keeps generated files and anything that could hold a secret out of Git. The generated `userdata.sh` contains your whole app and is rebuilt on every deploy, so it does not belong in the repository.

```text
# Python
venv/
__pycache__/
*.pyc

# generated by infra/build-userdata.sh (contains the whole app, rebuilt on every deploy)
userdata.sh

# files created while following the CLI section
lt.json
ltd.json
trust.json
ssm-read.json
scaling.json

# Pulumi: local stack config may hold secrets
pulumi/venv/
pulumi/Pulumi.*.yaml

# never commit secrets
.env
*.pem
```

### 6.3 Create the repository and push

1. On github.com choose **New repository**. Name it `quotes-api`, choose **Private**, and do **not** add a README or `.gitignore` (you already have them).
2. In your `quotes-api` folder run:

```bash
git init -b main
git add .
git status          # check: no userdata.sh, no .env, no key files in the list
git commit -m "Flask quotes API on AWS"
git remote add origin git@github.com:YOUR_GITHUB_USER/quotes-api.git
git push -u origin main
```

If you use the GitHub CLI you can do the whole thing in one go: `gh repo create quotes-api --private --source=. --push`.

**This repository contains no secrets.** The database password lives only in SSM Parameter Store, and AWS access (next step) uses short-lived tokens, so there is nothing to leak.

### 6.4 How GitHub gets into AWS without a stored key

The old way was to create an IAM user, copy its access key into a GitHub secret and hope nobody leaks it. The better way is **OIDC** (OpenID Connect):

```
GitHub Actions job starts
   -> GitHub issues the job a signed token:  "I am repo YOUR_USER/quotes-api, branch main"
   -> the job sends the token to AWS STS      (AssumeRoleWithWebIdentity)
   -> STS checks the signature and the role's TRUST POLICY (right repo? right branch?)
   -> STS returns temporary credentials that expire in about an hour
```

No long-lived key exists anywhere. It is the same idea as the instance role in section 3.4, only the "service" that proves its identity is GitHub instead of EC2.

**Step 1: tell AWS to trust GitHub's tokens (one time per account).** In the console open **IAM**, then **Identity providers**, then **Add provider**:

- Provider type **OpenID Connect**
- Provider URL `https://token.actions.githubusercontent.com`
- Audience `sts.amazonaws.com`

Choose **Add provider**. (CLI: `aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com`. If the CLI asks for a thumbprint, newer versions no longer need one for GitHub.)

**Step 2: create the deploy role.** Create a role named `quotes-github-deploy`. In the console choose **Web identity**, provider `token.actions.githubusercontent.com`, audience `sts.amazonaws.com`, then edit the trust policy to this (replace the account ID and your GitHub user name):

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:YOUR_GITHUB_USER/quotes-api:ref:refs/heads/main"
      }
    }
  }]
}
```

The `sub` line is the important one: **only the `main` branch of your repository** can assume this role. Without it, any repository on GitHub could try. Pull requests and other branches cannot deploy.

**Step 3: give the role only what a deployment needs**, as an inline policy named `deploy-quotes`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "NewLaunchTemplateVersion",
      "Effect": "Allow",
      "Action": ["ec2:CreateLaunchTemplateVersion", "ec2:ModifyLaunchTemplate"],
      "Resource": "arn:aws:ec2:ap-south-1:111122223333:launch-template/*"
    },
    {
      "Sid": "ReadOnlyLookups",
      "Effect": "Allow",
      "Action": ["ec2:DescribeLaunchTemplates", "ec2:DescribeLaunchTemplateVersions",
                 "autoscaling:DescribeAutoScalingGroups", "autoscaling:DescribeInstanceRefreshes"],
      "Resource": "*"
    },
    {
      "Sid": "RollOutToTheGroup",
      "Effect": "Allow",
      "Action": "autoscaling:StartInstanceRefresh",
      "Resource": "arn:aws:autoscaling:ap-south-1:111122223333:autoScalingGroup:*:autoScalingGroupName/quotes-asg"
    },
    {
      "Sid": "PassOnlyTheInstanceRole",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::111122223333:role/quotes-instance-role",
      "Condition": { "StringEquals": { "iam:PassedToService": "ec2.amazonaws.com" } }
    }
  ]
}
```

The role cannot create networks, touch the database, read the secret or change IAM. If the pipeline is ever compromised, the damage is limited to "deploy a new version of this app". If a step fails with `AccessDenied` naming an action that is not listed here, add exactly that action. CloudTrail (section 3.9) shows which one it was.

**Step 4: tell GitHub which role to use.** In the repository open **Settings**, then **Secrets and variables**, then **Actions**, then the **Variables** tab, then **New repository variable**:

- Name `AWS_DEPLOY_ROLE_ARN`
- Value `arn:aws:iam::111122223333:role/quotes-github-deploy`

A role ARN is not a secret, so a variable is the right place.

### 6.5 The workflow: `.github/workflows/deploy.yml`

```yaml
name: deploy-quotes-api

on:
  push:
    branches: [main]
  workflow_dispatch:

# id-token: write lets the job ask GitHub for an OIDC token, which AWS trades for temporary keys
permissions:
  id-token: write
  contents: read

# never run two deployments at the same time
concurrency:
  group: deploy-quotes-api
  cancel-in-progress: false

env:
  AWS_REGION: ap-south-1
  LAUNCH_TEMPLATE: quotes-lt
  ASG_NAME: quotes-asg
  PARAMETER: /infrax/quotes/prod/db

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.9"   # the Python that Amazon Linux 2023 ships
      - name: Install dependencies and linter
        run: |
          pip install -r app/requirements.txt flake8
      - name: Lint
        run: flake8 --max-line-length 100 app
      - name: Compile
        run: python -m py_compile app/app.py
      - name: Check shell scripts
        run: |
          bash -n infra/build-userdata.sh
          bash -n infra/userdata.tpl.sh

  deploy:
    needs: check
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Get temporary AWS credentials (OIDC, no stored keys)
        uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: ${{ env.AWS_REGION }}

      - name: Build the boot script with the app inside
        run: |
          chmod +x infra/build-userdata.sh
          REGION="$AWS_REGION" PARAMETER="$PARAMETER" ./infra/build-userdata.sh

      - name: New launch template version
        run: |
          UD=$(base64 -w0 userdata.sh)
          jq -n --arg ud "$UD" '{UserData: $ud}' > ltd.json
          VERSION=$(aws ec2 create-launch-template-version \
            --launch-template-name "$LAUNCH_TEMPLATE" \
            --source-version '$Latest' \
            --version-description "${GITHUB_SHA::7}" \
            --launch-template-data file://ltd.json \
            --query LaunchTemplateVersion.VersionNumber --output text)
          echo "created launch template version $VERSION"

      - name: Roll the new version out to the Auto Scaling Group
        run: |
          ID=$(aws autoscaling start-instance-refresh \
            --auto-scaling-group-name "$ASG_NAME" \
            --preferences '{"MinHealthyPercentage":50,"InstanceWarmup":120}' \
            --query InstanceRefreshId --output text)
          echo "instance refresh $ID started"
          for i in $(seq 1 60); do
            STATUS=$(aws autoscaling describe-instance-refreshes \
              --auto-scaling-group-name "$ASG_NAME" --instance-refresh-ids "$ID" \
              --query 'InstanceRefreshes[0].Status' --output text)
            echo "[$i] $STATUS"
            case "$STATUS" in
              Successful) exit 0 ;;
              Failed|Cancelled|RollbackSuccessful|RollbackFailed) exit 1 ;;
            esac
            sleep 20
          done
          echo "timed out waiting for the refresh"; exit 1
```

How it works:

| Part | What it does |
|------|--------------|
| `on: push` to `main` | Runs on every push to `main`. `workflow_dispatch` adds a **Run workflow** button. |
| `permissions: id-token: write` | Lets the job request the OIDC token. Without this line the AWS login fails. |
| `concurrency` | Two pushes in a row queue up instead of running two instance refreshes at once. |
| job `check` | Installs the dependencies, runs **flake8** (a style and error linter), compiles `app.py` and syntax-checks the shell scripts. A failure stops the deployment. |
| job `deploy` | Runs only after `check` passes. Logs in to AWS with the role, rebuilds `userdata.sh`, creates a **new launch template version** that changes only the user data, and starts an **instance refresh**. |
| the wait loop | Polls the refresh every 20 seconds, up to 20 minutes. The job **fails** if the refresh fails, so a broken release shows up as a red cross on GitHub. |
| `MinHealthyPercentage: 50` | Instances are replaced gradually, so at least half stay in service and the site stays up. |

### 6.6 Try it

1. Add a quote at the end of the `INSERT` list in `app/schema.sql`.
2. Commit and push:

   ```bash
   git add app/schema.sql
   git commit -m "Add a quote"
   git push
   ```

3. Open the repository's **Actions** tab and watch `check`, then `deploy`. It takes around 5 to 10 minutes because new instances must boot and pass the health check.
4. When it is green: `curl -s http://$ALB_DNS/quotes | jq length` now returns one more than before (the seed uses `ON CONFLICT DO NOTHING`, so existing rows are left alone and only the new quote is added).

### 6.7 Notes

- **Pull requests.** The workflow only runs on pushes to `main`. To run the `check` job on pull requests too, add `pull_request:` under `on:`. The `deploy` job's `if` line already keeps deployments to `main`.
- **It updates, it does not create.** The workflow expects a launch template named `quotes-lt` and an Auto Scaling group named `quotes-asg`. The console, CLI and Pulumi sections all use those names.
- **Pulumi users.** If you manage the stack with Pulumi (section 8), do not mix in this workflow: Pulumi would see the extra launch template version as drift. Run `pulumi up` from CI instead (section 8.7).
- **Rollback.** Revert the commit and push. The pipeline redeploys the old version.
- **Stricter control.** For a real team, protect the `main` branch so changes need a pull request review, and put the deploy job in a GitHub **Environment** with required approvers.

---

## 7. Deploy with the AWS CLI

This section builds the same stack as section 5, with commands. Use it **instead of** the console, not as well.

Run everything from the `quotes-api` folder in **one terminal**, because the commands share shell variables. If you close it, re-run section 7.1 and re-export the IDs you need.

### 7.1 Variables

```bash
export REGION=ap-south-1
export AWS_DEFAULT_REGION=$REGION
export AZ_A=${REGION}a
export AZ_B=${REGION}b
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export PARAM_NAME=/infrax/quotes/prod/db
```

### 7.2 Network: VPC, subnets, gateways, route tables

```bash
# the VPC
VPC_ID=$(aws ec2 create-vpc --cidr-block 10.0.0.0/16 \
  --tag-specifications 'ResourceType=vpc,Tags=[{Key=Name,Value=quotes-vpc}]' \
  --query Vpc.VpcId --output text)

# four subnets: two public, two private, one of each per AZ
mk_subnet () {   # usage: mk_subnet <cidr> <az> <name>
  aws ec2 create-subnet --vpc-id $VPC_ID --cidr-block $1 --availability-zone $2 \
    --tag-specifications "ResourceType=subnet,Tags=[{Key=Name,Value=$3}]" \
    --query Subnet.SubnetId --output text
}
PUB_A=$(mk_subnet 10.0.1.0/24  $AZ_A public-a)
PUB_B=$(mk_subnet 10.0.2.0/24  $AZ_B public-b)
PRIV_A=$(mk_subnet 10.0.11.0/24 $AZ_A private-a)
PRIV_B=$(mk_subnet 10.0.12.0/24 $AZ_B private-b)

# internet gateway
IGW_ID=$(aws ec2 create-internet-gateway \
  --tag-specifications 'ResourceType=internet-gateway,Tags=[{Key=Name,Value=quotes-igw}]' \
  --query InternetGateway.InternetGatewayId --output text)
aws ec2 attach-internet-gateway --internet-gateway-id $IGW_ID --vpc-id $VPC_ID

# public route table: 0.0.0.0/0 -> internet gateway
PUB_RT=$(aws ec2 create-route-table --vpc-id $VPC_ID \
  --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=public-rt}]' \
  --query RouteTable.RouteTableId --output text)
aws ec2 create-route --route-table-id $PUB_RT --destination-cidr-block 0.0.0.0/0 --gateway-id $IGW_ID > /dev/null
aws ec2 associate-route-table --route-table-id $PUB_RT --subnet-id $PUB_A > /dev/null
aws ec2 associate-route-table --route-table-id $PUB_RT --subnet-id $PUB_B > /dev/null

# NAT gateway: lives in a PUBLIC subnet and needs an Elastic IP
EIP_ALLOC=$(aws ec2 allocate-address --domain vpc --query AllocationId --output text)
NAT_ID=$(aws ec2 create-nat-gateway --subnet-id $PUB_A --allocation-id $EIP_ALLOC \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=quotes-nat}]' \
  --query NatGateway.NatGatewayId --output text)
echo "waiting for the NAT gateway (1-2 minutes)..."
aws ec2 wait nat-gateway-available --nat-gateway-ids $NAT_ID

# private route table: 0.0.0.0/0 -> NAT gateway
PRIV_RT=$(aws ec2 create-route-table --vpc-id $VPC_ID \
  --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=private-rt}]' \
  --query RouteTable.RouteTableId --output text)
aws ec2 create-route --route-table-id $PRIV_RT --destination-cidr-block 0.0.0.0/0 --nat-gateway-id $NAT_ID > /dev/null
aws ec2 associate-route-table --route-table-id $PRIV_RT --subnet-id $PRIV_A > /dev/null
aws ec2 associate-route-table --route-table-id $PRIV_RT --subnet-id $PRIV_B > /dev/null
```

Check the two routing rules that make "public" and "private" mean something:

```bash
aws ec2 describe-route-tables --route-table-ids $PUB_RT $PRIV_RT \
  --query 'RouteTables[].{Table:Tags[?Key==`Name`]|[0].Value,Routes:Routes[].[DestinationCidrBlock,GatewayId,NatGatewayId]}' \
  --output json
```

You should see `0.0.0.0/0` pointing at `igw-...` for `public-rt` and at `nat-...` for `private-rt`, each next to the `10.0.0.0/16` `local` route.

### 7.3 Security groups

```bash
mk_sg () {   # usage: mk_sg <name> <description>
  aws ec2 create-security-group --group-name $1 --description "$2" --vpc-id $VPC_ID \
    --query GroupId --output text
}
ALB_SG=$(mk_sg quotes-alb-sg  "load balancer")
APP_SG=$(mk_sg quotes-app-sg  "flask instances")
RDS_SG=$(mk_sg quotes-rds-sg  "postgres database")

# internet -> load balancer on 80
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr 0.0.0.0/0 > /dev/null
# load balancer -> app on 8000
aws ec2 authorize-security-group-ingress --group-id $APP_SG --protocol tcp --port 8000 --source-group $ALB_SG > /dev/null
# app -> database on 5432
aws ec2 authorize-security-group-ingress --group-id $RDS_SG --protocol tcp --port 5432 --source-group $APP_SG > /dev/null
```

Outbound is open by default on all three, which the instances need for the NAT.

### 7.4 The database (RDS PostgreSQL)

RDS needs a **DB subnet group**: the list of subnets it may use, spanning at least two AZs. We give it the private subnets.

```bash
aws ec2 describe-availability-zones --query 'length(AvailabilityZones)' >/dev/null   # sanity check credentials

aws rds create-db-subnet-group \
  --db-subnet-group-name quotes-db-subnets \
  --db-subnet-group-description "private subnets for the quotes database" \
  --subnet-ids $PRIV_A $PRIV_B > /dev/null

# a random password. hex avoids characters that RDS does not allow ( / @ " and space )
export DB_PASSWORD="$(openssl rand -hex 16)"

aws rds create-db-instance \
  --db-instance-identifier quotes-db \
  --engine postgres --engine-version 16 \
  --db-instance-class db.t3.micro \
  --allocated-storage 20 --storage-type gp3 --storage-encrypted \
  --db-name quotes \
  --master-username quotes_admin --master-user-password "$DB_PASSWORD" \
  --db-subnet-group-name quotes-db-subnets \
  --vpc-security-group-ids $RDS_SG \
  --no-publicly-accessible --no-multi-az \
  --backup-retention-period 1 > /dev/null

echo "waiting for the database (5-10 minutes)..."
aws rds wait db-instance-available --db-instance-identifier quotes-db

export DB_HOST=$(aws rds describe-db-instances --db-instance-identifier quotes-db \
  --query 'DBInstances[0].Endpoint.Address' --output text)
echo "$DB_HOST"
```

Notes:

- `--no-publicly-accessible` means the database has no public address. Combined with the private subnets and the security group, only the app can reach it.
- If `--engine-version 16` is rejected, list the versions your region supports with `aws rds describe-db-engine-versions --engine postgres --query 'DBEngineVersions[].EngineVersion'` and pass a full one such as `16.4`.
- For production you would turn on Multi-AZ and create a separate, limited database user for the app instead of using the admin user.

### 7.5 Store the database login in SSM

```bash
aws ssm put-parameter \
  --name "$PARAM_NAME" \
  --type SecureString \
  --description "Quotes API database login" \
  --value "$(jq -nc --arg host "$DB_HOST" --arg password "$DB_PASSWORD" \
      '{host:$host, port:5432, dbname:"quotes", username:"quotes_admin", password:$password}')"

# prove it is stored encrypted: without --with-decryption you get gibberish
aws ssm get-parameter --name "$PARAM_NAME" --query Parameter.Value --output text | cut -c1-40
```

`jq` builds valid JSON, so special characters in the values cannot break it. `--type SecureString` encrypts it with the default AWS-managed KMS key.

### 7.6 The instance role and instance profile

This step is normally done by an administrator or platform team. In a sandbox account where you are admin, just run it.

```bash
cat > trust.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ec2.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
EOF

cat > ssm-read.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "ReadTheDatabaseLogin",
    "Effect": "Allow",
    "Action": "ssm:GetParameter",
    "Resource": "arn:aws:ssm:${REGION}:${ACCOUNT_ID}:parameter${PARAM_NAME}"
  }]
}
EOF

aws iam create-role --role-name quotes-instance-role \
  --assume-role-policy-document file://trust.json > /dev/null
aws iam put-role-policy --role-name quotes-instance-role \
  --policy-name read-db-login --policy-document file://ssm-read.json
aws iam attach-role-policy --role-name quotes-instance-role \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore

# EC2 attaches roles through an instance profile
aws iam create-instance-profile --instance-profile-name quotes-instance-profile > /dev/null
aws iam add-role-to-instance-profile \
  --instance-profile-name quotes-instance-profile --role-name quotes-instance-role

echo "waiting for IAM to settle..."; sleep 15
```

The `sleep` matters: IAM is eventually consistent, and a brand-new instance profile is sometimes rejected for a few seconds.

### 7.7 The launch template

A **launch template** is the recipe for an instance: image, size, role, security group, boot script.

```bash
# newest Amazon Linux 2023 image for this region
AMI_ID=$(aws ssm get-parameter \
  --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --query Parameter.Value --output text)
echo "$AMI_ID"

# build the boot script with the app packed inside
chmod +x infra/build-userdata.sh
REGION=$REGION PARAMETER=$PARAM_NAME ./infra/build-userdata.sh

USERDATA_B64=$(base64 < userdata.sh | tr -d '\n')

cat > lt.json <<EOF
{
  "ImageId": "$AMI_ID",
  "InstanceType": "t3.micro",
  "IamInstanceProfile": { "Name": "quotes-instance-profile" },
  "SecurityGroupIds": ["$APP_SG"],
  "MetadataOptions": { "HttpTokens": "required", "HttpEndpoint": "enabled", "HttpPutResponseHopLimit": 1 },
  "UserData": "$USERDATA_B64",
  "TagSpecifications": [
    { "ResourceType": "instance", "Tags": [{ "Key": "Name", "Value": "quotes-api" }] }
  ]
}
EOF

aws ec2 create-launch-template --launch-template-name quotes-lt \
  --launch-template-data file://lt.json > /dev/null
```

`HttpTokens: required` enforces IMDSv2 (section 3.4).

### 7.8 Load balancer

```bash
# target group: where the load balancer sends traffic, and how it checks health
TG_ARN=$(aws elbv2 create-target-group --name quotes-tg \
  --protocol HTTP --port 8000 --vpc-id $VPC_ID --target-type instance \
  --health-check-path /health --health-check-interval-seconds 15 \
  --healthy-threshold-count 2 --unhealthy-threshold-count 3 \
  --query 'TargetGroups[0].TargetGroupArn' --output text)

# faster draining while learning (the default is 300 seconds)
aws elbv2 modify-target-group-attributes --target-group-arn $TG_ARN \
  --attributes Key=deregistration_delay.timeout_seconds,Value=30 > /dev/null

# the load balancer itself, in the two PUBLIC subnets
ALB_ARN=$(aws elbv2 create-load-balancer --name quotes-alb --type application \
  --scheme internet-facing --subnets $PUB_A $PUB_B --security-groups $ALB_SG \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)
aws elbv2 wait load-balancer-available --load-balancer-arns $ALB_ARN

ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN \
  --query 'LoadBalancers[0].DNSName' --output text)

aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 \
  --default-actions Type=forward,TargetGroupArn=$TG_ARN > /dev/null

echo "http://$ALB_DNS"
```

### 7.9 The Auto Scaling Group

```bash
aws autoscaling create-auto-scaling-group \
  --auto-scaling-group-name quotes-asg \
  --launch-template 'LaunchTemplateName=quotes-lt,Version=$Latest' \
  --min-size 2 --max-size 4 --desired-capacity 2 \
  --vpc-zone-identifier "$PRIV_A,$PRIV_B" \
  --target-group-arns $TG_ARN \
  --health-check-type ELB --health-check-grace-period 180 \
  --tags Key=Name,Value=quotes-api,PropagateAtLaunch=true

# scale out when average CPU is above 50 percent, back in when it drops
cat > scaling.json <<'EOF'
{
  "TargetValue": 50.0,
  "PredefinedMetricSpecification": { "PredefinedMetricType": "ASGAverageCPUUtilization" }
}
EOF
aws autoscaling put-scaling-policy --auto-scaling-group-name quotes-asg \
  --policy-name cpu-50 --policy-type TargetTrackingScaling \
  --target-tracking-configuration file://scaling.json > /dev/null
```

What the important flags mean:

| Flag | Meaning |
|------|---------|
| `--vpc-zone-identifier` | The subnets instances may be placed in. These are the **private** subnets, so instances get no public IP. The ASG spreads them across both AZs. |
| `--target-group-arns` | Every instance the ASG launches is registered with the load balancer automatically. |
| `--health-check-type ELB` | The ASG also replaces instances that **the load balancer** considers unhealthy, not only ones where EC2 itself has failed. |
| `--health-check-grace-period 180` | Don't judge a new instance for 3 minutes. It needs time to run the boot script. |
| `--min-size 2` | Two instances at all times, one per AZ. |

### 7.10 Wait for healthy targets, then test

```bash
echo "waiting for 2 healthy instances (about 4-6 minutes)..."
until [ "$(aws elbv2 describe-target-health --target-group-arn $TG_ARN \
  --query 'length(TargetHealthDescriptions[?TargetHealth.State==`healthy`])' --output text)" -ge 2 ]; do
  echo -n "."; sleep 15
done
echo " healthy"

curl -s http://$ALB_DNS/health; echo
curl -s http://$ALB_DNS/quote; echo
curl -s http://$ALB_DNS/quotes | jq length          # 12
curl -s http://$ALB_DNS/quotes/5; echo
```

---

## 8. Infrastructure as code with Pulumi

Sections 5 and 7 made the stack by hand, one command or click at a time. **Pulumi** describes the whole stack in a program and builds it with one command. You get a preview of every change before it happens, you can rebuild or delete the whole thing reliably, and the infrastructure lives in Git next to the app.

Pulumi lets you write the infrastructure in a normal programming language. We use **Python**, the same language as the app.

### 8.1 How Pulumi works

| Idea | Meaning |
|------|---------|
| **Program** | `__main__.py` creates resource objects such as `aws.ec2.Vpc(...)`. It describes the stack you **want**. |
| **Project** | The folder with `Pulumi.yaml`: the program's name and runtime. |
| **Stack** | One deployed copy of the program (for example `dev`, `prod`), with its own settings and state. |
| **State** | Pulumi's record of what it created. On `pulumi up` it compares **your program** with **the state** and with **AWS**, then makes only the difference. |
| **Preview** | `pulumi preview` shows the plan (create, update, replace, delete) without changing anything. |
| **Outputs and inputs** | A value that is only known after creation, such as the database address, is an `Output`. You pass it to the next resource and Pulumi works out the order. |
| **Secrets** | Values marked secret (the generated database password) are encrypted in the state. |

### 8.2 Install

1. **Pulumi CLI:** `curl -fsSL https://get.pulumi.com | sh` (macOS: `brew install pulumi/tap/pulumi`). Check with `pulumi version`.
2. **Python 3.9 or newer.**
3. **AWS credentials** in your terminal, the same ones the AWS CLI uses (`aws sts get-caller-identity` works). Pulumi uses them automatically.
4. **A place for the state.** The simplest is a free Pulumi Cloud account: `pulumi login`. To keep state only on your computer use `pulumi login --local`, or in an S3 bucket `pulumi login s3://YOUR_BUCKET`.

### 8.3 The files

Add a `pulumi/` folder next to `app/` and `infra/`.

### `pulumi/Pulumi.yaml`

```yaml
name: quotes-api
runtime:
  name: python
  options:
    toolchain: pip
    virtualenv: venv
description: Flask quotes API on AWS (VPC, ALB, ASG, RDS, SSM)
config:
  aws:region:
    value: ap-south-1
```

### `pulumi/requirements.txt`

```text
pulumi>=3.100.0,<4.0.0
pulumi-aws>=7.0.0,<8.0.0
pulumi-random>=4.0.0,<5.0.0
```

### `pulumi/__main__.py`

```python
"""The whole quotes stack in one file: VPC, subnets, gateways, security groups,
RDS, SSM parameter, IAM role, launch template, load balancer and Auto Scaling Group."""
import base64
import gzip
import io
import json
import tarfile
from pathlib import Path

import pulumi
import pulumi_aws as aws
import pulumi_random as random

REGION = pulumi.Config("aws").get("region") or "ap-south-1"
AZ_A, AZ_B = f"{REGION}a", f"{REGION}b"
PARAM_NAME = "/infrax/quotes/prod/db"
ROOT = Path(__file__).resolve().parent.parent  # the quotes-api folder


def name_tag(name):
    return {"Name": name}


# ---------------------------------------------------------------- network
vpc = aws.ec2.Vpc(
    "quotes-vpc",
    cidr_block="10.0.0.0/16",
    enable_dns_support=True,
    enable_dns_hostnames=True,
    tags=name_tag("quotes-vpc"),
)


def subnet(name, cidr, az):
    return aws.ec2.Subnet(
        name,
        vpc_id=vpc.id,
        cidr_block=cidr,
        availability_zone=az,
        map_public_ip_on_launch=False,  # only the ALB and NAT gateway need public IPs
        tags=name_tag(name),
    )


public_a = subnet("public-a", "10.0.1.0/24", AZ_A)
public_b = subnet("public-b", "10.0.2.0/24", AZ_B)
private_a = subnet("private-a", "10.0.11.0/24", AZ_A)
private_b = subnet("private-b", "10.0.12.0/24", AZ_B)

igw = aws.ec2.InternetGateway("quotes-igw", vpc_id=vpc.id, tags=name_tag("quotes-igw"))

public_rt = aws.ec2.RouteTable(
    "public-rt",
    vpc_id=vpc.id,
    routes=[aws.ec2.RouteTableRouteArgs(cidr_block="0.0.0.0/0", gateway_id=igw.id)],
    tags=name_tag("public-rt"),
)
aws.ec2.RouteTableAssociation("public-a-assoc", subnet_id=public_a.id, route_table_id=public_rt.id)
aws.ec2.RouteTableAssociation("public-b-assoc", subnet_id=public_b.id, route_table_id=public_rt.id)

# the NAT gateway lives in a PUBLIC subnet and needs an Elastic IP
nat_eip = aws.ec2.Eip("quotes-nat-eip", domain="vpc", tags=name_tag("quotes-nat-eip"))
nat = aws.ec2.NatGateway(
    "quotes-nat",
    subnet_id=public_a.id,
    allocation_id=nat_eip.id,
    tags=name_tag("quotes-nat"),
    opts=pulumi.ResourceOptions(depends_on=[igw]),
)

private_rt = aws.ec2.RouteTable(
    "private-rt",
    vpc_id=vpc.id,
    routes=[aws.ec2.RouteTableRouteArgs(cidr_block="0.0.0.0/0", nat_gateway_id=nat.id)],
    tags=name_tag("private-rt"),
)
aws.ec2.RouteTableAssociation("private-a-assoc", subnet_id=private_a.id, route_table_id=private_rt.id)
aws.ec2.RouteTableAssociation("private-b-assoc", subnet_id=private_b.id, route_table_id=private_rt.id)

# ---------------------------------------------------------- security groups
alb_sg = aws.ec2.SecurityGroup(
    "quotes-alb-sg",
    vpc_id=vpc.id,
    description="load balancer",
    ingress=[aws.ec2.SecurityGroupIngressArgs(
        protocol="tcp", from_port=80, to_port=80, cidr_blocks=["0.0.0.0/0"])],
    egress=[aws.ec2.SecurityGroupEgressArgs(
        protocol="-1", from_port=0, to_port=0, cidr_blocks=["0.0.0.0/0"])],
    tags=name_tag("quotes-alb-sg"),
)
app_sg = aws.ec2.SecurityGroup(
    "quotes-app-sg",
    vpc_id=vpc.id,
    description="flask instances",
    ingress=[aws.ec2.SecurityGroupIngressArgs(
        protocol="tcp", from_port=8000, to_port=8000, security_groups=[alb_sg.id])],
    egress=[aws.ec2.SecurityGroupEgressArgs(
        protocol="-1", from_port=0, to_port=0, cidr_blocks=["0.0.0.0/0"])],
    tags=name_tag("quotes-app-sg"),
)
rds_sg = aws.ec2.SecurityGroup(
    "quotes-rds-sg",
    vpc_id=vpc.id,
    description="postgres database",
    ingress=[aws.ec2.SecurityGroupIngressArgs(
        protocol="tcp", from_port=5432, to_port=5432, security_groups=[app_sg.id])],
    egress=[aws.ec2.SecurityGroupEgressArgs(
        protocol="-1", from_port=0, to_port=0, cidr_blocks=["0.0.0.0/0"])],
    tags=name_tag("quotes-rds-sg"),
)

# ----------------------------------------------------------------- database
db_subnets = aws.rds.SubnetGroup(
    "quotes-db-subnets",
    name="quotes-db-subnets",
    subnet_ids=[private_a.id, private_b.id],
    description="private subnets for the quotes database",
)

# a random password that never appears in the code; Pulumi keeps it encrypted in the state
db_password = random.RandomPassword("quotes-db-password", length=32, special=False)

db = aws.rds.Instance(
    "quotes-db",
    identifier="quotes-db",
    engine="postgres",
    engine_version="16",
    instance_class="db.t3.micro",
    allocated_storage=20,
    storage_type="gp3",
    storage_encrypted=True,
    db_name="quotes",
    username="quotes_admin",
    password=db_password.result,
    db_subnet_group_name=db_subnets.name,
    vpc_security_group_ids=[rds_sg.id],
    publicly_accessible=False,
    multi_az=False,
    backup_retention_period=1,
    skip_final_snapshot=True,
)

# the login the app reads, as an encrypted SecureString
db_login = aws.ssm.Parameter(
    "quotes-db-login",
    name=PARAM_NAME,
    type="SecureString",
    description="Quotes API database login",
    value=pulumi.Output.json_dumps({
        "host": db.address,
        "port": 5432,
        "dbname": "quotes",
        "username": "quotes_admin",
        "password": db_password.result,
    }),
)

# ---------------------------------------------------------------- IAM role
instance_role = aws.iam.Role(
    "quotes-instance-role",
    name="quotes-instance-role",
    assume_role_policy=json.dumps({
        "Version": "2012-10-17",
        "Statement": [{
            "Effect": "Allow",
            "Principal": {"Service": "ec2.amazonaws.com"},
            "Action": "sts:AssumeRole",
        }],
    }),
)
aws.iam.RolePolicy(
    "read-db-login",
    role=instance_role.id,
    policy=db_login.arn.apply(lambda arn: json.dumps({
        "Version": "2012-10-17",
        "Statement": [{
            "Sid": "ReadTheDatabaseLogin",
            "Effect": "Allow",
            "Action": "ssm:GetParameter",
            "Resource": arn,
        }],
    })),
)
ssm_core = aws.iam.RolePolicyAttachment(
    "ssm-core",
    role=instance_role.name,
    policy_arn="arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
)
profile = aws.iam.InstanceProfile("quotes-instance-profile", name="quotes-instance-profile",
                                  role=instance_role.name)


# ------------------------------------------------------ the boot script
def build_user_data():
    """Same as infra/build-userdata.sh: pack the app into the boot script.
    The archive is made reproducible (fixed timestamps) so the user data only
    changes when the app changes, and `pulumi up` does not roll the instances needlessly."""
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w") as tar:
            for fname in ["app.py", "schema.sql", "requirements.txt"]:
                data = (ROOT / "app" / fname).read_bytes()
                info = tarfile.TarInfo(fname)
                info.size = len(data)
                info.mtime = 0
                info.mode = 0o644
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                tar.addfile(info, io.BytesIO(data))
    payload = base64.b64encode(buf.getvalue()).decode()
    script = (ROOT / "infra" / "userdata.tpl.sh").read_text()
    script = (script.replace("__REGION__", REGION)
                    .replace("__PARAMETER__", PARAM_NAME)
                    .replace("__PAYLOAD__", payload))
    return base64.b64encode(script.encode()).decode()


# newest Amazon Linux 2023 image
ami = aws.ssm.get_parameter(name="/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64")

launch_template = aws.ec2.LaunchTemplate(
    "quotes-lt",
    name="quotes-lt",
    image_id=ami.value,
    instance_type="t3.micro",
    iam_instance_profile=aws.ec2.LaunchTemplateIamInstanceProfileArgs(name=profile.name),
    vpc_security_group_ids=[app_sg.id],
    metadata_options=aws.ec2.LaunchTemplateMetadataOptionsArgs(
        http_tokens="required",  # IMDSv2 only
        http_endpoint="enabled",
        http_put_response_hop_limit=1,
    ),
    user_data=build_user_data(),
    tag_specifications=[aws.ec2.LaunchTemplateTagSpecificationArgs(
        resource_type="instance", tags=name_tag("quotes-api"))],
)

# ------------------------------------------------------------ load balancer
target_group = aws.lb.TargetGroup(
    "quotes-tg",
    name="quotes-tg",
    port=8000,
    protocol="HTTP",
    target_type="instance",
    vpc_id=vpc.id,
    deregistration_delay=30,
    health_check=aws.lb.TargetGroupHealthCheckArgs(
        path="/health", interval=15, healthy_threshold=2, unhealthy_threshold=3),
)
alb = aws.lb.LoadBalancer(
    "quotes-alb",
    name="quotes-alb",
    load_balancer_type="application",
    internal=False,
    subnets=[public_a.id, public_b.id],
    security_groups=[alb_sg.id],
)
aws.lb.Listener(
    "quotes-listener",
    load_balancer_arn=alb.arn,
    port=80,
    protocol="HTTP",
    default_actions=[aws.lb.ListenerDefaultActionArgs(
        type="forward", target_group_arn=target_group.arn)],
)

# ------------------------------------------------------- auto scaling group
asg = aws.autoscaling.Group(
    "quotes-asg",
    name="quotes-asg",
    min_size=2,
    max_size=4,
    desired_capacity=2,
    vpc_zone_identifiers=[private_a.id, private_b.id],
    target_group_arns=[target_group.arn],
    health_check_type="ELB",
    health_check_grace_period=180,
    launch_template=aws.autoscaling.GroupLaunchTemplateArgs(
        id=launch_template.id,
        version=launch_template.latest_version.apply(str),
    ),
    # a changed launch template version rolls the instances automatically
    instance_refresh=aws.autoscaling.GroupInstanceRefreshArgs(
        strategy="Rolling",
        preferences=aws.autoscaling.GroupInstanceRefreshPreferencesArgs(
            min_healthy_percentage=50, instance_warmup="120"),
    ),
    tags=[aws.autoscaling.GroupTagArgs(key="Name", value="quotes-api", propagate_at_launch=True)],
    # instances need the NAT route, the database and the role before they boot
    opts=pulumi.ResourceOptions(depends_on=[private_rt, nat, db, db_login, ssm_core]),
)
CPU_METRIC = aws.autoscaling.PolicyTargetTrackingConfigurationPredefinedMetricSpecificationArgs(
    predefined_metric_type="ASGAverageCPUUtilization")
aws.autoscaling.Policy(
    "cpu-50",
    autoscaling_group_name=asg.name,
    policy_type="TargetTrackingScaling",
    target_tracking_configuration=aws.autoscaling.PolicyTargetTrackingConfigurationArgs(
        target_value=50.0,
        predefined_metric_specification=CPU_METRIC,
    ),
)

pulumi.export("url", alb.dns_name.apply(lambda d: f"http://{d}"))
pulumi.export("db_endpoint", db.address)
pulumi.export("vpc_id", vpc.id)
```

### 8.4 How the program maps to what you already know

| Code | Same as |
|------|---------|
| `vpc`, `public_a` to `private_b` | the VPC and four subnets (sections 2.5 and 5.1 or 7.2) |
| `igw`, `public_rt` | internet gateway and the public route table `0.0.0.0/0 -> igw` |
| `nat_eip`, `nat`, `private_rt` | Elastic IP, NAT gateway in **public-a**, private route table `0.0.0.0/0 -> nat` |
| `alb_sg`, `app_sg`, `rds_sg` | the security group chain (section 2.9). `security_groups=[alb_sg.id]` is the "source is another group" rule. |
| `db_subnets`, `db_password`, `db` | DB subnet group, a random password, and the RDS instance with `publicly_accessible=False` |
| `db_login` | the SSM SecureString. Its JSON is built from `db.address` and the password, so it can never go out of date. |
| `instance_role`, the policy, `profile` | the instance role, its one-parameter permission, and the instance profile (section 3.4) |
| `build_user_data()` | `infra/build-userdata.sh`, done in Python. It makes a reproducible archive so the boot script only changes when the app changes. |
| `launch_template`, `target_group`, `alb`, listener | sections 5.6 and 5.7 / 7.7 and 7.8 |
| `asg` and the `cpu-50` policy | the Auto Scaling group and its CPU target-tracking policy |
| `depends_on=[...]` on the group | makes sure the NAT route, database, parameter and role exist **before** instances start booting |
| `instance_refresh` on the group | when the launch template changes, the group replaces instances gradually, like the manual refresh in section 9.6 |

Notice what you did **not** have to write: no `sleep` calls, no wait loops, no copied IDs. Pulumi handles the order and the waiting.

The program is about 300 lines. Read it top to bottom once. It follows the same order as this guide.

### 8.5 Deploy

Do **not** run this while the console or CLI stack is still up (the names would collide). Clean that one up first with section 11.

```bash
cd pulumi
pulumi login                         # or: pulumi login --local
pulumi stack init prod
pulumi install                       # creates a venv and installs requirements.txt
pulumi config set aws:region ap-south-1
pulumi preview                       # the plan: 30 or so resources to create
pulumi up                            # shows the plan again, choose "yes"
```

`pulumi up` takes about 10 to 15 minutes, mostly waiting for the NAT gateway and the database. Pulumi does not wait for the instances to become healthy, so give the group another 4 to 6 minutes after it finishes.

When it finishes:

```bash
pulumi stack output url              # http://quotes-alb-....ap-south-1.elb.amazonaws.com
curl -s "$(pulumi stack output url)/quote"
```

The checks in section 9 work as they are. Their commands need a few variables that Pulumi did not set, and the note at the start of section 9 shows how to get them.

**About secrets.** The random database password is generated by Pulumi and stored encrypted in the stack's state. You never type it or see it. The same value goes into the SSM parameter. Anyone with access to your Pulumi state backend can decrypt it, so protect that account.

### 8.6 Change something

Edit the code and run `pulumi up` again. Pulumi shows what will change before it does anything:

- **Edit `app/app.py` or `app/schema.sql`:** the boot script changes, so the launch template gets a new version and the Auto Scaling group performs an **instance refresh**. The database and network are untouched.
- **Change `max_size=4` to `6`:** only the group is updated.
- **Change the CIDR of a subnet:** Pulumi shows a **replace**, which is destructive. Read the preview before accepting.

`pulumi preview --diff` shows exact property changes. `pulumi refresh` re-reads AWS and updates the state if someone changed things by hand.

### 8.7 Run Pulumi from GitHub Actions

Instead of the workflow in section 6, a Pulumi stack is deployed by running `pulumi up` in CI. A sketch (not part of the repository above):

```yaml
name: pulumi-up
on:
  push:
    branches: [main]
permissions:
  id-token: write
  contents: read
jobs:
  up:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: ap-south-1
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - run: pip install -r pulumi/requirements.txt
      - uses: pulumi/actions@v6
        with:
          command: up
          stack-name: prod
          work-dir: pulumi
        env:
          PULUMI_ACCESS_TOKEN: ${{ secrets.PULUMI_ACCESS_TOKEN }}
```

Two differences from section 6. The role now needs **much broader permissions** (it creates networks, databases and IAM), so treat it as a powerful role and keep its trust policy locked to the `main` branch. And you need a Pulumi access token stored as a **secret** (`PULUMI_ACCESS_TOKEN`) so CI can read the state. Check the versions of the actions against their documentation when you set this up.

### 8.8 Tear it all down

```bash
cd pulumi
pulumi destroy                       # shows everything it will delete, choose "yes"
pulumi stack rm prod                 # optional: remove the stack's record
```

Pulumi deletes in the right order (instances, load balancer, database, NAT gateway, Elastic IP, security groups, route tables, subnets, gateway, VPC). The database is deleted **without a final snapshot** (`skip_final_snapshot=True`). Remove that line and set `deletion_protection=True` for anything you care about.

### 8.9 CLI or Pulumi?

| | AWS CLI (section 7) | Pulumi (section 8) |
|--|---------------------|--------------------|
| Learning value | Shows every API call and flag | Hides the details behind objects |
| Repeatable | Only if you keep the shell history | Yes, one command |
| Change an existing stack | You write each change by hand | Edit the code and `pulumi up` |
| See changes first | No | `pulumi preview` |
| Delete everything | A long list of commands in the right order | `pulumi destroy` |
| Handles ordering and waiting | You do | Pulumi does |

Do the CLI section once to understand what AWS is doing. Use Pulumi (or Terraform) for anything you intend to keep.

---

## 9. Verify, operate and update

These checks work for a stack built with the console, the CLI or Pulumi. The commands use a few shell variables. If you used the **CLI section in one terminal** you already have them. Otherwise set them first:

```bash
export REGION=ap-south-1 AWS_DEFAULT_REGION=ap-south-1
export PARAM_NAME=/infrax/quotes/prod/db
export ALB_DNS=$(aws elbv2 describe-load-balancers --names quotes-alb \
  --query 'LoadBalancers[0].DNSName' --output text)
export TG_ARN=$(aws elbv2 describe-target-groups --names quotes-tg \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
export DB_HOST=$(aws rds describe-db-instances --db-instance-identifier quotes-db \
  --query 'DBInstances[0].Endpoint.Address' --output text)
```


### 9.1 See the load balancer spreading requests

```bash
for i in 1 2 3 4 5 6; do
  curl -s http://$ALB_DNS/quote | jq -r '.served_by'
done
```

You should see two different hostnames like `ip-10-0-11-23.ap-south-1.compute.internal` and `ip-10-0-12-41...`. Their addresses are in the two **private** ranges.

### 9.2 Prove the instances are private

```bash
aws ec2 describe-instances \
  --filters Name=tag:Name,Values=quotes-api Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,PrivateIpAddress,PublicIpAddress,SubnetId]' \
  --output table
```

The `PublicIpAddress` column is `None`. The instances cannot be reached from the internet, only through the load balancer.

### 9.3 Get a shell with Session Manager (no SSH, no open port)

You need the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) for the AWS CLI.

```bash
INSTANCE_ID=$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=quotes-api Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)

aws ssm start-session --target $INSTANCE_ID
```

Inside the instance, look at the identity and the secret:

```bash
# who is this instance? you should see assumed-role/quotes-instance-role
aws sts get-caller-identity

# the IMDSv2 flow: ask for a token first, then use it
TOKEN=$(curl -s -X PUT http://169.254.169.254/latest/api/token \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/iam/security-credentials/
# prints the role name. The credentials themselves are at that path plus the name:
# never paste them anywhere.

# the instance role may read ONE parameter
aws ssm get-parameter --name /infrax/quotes/prod/db --with-decryption \
  --query Parameter.Value --output text
aws ssm get-parameter --name /infrax/other --query Parameter.Value --output text   # AccessDenied

# the app
systemctl status quotes --no-pager
journalctl -u quotes -n 30 --no-pager
tail -30 /var/log/cloud-init-output.log        # the boot script's output
```

### 9.4 Watch the ASG heal itself

```bash
aws ec2 terminate-instances --instance-ids $INSTANCE_ID > /dev/null

aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names quotes-asg \
  --query 'AutoScalingGroups[0].Instances[].[InstanceId,LifecycleState,HealthStatus]' --output table
```

Within a minute or two a replacement instance appears and boots. Meanwhile the load balancer keeps serving from the other instance, so `curl http://$ALB_DNS/quote` keeps working. The new instance runs the same boot script, finds the database already seeded, and joins.

### 9.5 Scale manually or let CPU do it

```bash
aws autoscaling set-desired-capacity --auto-scaling-group-name quotes-asg --desired-capacity 3
```

The CPU policy from 7.9 adds instances up to 4 when the average CPU stays above 50 percent and removes them again when it falls.

### 9.6 Ship a new version of the app

The app is baked into the launch template, so an update is: new launch template version, then an **instance refresh** that replaces instances gradually.

- With **GitHub Actions** (section 6) this happens automatically on every push to `main`.
- With **Pulumi** (section 8) run `pulumi up`.
- By hand with the CLI, as below. (A console stack can do the same under **Launch templates, Actions, Modify template (Create new version)**, then **Auto Scaling groups, Instance refresh, Start instance refresh**.)

```bash
# 1. edit app/app.py (or schema.sql), then rebuild the boot script
REGION=$REGION PARAMETER=$PARAM_NAME ./infra/build-userdata.sh
USERDATA_B64=$(base64 < userdata.sh | tr -d '\n')

# 2. regenerate lt.json with the new user data (same heredoc as 7.7), then:
aws ec2 create-launch-template-version --launch-template-name quotes-lt \
  --source-version 1 --launch-template-data file://lt.json > /dev/null

# 3. replace instances one at a time, keeping at least half healthy
aws autoscaling start-instance-refresh --auto-scaling-group-name quotes-asg \
  --preferences '{"MinHealthyPercentage":50,"InstanceWarmup":120}'

aws autoscaling describe-instance-refreshes --auto-scaling-group-name quotes-asg \
  --query 'InstanceRefreshes[0].[Status,PercentageComplete]' --output text
```

The ASG was created with `Version=$Latest`, so it picks up the new version automatically.

### 9.7 Change the database password

The app reads the login **once at startup**, so after a change the instances must restart.

```bash
export DB_PASSWORD="$(openssl rand -hex 16)"
aws rds modify-db-instance --db-instance-identifier quotes-db \
  --master-user-password "$DB_PASSWORD" --apply-immediately > /dev/null

aws ssm put-parameter --name "$PARAM_NAME" --type SecureString --overwrite \
  --value "$(jq -nc --arg host "$DB_HOST" --arg password "$DB_PASSWORD" \
      '{host:$host, port:5432, dbname:"quotes", username:"quotes_admin", password:$password}')"

aws autoscaling start-instance-refresh --auto-scaling-group-name quotes-asg \
  --preferences '{"MinHealthyPercentage":50,"InstanceWarmup":120}'
```

---

## 10. Troubleshooting

| Symptom | Likely cause and fix |
|---------|----------------------|
| Targets stay **unhealthy**, ALB returns `503` | The boot script is still running or failed. Open a Session Manager shell and read `/var/log/cloud-init-output.log` and `journalctl -u quotes`. Also check `quotes-app-sg` allows 8000 from `quotes-alb-sg`. |
| Instances launch and are terminated again and again | They fail the load balancer check inside the grace period. Same logs as above. Raising `--health-check-grace-period` can help while debugging. |
| `pip install` or `dnf install` hangs in the boot log | No route to the internet: check `private-rt` has `0.0.0.0/0 -> nat-...`, the NAT is `available`, and the NAT sits in a **public** subnet. |
| Boot log: `AccessDeniedException` on `ssm:GetParameter` | The instance role's policy ARN does not match the parameter name. The name `/infrax/quotes/prod/db` must appear as `parameter/infrax/quotes/prod/db` in the ARN. |
| `/ready` returns `503`, logs say `timeout expired` or `could not connect` | Network path: check `quotes-rds-sg` allows 5432 from `quotes-app-sg`, and the RDS instance is `available` in the same VPC. |
| Logs say `no pg_hba.conf entry ... no encryption` | The app connected without TLS. Keep `DB_SSLMODE` unset (it defaults to `require`) on AWS. |
| Logs say `password authentication failed` | The SSM parameter and the real database password differ. Redo 7.5 or 9.7. |
| Logs say `could not translate host name` | DNS: the parameter's `host` is wrong, or DNS resolution is disabled on the VPC. |
| `create-auto-scaling-group` says `Invalid IamInstanceProfile` | IAM has not settled yet. Wait 15 seconds and retry. |
| `AccessDenied ... iam:PassRole` | The caller may not hand `quotes-instance-role` to EC2. See section 3.3. |
| `aws ssm start-session`: `TargetNotConnected` | The SSM agent cannot reach SSM. Check the role has `AmazonSSMManagedInstanceCore` and the NAT route works. Give a new instance a couple of minutes to register. |
| `create-db-instance` rejects the engine version | List versions with `aws rds describe-db-engine-versions --engine postgres` and pass a full one such as `16.4`. |
| Boot script fails on `python3 -m venv` | Make sure `dnf install -y python3 python3-pip` succeeded in the log. |
| `curl` to the ALB hangs | The load balancer is still provisioning, or `quotes-alb-sg` does not allow port 80, or you are using `https://` (there is no listener on 443). |

Useful commands:

```bash
aws elbv2 describe-target-health --target-group-arn $TG_ARN
aws autoscaling describe-scaling-activities --auto-scaling-group-name quotes-asg --max-items 5
aws rds describe-db-instances --db-instance-identifier quotes-db \
  --query 'DBInstances[0].[DBInstanceStatus,Endpoint.Address]'
```

---

## 11. Clean up

Delete what you built, using the method you built it with. This stops all charges. Also delete the GitHub pieces if you do not want them: the repository, the `quotes-github-deploy` role and the IAM OIDC provider.

### 11.1 Pulumi

```bash
cd pulumi
pulumi destroy
pulumi stack rm prod
```

### 11.2 Console

Delete in this order, because resources depend on each other. Each one is **Delete** or **Actions, Delete** in its service page:

1. **EC2, Auto Scaling Groups:** delete `quotes-asg` (this terminates the instances). Wait until the instances are gone.
2. **EC2, Launch Templates:** delete `quotes-lt`.
3. **EC2, Load Balancers:** delete `quotes-alb`. Then **Target Groups:** delete `quotes-tg`.
4. **RDS, Databases:** delete `quotes-db`. Untick **Create final snapshot** and tick the acknowledgement. Wait until it is gone, then **Subnet groups:** delete `quotes-db-subnets`.
5. **VPC, NAT gateways:** delete the NAT gateway and wait until it shows `Deleted`. Then **Elastic IPs:** release its address.
6. **EC2, Security Groups:** delete `quotes-rds-sg`, then `quotes-app-sg`, then `quotes-alb-sg`.
7. **VPC, Your VPCs:** delete `quotes-vpc`. The console offers to delete its subnets, route tables and internet gateway with it.
8. **Systems Manager, Parameter Store:** delete `/infrax/quotes/prod/db`.
9. **IAM, Roles:** delete `quotes-instance-role`.

### 11.3 CLI

Delete in this order, because resources depend on each other.

```bash
# 1. the instances (force-delete terminates them)
aws autoscaling delete-auto-scaling-group --auto-scaling-group-name quotes-asg --force-delete
echo "waiting for instances to terminate..."
until [ -z "$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=quotes-api \
            Name=instance-state-name,Values=pending,running,stopping,shutting-down \
  --query 'Reservations[].Instances[].InstanceId' --output text)" ]; do sleep 10; done
aws ec2 delete-launch-template --launch-template-name quotes-lt > /dev/null

# 2. the load balancer, then its target group
aws elbv2 delete-load-balancer --load-balancer-arn $ALB_ARN
aws elbv2 wait load-balancers-deleted --load-balancer-arns $ALB_ARN
aws elbv2 delete-target-group --target-group-arn $TG_ARN

# 3. the database, then its subnet group
aws rds delete-db-instance --db-instance-identifier quotes-db \
  --skip-final-snapshot --delete-automated-backups > /dev/null
echo "waiting for the database to be deleted (several minutes)..."
aws rds wait db-instance-deleted --db-instance-identifier quotes-db
aws rds delete-db-subnet-group --db-subnet-group-name quotes-db-subnets

# 4. the NAT gateway, then release its Elastic IP
aws ec2 delete-nat-gateway --nat-gateway-id $NAT_ID
aws ec2 wait nat-gateway-deleted --nat-gateway-ids $NAT_ID
aws ec2 release-address --allocation-id $EIP_ALLOC

# 5. security groups (database first, then app, then load balancer)
sleep 60   # network interfaces from the deleted load balancer take a moment to disappear
aws ec2 delete-security-group --group-id $RDS_SG
aws ec2 delete-security-group --group-id $APP_SG
aws ec2 delete-security-group --group-id $ALB_SG

# 6. route tables, subnets, internet gateway, VPC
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

# 7. the parameter and the IAM objects
aws ssm delete-parameter --name "$PARAM_NAME"
aws iam remove-role-from-instance-profile \
  --instance-profile-name quotes-instance-profile --role-name quotes-instance-role
aws iam delete-instance-profile --instance-profile-name quotes-instance-profile
aws iam delete-role-policy --role-name quotes-instance-role --policy-name read-db-login
aws iam detach-role-policy --role-name quotes-instance-role \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam delete-role --role-name quotes-instance-role

rm -f userdata.sh lt.json trust.json ssm-read.json scaling.json
```

---

## 12. Where to go next

- **HTTPS:** request an ACM certificate and add a 443 listener, then redirect 80 to 443.
- **Separate data subnets** and **Multi-AZ RDS**, plus **one NAT gateway per AZ**.
- **VPC endpoints** for SSM and S3 to cut NAT traffic.
- A **limited database user** for the app instead of the admin user.
- **Secrets Manager** with automatic rotation instead of a hand-managed parameter.
- A **pre-baked AMI** (EC2 Image Builder or Packer) so instances boot in seconds instead of installing packages at startup.
- **Terraform** as an alternative to Pulumi, and CI that runs `pulumi preview` on every pull request.
- **Observability:** CloudWatch agent for logs and an alarm on the target group's unhealthy host count.