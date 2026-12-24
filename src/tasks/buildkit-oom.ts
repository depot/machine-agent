import {writeFileSync} from 'node:fs'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const gib = 1024 ** 3
const buildStepCgroup = 'buildkit'

// Keep enough memory outside the build-step cgroup for buildkitd, the agent,
// containerd, and the kernel without stranding memory on large machines.
export function buildStepMemoryLimit(total: number): number {
  const reserve = Math.min(Math.max(Math.floor(total / 10), 2 * gib), 8 * gib, Math.floor(total / 4))
  return total - reserve
}

// BuildKit puts build steps under this cgroup. A hard limit makes the kernel
// kill a build step before build memory exhausts the whole machine.
export async function capBuildStepMemory(
  cgroupRoot = '/sys/fs/cgroup',
  meminfoPath = '/proc/meminfo',
): Promise<number> {
  let controllers: string
  try {
    controllers = await readFile(join(cgroupRoot, 'cgroup.controllers'), 'utf8')
  } catch (error) {
    throw new Error('cgroup v2 is not available', {cause: error})
  }
  if (!controllers.split(/\s+/).includes('memory')) throw new Error('The cgroup v2 memory controller is not available')

  const total = await readMemTotal(meminfoPath)
  const limit = buildStepMemoryLimit(total)

  // Child cgroups expose the memory interface files only after the parent
  // delegates the memory controller.
  await writeFile(join(cgroupRoot, 'cgroup.subtree_control'), '+memory')
  const directory = join(cgroupRoot, buildStepCgroup)
  await mkdir(directory, {recursive: true, mode: 0o755})

  // memory.high throttles every step instead of killing the process that
  // exhausts memory. memory.max alone forces a build-step OOM kill.
  await writeFile(join(directory, 'memory.high'), 'max')
  await writeFile(join(directory, 'memory.max'), String(limit))
  return limit
}

async function readMemTotal(path: string): Promise<number> {
  const contents = await readFile(path, 'utf8')
  const match = /^MemTotal:\s+(\d+)\s+kB$/m.exec(contents)
  if (!match) throw new Error(`MemTotal not found in ${path}`)

  const total = Number(match[1]) * 1024
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error(`Invalid MemTotal in ${path}`)
  return total
}

// With a working memory cap, -999 protects buildkitd while inherited build
// steps remain killable inside the capped cgroup. Without the cap, +500 makes
// buildkitd and inherited steps preferable victims to the machine init process.
// The agent stays at -1000 in both cases so it survives to report the failure.
export function setBuildkitdOOMScoreAdj(pid: number, buildStepsCapped: boolean, procRoot = '/proc'): number {
  const scoreAdj = buildStepsCapped ? -999 : 500
  writeFileSync(join(procRoot, String(pid), 'oom_score_adj'), String(scoreAdj))
  return scoreAdj
}
