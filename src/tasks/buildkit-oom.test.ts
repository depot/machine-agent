import {strict as assert} from 'node:assert'
import {mkdtempSync} from 'node:fs'
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {buildStepMemoryLimit, capBuildStepMemory, setBuildkitdOOMScoreAdj} from './buildkit-oom'

const gib = 1024 ** 3

test('buildStepMemoryLimit reserves memory for the machine without stranding large hosts', () => {
  assert.equal(4 * gib - buildStepMemoryLimit(4 * gib), 1 * gib)
  assert.equal(8 * gib - buildStepMemoryLimit(8 * gib), 2 * gib)
  assert.equal(31 * gib - buildStepMemoryLimit(31 * gib), Math.floor((31 * gib) / 10))
  assert.equal(256 * gib - buildStepMemoryLimit(256 * gib), 8 * gib)
})

test('capBuildStepMemory sets a hard limit and clears throttling', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'machine-agent-cgroup-'))
  const meminfo = join(root, 'meminfo')
  t.after(async () => rm(root, {recursive: true, force: true}))

  await writeFile(join(root, 'cgroup.controllers'), 'cpuset cpu io memory pids\n')
  await writeFile(meminfo, 'MemTotal:       32505856 kB\nMemFree:         1000000 kB\n')
  await mkdir(join(root, 'buildkit'))
  await writeFile(join(root, 'buildkit', 'memory.high'), '29000000000')

  const total = 32505856 * 1024
  const limit = await capBuildStepMemory(root, meminfo)
  assert.equal(limit, buildStepMemoryLimit(total))
  assert.equal(await readFile(join(root, 'cgroup.subtree_control'), 'utf8'), '+memory')
  assert.equal(await readFile(join(root, 'buildkit', 'memory.max'), 'utf8'), String(limit))
  assert.equal(await readFile(join(root, 'buildkit', 'memory.high'), 'utf8'), 'max')
})

test('capBuildStepMemory rejects hosts without cgroup v2 or its memory controller', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'machine-agent-cgroup-'))
  t.after(async () => rm(root, {recursive: true, force: true}))

  await assert.rejects(capBuildStepMemory(root, join(root, 'meminfo')), /cgroup v2 is not available/)
  await writeFile(join(root, 'cgroup.controllers'), 'cpu io pids\n')
  await assert.rejects(capBuildStepMemory(root, join(root, 'meminfo')), /memory controller is not available/)
})

test('capBuildStepMemory rejects missing or invalid MemTotal', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'machine-agent-cgroup-'))
  const meminfo = join(root, 'meminfo')
  t.after(async () => rm(root, {recursive: true, force: true}))

  await writeFile(join(root, 'cgroup.controllers'), 'memory\n')
  await writeFile(meminfo, 'MemFree: 1000 kB\n')
  await assert.rejects(capBuildStepMemory(root, meminfo), /MemTotal not found/)
  await writeFile(meminfo, 'MemTotal: nope kB\n')
  await assert.rejects(capBuildStepMemory(root, meminfo), /MemTotal not found/)
})

test('setBuildkitdOOMScoreAdj keeps inherited build steps killable', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'machine-agent-proc-'))
  t.after(async () => rm(root, {recursive: true, force: true}))
  await mkdir(join(root, '4242'))

  assert.equal(setBuildkitdOOMScoreAdj(4242, true, root), -999)
  assert.equal(await readFile(join(root, '4242', 'oom_score_adj'), 'utf8'), '-999')
})

test('setBuildkitdOOMScoreAdj prefers build processes over init when no cap is available', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'machine-agent-proc-'))
  t.after(async () => rm(root, {recursive: true, force: true}))
  await mkdir(join(root, '4242'))

  assert.equal(setBuildkitdOOMScoreAdj(4242, false, root), 500)
  assert.equal(await readFile(join(root, '4242', 'oom_score_adj'), 'utf8'), '500')
})
