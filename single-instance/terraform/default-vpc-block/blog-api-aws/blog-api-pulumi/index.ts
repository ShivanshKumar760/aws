import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { Project } from "@pulumi/aws/codebuild";
import { awaitStackRegistrations } from "@pulumi/pulumi/runtime";

const cfg = new pulumi.Config();
const awsCfg = new pulumi.Config("aws");

const region = awsCfg.require("region");
const projectName = cfg.get("projectName") ?? "blog";
const instanceType = cfg.get("instanceType") ?? "t3.micro";
const appPort = cfg.getNumber("appPort") ?? 80;
const allowedCidrs = cfg.getObject<string[]>("allowedCidrs") ?? ["0.0.0.0/0"]
const sshCidr = cfg.get("sshCidr") ?? "";
const subnetIdSetting = cfg.get("subnetId") ?? "";
const jwtExpiresIn = cfg.get("jwtExpiresIn") ?? "1h";
const extraTags = cfg.getObject<Record<string,string>>("tags")??{};

const repoUrl = cfg.require("repoUrl");
const repoRef = cfg.get("repoRef") ?? "main";

const repoToken = cfg.getSecret("repoToken") ?? pulumi.output("");

const mongodbUri = cfg.requireSecret("mongodbUri");
const jwtSecret = cfg.requireSecret("jwtSecret");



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

const userData = pulumi
  .all([checkedMongodbUri, checkedJwtSecret, checkedRepoToken])
  .apply(([mongo, jwt, token]) => buildUserData(mongo, jwt, token));


export = async () => {
    const name = projectName
    const commonTags = {Project:projectName,ManagedBy:"pulumi",...extraTags};
    const vpc = await aws.ec2.getVpc({default:true});
    const subnets = await aws.ec2.getSubnets({
        filters:[
            {name:"vpc-id",values:[vpc.id]},
            {name:"default-for-az",values:["true"]},
        ],
    });

    const ami = await aws.ec2.getAmi({
        mostRecent:true,
        owners:["099720109477"],
        filters:[
            { name: "name", values: ["ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*"] },
            { name: "virtualization-type", values: ["hvm"] },
        ],
    });

    const subnetId = subnetIdSetting !== "" ? subnetIdSetting : [...subnets.ids].sort()[0];
    if (!subnetId) {
    // The equivalent of the Terraform precondition on the network interface
    throw new Error("No default subnet was found. Run 'aws ec2 create-default-vpc', or set subnetId to a public subnet.");
    }


    const ingress: aws.types.input.ec2.SecurityGroupIngress[] = [
        { description: "The API", fromPort: appPort, toPort: appPort, protocol: "tcp", cidrBlocks: allowedCidrs },
    ];
  // The SSH rule exists ONLY when sshCidr is set (Terraform used a dynamic block for this)
    if (sshCidr !== "") {
        ingress.push({ description: "SSH from my IP", fromPort: 22, toPort: 22, protocol: "tcp", cidrBlocks: [sshCidr] });
    }

    const sg = new aws.ec2.SecurityGroup("app",{
        name:`${name}-sg`,
        description:"Blog API: the app port from allowedCidrs, optional SSH from sshCidr",
        vpcId:vpc.id,
        ingress,
        egress:[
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


    const eni = new aws.ec2.NetworkInterface("app",{
        subnetId,
        securityGroups:[sg.id],
        description:`${name} API network interface`,
        tags:{...commonTags,Name:`${name}-eni`},
    });

    const eip = new aws.ec2.Eip("app",{
        domain:"vpc",
        networkInterface:eni.id,
        tags:{...commonTags,Name:`${name}-eip`},
    });

    const instance = new aws.ec2.Instance("app",{
        ami:ami.id,
        instanceType,
        userData,
        userDataReplaceOnChange:true,
        networkInterfaces:[{networkInterfaceId:eni.id,deviceIndex:0}],
        metadataOptions:{httpTokens:"required"},

      rootBlockDevice: { volumeType: "gp3", volumeSize: 12, encrypted: true },

      tags: { ...commonTags, Name: `${name}-api` },
    },{dependsOn:[eip]},);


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

}


