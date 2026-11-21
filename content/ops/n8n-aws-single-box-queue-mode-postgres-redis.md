---
slug: "n8n-aws-single-box-queue-mode-postgres-redis"
title: "n8n on one AWS box: queue mode, Postgres, Redis, and the boundaries that matter"
date: "2026-11-14"
excerpt: "A production n8n stack on a single EC2 instance: why queue mode is worth it even on one machine, where the security boundaries go, how backups and upgrades work, and when it's time to move off the box."
tags:
  - n8n
  - AWS
  - EC2
  - Docker
  - PostgreSQL
  - Redis
  - Caddy
  - AI agents
  - DevOps
---

n8n is easy to start and easy to outgrow. `docker run n8nio/n8n` gives you a working editor in a minute, with SQLite, no queue, and Code node scripts running next to your credentials. That's fine for a demo. It isn't fine once the workflows call LLMs with company API keys, receive webhooks from paying customers, and hold OAuth tokens for half your SaaS tools.

This post is the setup I'd use for a small team that wants to own its n8n: one EC2 instance, Docker Compose, Postgres, Redis, queue mode, external task runners, and Caddy for TLS. It costs about $40 a month in Singapore. Most of the post is about the decisions behind it, because the configs are the easy part. The full files are at the end of each section, ready to copy.

All versions and prices were checked in November 2026. At the time of writing, n8n `stable` is `2.48.7`. The 3.x line is out, but GitHub still marks it as a pre-release, so this post pins 2.48.7. Check the current stable tag before you deploy.

## The decisions, up front

| Decision | Choice | Why | What it costs you |
| :--- | :--- | :--- | :--- |
| Where it runs | One EC2 `t4g.medium` (Graviton, 2 vCPU, 4 GiB) | Cheap, simple, and both n8n images ship for arm64 | No high availability. The box is a single point of failure. |
| Execution mode | Queue mode, one main and one worker | Heavy workflows can't freeze the editor, and the path to more workers already exists | Redis, one more process, and a little latency on webhooks |
| Database | Postgres 18 in a container | n8n's recommended database for queue mode, and an easy move to RDS later | You run backups, upgrades, and vacuum yourself |
| Queue | Redis 7, password, AOF on, `noeviction` | It's what n8n's queue (Bull) is built on | Another stateful service, though a small one |
| Code isolation | Task runners in external mode | The only real boundary between Code node scripts and your credentials | Two small sidecar containers |
| Edge | Caddy with automatic Let's Encrypt | One short config file and no Certbot cron | Less tuning room than nginx |
| Shell access | SSM Session Manager, port 22 closed | No SSH keys to rotate and no open port to scan | You need the SSM plugin on your laptop |
| Backups | Nightly `pg_dump` to S3, plus daily EBS snapshots | Two independent copies, one logical and one block-level | A restore drill you have to actually run |

The rest of the post explains each row.

## Why one box

The usual alternative is ECS or EKS with RDS and ElastiCache. That's the right shape for a platform team. For a team running a few hundred workflows, the managed version costs four to six times as much (see [AWS cost floors](/ops/aws-cost-floors-alb-nat-express-mode-free-tier) for where that money goes) and adds moving parts that don't fail often enough to justify them.

A single box is a reasonable bet when:

- A few minutes of downtime during an upgrade or a reboot is acceptable.
- Workflows are mostly I/O: HTTP calls, LLM calls, database queries. Not video transcoding.
- One person or a small team can own the server.

Be honest about the downside. If the instance dies, everything on it stops: the editor, webhooks, schedules, and the queue. EC2 auto-recovery and EBS snapshots shorten the outage, but they don't remove it. If a missed webhook costs real money, put a queue such as SQS or the sender's own retry logic in front of n8n, or skip ahead to the section on moving off the box.

## Queue mode vs regular mode on one machine

In regular mode, one Node.js process serves the editor, receives webhooks, runs schedules, and executes every workflow. A workflow that loops over 50,000 rows or waits on a slow LLM shares an event loop with the UI you're using to debug it.

In queue mode, the work splits:

1. The **main** process serves the editor and API, receives webhooks, and fires schedules. It creates executions but doesn't run them.
2. It puts the execution ID on a **Redis** queue.
3. A **worker** picks it up, loads the workflow from **Postgres**, runs it, writes the result back, and reports through Redis.

On one machine, queue mode doesn't give you more CPU. What it gives you:

- **A responsive editor.** A heavy execution can pin the worker, but the main process stays free.
- **Concurrency control.** `--concurrency` on the worker caps how many executions run at once, so a burst of webhooks queues up instead of exhausting memory.
- **Independent restarts.** You can restart or resize the worker without touching the process that receives webhooks.
- **A migration path.** When you outgrow the box, more workers on other machines is a config change, not a redesign.

The cost is Redis, about 300 to 500 MB of extra memory for the second n8n process, and a small delay on webhooks, because the request waits for a worker to pick up the job. On a 4 GiB box with swap, that's affordable.

Set `OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS=true` as well. It defaults to `false`, which means clicking **Execute workflow** in the editor runs on the main process. That defeats the point of the split.

Skip webhook processors (`n8n webhook`). They exist to scale webhook intake across many machines behind a load balancer. On one box they only add a process.

## Postgres and Redis choices

**Postgres 18, pinned.** n8n supports the two newest maintained Postgres majors plus one older one, which today means 16, 17, and 18. `postgres:latest` is now 19, so an unpinned image can upgrade your database to a version n8n doesn't support yet, and a new major can't read the old data directory anyway. Pin the major version, and upgrade it on purpose with `pg_dump` and restore.

Two details from n8n's own reference compose that are easy to miss:

