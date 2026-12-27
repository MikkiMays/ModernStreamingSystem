import { startWorker, type WorkerScope } from './engine';

startWorker(self as unknown as WorkerScope);
