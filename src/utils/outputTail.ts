import {StringDecoder} from 'node:string_decoder'

const DEFAULT_MAX_LINES = 200
const DEFAULT_MAX_BYTES = 16 * 1024

const outputTails = new WeakMap<object, string>()

// OutputTail keeps the last lines of a process's output in memory so they can be
// attached to error reports. It consumes raw chunks and never rejects input: a
// line of any length is accepted and keeps only its last quarter of maxBytes (so
// one huge line can't evict the rest), and the caller can keep draining the pipe
// no matter what the process writes.
export class OutputTail {
  private lines: string[] = []
  private partial = ''
  private bytes = 0
  private decoder = new StringDecoder('utf8')
  private readonly maxLineLength: number

  constructor(
    private readonly maxLines = DEFAULT_MAX_LINES,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {
    this.maxLineLength = Math.max(Math.floor(maxBytes / 4), 16)
  }

  push(chunk: Buffer | string) {
    const parts = (this.partial + (typeof chunk === 'string' ? chunk : this.decoder.write(chunk))).split('\n')
    this.partial = truncateStart(parts.pop() ?? '', this.maxLineLength)
    for (const part of parts) {
      const line = truncateStart(part, this.maxLineLength)
      this.lines.push(line)
      this.bytes += line.length + 1
    }
    while (this.lines.length > this.maxLines || this.bytes + this.partial.length > this.maxBytes) {
      const dropped = this.lines.shift()
      if (dropped === undefined) break
      this.bytes -= dropped.length + 1
    }
  }

  toString() {
    return [...this.lines, this.partial].join('\n').trimEnd()
  }
}

function truncateStart(line: string, maxLength: number) {
  return line.length > maxLength ? `...${line.slice(line.length - maxLength + 3)}` : line
}

// Forwards every raw stderr chunk of a subprocess to sink and records it in tail.
// There is no line reader or length limit, so the pipe is always drained.
export function teeStderr(
  subprocess: {stderr: NodeJS.ReadableStream | null},
  tail: OutputTail,
  sink: NodeJS.WritableStream = process.stderr,
) {
  subprocess.stderr?.on('data', (chunk: Buffer) => {
    sink.write(chunk)
    tail.push(chunk)
  })
}

// Remembers a process's output tail on the error it caused so the reporter can attach it.
export function attachOutputTail(error: unknown, tail: OutputTail) {
  const text = tail.toString()
  if (typeof error === 'object' && error !== null && text) outputTails.set(error, text)
}

export function getOutputTail(error: unknown) {
  return typeof error === 'object' && error !== null ? outputTails.get(error) : undefined
}