- `postgres:18` moved its default data directory. Setting `PGDATA=/var/lib/postgresql/data` keeps the volume mount stable.
- n8n connects as a non-superuser that a one-time init script creates. The superuser is only for maintenance and backups.

**Execution data grows forever unless you prune it.** n8n prunes by default (`EXECUTIONS_DATA_PRUNE=true`, 336 hours, up to 10,000 executions). This setup keeps 7 days and up to 20,000. If you store binary data such as files and images, remember that in queue mode n8n keeps it in the database by default. A workflow that moves PDFs around will grow Postgres faster than anything else.

**Redis is a queue here, not a cache.** That changes three settings:

- `--maxmemory-policy noeviction`. Under memory pressure, Redis should refuse writes, not silently drop queued jobs.
- `--appendonly yes`, so jobs that were queued but not yet picked up survive a Redis restart.
- A password, even on a private network. It costs nothing.

## Security boundaries

Think of the box as four zones, each with one way in.

![n8n in queue mode on one EC2 instance](/images/systems/n8n-aws-single-box.png)

### 1. The edge: Security Group, Caddy, nothing else

The Security Group allows TCP 80 and 443 from the internet and nothing else. Port 80 stays open for the Let's Encrypt HTTP challenge and the redirect to HTTPS. Only the Caddy container publishes ports. n8n, Postgres, and Redis publish nothing, not even on `127.0.0.1`.

Don't rely on UFW for this. Docker writes its own iptables rules for published ports, and they bypass UFW. A `ufw deny 5432` does nothing if a container publishes 5432. The Security Group is the firewall that actually counts, and keeping ports unpublished means there's nothing for it to leak.

### 2. Shell access: SSM, not SSH

Close port 22 and use SSM Session Manager. Ubuntu AMIs ship with the SSM agent, so the instance only needs an IAM role with `AmazonSSMManagedInstanceCore` and outbound HTTPS. Access then goes through IAM and CloudTrail instead of a key file on someone's laptop. With no SSH port open, you don't need Fail2ban either.

### 3. Containers can't read the instance role

Require IMDSv2 and set the metadata hop limit to 1. Docker's bridge network adds a hop, so containers can't reach the instance metadata service. The instance role can write backups to S3, and you don't want a compromised workflow or Code node to pick up those credentials. The backup script runs on the host, where the role still works.

### 4. Code node scripts run in a separate sandbox

n8n's docs are direct about this: without task runners, or with runners in internal mode, anyone who can edit a workflow could read the database, the encryption key, stored credentials, and environment variables. Internal mode is deprecated in n8n 3.0.

External mode runs the Code node in a separate `n8nio/runners` container that connects to its n8n process over a websocket with a shared token. In queue mode, **every n8n process that runs code needs its own runner sidecar**, so there's one for the main process and one for the worker. The runner image tag must match the n8n image tag exactly.

This setup puts the runners on an internal Docker network with no route to the internet. They can reach the n8n broker and nothing else. If you have a Code node that really needs to call out directly, move its runner to the `edge` network and accept the trade-off.

Two more settings close the obvious gaps:

- `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`, so expressions and Code nodes can't read `process.env`. That's where the database password and encryption key live.
- `N8N_RESTRICT_FILE_ACCESS_TO=/files`, so the Read/Write Files node can only reach one bind-mounted folder.

### The encryption key is the crown jewel

n8n encrypts every credential in the database with `N8N_ENCRYPTION_KEY`. Main and worker must share it. If you lose it, a perfect database backup is useless for credentials: every OAuth token and API key has to be entered again. Generate it yourself, keep it in `.env` on the box, and keep a second copy off the box, for example in SSM Parameter Store as a `SecureString` or in your password manager. Never put it in the same S3 bucket as the database dumps.

## What it costs

On-Demand Linux prices in Asia Pacific (Singapore) for a 730-hour month:

| Resource | Price | Monthly |
| :--- | :--- | :--- |
| EC2 `t4g.medium` (2 vCPU, 4 GiB) | `$0.0424/hr` | ~$30.95 |
| 40 GB `gp3` root volume | `$0.096/GB-month` | ~$3.84 |
| Elastic IP (public IPv4) | `$0.005/hr` | ~$3.65 |
| EBS snapshots, 7 daily, incremental | `$0.05/GB-month` | ~$0.50-1.50 |
| S3 backups, 30 days of dumps | Standard storage | < $0.50 |
| Route 53 hosted zone (optional) | `$0.50/zone` | $0.50 |
| **Total** | | **~$40** |

Two notes:

- T4g instances default to **unlimited** CPU credits. Sustained CPU above the 20% baseline doesn't throttle, but it shows up on the bill as surplus credit charges. If `CPUSurplusCreditsCharged` is regularly above zero, a fixed-performance `m7g.large` (2 vCPU, 8 GiB, about $74 a month) is the honest next step.
- If you'd rather use x86, `t3.medium` costs `$0.0528/hr`, about $38.50 a month for the instance alone. Everything in this post works the same on both.

## Hands-on: the AWS side

These commands use the AWS CLI with a named profile and `ap-southeast-1`. If you juggle several accounts, check who you are first (see [AWS CLI named profiles](/ops/aws-cli-named-profiles-multi-iam)).

```bash
export AWS_PROFILE=infra
export AWS_REGION=ap-southeast-1
aws sts get-caller-identity
```

### Backup bucket

Versioning on, public access blocked, and old dumps expire on their own.

```bash
BUCKET=my-n8n-backups-123456789012

aws s3api create-bucket --bucket "$BUCKET" \
  --create-bucket-configuration LocationConstraint=ap-southeast-1
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" \
  --lifecycle-configuration '{
    "Rules": [{
      "ID": "expire-n8n-dumps",
      "Status": "Enabled",
      "Filter": { "Prefix": "n8n/" },
      "Expiration": { "Days": 30 },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 7 }
    }]
  }'
```

