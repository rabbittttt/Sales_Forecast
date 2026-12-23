'use strict';

// Reuse the same per-cutoff calculator and masked input chunks as the report.
// No actuals, official predictions or application cookies enter this browser.
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main(){
  const {calculator, directory, inputs, chunkSize, config, metric, points} = JSON.parse(fs.readFileSync(0,'utf8'));
  const channel = process.env.FORECAST_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : undefined);
  const browser = await chromium.launch({headless:true, channel});
  try {
    const page = await browser.newPage({locale:'zh-CN', timezoneId:'Asia/Shanghai'});
    await page.route('**/*', route=>route.abort());
    await page.addScriptTag({content:calculator});
    await page.exposeFunction('readInputChunk', async (name, index)=>{
      if(!['pool','points'].includes(name)||!Number.isSafeInteger(index)||index<0)
        throw Error('回测输入分块索引无效');
      const file = path.join(directory, name+'-'+index+'.json');
      if(!(await fs.promises.lstat(file)).isFile())throw Error('回测分块须为普通文件');
      return fs.promises.readFile(file, 'utf8');
    });
    await page.evaluate(({inputs,chunkSize,config,metric})=>{
      const read = ComparisonReplay.chunkReader(chunkSize, async (name,i)=>
        JSON.parse(await window.readInputChunk(name,i)));
      const replay = ComparisonReplay.create({points:inputs, read});
      window.forecast = async rows=>{
        const result=[];
        for(const row of rows){
          const output=await replay.calculate(row,config);
          const value=output[metric]?.prediction;
          if(value===undefined)throw Error('该回放缺少目标指标');
          result.push(value);
        }
        return result;
      };
    }, {inputs,chunkSize,config,metric});
    const values=[];
    for(let i=0;i<points.length;i+=32){
      values.push(...await page.evaluate(rows=>window.forecast(rows), points.slice(i,i+32)));
    }
    process.stdout.write(JSON.stringify(values));
  } finally {
    await browser.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1});
