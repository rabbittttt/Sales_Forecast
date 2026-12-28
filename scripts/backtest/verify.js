'use strict';

// Run the exact report calculator once per as-of snapshot, off the user's page.
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main(){
  const {calculator, inputs, points, directory, chunkSize} = JSON.parse(fs.readFileSync(0,'utf8'));
  const channel = process.env.FORECAST_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : undefined);
  const browser = await chromium.launch({headless:true,channel});
  try {
    const page = await browser.newPage({locale:'zh-CN',timezoneId:'Asia/Shanghai'});
    await page.route('**/*', route=>route.abort());
    await page.addScriptTag({content:calculator});
    // Only the two masked input tables may cross into the calculator.
    // Keep filesystem paths, outcomes and report metadata outside the page.
    await page.exposeFunction('readInputChunk', async (name, index)=>{
      if(!['pool','points'].includes(name)||!Number.isSafeInteger(index)||index<0)
        throw Error('回测输入分块索引无效');
      return fs.promises.readFile(path.join(directory,name+'-'+index+'.json'),'utf8');
    });
    await page.evaluate(({inputs, chunkSize})=>{
      inputs.read=ComparisonReplay.chunkReader(chunkSize, async (name,index)=>
        JSON.parse(await window.readInputChunk(name,index)));
      window.replay=ComparisonReplay.create(inputs);
    },{inputs,chunkSize});
    const checked=[];
    for(let i=0;i<points.length;i+=80){
      const progress=await page.evaluate(async rows=>{
        const values=[];
        for(const row of rows){
          try {
            const result=await window.replay.calculate(row,{});
            const entries=Object.entries(result);
            values.push({...Object.fromEntries(entries.map(([key,value])=>[key,value.prediction])),
              references:Object.fromEntries(entries.filter(([,v])=>v.referenceKey).map(([k,v])=>[k,v.referenceKey]))});
          } catch(error) {
            if(error.inputChunk)throw error;
            values.push({failure:error.message});
          }
        }
        return values;
      },points.slice(i,i+80));
      checked.push(...progress);
      console.error('方案 A 核对 '+checked.length+'/'+points.length);
    }
    // Incremental checks may all be missing targets. Python also sees the reused results.
    process.stdout.write(JSON.stringify(checked));
  } finally {
    await browser.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1});