### Instance role

The role can do two things: register with SSM, and write objects under `n8n/` in the backup bucket. It can't list, read, or delete. If the box is compromised, the attacker can't wipe your backups, and versioning keeps the old copies even if they're overwritten.

```bash
aws iam create-role --role-name n8n-box \
  --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{ "Effect": "Allow", "Principal": { "Service": "ec2.amazonaws.com" }, "Action": "sts:AssumeRole" }]
  }'

aws iam attach-role-policy --role-name n8n-box \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore

aws iam put-role-policy --role-name n8n-box --policy-name n8n-backup-write \
  --policy-document "{
    \"Version\": \"2012-10-17\",
    \"Statement\": [{ \"Effect\": \"Allow\", \"Action\": \"s3:PutObject\", \"Resource\": \"arn:aws:s3:::${BUCKET}/n8n/*\" }]
  }"

aws iam create-instance-profile --instance-profile-name n8n-box
aws iam add-role-to-instance-profile --instance-profile-name n8n-box --role-name n8n-box
```

### Security group

```bash
VPC_ID=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)

SG_ID=$(aws ec2 create-security-group --group-name n8n-box \
  --description "n8n: web only" --vpc-id "$VPC_ID" --query GroupId --output text)

aws ec2 authorize-security-group-ingress --group-id "$SG_ID" --protocol tcp --port 80 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --group-id "$SG_ID" --protocol tcp --port 443 --cidr 0.0.0.0/0
```

No rule for port 22. If you later put CloudFront in front, replace the `0.0.0.0/0` rule on 443 with the CloudFront origin-facing prefix list, as described in [AWS cost floors](/ops/aws-cost-floors-alb-nat-express-mode-free-tier).

### The instance

The AMI comes from Canonical's public SSM parameter, so you always get the current Ubuntu 24.04 arm64 image. The root volume is encrypted, survives termination, and carries the `Backup=n8n` tag that the snapshot policy looks for.

```bash
INSTANCE_ID=$(aws ec2 run-instances \
  --image-id resolve:ssm:/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id \
  --instance-type t4g.medium \
  --security-group-ids "$SG_ID" \
  --iam-instance-profile Name=n8n-box \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":40,"VolumeType":"gp3","Encrypted":true,"DeleteOnTermination":false}}]' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=n8n-box}]' \
                       'ResourceType=volume,Tags=[{Key=Name,Value=n8n-box-root},{Key=Backup,Value=n8n}]' \
  --query 'Instances[0].InstanceId' --output text)

ALLOC_ID=$(aws ec2 allocate-address --domain vpc --query AllocationId --output text)
aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"
aws ec2 associate-address --instance-id "$INSTANCE_ID" --allocation-id "$ALLOC_ID"
aws ec2 describe-addresses --allocation-ids "$ALLOC_ID" --query 'Addresses[0].PublicIp' --output text
```

Point an **A** record for `n8n.example.com` at that IP. Don't add an **AAAA** record unless the instance really has IPv6. A stray AAAA record sends Let's Encrypt to the wrong server. That's exactly what broke Certbot in [Running Next.js on a 2GB VPS](/systems/nextjs-vps-2gb-cicd-real-world-runbook).

### Snapshots and auto-recovery

A daily EBS snapshot at 02:00 Saigon time (19:00 UTC; DLM times are in UTC), keeping the last 7:

```bash
aws dlm create-default-role

aws dlm create-lifecycle-policy \
  --description "n8n-box daily" \
  --state ENABLED \
  --execution-role-arn "arn:aws:iam::$(aws sts get-caller-identity --query Account --output text):role/AWSDataLifecycleManagerDefaultRole" \
  --policy-details '{
    "PolicyType": "EBS_SNAPSHOT_MANAGEMENT",
    "ResourceTypes": ["VOLUME"],
    "TargetTags": [{ "Key": "Backup", "Value": "n8n" }],
    "Schedules": [{
      "Name": "daily",
      "CreateRule": { "Interval": 24, "IntervalUnit": "HOURS", "Times": ["19:00"] },
      "RetainRule": { "Count": 7 },
      "CopyTags": true
    }]
  }'
```

These snapshots are crash-consistent, not application-consistent. Postgres recovers from them the same way it recovers from a power cut, which usually works. That's why the nightly `pg_dump` exists too.

Auto-recovery moves the instance to healthy hardware when AWS's own status check fails. It keeps the instance ID, the Elastic IP, and the EBS volume:

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name n8n-box-recover \
  --namespace AWS/EC2 --metric-name StatusCheckFailed_System \
  --dimensions Name=InstanceId,Value="$INSTANCE_ID" \
  --statistic Maximum --period 60 --evaluation-periods 2 \
  --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
  --alarm-actions arn:aws:automate:ap-southeast-1:ec2:recover
```

## Hands-on: the host

Open a shell through SSM. Sessions start as `ssm-user`, so switch to `ubuntu`.

```bash
aws ssm start-session --target "$INSTANCE_ID"
sudo su - ubuntu
```

### Base setup

```bash
sudo apt-get update && sudo apt-get -y upgrade

# Docker Engine + Compose plugin from Docker's repository
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu

# AWS CLI for the backup script
sudo snap install aws-cli --classic

