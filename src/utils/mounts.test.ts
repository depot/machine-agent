import {strict as assert} from 'node:assert'
import * as fsp from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {unmountDevice} from './mounts'

// umount only reports "not mounted" / "no mount point specified" (exit 32) when run as root;
// unprivileged users get a permission error instead.
const skip = process.getuid?.() !== 0 && 'requires root to call umount'

test('unmountDevice treats a path that does not exist as already unmounted', {skip}, async () => {
  const start = Date.now()
  await unmountDevice(join(tmpdir(), `machine-agent-missing-${process.pid}`))
  // Without the fix, this retries for ~5s and then throws.
  assert.ok(Date.now() - start < 2000)
})

test('unmountDevice treats an existing directory that is not a mount point as already unmounted', {skip}, async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'machine-agent-'))
  try {
    await unmountDevice(dir)
  } finally {
    await fsp.rmdir(dir)
  }
})
