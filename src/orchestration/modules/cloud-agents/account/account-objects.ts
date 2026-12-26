import { createHash, randomBytes } from "node:crypto"
import { basename } from "node:path"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"

/** The names, marks, and policies of everything that Flywheel makes in a person's AWS account
 *  (ARCH-BOUNDARIES-019, ARCH-BOUNDARIES-020): for each account and region one private bucket, for each account one
 *  role that only image builds use, for each installation, account, and region one cloud identity, and for each
 *  project one image. */

export const BUILD_ROLE = "flywheel-machines-build"
/** The role that AWS itself makes at the first use of IAM Roles Anywhere in an account. */
export const SERVICE_LINKED_ROLE = "AWSServiceRoleForRolesAnywhere"
/** The one inline policy of each role. */
export const ROLE_POLICY = "flywheel"
/** Every image name starts with this, and so does the name of its log group. */
export const IMAGE_PREFIX = "flywheel-"

/** Marks an object as Flywheel's. An object without it is never changed or deleted, whatever its name is. Only the log group
 *  of an image has none, because AWS makes it (`isImageName`). */
export const OWN_TAG = { key: "Flywheel", value: "cloud-machines" } as const
/** Names the installation and lane that made an image or a cloud identity. */
export const INSTALLATION_TAG = "FlywheelInstallation"
/** Names the project of an image for a person who looks at the AWS account. */
const PROJECT_TAG = "FlywheelProject"

export const bucketPrefix = (account: string): string => `flywheel-machines-${account}-`
export const bucketName = (account: string, region: string): string => `${bucketPrefix(account)}${region}`
export const roleArn = (account: string, name: string): string => `arn:aws:iam::${account}:role/${name}`
export const imageArn = (account: string, region: string, name: string): string => `arn:aws:lambda:${region}:${account}:microvm-image:${name}`
/** Whether the image with this ARN is in the account and region. */
export const isImageIn = (arn: string, { account, region }: { readonly account: string; readonly region: string }): boolean => arn.startsWith(imageArn(account, region, ""))
export const imageNameOf = (arn: string): string => arn.slice(arn.lastIndexOf(":") + 1)
/** The trust anchor, the role, and the profile of a cloud identity all have this name, which is also the subject of its
 *  certificate. It holds the region, because the role names of an account are the same in all regions. */
export const identityName = (installation: string, region: string): string =>
  `${IDENTITY_PREFIX}${createHash("sha256").update(installation).digest("hex").slice(0, 16)}-${region}`
export const IDENTITY_PREFIX = "flywheel-cloud-"
/** Tag values by tag key. */
export interface Tags { readonly [key: string]: string }
export const identityTags = (installation: string): Tags => ({ [OWN_TAG.key]: OWN_TAG.value, [INSTALLATION_TAG]: installation })

/** The log group that AWS makes for an image. */
export const logGroupOf = (image: string): string => `/aws/lambda-microvms/${image}`

/** A name for a new image, which only the image store keeps and which no other image ever had. AWS ends some machines
 *  right after their start when their image has the name of a deleted one whose version of the same number ran machines. */
export const newImageName = (lane: ServeLane): string => `${IMAGE_PREFIX}${lane}-${randomBytes(16).toString("hex")}`

/** Whether a name has the exact form of `newImageName`, by which a log group is known as Flywheel's when its image is gone. */
export const isImageName = (name: string): boolean => new RegExp(`^${IMAGE_PREFIX}[a-z]+-[0-9a-f]{32}$`).test(name)

export function imageTags(installation: string, projectRoot: string): Tags {
  // AWS refuses other characters in a tag.
  const project = basename(projectRoot).replace(/[^\p{L}\p{N} _.:/=+@-]/gu, "_").slice(0, 128)
  return { [OWN_TAG.key]: OWN_TAG.value, [INSTALLATION_TAG]: installation, [PROJECT_TAG]: project }
}

/** An IAM policy. */
export interface PolicyDocument { readonly Version: string; readonly Statement: readonly object[] }

/** Who can take the build role: the image builder of this account only. */
export const buildRoleTrust = (account: string) => ({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole", Condition: { StringEquals: { "aws:SourceAccount": account } } }],
})

/** What a build can do. It can get an upload whose address it knows and cannot list the others, because a project's
 *  setup script runs with this role. It holds for each region, because the account has one role. */
