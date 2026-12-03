import {PlainMessage} from '@bufbuild/protobuf'
import {isAbortError} from 'abort-controller-x'
import {execa} from 'execa'
import {DiskSpace} from '../gen/ts/depot/cloud/v3/machine_pb'
import {sleep} from '../utils/common'
import {stats} from '../utils/disk'
import {client} from '../utils/grpc'

export interface ReportHealthParams {
  controller: AbortController
  headers: HeadersInit
  path: string
}

export async function reportHealth({controller, headers, path}: ReportHealthParams) {
  const signal = controller.signal

  while (!signal.aborted) {
    await waitForBuildKitWorkers(signal)
    if (signal.aborted) return

    try {
      async function* stream() {
        while (!signal.aborted) {
          // The API treats each message as readiness, not just agent liveness.
          // Missing reports expire after 30 seconds; keep probing so a transient
          // BuildKit stall can recover without restarting the builder.
          const workers = await listBuildKitWorkers(signal)
          if (signal.aborted) return
          if (workers.length === 0) {
            await sleep(1000)
            continue
          }

          const diskStats = await stats(path)
          if (signal.aborted) return
          if (diskStats) {
            const diskSpace: PlainMessage<DiskSpace> = {
              path,
              freeMb: diskStats.freeMb,
              totalMb: diskStats.totalMb,
              freeInodes: diskStats.freeInodes,
              totalInodes: diskStats.totalInodes,
            }
            yield {disks: [diskSpace]}
          }
          await sleep(1000)
        }
      }

      const res = await client.reportMachineHealth(stream(), {headers, signal})
      if (res.shouldTerminate) {
        console.log('shutdown requested')
        controller.abort()

        return
      }
    } catch (error) {
      if (!isAbortError(error)) {
        console.log('Error reporting health:', error)
      }
    }
    await sleep(1000)
  }
}

export async function waitForBuildKitWorkers(signal: AbortSignal) {
  while (!signal.aborted) {
    const workers = await listBuildKitWorkers(signal)
    if (signal.aborted || workers.length > 0) return
    console.log('Waiting for BuildKit workers to start')
    await sleep(250)
  }
}

interface BuildKitWorker {
  id: string
  labels: Record<string, string>
  platforms: {architecture: string; os: string; variant?: string}[]
  gcPolicy: {
    filter: string[] | null
    all: boolean
    keepDuration: number
    keepBytes: number
  }[]
  buildkitVersion: {
    package: string
    version: string
    revision: string
  }
}

async function listBuildKitWorkers(signal: AbortSignal): Promise<BuildKitWorker[]> {
  try {
    const res = await execa(
      'buildctl',
      [
        '--tlsservername',
        'localhost',
        '--tlscert',
        '/etc/buildkit/tls.crt',
        '--tlskey',
        '/etc/buildkit/tls.key',
        '--tlscacert',
        '/etc/buildkit/tlsca.crt',
        '--timeout',
        '1',
        '--addr',
        'tcp://localhost:443',
        'debug',
        'workers',
        '--format',
        '{{json .}}',
      ],
      // Also bound the subprocess itself: buildctl's RPC timeout alone does
      // not guarantee that a wedged process exits.
      {reject: false, signal, timeout: 2000, killSignal: 'SIGKILL'},
    )
    if (res.exitCode !== 0) return []
    const workers = JSON.parse(res.stdout)
    return Array.isArray(workers) && workers.every((worker) => typeof worker?.id === 'string' && worker.id.length > 0)
      ? workers
      : []
  } catch (err) {
    if (!signal.aborted) console.log('Error listing BuildKit workers', err)
    return []
  }
}
