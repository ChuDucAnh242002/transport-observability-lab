import { readFile } from 'node:fs/promises';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';
import { applyCustomerPack } from '../test/customer-pack.mjs';

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

const fixtures = {
  blocked: '../test/fixtures/customer-interactive-failover-blocked.json',
  rollback: '../test/fixtures/customer-uplink-capacity-drops.json',
};
const fixture = fixtures[process.argv[2]];
if (!fixture) throw new Error('Expected scenario: blocked or rollback');
const pack = JSON.parse(await readFile(new URL(fixture, import.meta.url), 'utf8'));
const lab = new TransportLab();
const normalSample = lab.sample.bind(lab);
let timer;
lab.sample = (now) => {
  if (lab.faults[pack.trigger.id] !== pack.trigger.condition) return normalSample(now);
  lab.sample = normalSample;
  applyCustomerPack(lab, pack, now);
  clearInterval(timer);
  timer = setInterval(tick, pack.intervalMs + 100);
  lab.sample(now);
};

const server = createLabServer({ lab });
server.listen(port, '127.0.0.1');
function tick() {
  lab.tick();
  server.investigate();
}
timer = setInterval(tick, 2000);
server.on('close', () => clearInterval(timer));
