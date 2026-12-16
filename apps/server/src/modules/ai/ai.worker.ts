import { parentPort, workerData } from 'node:worker_threads';
import { runWorkerSearch, type SearchRequest } from './worker-search';

if (!parentPort) throw new Error('AI worker requires a parent port');
parentPort.postMessage(runWorkerSearch(workerData as SearchRequest));
