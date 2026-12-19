'use strict';
const { ARKClient, GetApiKeyCommand } = require('@volcengine/ark');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs');
const folder = path.join(process.env.LOCALAPPDATA || process.cwd(), 'CourseHelper', 'IAM');
const file = path.join(folder, 'identity.xml');
let cached, pending;

async function readIdentity(source) {
  const cmd = `
    $ErrorActionPreference='Stop'
    $id=Import-Clixml -LiteralPath $env:CH_IDENTITY
    $creds=$id.Credential.GetNetworkCredential()
    @{endpoint=$id.Endpoint;accessKeyId=$creds.UserName;secretAccessKey=$creds.Password} | ConvertTo-Json -Compress
  `;
  const {stdout} = await promisify(execFile)(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(cmd,'utf16le').toString('base64')],
    {windowsHide:true,timeout:15000,env:{...process.env,CH_IDENTITY:source}});
  return JSON.parse(stdout);
}

async function issue(source) {
  const {endpoint, accessKeyId, secretAccessKey} = await readIdentity(source);
  if (!/^ep-[A-Za-z0-9_-]{3,128}$/.test(endpoint) || !accessKeyId || !secretAccessKey) throw Error('identity');
  const client = new ARKClient({region:'cn-beijing',protocol:'https',host:'ark.cn-beijing.volcengineapi.com',accessKeyId,secretAccessKey});
  const start = Date.now();
  const {Result} = await client.send(new GetApiKeyCommand({
    ResourceType:'endpoint', ResourceIds:[endpoint], DurationSeconds:900
  }));
  if (!Result?.ApiKey) throw Error('authorization');
  return {model:endpoint,key:Result.ApiKey,renewAt:start+720000};
}
async function iam() {
  const rev = fs.statSync(file).mtimeMs;
  if (cached?.rev===rev && cached.renewAt>Date.now()) return cached;
  if (!pending) pending = issue(file).then(c => cached={...c,rev}).finally(()=>{pending=null;});
  const current = await pending;
  if(current.rev!==fs.statSync(file).mtimeMs) throw Error('identity changed');
  return current;
}
module.exports={iam,folder,file};
if(require.main===module) {
  issue(path.join(folder,'pending.xml')).then(()=>console.log('IAM OK')).catch(e=>{
    const code=e?.ResponseMetadata?.Error?.Code || e?.code;
    console.error(typeof code==='string' && /^[a-zA-Z0-9._-]{2,60}$/.test(code)?code:'IAM authorization failed');
    process.exitCode=1;
  });
}
