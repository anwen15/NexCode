import { parentPort, workerData } from 'node:worker_threads'
import { probeRepositories, type Repository } from './projects.js'
import { developmentPlan } from './worktrees.js'
import type { Store } from './store.js'

// No database object or account secrets are passed to this worker.
const input:Pick<Store,'dir'> & {repos:Repository[];development?:string;demo:boolean}=workerData
const baselines=probeRepositories(input.repos)
const changes=input.development==null ? undefined : developmentPlan(input,input.development,baselines,input.demo)
parentPort!.postMessage({baselines,changes})
