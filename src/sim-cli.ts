#!/usr/bin/env node
// npm run sim -- [--port 1025] [--host 127.0.0.1] [--no-stream]
// Starts a simulated ProPresenter 7 network API. Add it in the module's Setup at 127.0.0.1 and the port.

import { parseArgs } from 'node:util';
import { SimProPresenter } from './sim/propresenter.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '1025' },
    host: { type: 'string', default: '127.0.0.1' },
    'no-stream': { type: 'boolean', default: false }
  }
});

const sim = new SimProPresenter();
sim.noStream = !!values['no-stream'];
const port = await sim.listen(Number(values.port), values.host);
const base = `http://${values.host}:${port}`;
console.log(`Simulated ProPresenter on ${base}: ${sim.presentations.length} presentations, ${sim.timers.length} timers, ${sim.macros.length} macros.`);
console.log(`The operator moves on: curl '${base}/sim/next'   or '${base}/sim/slide?index=0'   '${base}/sim/present?name=Welcome'`);
console.log(`Stop answering: curl '${base}/sim/silent?on=1'   Drop the status stream: curl '${base}/sim/drop'`);
let last = 0;
setInterval(() => {
  const n = sim.commands.length;
  if (n !== last) console.log(`${n} command(s) received; last: ${JSON.stringify(sim.commands.at(-1))}`);
  last = n;
}, 500);