export const buildRolePolicy = (account: string) => ({
  Version: "2012-10-17",
  Statement: [
    { Effect: "Allow", Action: "s3:GetObject", Resource: `arn:aws:s3:::${bucketPrefix(account)}*/*` },
    { Effect: "Allow", Action: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"], Resource: `arn:aws:logs:*:${account}:log-group:${logGroupOf(IMAGE_PREFIX)}*` },
  ],
})

/** Who can take the role of a cloud identity: the holder of the one certificate that its trust anchor signed. */
export const identityTrust = (name: string, trustAnchorArn: string) => ({
  Version: "2012-10-17",
  Statement: [{
    Effect: "Allow", Principal: { Service: "rolesanywhere.amazonaws.com" }, Action: ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
    Condition: { ArnEquals: { "aws:SourceArn": trustAnchorArn }, StringEquals: { "aws:PrincipalTag/x509Subject/CN": name } },
  }],
})

const NETWORK_CONNECTORS = (region: string): string => `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:*`

/** What a cloud identity can do in its region: build images and run machines, and nothing else (PI-CLOUD-017). */
export function identityPolicy(account: string, region: string) {
  const images = imageArn(account, region, `${IMAGE_PREFIX}*`)
  return {
    Version: "2012-10-17",
    Statement: [
      { Sid: "Lists", Effect: "Allow", Action: ["lambda:ListMicrovms", "lambda:ListMicrovmImages"], Resource: "*", Condition: { StringEquals: { "aws:RequestedRegion": region } } },
      // AWS checks the creation of an image against every image, so only its tag can limit it.
      { Sid: "NewImage", Effect: "Allow", Action: ["lambda:CreateMicrovmImage", "lambda:TagResource"], Resource: "*", Condition: { StringEquals: { [`aws:RequestTag/${OWN_TAG.key}`]: OWN_TAG.value, "aws:RequestedRegion": region } } },
      // AWS checks a call on a machine against the image that the machine runs.
      {
        Sid: "ImagesAndMachines", Effect: "Allow",
        Action: ["lambda:GetMicrovmImage", "lambda:UpdateMicrovmImage", "lambda:DeleteMicrovmImage", "lambda:GetMicrovmImageVersion", "lambda:ListMicrovmImageVersions", "lambda:DeleteMicrovmImageVersion", "lambda:ListMicrovmImageBuilds", "lambda:GetMicrovmImageBuild", "lambda:RunMicrovm", "lambda:GetMicrovm", "lambda:TerminateMicrovm", "lambda:CreateMicrovmAuthToken"],
        Resource: [images, `${images}:*`],
      },
      { Sid: "Network", Effect: "Allow", Action: "lambda:PassNetworkConnector", Resource: NETWORK_CONNECTORS(region) },
      { Sid: "UseBuildRole", Effect: "Allow", Action: "iam:PassRole", Resource: roleArn(account, BUILD_ROLE), Condition: { StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } } },
      // A bucket name is unique in all of AWS and ours can be guessed. After a removal another account can take it, and
      // the condition keeps the project's files from that account.
      { Sid: "Transfer", Effect: "Allow", Action: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], Resource: `arn:aws:s3:::${bucketName(account, region)}/*`, Condition: { StringEquals: { "aws:ResourceAccount": account } } },
      { Sid: "BuildLog", Effect: "Allow", Action: ["logs:DescribeLogStreams", "logs:GetLogEvents"], Resource: `arn:aws:logs:${region}:${account}:log-group:${logGroupOf(IMAGE_PREFIX)}*` },
    ],
  }
}

/** The policy that lets a person set up and remove cloud machines, for an administrator to grant. Nothing else uses
 *  the person's sign-in. */
export function personPolicy(account: string) {
  const buckets = `arn:aws:s3:::${bucketPrefix(account)}*`
  const images = imageArn(account, "*", `${IMAGE_PREFIX}*`)
  const own = { StringEquals: { [`aws:ResourceTag/${OWN_TAG.key}`]: OWN_TAG.value } }
  const asOwn = { StringEquals: { [`aws:RequestTag/${OWN_TAG.key}`]: OWN_TAG.value } }
  return {
    Version: "2012-10-17",
    Statement: [
      { Sid: "Lists", Effect: "Allow", Action: ["s3:ListAllMyBuckets", "lambda:ListMicrovmImages", "lambda:ListMicrovms", "rolesanywhere:ListTrustAnchors", "rolesanywhere:ListProfiles", "rolesanywhere:ListTagsForResource", "logs:DescribeLogGroups"], Resource: "*" },
      { Sid: "Bucket", Effect: "Allow", Action: ["s3:CreateBucket", "s3:DeleteBucket", "s3:ListBucket", "s3:TagResource", "s3:GetBucketTagging", "s3:PutBucketTagging", "s3:GetBucketPublicAccessBlock", "s3:PutBucketPublicAccessBlock", "s3:GetLifecycleConfiguration", "s3:PutLifecycleConfiguration", "s3:GetBucketVersioning"], Resource: buckets },
      { Sid: "BucketContent", Effect: "Allow", Action: "s3:DeleteObject", Resource: `${buckets}/*` },
      { Sid: "Roles", Effect: "Allow", Action: ["iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:TagRole", "iam:UpdateAssumeRolePolicy", "iam:GetRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"], Resource: [roleArn(account, BUILD_ROLE), roleArn(account, `${IDENTITY_PREFIX}*`)] },
      { Sid: "NewIdentity", Effect: "Allow", Action: ["rolesanywhere:CreateTrustAnchor", "rolesanywhere:CreateProfile", "rolesanywhere:TagResource"], Resource: "*", Condition: asOwn },
      { Sid: "Identity", Effect: "Allow", Action: ["rolesanywhere:UpdateTrustAnchor", "rolesanywhere:DeleteTrustAnchor", "rolesanywhere:DeleteProfile"], Resource: "*", Condition: own },
      { Sid: "ReadIdentityService", Effect: "Allow", Action: "iam:GetRole", Resource: roleArn(account, `aws-service-role/rolesanywhere.amazonaws.com/${SERVICE_LINKED_ROLE}`) },
      { Sid: "IdentityService", Effect: "Allow", Action: "iam:CreateServiceLinkedRole", Resource: "*", Condition: { StringEquals: { "iam:AWSServiceName": "rolesanywhere.amazonaws.com" } } },
      { Sid: "UseIdentityRole", Effect: "Allow", Action: "iam:PassRole", Resource: roleArn(account, `${IDENTITY_PREFIX}*`) },
      { Sid: "RemoveImagesAndMachines", Effect: "Allow", Action: ["lambda:GetMicrovmImage", "lambda:DeleteMicrovmImage", "lambda:TerminateMicrovm"], Resource: [images, `${images}:*`] },
      { Sid: "RemoveBuildLog", Effect: "Allow", Action: "logs:DeleteLogGroup", Resource: `arn:aws:logs:*:${account}:log-group:${logGroupOf(IMAGE_PREFIX)}*` },
    ],
  }
}