# 2 GB of swap. A 4 GiB box without swap gets OOM-killed instead of slowing down.
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf
sudo sysctl --system
```

Cap container logs, or a chatty workflow will fill the disk:

```bash
sudo tee /etc/docker/daemon.json >/dev/null <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" }
}
JSON
sudo systemctl restart docker
```

Ubuntu installs security updates automatically through `unattended-upgrades`. Check that it's on with `systemctl status unattended-upgrades`. Docker's own packages come from a separate repository that this doesn't cover by default, so update Docker on purpose.

Log out and back in (`exit`, then `sudo su - ubuntu`) so the `docker` group takes effect.

### Project layout

Everything lives in one folder:

```plaintext
/srv/n8n/
├── compose.yaml
├── .env               # secrets, chmod 600
├── Caddyfile
├── init-data.sh       # creates the n8n database user on first start
├── backup.sh
├── local-files/       # the only folder n8n's file nodes can touch
└── backups/           # last 7 nightly dumps
```

```bash
sudo mkdir -p /srv/n8n/local-files /srv/n8n/backups
sudo chown -R ubuntu:ubuntu /srv/n8n
cd /srv/n8n
```

The `node` user inside the n8n image has UID 1000, the same as `ubuntu` on Ubuntu AMIs, so `local-files` already has the right owner.

### `.env`

```ini
# /srv/n8n/.env  (chmod 600, never commit)

# Pin one version for n8n AND n8nio/runners. Check the current stable tag before you deploy.
N8N_VERSION=2.48.7

N8N_DOMAIN=n8n.example.com
ACME_EMAIL=ops@example.com
GENERIC_TIMEZONE=Asia/Ho_Chi_Minh

# Generate each with: openssl rand -hex 32
# Losing N8N_ENCRYPTION_KEY means losing every stored credential. Keep a copy off the box.
N8N_ENCRYPTION_KEY=change-me
N8N_RUNNERS_AUTH_TOKEN=change-me

POSTGRES_USER=postgres
POSTGRES_PASSWORD=change-me
POSTGRES_DB=n8n
POSTGRES_NON_ROOT_USER=n8n
POSTGRES_NON_ROOT_PASSWORD=change-me

REDIS_PASSWORD=change-me

WORKER_CONCURRENCY=10

# Used by backup.sh
BACKUP_BUCKET=my-n8n-backups-123456789012

# Only needed with --profile ai
QDRANT_API_KEY=change-me
```

Fill in the secrets with random values instead of typing them:

```bash
# Paste the .env block above into .env, then:
for k in N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN POSTGRES_PASSWORD \
         POSTGRES_NON_ROOT_PASSWORD REDIS_PASSWORD QDRANT_API_KEY; do
  sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env
done
chmod 600 .env
grep N8N_ENCRYPTION_KEY .env    # copy this into your password manager or Parameter Store now
```

Hex keeps the values safe to use in YAML, shell, SQL, and the Redis command line without quoting.

### `compose.yaml`

```yaml
# /srv/n8n/compose.yaml
name: n8n

x-n8n-env: &n8n-env
  # Database
  DB_TYPE: postgresdb
  DB_POSTGRESDB_HOST: postgres
  DB_POSTGRESDB_PORT: 5432
  DB_POSTGRESDB_DATABASE: ${POSTGRES_DB}
  DB_POSTGRESDB_USER: ${POSTGRES_NON_ROOT_USER}
  DB_POSTGRESDB_PASSWORD: ${POSTGRES_NON_ROOT_PASSWORD}
  # Queue mode
  EXECUTIONS_MODE: queue
  QUEUE_BULL_REDIS_HOST: redis
  QUEUE_BULL_REDIS_PORT: 6379
  QUEUE_BULL_REDIS_PASSWORD: ${REDIS_PASSWORD}
  QUEUE_HEALTH_CHECK_ACTIVE: "true"
  OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS: "true"
  # Identity and URLs
  N8N_ENCRYPTION_KEY: ${N8N_ENCRYPTION_KEY}
  N8N_HOST: ${N8N_DOMAIN}
  N8N_PORT: 5678
  N8N_PROTOCOL: https
  N8N_EDITOR_BASE_URL: https://${N8N_DOMAIN}/
  N8N_WEBHOOK_URL: https://${N8N_DOMAIN}/
  N8N_PROXY_HOPS: 1
  GENERIC_TIMEZONE: ${GENERIC_TIMEZONE}
  TZ: ${GENERIC_TIMEZONE}
  # Task runners (external mode)
  N8N_RUNNERS_MODE: external
  N8N_RUNNERS_AUTH_TOKEN: ${N8N_RUNNERS_AUTH_TOKEN}
  N8N_RUNNERS_BROKER_LISTEN_ADDRESS: 0.0.0.0
  # Hardening
  N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"
  N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true"
  N8N_RESTRICT_FILE_ACCESS_TO: /files
  # Execution data retention
  EXECUTIONS_DATA_PRUNE: "true"
  EXECUTIONS_DATA_MAX_AGE: 168
  EXECUTIONS_DATA_PRUNE_MAX_COUNT: 20000

x-n8n: &n8n
  image: docker.n8n.io/n8nio/n8n:${N8N_VERSION}
  restart: unless-stopped
  environment: *n8n-env
  volumes:
    - n8n_data:/home/node/.n8n
    - ./local-files:/files
  networks: [edge, backend]
  depends_on:
    postgres:
      condition: service_healthy
    redis:
      condition: service_healthy

x-runner: &runner
  image: n8nio/runners:${N8N_VERSION}
  restart: unless-stopped
  mem_limit: 512m
  networks: [backend]

