import {execa} from 'execa'
import {strict as assert} from 'node:assert'
import {PassThrough} from 'node:stream'
import {test} from 'node:test'
import {attachOutputTail, getOutputTail, OutputTail, teeStderr} from './outputTail'

test('keeps only the last maxLines lines', () => {
  const tail = new OutputTail(3, 1024)
  tail.push('one\ntwo\nthr')
  tail.push('ee\nfour\nfive\n')
  assert.equal(tail.toString(), 'three\nfour\nfive')
})

test('keeps the total size under maxBytes', () => {
  const tail = new OutputTail(200, 21)
  for (let i = 0; i < 10; i++) tail.push(`line-${i}\n`)
  assert.equal(tail.toString(), 'line-7\nline-8\nline-9')
})

test('truncates a line longer than 64 KiB and keeps recording after it', () => {
  const tail = new OutputTail(200, 16 * 1024)
  const long = 'x'.repeat(70 * 1024) + 'END'
  for (let i = 0; i < long.length; i += 4096) tail.push(long.slice(i, i + 4096))
  tail.push('\nfatal error: out of memory\n')
  const text = tail.toString()
  assert.ok(text.length <= 16 * 1024)
  assert.equal(text.split('\n')[0].length, 4 * 1024)
  assert.match(text, /^\.\.\.x+END\nfatal error: out of memory$/)
})

test('attaches the tail to an error', () => {
  const tail = new OutputTail()
  const error = new Error('Command failed with exit code 2: /usr/bin/buildkitd')
  assert.equal(getOutputTail(error), undefined)
  attachOutputTail(error, new OutputTail())
  assert.equal(getOutputTail(error), undefined)
  tail.push('panic: boom\n')
  attachOutputTail(error, tail)
  assert.equal(getOutputTail(error), 'panic: boom')
  assert.equal(getOutputTail('not an object'), undefined)
})

test('forwards all stderr of a process that writes a line longer than 64 KiB and exits 2', async () => {
  const script = [
    "process.stderr.write('x'.repeat(200 * 1024))",
    "process.stderr.write('\\nfatal error: out of memory\\n')",
    'process.exitCode = 2',
  ].join(';')
  const tail = new OutputTail()
  const sink = new PassThrough()
  let forwarded = 0
  sink.on('data', (chunk: Buffer) => (forwarded += chunk.length))

  const subprocess = execa(process.execPath, ['-e', script], {stdout: 'inherit', stderr: 'pipe', buffer: false})
  teeStderr(subprocess, tail, sink)
  const error = await subprocess.catch((error) => error)

  assert.ok(error instanceof Error)
  assert.match(error.message, /Command failed with exit code 2/)
  attachOutputTail(error, tail)
  assert.equal(forwarded, 200 * 1024 + '\nfatal error: out of memory\n'.length)
  assert.match(getOutputTail(error) ?? '', /\nfatal error: out of memory$/)
})
