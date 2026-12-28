import { describe, expect, test } from "bun:test"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { changeCloudAgentsProject, cloudAgentsProjects } from "../../../../../src/orchestration/modules/cloud-agents/config.js"
import { CHOICE, cloudComputers, PROJECT } from "./_cloud-computer.js"
import { ACCOUNT, REGION } from "./_fake-aws.js"

const { computer, running } = cloudComputers()
const DESTINATION = { ...CHOICE, confirmedAccount: ACCOUNT }
const CONFIRMED = { account: ACCOUNT, region: REGION }

describe("automatic setup across projects", () => {
  test("global setup enrolls only unconfigured projects without AWS calls and keeps each project's file consent across reload", async () => {
    const { aws, service, root, config: owner } = await computer()
    const sibling = "/work/other"
    await service.setUp({ ...DESTINATION, addressName: "/work/explicit" })
    await service.setUp({ ...DESTINATION, addressName: PROJECT, automatic: true, environmentFiles: [".env"] })
    expect(service.automatic()).toEqual({ ...CHOICE, account: ACCOUNT })
    expect(service.project(PROJECT)).toMatchObject({ inherited: true, agents: "cloud-machines", environment_files: [".env"] })
    aws.calls.length = 0
    const revision = owner.snapshot().revision
    expect(await service.enroll("/work/explicit", CONFIRMED)).toBe(false)
    expect(await service.enroll(sibling, { ...CONFIRMED, region: "eu-west-1" })).toBe(false)
    expect(service.project(sibling)).toBeUndefined()
    expect(owner.snapshot().revision).toBe(revision)
    expect(await service.enroll(sibling, CONFIRMED)).toBe(true)
    expect(service.project(sibling)?.environment_files).toEqual([])
    await service.allowEnvironmentFile(sibling, ".env.local", true)
    expect(await service.enroll(sibling, CONFIRMED)).toBe(true)
    expect(service.project(sibling)).toMatchObject({ inherited: true, agents: "cloud-machines", environment_files: [".env.local"] })
    const seen: string[] = []
    service.subscribe(() => { seen.push(service.project(sibling)?.agents ?? "missing") })
    await service.setAutomatic("/work/unconfigured", { ...DESTINATION, enabled: false })
    expect(seen).toEqual(["this-computer"])
    expect(await service.enroll(sibling, CONFIRMED)).toBe(false)
    expect(service.project("/work/explicit")?.agents).toBe("cloud-machines")
    await service.setAutomatic(PROJECT, { ...DESTINATION, enabled: true })
    expect(service.project(sibling)?.agents).toBe("cloud-machines")
    await service.placeAgents(PROJECT, "this-computer")
    expect(await service.enroll(PROJECT, CONFIRMED)).toBe(false)
    const config = await createRuntimeConfigOwner({ userDataRoot: root, watch: false })
    running.push(config)
    expect(cloudAgentsProjects(config)).toEqual(service.projects())
    expect(service.project(PROJECT)).toEqual({ ...CHOICE, account: ACCOUNT, agents: "this-computer", environment_files: [".env"] })
    await service.placeAgents(PROJECT, "default")
    expect(service.project(PROJECT)).toMatchObject({ inherited: true, agents: "cloud-machines", environment_files: [".env"] })
    expect(aws.calls).toEqual([])
  })

  test("a new default cannot move projects, consent or credentials to another destination", async () => {
    const { service, config, aws } = await computer()
    await service.setUp({ ...DESTINATION, addressName: PROJECT })
    const other = { ...CHOICE, account: ACCOUNT, region: "eu-west-1" }
    await changeCloudAgentsProject(config, "/other", () => ({ ...other, agents: "this-computer", environment_files: [".env"] }))
    await service.setAutomatic(PROJECT, { ...DESTINATION, enabled: true })
    await expect(service.setUp({ ...DESTINATION, addressName: "/other", automatic: true })).rejects.toThrow()
    await expect(service.setAutomatic("/other", { ...DESTINATION, region: other.region, enabled: true })).rejects.toThrow()
    await expect(service.setAutomatic(PROJECT, { ...DESTINATION, region: other.region, enabled: false })).rejects.toThrow()
    await expect(service.placeAgents("/other", "default")).rejects.toThrow()
    expect(service.automatic()).toEqual({ ...CHOICE, account: ACCOUNT })
    expect(await service.enroll("/other", CONFIRMED)).toBe(false)
    expect(service.project("/other")).toEqual({ ...other, agents: "this-computer", environment_files: [".env"] })
    await service.placeAgents(PROJECT, "default")
    await service.setAutomatic(PROJECT, { ...DESTINATION, enabled: false })
    aws.calls.length = 0
    await expect(service.setAutomatic("/other", { ...DESTINATION, region: other.region, enabled: true })).rejects.toThrow()
    expect(service.automatic()).toBeUndefined()
    expect(service.project(PROJECT)?.agents).toBe("this-computer")
    expect(aws.calls).toEqual([])
  })

  test("a replayed setup cannot restore withdrawn consent or replace later project choices", async () => {
    const { service } = await computer()
    const setup = { ...DESTINATION, addressName: PROJECT, automatic: true as const, environmentFiles: [] }
    await service.setUp(setup)
    await service.setAutomatic(PROJECT, { ...DESTINATION, enabled: false })
    await service.allowEnvironmentFile(PROJECT, ".env", true)
    await service.placeAgents(PROJECT, "this-computer")
    await service.setUp(setup)
    expect(service.automatic()).toBeUndefined()
    expect(service.project(PROJECT)).toMatchObject({ agents: "this-computer", environment_files: [".env"] })
  })

  test("a different sign-in for the same account and region keeps the destination and file consent", async () => {
    const { service } = await computer()
    await service.setUp({ ...DESTINATION, addressName: PROJECT, automatic: true, environmentFiles: [".env"] })
    await service.setUp({ ...DESTINATION, addressName: PROJECT, profile: "alias" })
    expect(service.project(PROJECT)).toMatchObject({ profile: "alias", inherited: true, agents: "cloud-machines", environment_files: [".env"] })
  })
})