services:
  caddy:
    image: caddy:2.11
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      N8N_DOMAIN: ${N8N_DOMAIN}
      ACME_EMAIL: ${ACME_EMAIL}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    networks: [edge]
    depends_on: [n8n]

  n8n:
    <<: *n8n

  n8n-runner:
    <<: *runner
    environment:
      N8N_RUNNERS_AUTH_TOKEN: ${N8N_RUNNERS_AUTH_TOKEN}
      N8N_RUNNERS_TASK_BROKER_URI: http://n8n:5679
    depends_on: [n8n]

  n8n-worker:
    <<: *n8n
    command: worker --concurrency=${WORKER_CONCURRENCY}
    mem_limit: 1536m
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
      n8n:
        condition: service_started

  n8n-worker-runner:
    <<: *runner
    environment:
      N8N_RUNNERS_AUTH_TOKEN: ${N8N_RUNNERS_AUTH_TOKEN}
      N8N_RUNNERS_TASK_BROKER_URI: http://n8n-worker:5679
    depends_on: [n8n-worker]

  postgres:
    image: postgres:18
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
      POSTGRES_NON_ROOT_USER: ${POSTGRES_NON_ROOT_USER}
      POSTGRES_NON_ROOT_PASSWORD: ${POSTGRES_NON_ROOT_PASSWORD}
      # postgres:18 moved its default data dir; pin it so the volume mount stays stable
      PGDATA: /var/lib/postgresql/data
    volumes:
      - pg_data:/var/lib/postgresql/data
      - ./init-data.sh:/docker-entrypoint-initdb.d/init-data.sh:ro
    networks: [backend]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h localhost -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]
      interval: 5s
      timeout: 5s
      retries: 10

  redis:
    image: redis:7-alpine
    restart: unless-stopped
    command:
      - redis-server
      - --requirepass
      - ${REDIS_PASSWORD}
      - --appendonly
      - "yes"
      - --maxmemory
      - 256mb
      - --maxmemory-policy
      - noeviction
    volumes:
      - redis_data:/data
    networks: [backend]
    healthcheck:
      test: ["CMD-SHELL", "redis-cli -a \"$$REDIS_PASSWORD\" --no-auth-warning ping | grep -q PONG"]
      interval: 5s
      timeout: 5s
      retries: 10
    environment:
      REDIS_PASSWORD: ${REDIS_PASSWORD}

  # ---- Optional: docker compose --profile monitoring up -d ----
  uptime-kuma:
    image: louislam/uptime-kuma:2
    profiles: [monitoring]
    restart: unless-stopped
    volumes:
      - kuma_data:/app/data
    networks: [edge]

  # ---- Optional: docker compose --profile ai up -d ----
  qdrant:
    image: qdrant/qdrant:v1.20.2
    profiles: [ai]
    restart: unless-stopped
    environment:
      QDRANT__SERVICE__API_KEY: ${QDRANT_API_KEY}
    volumes:
      - qdrant_data:/qdrant/storage
    networks: [backend]

networks:
  edge:
  backend:
    internal: true

volumes:
  caddy_data:
  caddy_config:
  n8n_data:
  pg_data:
  redis_data:
  kuma_data:
  qdrant_data:
```

A few things worth pointing out:

- **One environment block for main and worker.** The `x-n8n-env` anchor guarantees they agree on the database, Redis, encryption key, and URLs. A worker with a different `N8N_ENCRYPTION_KEY` can read workflows but fails on every credential.
- **`N8N_WEBHOOK_URL` and `N8N_PROXY_HOPS=1`.** Behind a proxy, n8n can't work out its public URL by itself, so webhook nodes would show `http://localhost:5678/...`. `N8N_WEBHOOK_URL` is the name from n8n 2.30 onward; `WEBHOOK_URL` still works but is deprecated. `N8N_PROXY_HOPS=1` tells n8n to trust the one proxy in front of it for the client IP and protocol.
- **Two networks.** `edge` has internet access and holds Caddy, main, and worker. `backend` is `internal: true` and holds Postgres, Redis, and both runners. Main and worker sit on both. Postgres and Redis can't make outbound connections at all.
- **`mem_limit` on the worker and runners.** If a workflow runs away with memory, the worker gets OOM-killed and restarts, and the main process and Postgres keep running.
- **Optional services are behind profiles.** `docker compose up -d` never starts Uptime Kuma or Qdrant unless you ask for them.

### `init-data.sh`

This comes from n8n's reference compose. It runs once, when the Postgres volume is empty.

```bash
#!/bin/bash
# /srv/n8n/init-data.sh: runs once, on the first start of an empty pg_data volume
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
	CREATE USER ${POSTGRES_NON_ROOT_USER} WITH PASSWORD '${POSTGRES_NON_ROOT_PASSWORD}';
	GRANT ALL PRIVILEGES ON DATABASE ${POSTGRES_DB} TO ${POSTGRES_NON_ROOT_USER};
	GRANT CREATE ON SCHEMA public TO ${POSTGRES_NON_ROOT_USER};
EOSQL
```

```bash
chmod +x init-data.sh
```

### `Caddyfile`

```plaintext
{
	email {$ACME_EMAIL}
}

{$N8N_DOMAIN} {
	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
		-Server
	}

	reverse_proxy n8n:5678 {
		# Don't buffer: keeps streaming responses (AI agent chat, SSE) flowing
		flush_interval -1
	}
}

# Optional, with --profile monitoring
# status.example.com {
# 	reverse_proxy uptime-kuma:3001
# }
```

Caddy reads `N8N_DOMAIN` and `ACME_EMAIL` from its environment, gets a certificate on the first request, and renews it on its own. It sets `X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Forwarded-Host` by default, which is what n8n expects behind a proxy. `flush_interval -1` matters for AI workflows. Without it, Caddy can buffer streamed responses from chat triggers and agents, and users see nothing until the whole answer is done.

### First start

```bash
docker compose pull
docker compose up -d
docker compose ps
```

