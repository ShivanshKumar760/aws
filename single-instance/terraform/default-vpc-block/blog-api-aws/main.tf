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

  default_tags {
    tags = merge({ Project = var.project_name, ManagedBy = "terraform" }, var.tags)
  }
}


data "aws_vpc" "default" {
  default = true
}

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

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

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


resource "aws_security_group" "app" {
  name        = "${local.name}-sg"
  description = "Blog API: the app port from allowed cidrs,optional SSH from ssh_cidr"
  vpc_id      = data.aws_vpc.default.id
  ingress {
    description = "The API"
    from_port   = var.app_port
    to_port     = var.app_port
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }

  dynamic "ingress" {
    for_each = var.ssh_cidr == "" ? [] : [var.ssh_cidr]
    content {
      description = "SSH from my ip"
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


resource "aws_eip" "app" {
  domain            = "vpc"
  network_interface = aws_network_interface.app.id
  tags              = { Name = "${local.name}-eip" }
}

resource "aws_instance" "app" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.instance_type
  user_data                   = local.user_data
  user_data_replace_on_change = true

  network_interface {
    network_interface_id = aws_network_interface.app.id
    device_index         = 0
  }

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 12
    encrypted   = true
  }

  tags       = { Name = "${local.name}-api" }
  depends_on = [aws_eip.app]
}