'use strict';

// Run the exact report calculator once per as-of snapshot, off the user's page.
const fs = require('node:fs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main(){
  const {calculator, inputs, points} = JSON.parse(fs.readFileSync(0,'utf8'));
  const channel = process.env.FORECAST_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : undefined);
  const browser = await chromium.launch({headless:true,channel});
  try {
    const page = await browser.newPage({locale:'zh-CN',timezoneId:'Asia/Shanghai'});
    await page.route('**/*', route=>route.abort());
    await page.addScriptTag({content:calculator});
    await page.evaluate(data=>{window.replay=ComparisonReplay.create(data)},inputs);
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
            values.push({failure:error.message});
          }
        }
        return values;
      },points.slice(i,i+80));
      checked.push(...progress);
      console.error('方案 A 核对 '+checked.length+'/'+points.length);
    }
    if(checked.length && checked.every(v=>v.failure))throw Error(checked[0].failure);
    process.stdout.write(JSON.stringify(checked));
  } finally {
    await browser.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1});