Then check each layer, from the outside in:

```bash
# Edge, TLS, and main process: 200 once the DB is connected and migrated
curl -fsS https://n8n.example.com/healthz/readiness

# Worker: health endpoint on the internal network
docker run --rm --network n8n_backend curlimages/curl -fsS http://n8n-worker:5678/healthz/readiness

# Runners connected to their brokers
docker compose logs --tail=20 n8n-runner n8n-worker-runner

# Redis is reachable with the password
docker compose exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping'
```

Open `https://n8n.example.com`, create the owner account, and run a two-node test workflow: a **Manual Trigger** and a **Code** node that returns `[{ json: { ok: true } }]`. If that works, the editor, the queue, the worker, and the worker's runner are all connected, because with offloading on, even manual runs go through the worker.

## Backups you've actually restored

There are two layers, and they protect against different failures:

| Layer | Protects against | Restore time | Granularity |
| :--- | :--- | :--- | :--- |
| EBS snapshot (DLM, daily) | Lost instance, broken disk, bad OS upgrade | Minutes: new volume from a snapshot | Whole machine, up to 24 hours old |
| `pg_dump` to S3 (nightly) | Bad n8n migration, deleted workflows, corrupted DB | Minutes: `pg_restore` | Database only |
| Workflow JSON export | "What did this workflow look like last week?" | Manual import | One workflow |

n8n's own guidance is that a complete backup is the database plus the encryption key. The CLI export alone doesn't include users, execution history, variables, or settings. It's a convenience, not a recovery plan.

### `backup.sh`

```bash
#!/usr/bin/env bash
# /srv/n8n/backup.sh: nightly Postgres dump + workflow export, shipped to S3
set -euo pipefail

cd /srv/n8n
set -a; source .env; set +a

BUCKET="s3://${BACKUP_BUCKET:?set BACKUP_BUCKET in .env}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="/srv/n8n/backups/${STAMP}"
mkdir -p "${OUT}"

# 1. Full database: users, workflows, encrypted credentials, executions, settings
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -Fc > "${OUT}/n8n.dump"

# 2. Readable workflow JSON, one file per workflow (handy for diffs, not a full restore)
docker compose exec -T n8n rm -rf /home/node/.n8n/export
docker compose exec -T n8n mkdir -p /home/node/.n8n/export/workflows
docker compose exec -T n8n n8n export:workflow --backup --output=/home/node/.n8n/export/workflows/
docker compose cp n8n:/home/node/.n8n/export/workflows "${OUT}/workflows"

# 3. Ship it. The instance role only allows s3:PutObject on this prefix.
aws s3 cp --recursive --only-show-errors "${OUT}" "${BUCKET}/n8n/${STAMP}/"

# 4. Keep a week locally
find /srv/n8n/backups -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} +
echo "backup ${STAMP} ok"
```

Run it nightly with a systemd timer:

```bash
chmod +x /srv/n8n/backup.sh

sudo tee /etc/systemd/system/n8n-backup.service >/dev/null <<'UNIT'
[Unit]
Description=n8n nightly backup
After=docker.service

[Service]
Type=oneshot
User=ubuntu
ExecStart=/srv/n8n/backup.sh
UNIT

sudo tee /etc/systemd/system/n8n-backup.timer >/dev/null <<'UNIT'
[Unit]
Description=Run n8n backup nightly

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now n8n-backup.timer
sudo systemctl start n8n-backup.service && journalctl -u n8n-backup.service -n 20
```

The box clock is UTC by default, so `02:30:00` is 02:30 UTC. Use `OnCalendar=*-*-* 02:30:00 Asia/Ho_Chi_Minh` if you want local time.

### The restore drill

Do this once before you need it, ideally on a second throwaway instance launched from a snapshot. The instance role can't read the bucket, so download the dump from your laptop and copy it over, or use a separate restore role.

```bash
cd /srv/n8n
docker compose stop n8n n8n-worker n8n-runner n8n-worker-runner

docker compose exec -T postgres \
  pg_restore -U "$(grep ^POSTGRES_USER= .env | cut -d= -f2)" -d n8n --clean --if-exists \
  < /srv/n8n/backups/20261121T193000Z/n8n.dump

docker compose start n8n n8n-worker n8n-runner n8n-worker-runner
curl -fsS https://n8n.example.com/healthz/readiness
```

Then open a workflow that uses a credential and run it. If the credential fails to decrypt, the `.env` on that machine has a different `N8N_ENCRYPTION_KEY`. Better to find that out during a drill.

## Monitoring that tells you something

Start small:

- **External uptime check** on `https://n8n.example.com/healthz/readiness`. It has to run somewhere other than this box, or it goes down with it. Any hosted uptime service works.
- **CloudWatch** for the instance: `StatusCheckFailed`, `CPUUtilization`, `CPUCreditBalance`, and `CPUSurplusCreditsCharged`. Disk and memory need the CloudWatch agent. Otherwise, check `df -h` and `free -m` during your monthly upgrade.
- **n8n's own error workflow.** Create a workflow with an **Error Trigger** that posts to Slack or email, and set it as the error workflow on anything important. It catches failures that health checks never see.

Uptime Kuma is in the compose file under the `monitoring` profile if you want a dashboard for the APIs your workflows depend on:

```bash
docker compose --profile monitoring up -d
```

Uncomment the `status.example.com` block in the Caddyfile, add its DNS record, and run `docker compose restart caddy`. Remember it lives on the same box, so it can't tell you the box is down.

For metrics, `N8N_METRICS=true` turns on a Prometheus `/metrics` endpoint on main and worker. Keep it off the public proxy if you turn it on.

## Upgrades

