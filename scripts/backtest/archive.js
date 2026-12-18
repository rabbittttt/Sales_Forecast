'use strict';
// Archived HTML is executed offline, in a separate empty context per prediction.
const fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||require.resolve('playwright',{paths:[path.join(__dirname,'../../.test_runtime'),__dirname,...require('node:module').globalPaths]}));
const input=JSON.parse(fs.readFileSync(0,'utf8'));
async function replay(browser,c){
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
  try{
    const page=await context.newPage();
    await page.route('**/*',route=>new URL(route.request().url()).origin==='https://archive.invalid'&&route.request().resourceType()==='document'
      ?route.fulfill({contentType:'text/html;charset=utf-8',body:Buffer.from(input.html,'base64')}):route.abort());
    const q=new URLSearchParams({subject:c.model,forecastCampaign:c.model,forecastStage:c.stage});
    await page.goto('https://archive.invalid/?'+q);
    await page.waitForFunction(()=>document.querySelector('.forecast-workspace')?._forecastComparison,null,{timeout:18000});
    return await page.evaluate(c=>{
      const root=document.querySelector('.forecast-workspace'),s=root._forecastComparison,results=[];
      if(s.name!==c.model)return [];
      if(c.stage==='small'){
        const small=root._smallForecastResult;
        if(small&&!small.error&&small.stage!=='ended')results.push({method:'小订预测',metric:'small_orders',prediction:small.total});
      }else if(c.stage==='launch'){
        for(const [k,method] of [['progress','进度法'],['parameter','参数法']]){
          const v=s.scenarios[k];if(!v?.available||v.bridgeError)continue;
          const predictedParts={gross:v.gross,small_to_big:v.small,direct:v.direct,lock:v.lock};
          for(const [metric,prediction] of Object.entries(predictedParts)){
            const row={method,metric,prediction,predictedParts,...s.replayFactors};
            if(k==='parameter')Object.assign(row,{conversion:v.requestedConversion,direct_share:v.requestedShare});
            results.push(row);
          }
        }
      }else{
        const daily=new Map((root.querySelector('[data-steady-workspace]')?._steadyDaily||[]).map(r=>[r.date,r.lock]));
        for(const [metric,[a,b]] of Object.entries(c.windows)){
          let n=0;
          for(let d=Date.parse(a);d<=Date.parse(b);d+=86400000){
            const x=daily.get(new Date(d).toISOString().slice(0,10));
            if(!Number.isFinite(x)||x<0){n=null;break}
            n+=x;
          }
          results.push({method:'滚动平销',metric,prediction:n});
        }
      }
      return results;
    },c);
  }catch{return []}finally{await context.close()}
}
(async()=>{
  const browser=await chromium.launch({headless:true,channel:process.env.FORECAST_TEST_BROWSER||(process.platform==='win32'?'msedge':undefined)});
  try{const results=[];for(const c of input.cases)results.push(await replay(browser,c));process.stdout.write(JSON.stringify(results))}
  finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
