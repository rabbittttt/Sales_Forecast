'use strict';

// One process serves all cutoff batches, keeping the headless browser warm.
const readline = require('node:readline');
const stages = {small: require('./small.cjs'), launch: require('./launch.cjs'), steady: require('./steady.cjs')};

async function main() {
  const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
  try {
    for await (const line of input) {
      const {data, cases} = JSON.parse(line);
      const results = [];
      for (const checkpoint of cases) {
        const options = checkpoint.stage === 'steady' ? [...(data?.steady_targets || []), ...(data?.targets || [])] : data?.targets || [];
        const target = options.find(item => item.name === checkpoint.model);
        results.push(target ? await stages[checkpoint.stage].run({data, target, checkpoint}) : []);
      }
      process.stdout.write(JSON.stringify(results) + '\n');
    }
  } finally {
    await require('./workspace.cjs').close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
