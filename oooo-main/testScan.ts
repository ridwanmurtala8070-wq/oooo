import { runScanner } from './server/signals-worker';
import { storage } from './server/storage';

(async () => {
  // mark existing signals completed
  const all = await storage.getSignals();
  for (const s of all) {
    await storage.updateSignal(s.id, { status: 'completed' });
  }
  console.log('cleared previous signals');

  // run crypto scan in force mode to bypass filters
  await runScanner('crypto', true);
  console.log('crypto scan done');
  const sigs = await storage.getSignals();
  console.log('signals count', sigs.length);
  console.log(sigs);
})();
