import {strict as assert} from 'node:assert'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {ReportMachineHealthResponse} from '../gen/ts/depot/cloud/v3/machine_pb'
import {client} from '../utils/grpc'
import {reportHealth} from './health'

type TestContext = Parameters<NonNullable<Parameters<typeof test>[0]>>[0]
type HealthStream = Parameters<typeof client.reportMachineHealth>[0]
type HealthOptions = Parameters<typeof client.reportMachineHealth>[1]

interface Probe {
  mode: string
  pid: number
}

async function until(predicate: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 8000
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, 'timed out waiting for health reporting')
    await delay(10)
  }
}

function exited(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
    return true
  }
}

async function fixture(t: TestContext, mode = 'healthy') {
  const directory = await mkdtemp(join(tmpdir(), 'machine-health-'))
  const modePath = join(directory, 'mode')
  const probePath = join(directory, 'probes')
  await writeFile(modePath, mode)
  await writeFile(probePath, '')
  await writeFile(
    join(directory, 'buildctl'),
    `#!${process.execPath}
const fs = require('node:fs')
const mode = fs.readFileSync(${JSON.stringify(modePath)}, 'utf8')
fs.appendFileSync(${JSON.stringify(probePath)}, JSON.stringify({mode, pid: process.pid}) + '\\n')
if (mode === 'hang') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else if (mode === 'failed') {
  process.exit(1)
} else {
  console.log(mode === 'healthy' ? '[{"id":"worker"}]' : mode)
}
`,
    {mode: 0o755},
  )
  await writeFile(join(directory, 'stat'), `#!${process.execPath}\nconsole.log('4096 256 512 100 200')\n`, {
    mode: 0o755,
  })
  const previousPath = process.env.PATH
  process.env.PATH = `${directory}:${previousPath}`
  const controller = new AbortController()
  const reports: unknown[] = []
  const probes = async (): Promise<Probe[]> =>
    (await readFile(probePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))

  const reporter = t.mock.method(
    client,
    'reportMachineHealth',
    async (stream: HealthStream, options: HealthOptions) => {
      assert.equal(options?.signal, controller.signal)
      for await (const report of stream) reports.push(report)
      return new ReportMachineHealthResponse()
    },
  )

  let running: Promise<void> | undefined
  t.after(async () => {
    controller.abort()
    // Clean up the deliberately stuck subprocess even if an assertion fails.
    for (const probe of await probes()) {
      if (probe.mode === 'hang') {
        try {
          process.kill(probe.pid, 'SIGKILL')
        } catch {}
      }
    }
    await running
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(directory, {recursive: true, force: true})
  })

  return {
    controller,
    reports,
    reporter,
    probes,
    setMode: (value: string) => writeFile(modePath, value),
    start: () => (running = reportHealth({controller, headers: {}, path: directory})),
  }
}

test('every readiness heartbeat requires a new successful BuildKit probe', async (t) => {
  const health = await fixture(t)
  health.start()
  await until(() => health.reports.length >= 2)
  assert.ok((await health.probes()).length >= 3, 'startup health must not authorize later heartbeats')
})

test('stops readiness heartbeats on failed or invalid probes and resumes after recovery', async (t) => {
  const health = await fixture(t)
  health.start()
  await until(() => health.reports.length === 1)
  for (const mode of ['failed', '[]', '{}', 'null']) {
    await health.setMode(mode)
    await until(async () => (await health.probes()).filter((probe) => probe.mode === mode).length >= 2)
    assert.equal(health.reports.length, 1, `must not advertise readiness for ${mode}`)
  }
  await health.setMode('healthy')
  await until(() => health.reports.length >= 2)
})

test('bounds a hung probe and cancels its replacement without sending another heartbeat', async (t) => {
  const health = await fixture(t)
  const running = health.start()
  await until(() => health.reports.length === 1)
  await health.setMode('hang')
  await until(async () => (await health.probes()).filter((probe) => probe.mode === 'hang').length >= 2)
  assert.equal(health.reports.length, 1)
  health.controller.abort()
  await running
  for (const probe of (await health.probes()).filter((probe) => probe.mode === 'hang')) {
    await until(() => exited(probe.pid))
  }
})

test('cancellation during startup kills the probe and never opens a health stream', async (t) => {
  const health = await fixture(t, 'hang')
  const running = health.start()
  await until(async () => (await health.probes()).length === 1)
  health.controller.abort()
  await running
  assert.equal(health.reporter.mock.callCount(), 0)
  const [probe] = await health.probes()
  await until(() => exited(probe.pid))
})

test('server termination aborts the builder instead of restarting the health stream', async (t) => {
  const health = await fixture(t)
  const report = t.mock.method(client, 'reportMachineHealth', async (stream: HealthStream) => {
    for await (const _ of stream) return new ReportMachineHealthResponse({shouldTerminate: true})
    assert.fail('expected a health report')
  })
  const log = t.mock.method(console, 'log', () => {})
  await health.start()
  assert.equal(health.controller.signal.aborted, true)
  assert.equal(report.mock.callCount(), 1)
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [['shutdown requested']],
  )
})
