const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHmac } = require('node:crypto');
const vm = require('node:vm');

function load(secret, fetchImpl = () => { throw Error("network forbidden"); }) {
  const handlers = {}; const calls = {ai:0, comments:0, schedules:0};
  let sdkOptions;
  const app = {use(){}, get(){}, post(path,fn){handlers[path]=fn;}, listen(){throw Error('test opened listener');}};
  const express = Object.assign(() => app, {raw(){},json(){}});
  const logger = {info(){},warn(){},error(){}};
  const modules = {
    express,
    crypto: require('node:crypto'),
    winston: {createLogger:()=>logger, format:{combine(){},timestamp(){},json(){}},transports:{Console:class{}}},
    '@octokit/rest': {Octokit:class {constructor(){this.rest={issues:{async addLabels(){},async createComment(){calls.comments++;}}};}}},
    'node-cron': {schedule(){calls.schedules++;}},
    openai: class {constructor(options){sdkOptions=options;this.chat={completions:{async create(){calls.ai++; return {choices:[{message:{content:JSON.stringify({label:'bug',dupe:'None',draft:'Fixture response'})}}]};}}};}},
    stripe: class {}, redis:{createClient(){throw Error('Redis unexpectedly initialized');}},
  };
  const module = {exports:{}};
  const requireFake = name => {if (!(name in modules)) throw Error('Unexpected dependency'); return modules[name];};
  const sandbox = {require:requireFake,module,Buffer,console,process:{env:{GITHUB_WEBHOOK_SECRET:secret}},fetch:fetchImpl};
  vm.runInNewContext(readFileSync(__dirname+'/app.js','utf8'),sandbox,{filename:'app.js'});
  return {handlers,calls,sdkOptions};
}
function request(secret, mutate = false, repo = 'issue-whisperer') {
  const body = {action:'opened',repository:{owner:{login:'ivan09069'},name:repo},issue:{number:1,title:'Fixture issue',body:'Fixture body'}};
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = 'sha256='+createHmac('sha256',secret).update(rawBody).digest('hex');
  return {body,rawBody:mutate ? Buffer.from('{}') : rawBody,get(name){return {'X-Hub-Signature-256':signature,'X-GitHub-Event':'issues'}[name];}};
}
function response() {return {code:200,body:null,status(n){this.code=n;return this;},json(value){this.body=value;return this;}};}
test('missing webhook secret fails closed without AI or GitHub side effects', async () => {
  const {handlers,calls}=load(undefined),res=response();
  await handlers['/webhook'](request('fixture-secret'),res);
  assert.equal(res.code,503);assert.equal(calls.ai,0);assert.equal(calls.comments,0);assert.equal(calls.schedules,0);
});
test('tampered signature and disallowed repository are rejected before side effects', async () => {
  const {handlers,calls}=load('fixture-secret');
  for (const [req,code] of [[request('fixture-secret',true),401],[request('fixture-secret',false,'other'),403]]) {
    const res=response();await handlers['/webhook'](req,res);assert.equal(res.code,code);
  }
  assert.equal(calls.ai,0);assert.equal(calls.comments,0);
});
test('valid delivery returns success after commenting; repeat does not comment again', async () => {
  const {handlers,calls}=load('fixture-secret');
  for(let i=0;i<2;i++){const res=response();await handlers['/webhook'](request('fixture-secret'),res);assert.equal(res.code,200);}
  assert.equal(calls.comments,1);assert.equal(calls.ai,1);
});
test('concurrent duplicate delivery cannot post two comments', async () => {
  const {handlers,calls}=load('fixture-secret');const a=response(),b=response();
  await Promise.all([handlers['/webhook'](request('fixture-secret'),a),handlers['/webhook'](request('fixture-secret'),b)]);
  assert.equal(calls.comments,1);assert.deepEqual([a.code,b.code].sort(),[200,409]);
});

test('real SDK preserves Groq request shape, error handling and blocks redirects', async () => {
  const http = require('node:http');
  const OpenAI = require('openai');
  const {sdkOptions} = load('fixture-secret', globalThis.fetch);
  assert.equal(sdkOptions.baseURL,'https://api.groq.com/openai/v1');
  let mode='success', redirected=0, observed;
  const server=http.createServer((req,res)=>{
    if(req.url==='/redirect-target'){redirected++;res.end('unexpected');return;}
    let body='';req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
      observed={url:req.url,auth:req.headers.authorization,body:JSON.parse(body)};
      res.setHeader('Content-Type','application/json');
      if(mode==='error'){res.statusCode=429;res.setHeader('Retry-After','1');res.end(JSON.stringify({error:{message:'synthetic rate limit',type:'rate_limit_error'}}));return;}
      if(mode==='redirect'){res.statusCode=307;res.setHeader('Location','/redirect-target');res.end('{}');return;}
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'fixture',choices:[{index:0,message:{role:'assistant',content:'{"label":"bug","dupe":"None","draft":"fixture"}'},finish_reason:'stop'}]}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const client=new OpenAI({...sdkOptions,apiKey:'synthetic-test-key',baseURL:'http://127.0.0.1:'+server.address().port+'/openai/v1',maxRetries:0,timeout:5000});
    const payload={model:'fixture',messages:[{role:'user',content:'fixture'}],response_format:{type:'json_object'},max_tokens:200,temperature:0.1};
    const result=await client.chat.completions.create(payload);
    assert.equal(JSON.parse(result.choices[0].message.content).label,'bug');
    assert.equal(observed.url,'/openai/v1/chat/completions');
    assert.equal(observed.auth,'Bearer synthetic-test-key');
    assert.deepEqual(observed.body,payload);
    mode='error';
    await assert.rejects(client.chat.completions.create(payload),err=>err.status===429&&typeof err.message==='string'&&err.message.includes('synthetic rate limit')&&err.headers.get('retry-after')==='1');
    mode='redirect';
    await assert.rejects(client.chat.completions.create(payload),err=>typeof err.message==='string');
    assert.equal(redirected,0);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('Express trust proxy and parsing regressions on the installed runtime', async () => {
  const express = require('express');
  const app = express();
  app.set('trust proxy', false);
  app.set('query parser', 'extended');
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.all('/check', (req, res) => res.json({
    ip: req.ip, ips: req.ips, body: req.body, query: req.query
  }));
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.type || 'unexpected' });
  });
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/check';
  try {
    let response = await fetch(url + '?a[b]=x&a[c]=y', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.7' },
      body: JSON.stringify({ n: 3 }),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    let result = await response.json();
    assert.equal(result.ip, '127.0.0.1');
    assert.deepEqual(result.ips, []);
    assert.deepEqual(result.body, { n: 3 });
    assert.deepEqual(result.query, { a: { b: 'x', c: 'y' } });

    app.set('trust proxy', 'loopback');
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '203.0.113.7' },
      body: 'a[b]=x&n=3',
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    result = await response.json();
    assert.equal(result.ip, '203.0.113.7');
    assert.deepEqual(result.body, { a: { b: 'x' }, n: '3' });

    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'entity.parse.failed');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
