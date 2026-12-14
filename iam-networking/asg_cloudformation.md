# ASG and Cloudformation

![image.png](ASG%20and%20Cloudformation/image.png)

# InfraX Backend API – Flask + PostgreSQL + AWSCloudFormation

We can implement this as a complete AWS deployment project based on your architecture diagram.

The application will expose one business API endpoint:

http

```
GET /random
```

It will retrieve a randomly selected, pre-seeded quote from PostgreSQL and return it as JSON.

The infrastructure will follow your diagram: custom VPC, two Availability Zones, public ALB, private EC2 Auto ScalingGroup, Multi-AZ RDS PostgreSQL, Secrets Manager, IAM roles, and NAT Gateway.

## 1. Proposed AWS architecture

[aws.amazon.com](https://aws.amazon.com/blogs/mt/automate-standard-operating-procedures-sops-execution-with-aws-resilience-hub/?utm_source=chatgpt.com)

The implementation maps to your diagram as follows:

| Your architecture | Implementation |
| --- | --- |
| Custom AWS VPC | VPC `10.0.0.0/16` |
| Two Availability Zones | AZ-A and AZ-B |
| Internet Gateway | Public internet connectivity |
| Public Subnets | ALB and NAT Gateway |
| Application Load Balancer | Public HTTP entry point |
| Auto Scaling Group | Private EC2 instances |
| Amazon EC2 | Flask application |
| Amazon RDS | PostgreSQL Multi-AZ |
| AWS Secrets Manager | Database credentials |
| IAM Instance Profile | EC2 permissions |
| NAT Gateway | Outbound package installation and AWS API access |

### Request flow

Users / API Clients

`GET /random`

Internet Gateway → Application Load Balancer

Private EC2 Auto Scaling Group

Flask API running on port 5000

AWS Secrets Manager

Retrieve PostgreSQL credentials

Amazon RDS PostgreSQL – Multi-AZ

Query random pre-seeded quote

JSON Response → User

## 2. Project structure

Create the following project:

text

```
infrax-backend/
│
├── app/
│   ├── app.py
│   └── requirements.txt
│
├── template.yaml
│
└── README.md
```

We will package the Flask application into a ZIP file and deploy it to S3. EC2 instances will download the applicationduring their bootstrap process.

This keeps application deployment separate from infrastructure deployment.

## 3. Flask application

### `app/app.py`

This application:

- Connects to PostgreSQL.
- Retrieves credentials from AWS Secrets Manager.
- Creates the quotes table if it doesn't exist.
- Inserts initial quotes only once.
- Returns one random quote for every `/random` request.
- Provides `/health` for ALB health checks.

python

```python

import os
import json
import time

import boto3
import psycopg2
from flask import Flask, jsonify
from psycopg2.extras import RealDictCursor

app = Flask(__name__)

AWS_REGION = os.environ["AWS_REGION"]
DB_HOST = os.environ["DB_HOST"]
DB_NAME = os.environ.get("DB_NAME", "infrax")
DB_SECRET_ARN = os.environ["DB_SECRET_ARN"]
DB_PORT = int(os.environ.get("DB_PORT", "5432"))

secrets_client = boto3.client(
    "secretsmanager",
    region_name=AWS_REGION
)

SEED_QUOTES = [
    ("The secret of getting ahead is getting started.", "Mark Twain"),
    ("It always seems impossible until it's done.", "Nelson Mandela"),
    ("Great things are done by a series of small things brought together.", "Vincent van Gogh"),
    ("Believe you can and you're halfway there.", "Theodore Roosevelt"),
    ("Simplicity is the ultimate sophistication.", "Leonardo da Vinci"),
    ("Success is not final, failure is not fatal.", "Winston Churchill"),
    ("Stay hungry, stay foolish.", "Steve Jobs"),
    ("The future depends on what you do today.", "Mahatma Gandhi"),
    ("Well done is better than well said.", "Benjamin Franklin"),
    ("Dream big and dare to fail.", "Norman Vaughan")
]

def get_db_credentials():
    response = secrets_client.get_secret_value(
        SecretId=DB_SECRET_ARN
    )
    return json.loads(response["SecretString"])

def get_connection():
    credentials = get_db_credentials()

    return psycopg2.connect(
        host=DB_HOST,
        database=DB_NAME,
        user=credentials["username"],
        password=credentials["password"],
        port=DB_PORT,
        sslmode="require",
        connect_timeout=5
    )

def initialize_database():
    """Create the table and seed initial quotes."""

    for attempt in range(30):
        try:
            with get_connection() as conn:
                with conn.cursor() as cursor:

                    cursor.execute("""
                        CREATE TABLE IF NOT EXISTS quotes (
                            id SERIAL PRIMARY KEY,
                            quote TEXT NOT NULL UNIQUE,
                            author VARCHAR(255) NOT NULL
                        );
                    """)

                    cursor.executemany("""
                        INSERT INTO quotes (quote, author)
                        VALUES (%s, %s)
                        ON CONFLICT (quote) DO NOTHING;
                    """, SEED_QUOTES)

            print("Database initialized successfully")
            return

        except Exception as error:
            print(f"Database initialization attempt {attempt + 1}: {error}")
            time.sleep(min(2 ** min(attempt, 4), 30))

    raise RuntimeError("Could not initialize PostgreSQL database")

@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "healthy"}), 200

@app.route("/random", methods=["GET"])
def random_quote():
    try:
        with get_connection() as conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:

                cursor.execute("""
                    SELECT id, quote, author
                    FROM quotes
                    ORDER BY RANDOM()
                    LIMIT 1;
                """)

                result = cursor.fetchone()

        if not result:
            return jsonify({
                "error": "No quotes available"
            }), 404

        return jsonify({
            "success": True,
            "data": dict(result)
        }), 200

    except Exception as error:
        app.logger.exception("Unable to retrieve random quote")

        return jsonify({
            "success": False,
            "error": "Unable to retrieve quote"
        }), 500

if __name__ == "__main__":
    initialize_database()

    app.run(
        host="0.0.0.0",
        port=5000
    )

```

### `app/requirements.txt`

text

```

Flask==3.1.1
gunicorn==23.0.0
psycopg2-binary==2.9.10
boto3==1.38.27
```

## 4. CloudFormation infrastructure

Create `template.yaml`.

This template provisions:

1. VPC and networking.
2. Two public and two private subnets.
3. Internet Gateway.
4. NAT Gateway and Elastic IP.
5. Application Load Balancer.
6. EC2 Launch Template.
7. Auto Scaling Group.
8. IAM role and instance profile.
9. Secrets Manager secret.
10. Multi-AZ PostgreSQL RDS.

yaml

```yaml

AWSTemplateFormatVersion: '2010-09-09'

Description: >
  InfraX Flask Backend API - ALB, EC2 ASG,
  PostgreSQL Multi-AZ, IAM and Secrets Manager.

Parameters:

  AppArtifactS3Bucket:
    Type: String
    Description: S3 bucket containing Flask application ZIP

  AppArtifactS3Key:
    Type: String
    Default: app.zip

  InstanceType:
    Type: String
    Default: t3.micro

  DBInstanceClass:
    Type: String
    Default: db.t3.micro

  DBName:
    Type: String
    Default: infrax

  DBUsername:
    Type: String
    Default: infraxadmin

Resources:

  # -----------------------------
  # VPC
  # -----------------------------

  InfraXVPC:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.0.0.0/16
      EnableDnsSupport: true
      EnableDnsHostnames: true
      Tags:
        - Key: Name
          Value: InfraX-VPC

  InternetGateway:
    Type: AWS::EC2::InternetGateway

  AttachInternetGateway:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties:
      VpcId: !Ref InfraXVPC
      InternetGatewayId: !Ref InternetGateway

  # -----------------------------
  # Subnets - AZ1 and AZ2
  # -----------------------------

  PublicSubnetA:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref InfraXVPC
      CidrBlock: 10.0.1.0/24
      AvailabilityZone: !Select
        - 0
        - !GetAZs ''
      MapPublicIpOnLaunch: true

  PublicSubnetB:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref InfraXVPC
      CidrBlock: 10.0.2.0/24
      AvailabilityZone: !Select
        - 1
        - !GetAZs ''
      MapPublicIpOnLaunch: true

  PrivateSubnetA:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref InfraXVPC
      CidrBlock: 10.0.11.0/24
      AvailabilityZone: !Select
        - 0
        - !GetAZs ''
      MapPublicIpOnLaunch: false

  PrivateSubnetB:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref InfraXVPC
      CidrBlock: 10.0.12.0/24
      AvailabilityZone: !Select
        - 1
        - !GetAZs ''
      MapPublicIpOnLaunch: false

  # -----------------------------
  # Public Routing
  # -----------------------------

  PublicRouteTable:
    Type: AWS::EC2::RouteTable
    Properties:
      VpcId: !Ref InfraXVPC

  PublicRoute:
    Type: AWS::EC2::Route
    DependsOn: AttachInternetGateway
    Properties:
      RouteTableId: !Ref PublicRouteTable
      DestinationCidrBlock: 0.0.0.0/0
      GatewayId: !Ref InternetGateway

  PublicAssociationA:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PublicSubnetA
      RouteTableId: !Ref PublicRouteTable

  PublicAssociationB:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PublicSubnetB
      RouteTableId: !Ref PublicRouteTable

  # -----------------------------
  # NAT Gateway
  # -----------------------------

  NatEIP:
    Type: AWS::EC2::EIP
    DependsOn: AttachInternetGateway
    Properties:
      Domain: vpc

  NatGateway:
    Type: AWS::EC2::NatGateway
    DependsOn: PublicAssociationA
    Properties:
      AllocationId: !GetAtt NatEIP.AllocationId
      SubnetId: !Ref PublicSubnetA

  # -----------------------------
  # Private Routing
  # -----------------------------

  PrivateRouteTable:
    Type: AWS::EC2::RouteTable
    Properties:
      VpcId: !Ref InfraXVPC

  PrivateRoute:
    Type: AWS::EC2::Route
    Properties:
      RouteTableId: !Ref PrivateRouteTable
      DestinationCidrBlock: 0.0.0.0/0
      NatGatewayId: !Ref NatGateway

  PrivateAssociationA:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PrivateSubnetA
      RouteTableId: !Ref PrivateRouteTable

  PrivateAssociationB:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PrivateSubnetB
      RouteTableId: !Ref PrivateRouteTable

  # -----------------------------
  # Security Groups
  # -----------------------------

  ALBSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: Public ALB HTTP access
      VpcId: !Ref InfraXVPC
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 80
          ToPort: 80
          CidrIp: 0.0.0.0/0

  AppSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: Flask application access from ALB
      VpcId: !Ref InfraXVPC
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 5000
          ToPort: 5000
          SourceSecurityGroupId: !Ref ALBSecurityGroup

  DatabaseSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: PostgreSQL access from Flask EC2
      VpcId: !Ref InfraXVPC
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 5432
          ToPort: 5432
          SourceSecurityGroupId: !Ref AppSecurityGroup

  # -----------------------------
  # Secrets Manager
  # -----------------------------

  DatabaseSecret:
    Type: AWS::SecretsManager::Secret
    Properties:
      Name: !Sub '${AWS::StackName}/database-credentials'
      Description: InfraX PostgreSQL credentials
      GenerateSecretString:
        SecretStringTemplate: !Sub '{"username":"${DBUsername}"}'
        GenerateStringKey: password
        PasswordLength: 24
        ExcludePunctuation: true

  # -----------------------------
  # RDS PostgreSQL
  # -----------------------------

  DatabaseSubnetGroup:
    Type: AWS::RDS::DBSubnetGroup
    Properties:
      DBSubnetGroupDescription: InfraX private database subnets
      SubnetIds:
        - !Ref PrivateSubnetA
        - !Ref PrivateSubnetB

  PostgreSQLDatabase:
    Type: AWS::RDS::DBInstance
    Properties:
      Engine: postgres
      DBInstanceClass: !Ref DBInstanceClass
      AllocatedStorage: 20
      StorageType: gp3
      StorageEncrypted: true
      DBName: !Ref DBName
      MasterUsername: !Sub
        - '{{resolve:secretsmanager:${Secret}:SecretString:username}}'
        - Secret: !Ref DatabaseSecret
      MasterUserPassword: !Sub
        - '{{resolve:secretsmanager:${Secret}:SecretString:password}}'
        - Secret: !Ref DatabaseSecret
      DBSubnetGroupName: !Ref DatabaseSubnetGroup
      VPCSecurityGroups:
        - !Ref DatabaseSecurityGroup
      MultiAZ: true
      PubliclyAccessible: false
      BackupRetentionPeriod: 7
      DeletionProtection: true
      CopyTagsToSnapshot: true

  # -----------------------------
  # IAM Role
  # -----------------------------

  EC2Role:
    Type: AWS::IAM::Role
    Properties:
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Service:
                - ec2.amazonaws.com
            Action:
              - sts:AssumeRole

      ManagedPolicyArns:
        - arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore

      Policies:
        - PolicyName: InfraXApplicationAccess
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
              - Effect: Allow
                Action:
                  - secretsmanager:GetSecretValue
                Resource: !Ref DatabaseSecret

              - Effect: Allow
                Action:
                  - s3:GetObject
                Resource: !Sub
                  - 'arn:aws:s3:::${Bucket}/${Key}'
                  - Bucket: !Ref AppArtifactS3Bucket
                    Key: !Ref AppArtifactS3Key

  EC2InstanceProfile:
    Type: AWS::IAM::InstanceProfile
    Properties:
      Roles:
        - !Ref EC2Role

  # -----------------------------
  # Application Load Balancer
  # -----------------------------

  ApplicationLoadBalancer:
    Type: AWS::ElasticLoadBalancingV2::LoadBalancer
    Properties:
      Scheme: internet-facing
      Type: application
      Subnets:
        - !Ref PublicSubnetA
        - !Ref PublicSubnetB
      SecurityGroups:
        - !Ref ALBSecurityGroup

  FlaskTargetGroup:
    Type: AWS::ElasticLoadBalancingV2::TargetGroup
    Properties:
      VpcId: !Ref InfraXVPC
      Protocol: HTTP
      Port: 5000
      TargetType: instance
      HealthCheckEnabled: true
      HealthCheckProtocol: HTTP
      HealthCheckPath: /health
      Matcher:
        HttpCode: '200'
      HealthyThresholdCount: 2
      UnhealthyThresholdCount: 3

  ALBListener:
    Type: AWS::ElasticLoadBalancingV2::Listener
    Properties:
      LoadBalancerArn: !Ref ApplicationLoadBalancer
      Port: 80
      Protocol: HTTP
      DefaultActions:
        - Type: forward
          TargetGroupArn: !Ref FlaskTargetGroup

  # -----------------------------
  # EC2 Launch Template
  # -----------------------------

  FlaskLaunchTemplate:
    Type: AWS::EC2::LaunchTemplate
    Properties:
      LaunchTemplateData:
        ImageId: !Sub
          - '{{resolve:ssm:${AMIParameter}}}'
          - AMIParameter: /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64

        InstanceType: !Ref InstanceType

        IamInstanceProfile:
          Arn: !GetAtt EC2InstanceProfile.Arn

        SecurityGroupIds:
          - !Ref AppSecurityGroup

        MetadataOptions:
          HttpTokens: required
          HttpEndpoint: enabled

        UserData:
          Fn::Base64: !Sub |
            #!/bin/bash
            set -euxo pipefail

            dnf update -y
            dnf install -y python3 python3-pip unzip

            mkdir -p /opt/infrax

            aws s3 cp \
              s3://${AppArtifactS3Bucket}/${AppArtifactS3Key} \
              /opt/infrax/app.zip \
              --region ${AWS::Region}

            cd /opt/infrax
            unzip -o app.zip -d /opt/infrax/app

            python3 -m venv /opt/infrax/venv

            /opt/infrax/venv/bin/pip install \
              -r /opt/infrax/app/requirements.txt

            cat > /etc/infrax.env <<'EOF'
            AWS_REGION=${AWS::Region}
            DB_HOST=${PostgreSQLDatabase.Endpoint.Address}
            DB_PORT=5432
            DB_NAME=${DBName}
            DB_SECRET_ARN=${DatabaseSecret}
            EOF

            chmod 600 /etc/infrax.env

            cat > /etc/systemd/system/infrax.service <<'EOF'
            [Unit]
            Description=InfraX Flask Backend API
            After=network-online.target
            Wants=network-online.target

            [Service]
            User=root
            WorkingDirectory=/opt/infrax/app
            EnvironmentFile=/etc/infrax.env
            ExecStartPre=/opt/infrax/venv/bin/python -c "from app import initialize_database; initialize_database()"
            ExecStart=/opt/infrax/venv/bin/gunicorn \
              --workers 2 \
              --bind 0.0.0.0:5000 \
              app:app
            Restart=always
            RestartSec=10

            [Install]
            WantedBy=multi-user.target
            EOF

            systemctl daemon-reload
            systemctl enable infrax
            systemctl start infrax

  # -----------------------------
  # Auto Scaling Group
  # -----------------------------

  FlaskAutoScalingGroup:
    Type: AWS::AutoScaling::AutoScalingGroup
    DependsOn:
      - PrivateRoute
      - ALBListener
      - PostgreSQLDatabase
    Properties:
      VPCZoneIdentifier:
        - !Ref PrivateSubnetA
        - !Ref PrivateSubnetB

      LaunchTemplate:
        LaunchTemplateId: !Ref FlaskLaunchTemplate
        Version: !GetAtt FlaskLaunchTemplate.LatestVersionNumber

      MinSize: '2'
      MaxSize: '4'
      DesiredCapacity: '2'

      HealthCheckType: ELB
      HealthCheckGracePeriod: 600

      TargetGroupARNs:
        - !Ref FlaskTargetGroup

      Tags:
        - Key: Name
          Value: InfraX-Flask-API
          PropagateAtLaunch: true

Outputs:

  APIEndpoint:
    Description: InfraX public API endpoint
    Value: !Sub
      'http://${ApplicationLoadBalancer.DNSName}/random'

  ALBDNSName:
    Description: Application Load Balancer DNS
    Value: !GetAtt ApplicationLoadBalancer.DNSName

  DatabaseEndpoint:
    Description: PostgreSQL endpoint
    Value: !GetAtt PostgreSQLDatabase.Endpoint.Address

  DatabaseSecretArn:
    Description: Secrets Manager secret ARN
    Value: !Ref DatabaseSecret

  VPCId:
    Value: !Ref InfraXVPC

```

## 5. Package the Flask application

From your project directory:

bash

```
cd infrax-backend/app

zip ../app.zip app.py requirements.txt
```

Create an S3 bucket in the same AWS Region as your deployment:

bash

```
aws s3 mb s3://infrax-flask-artifacts-12345 \
  --region ap-south-1
```

Upload the application:

bash

```
aws s3 cp ../app.zip \
  s3://infrax-flask-artifacts-12345/app.zip
```

The bucket should remain private. The EC2 instance role gets permission to download the application.

## 6. Deploy using CloudFormation

Run:

bash

```
cd infrax-backend
```

Deploy the infrastructure:

bash

```
aws cloudformation deploy \
  --template-file template.yaml \
  --stack-name infrax-backend-stack \
  --region ap-south-1 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    AppArtifactS3Bucket=infrax-flask-artifacts-12345 \
    AppArtifactS3Key=app.zip \
    InstanceType=t3.micro \
    DBInstanceClass=db.t3.micro \
    DBName=infrax \
    DBUsername=infraxadmin
```

The example uses Mumbai (ap-south-1). Change the Region if required. Check RDS instance-class availability andpricing before deployment.

### What happens during deployment?

1. CloudFormation creates the VPC
    
    Creates two public and two private subnets across two Availability Zones.
    
2. Networking is configured
    
    Creates the Internet Gateway, NAT Gateway and routing tables.
    
3. Database is provisioned
    
    Creates PostgreSQL with Multi-AZ enabled and generates database credentials in Secrets Manager.
    
4. IAM permissions are configured
    
    Attaches an EC2 instance profile with access to the application ZIP and database secret.
    
5. EC2 instances launch
    
    Downloads the Flask application from S3, installs Python dependencies and configures systemd.
    
6. Database is initialized
    
    Flask creates the quotes table and inserts the pre-seeded quotes.
    
7. ALB registers EC2 instances
    
    The ALB health-checks `/health` and starts routing requests to healthy instances.
    

Security improvement before production: In the Launch Template user-data script, install `awscli-2`, create a dedicatedLinux service user (for example, `infrax`), give it ownership of `/opt/infrax`, and run Gunicorn as that user instead of`root`. Set `/etc/infrax.env` to `root:infrax` with permissions `640`.

## 7. Test the API

After CloudFormation deployment completes, retrieve the endpoint:

bash

```
aws cloudformation describe-stacks \
  --stack-name infrax-backend-stack \
  --query "Stacks[0].Outputs[?OutputKey=='APIEndpoint'].OutputValue" \
  --output text
```

Example response:

http

```
GET http://<ALB-DNS-NAME>/random
```

Expected JSON:

json

```
{
  "success": true,
  "data": {
    "id": 5,
    "quote": "Believe you can and you're halfway there.",
    "author": "Theodore Roosevelt"
  }
}
```

Every request can return a different quote.

Test multiple requests:

bash

```
for i in {1..10}; do
  curl -s http://<ALB-DNS-NAME>/random
  echo
done
```

Check application health:

bash

```
curl http://<ALB-DNS-NAME>/health
```

Expected:

json

```
{
  "status": "healthy"
}
```

## 8. Important production considerations

There are a few improvements I recommend before using this architecture for a production workload.

| Component | Current implementation | Production improvement |
| --- | --- | --- |
| ALB | HTTP port 80 | HTTPS with ACM certificate |
| NAT Gateway | One NAT Gateway | One NAT Gateway per AZ for resilience |
| EC2 | t3.micro | Select based on load testing |
| RDS | Multi-AZ | Enable monitoring and tune backups |
| Secrets | Secrets Manager | Enable automatic rotation |
| Application | Gunicorn | Add structured application logging |
| Monitoring | Basic health check | CloudWatch alarms and dashboards |
| Deployment | Bootstrap from S3 | Versioned application artifacts and rolling deployments |

Also:

- The `/health` endpoint currently checks application liveness, not database connectivity.
- The initial quote seeding is idempotent, so multiple EC2 instances can initialize the same database.
- RDS deletion protection is enabled. Disable it before intentionally deleting the database stack.
- The single NAT Gateway follows your diagram but is a single point of failure for private-subnet outboundconnectivity.

## 9. Final architecture mapping

## InfraX AWS deployment

Target architecture

![image.png](ASG%20and%20Cloudformation/image%201.png)

## 10. Deployment validation checklist

- [ ]  CloudFormation stack reaches `CREATE_COMPLETE`.
- [ ]  VPC contains four subnets across two AZs.
- [ ]  NAT Gateway is available.
- [ ]  ALB is active.
- [ ]  RDS PostgreSQL is available and Multi-AZ enabled.
- [ ]  Secrets Manager contains generated credentials.
- [ ]  EC2 instances are registered and healthy in the target group.
- [ ]  Quotes table is created and seeded.
- [ ]  `/random` returns HTTP 200.
- [ ]  Repeated `/random` calls return randomly selected quotes.

One important note: The CloudFormation template is a deployment baseline, not a tested deployment artifact. Validate itwith `aws cloudformation validate-template` and test it in a non-production AWS account before production use.

This gives you the complete application and infrastructure design: Flask API + PostgreSQL + AWS CloudFormation,following the architecture you provided.