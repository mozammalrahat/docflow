import { pino } from 'pino';
import { EXTRACTION_QUEUE } from '@app/queue';
import { Lifecycle } from './lifecycle.js';

const log = pino({ name: 'worker' });
const lifecycle = new Lifecycle(log);
lifecycle.installSignalHandlers();

// The extraction consumer and the reconciler are registered here in a later phase.
const keepAlive = setInterval(() => {}, 60_000);
lifecycle.onShutdown(async () => clearInterval(keepAlive));

log.info({ queue: EXTRACTION_QUEUE }, 'worker started');
