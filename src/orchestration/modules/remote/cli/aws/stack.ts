import { Schema } from "effect"
import type { Aws } from "./aws-command.js"

const size = "m8g.large"
const diskGiB = 64
const image = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"

const product = Schema.fromJsonString(Schema.Struct({
  terms: Schema.Struct({ OnDemand: Schema.Record(Schema.String, Schema.Struct({
    priceDimensions: Schema.Record(Schema.String, Schema.Struct({ pricePerUnit: Schema.Struct({ USD: Schema.String }) })),
  })) }),
}))

/** AWS Pricing serves regional catalog entries from its own endpoint. */
export async function cost(aws: Aws, region: string): Promise<string> {
  const price = async (fields: { readonly [field: string]: string }) => {
    const filters = Object.entries({ regionCode: region, ...fields }).map(([Field, Value]) => ({ Field, Value, Type: "TERM_MATCH" }))
    const list = await aws("pricing", "get-products", ["--service-code", "AmazonEC2", "--filters", JSON.stringify(filters)], Schema.Struct({ PriceList: Schema.Array(product) }))
    const prices = list.PriceList.flatMap(({ terms }) => Object.values(terms.OnDemand).flatMap(({ priceDimensions }) =>
      Object.values(priceDimensions).map(({ pricePerUnit }) => Number(pricePerUnit.USD))))
    const rate = prices[0]
    if (!rate || !Number.isFinite(rate) || prices.some((value) => value !== rate)) throw new Error(`AWS has no unambiguous ${size} and gp3 price for ${region}. Choose another region.`)
    return rate
  }
  const hourly = await price({ instanceType: size, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used", licenseModel: "No License required" })
  const monthly = await price({ volumeApiName: "gp3", productFamily: "Storage", ebsAzConfiguration: "single-az" })
  return `${size} on demand: $${hourly.toFixed(4)}/hour while running, plus public IPv4 ($0.005/hour). Encrypted ${diskGiB} GiB gp3: $${(monthly * diskGiB).toFixed(2)}/month even when stopped or retained. Data transfer and cloud agents cost extra.`
}

/** One regional stack serializes concurrent launches and owns the profile,
 *  security group and host. Its root volume survives even a stack rollback. */
export async function launch(aws: Aws, name: string, tags: readonly { Key: string; Value: string }[]): Promise<void> {
  const { Subnets } = await aws("ec2", "describe-subnets", ["--filters", "Name=default-for-az,Values=true", "Name=state,Values=available", "Name=map-public-ip-on-launch,Values=true"], Schema.Struct({
    Subnets: Schema.Array(Schema.Struct({ SubnetId: Schema.String, VpcId: Schema.String })),
  }))
  const subnet = Subnets[0]
  if (!subnet) throw new Error("This region needs a default subnet with public IPv4 for outbound Systems Manager access.")
  const template = {
    Parameters: { Image: { Type: "AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>", Default: image } },
    Resources: {
      Access: { Type: "AWS::IAM::Role", Properties: {
        AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }] },
        Policies: [{ PolicyName: "SessionAndCommand", PolicyDocument: { Version: "2012-10-17", Statement: [{
          Effect: "Allow", Resource: "*", Action: [
            "ssm:UpdateInstanceInformation", "ssm:ListInstanceAssociations", "ssm:DescribeAssociation", "ssm:ListAssociations",
            "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
          ],
        }] } }],
      } },
      Profile: { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: [{ Ref: "Access" }] } },
      Network: { Type: "AWS::EC2::SecurityGroup", Properties: { VpcId: subnet.VpcId, GroupDescription: "Flywheel outbound only" } },
      Launch: { Type: "AWS::EC2::LaunchTemplate", Properties: { LaunchTemplateData: {
        MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1 },
        BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeType: "gp3", VolumeSize: diskGiB, Encrypted: true, DeleteOnTermination: false } }],
        TagSpecifications: [{ ResourceType: "volume", Tags: [...tags, { Key: "FlywheelStack", Value: { Ref: "AWS::StackId" } }] }],
      } } },
      Host: { Type: "AWS::EC2::Instance", Properties: {
        LaunchTemplate: { LaunchTemplateId: { Ref: "Launch" }, Version: { "Fn::GetAtt": ["Launch", "LatestVersionNumber"] } },
        ImageId: { Ref: "Image" }, InstanceType: size, IamInstanceProfile: { Ref: "Profile" },
        SubnetId: subnet.SubnetId, SecurityGroupIds: [{ Ref: "Network" }],
      } },
    },
    Outputs: { Instance: { Value: { Ref: "Host" } } },
  }
  await aws("cloudformation", "create-stack", ["--stack-name", name, "--capabilities", "CAPABILITY_IAM", "--tags", JSON.stringify(tags), "--template-body", JSON.stringify(template)])
}
