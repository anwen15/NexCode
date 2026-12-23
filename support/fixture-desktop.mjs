// Exercise bridge commands against the isolated backend used by the Node tests.
import { client } from '../dist/backend/src/ipc.js'
import { runDesktop } from '../dist/backend/src/desktop.js'

await runDesktop(client())
