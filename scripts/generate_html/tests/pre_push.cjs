// Check only JavaScript changed in the outgoing revision, never working-tree edits.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const cwd = path.resolve(__dirname, '../../..');
const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8', maxBuffer:32*1024*1024});

for (const line of fs.readFileSync(0,'utf8').trim().split(/\r?\n/)) {
  if (!line) continue;
  const [, sha, ref, previous] = line.split(' ');
  if (!ref.startsWith('refs/heads/') || /^0+$/.test(sha)) continue;
  const paths = /^0+$/.test(previous)
    ? git('ls-tree','-r','--name-only','-z',sha,'--','scripts')
    : git('diff','--name-only','--diff-filter=ACMRT','-z',previous,sha,'--','scripts');
  for (const file of paths.split('\0').filter(name=>/\.(js|cjs)$/.test(name))) {
    console.log('Checking syntax:',file);
    execFileSync(process.execPath,['--check','-'],{
      input:git('show',sha+':'+file), stdio:['pipe','inherit','inherit']
    });
  }
}