n8n ships a minor version most weeks. Upgrade at least once a month so you never have to jump far. Main, worker, and both runner images must always run the same version, which the single `N8N_VERSION` variable takes care of.

```bash
cd /srv/n8n

# 1. Read the release notes for every version between yours and the target.
# 2. Back up, and note the newest migration so you know where to roll back to.
./backup.sh
docker compose exec postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT name FROM migrations ORDER BY id DESC LIMIT 1;"'

# 3. Bump the version and recreate everything n8n-related together.
sed -i 's/^N8N_VERSION=.*/N8N_VERSION=<target-version>/' .env
docker compose pull n8n n8n-worker n8n-runner n8n-worker-runner
docker compose up -d

# 4. Verify.
curl -fsS https://n8n.example.com/healthz/readiness
docker compose logs --tail=50 n8n
```

Expect a minute or two of downtime while migrations run. Webhooks that arrive during that window fail, so upgrade when traffic is low.

Changing the tag back doesn't undo database migrations. To roll back, stop every n8n container, restore the dump you just took, set the old `N8N_VERSION`, and start again. n8n also has `n8n db:revert`, which reverts one migration at a time, but restoring the dump is simpler and more predictable on one box.

Treat Postgres major upgrades (18 to 19) as a separate project: wait until n8n lists the new major as supported, then dump, start a fresh volume on the new image, and restore.

When you do move to n8n 3.x, read its migration notes first. External task runners, which this setup already uses, are the direction n8n is going.

## AI agent workflows on this box

Most of what people build with n8n now is some form of agent: a chat trigger or webhook, an LLM call, a few tools, maybe retrieval. A few things change when that's your workload.

**Agents are slow, not heavy.** An agent run can take 30 seconds while it waits on model calls, but the CPU is mostly idle. That's a good fit for Node.js and for queue mode. Each run holds a worker concurrency slot while it waits, so watch the queue. If executions sit in "queued" while CPU is low, raise `WORKER_CONCURRENCY`. Don't add workers.

**Use credentials, not environment variables, for model API keys.** Credentials are encrypted with the encryption key and scoped by n8n's permissions. With `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`, environment variables aren't reachable from workflows anyway.

**Start retrieval in Postgres.** Before adding a vector database, swap the Postgres image for `pgvector/pgvector:pg18`. It's built on the official Postgres 18 image with the extension added, and it uses the same data directory. Then create a separate database so embeddings stay out of n8n's schema:

```bash
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE vectors OWNER $POSTGRES_NON_ROOT_USER;"'
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d vectors -c "CREATE EXTENSION IF NOT EXISTS vector;"'
```

n8n's **Postgres PGVector Store** node can then point at the `postgres` host and the `vectors` database. One less service to back up.

**Qdrant if you outgrow that.** It's in the compose file under the `ai` profile, on the internal network, with an API key:

```bash
docker compose --profile ai up -d
```

In n8n, the Qdrant credential URL is `http://qdrant:6333` with the `QDRANT_API_KEY` from `.env`. Qdrant's storage is a Docker volume, so the EBS snapshots cover it, but `backup.sh` doesn't. Add Qdrant's snapshot API to the script if the collection is expensive to rebuild.

**Don't run local models here.** Ollama on a 2-vCPU Graviton box with 4 GiB is too slow to be useful, and it would starve n8n of memory. If you need local models, run them on a separate GPU instance and call it from n8n over a private network. This box orchestrates. It doesn't do inference.

**Large responses go through Redis.** In queue mode, a **Respond to Webhook** payload or an MCP tool result travels from the worker back to the main process inside a queue message. The default limit is 64 MiB (`N8N_WEBHOOK_RESPONSE_RELAY_SIZE_MAX`), and n8n suggests budgeting about 1.5 times that limit in Redis memory for each large response in flight. With `maxmemory 256mb`, a few large responses at once can hit the Redis limit. Keep agent responses small, or raise `maxmemory`.

## Scaling inside the box

The first steps don't need a new architecture:

1. Raise `WORKER_CONCURRENCY` (n8n recommends 5 or more per worker).
2. Resize the instance: `t4g.medium` to `t4g.large` or `m7g.large`. Stop, change the type, start. The Elastic IP and volume stay.
3. Add a second worker, if one worker's Node.js process is CPU-bound.

You can't use `docker compose up --scale n8n-worker=2` here. Each runner sidecar points at its worker by service name, and with two workers behind one name, a runner could connect to the wrong worker. Add a second pair explicitly:

```yaml
  n8n-worker-2:
    <<: *n8n
    command: worker --concurrency=${WORKER_CONCURRENCY}
    mem_limit: 1536m
    environment:
      <<: *n8n-env
      # Both workers share the n8n_data volume, so give each its own event log file
      N8N_EVENTBUS_LOGWRITER_LOGFULLPATH: /home/node/.n8n/n8nEventLog-worker-2.log
    depends_on: [n8n]

  n8n-worker-2-runner:
    <<: *runner
    environment:
      N8N_RUNNERS_AUTH_TOKEN: ${N8N_RUNNERS_AUTH_TOKEN}
      N8N_RUNNERS_TASK_BROKER_URI: http://n8n-worker-2:5679
    depends_on: [n8n-worker-2]
```

The event log line matters. n8n writes an event log in its user folder, with a `-worker` suffix for workers. Two workers on one shared volume would otherwise write to the same file.

## When to move off the box

Signals that one box isn't enough anymore:

- Downtime during upgrades or reboots is no longer acceptable.
- CPU credits are always being spent, or `m7g.large` is already too small.
- Postgres is large enough that `pg_dump` takes a long time, or restores take longer than you can afford to be down.
- Several teams depend on the instance and need environments, SSO, or audit logs.

Move one piece at a time, in this order. Each step is reversible, and the compose file barely changes:

| Step | Change | What changes in n8n's config |
| :--- | :--- | :--- |
| 1 | Postgres to **RDS for PostgreSQL** (Multi-AZ), via `pg_dump`/`pg_restore` in a maintenance window | `DB_POSTGRESDB_HOST`, plus `DB_POSTGRESDB_SSL_CA` for TLS |
| 2 | Redis to **ElastiCache for Redis OSS** | `QUEUE_BULL_REDIS_HOST`, `QUEUE_BULL_REDIS_PASSWORD`, `QUEUE_BULL_REDIS_TLS=true` |
| 3 | Workers on separate instances or ECS tasks, each with its runner sidecar | Same image version, same `N8N_ENCRYPTION_KEY`, same DB and Redis |
| 4 | Webhook processors behind an ALB, with the editor on the main process | `/webhook/*` routes to processors, everything else to main |
| 5 | Multi-main for high availability | Requires an n8n Enterprise license |

Two licensing details to know before you plan:

- **Binary data in S3** (n8n's external storage) depends on your license. Without it, binary data stays in the database in queue mode, which RDS handles fine, but it costs storage.
- **Multi-main** (more than one main process) is Enterprise-only. Without it, the main process stays a single point of failure, even with everything else spread out.

n8n publishes a [reference Terraform setup for AWS](https://docs.n8n.io/deploy/host-n8n/install-options/use-a-cloud-provider/deploy-to-aws-with-terraform/scale-and-run-at-high-availability.md) for the far end of this path. Use RDS for PostgreSQL rather than Aurora unless you specifically need Aurora. n8n describes Aurora support as experimental.

## Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Webhook nodes show `http://localhost:5678/...` | `N8N_WEBHOOK_URL` not set, or set on main but not the worker | Set it in the shared env block. On versions before 2.30, use `WEBHOOK_URL`. |
| Logs warn about `X-Forwarded-For` or the wrong client IP | n8n doesn't trust the proxy | `N8N_PROXY_HOPS=1` |
| Executions stay "queued" forever | Worker not running, or it can't reach Redis | `docker compose logs n8n-worker`, and check `REDIS_PASSWORD` matches |
| Code node fails or times out, other nodes work | Runner can't reach its broker, the token doesn't match, or the runner version differs from n8n | Check runner logs, `N8N_RUNNERS_AUTH_TOKEN`, `N8N_RUNNERS_TASK_BROKER_URI`, and that both images use `N8N_VERSION` |
| Manual runs work, production runs fail (or the other way round) | Main and worker have different settings | Keep one shared env block and never override it per service |
| Credentials fail to decrypt after a restore or a move | Different `N8N_ENCRYPTION_KEY` | Restore the original key. Without it, credentials have to be re-entered. |
| Postgres won't start after a `pull` | The image tag moved to a new major version | Pin `postgres:18`. A new major needs a dump and restore. |
| Caddy can't get a certificate | DNS not pointing at the Elastic IP yet, port 80 closed, or a stray AAAA record | `dig n8n.example.com A` and `AAAA`, then check the Security Group |
| Redis logs `OOM command not allowed` | `maxmemory` reached with `noeviction` | Look for stuck jobs or large webhook responses, then raise `maxmemory` |
| The box freezes under load | Out of memory with no swap, or too much concurrency | Swap, `mem_limit`, lower concurrency, check execution pruning |
| A port you blocked with UFW is still open | Docker's published ports bypass UFW | Don't publish it. Use the Security Group. |

## Checklist

- [ ] Instance has IMDSv2 required with hop limit 1, an encrypted gp3 volume, and an Elastic IP.
- [ ] Security Group allows only 80 and 443. Port 22 is closed, and SSM works.
- [ ] Instance role can only register with SSM and `PutObject` to the backup prefix.
- [ ] DNS has an A record and no stray AAAA record.
- [ ] Swap is on, and Docker log rotation is set.
- [ ] `.env` is `chmod 600`, all secrets are random, and the encryption key is stored off the box.
- [ ] `N8N_VERSION` is pinned, and `n8nio/n8n` and `n8nio/runners` use the same tag.
- [ ] `postgres:18` is pinned, not `latest`.
- [ ] Only Caddy publishes ports. Postgres, Redis, and the runners are on the internal network.
- [ ] Task runners run in external mode, with one sidecar per n8n process.
- [ ] `OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS=true`.
- [ ] `/healthz/readiness` returns 200 through Caddy and on the worker.
- [ ] Backup timer is enabled, a dump shows up in S3, and DLM snapshots are being created.
- [ ] You've restored a dump at least once and run a workflow that uses a credential.
- [ ] An external uptime check and an n8n error workflow are in place.
- [ ] Monthly upgrade on the calendar.

## Summary

- One EC2 instance is a sound home for a small team's n8n, as long as you accept that it's a single point of failure and plan for recovery instead of pretending it's highly available.
- Queue mode is worth it even on one machine: a responsive editor, controlled concurrency, and a clear path to more workers.
- The boundaries that matter are the Security Group (only 80 and 443), SSM instead of SSH, IMDSv2 with hop limit 1, external task runners on a network with no egress, and an encryption key that exists in more than one place.
- Backups are real only after you've restored one.
- Move off the box one piece at a time: database, then Redis, then workers. Know which steps need an Enterprise license before you start.

For the cost side of running a single public EC2 server, and how to lock it down behind CloudFront, see [AWS cost floors: ALB, NAT, ECS Express Mode, and free-tier traps](/ops/aws-cost-floors-alb-nat-express-mode-free-tier).
