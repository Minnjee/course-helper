'use strict';
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

// Keep the existing encrypted file so upgrades do not require re-entering the key.
const configFile = root => path.join(root,'ark-B.xml');
const editing = new Set();
async function credentials(root, edit, saveOnly=false) {
  fs.mkdirSync(root,{recursive:true});
  const code = `
    $ErrorActionPreference='Stop'
    $file=$env:CH_ARK_FILE
    if ($env:CH_ARK_EDIT -eq '1') {
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      $form=New-Object Windows.Forms.Form
      $form.Text='Course Helper A / B · 豆包设置'
      $form.ClientSize=New-Object Drawing.Size(480,240)
      $form.StartPosition='CenterScreen'
      $form.TopMost=$true
      $form.FormBorderStyle='FixedDialog'
      $form.MaximizeBox=$false
      $form.Font=New-Object Drawing.Font('Microsoft YaHei UI',10)
      function New-Field($type,$label,$x,$y,$width) {
        $field=New-Object ("Windows.Forms."+$type)
        $field.SetBounds($x,$y,$width,32)
        $field.Text=$label
        $form.Controls.Add($field)
        return $field
      }
      $null=New-Field Label '模型 ID（doubao-… 或 ep-…）' 20 14 440
      $model=New-Field TextBox '' 20 42 440
      $null=New-Field Label 'API Key（A、B 共用额度）' 20 82 440
      $key=New-Field TextBox '' 20 110 440
      $key.UseSystemPasswordChar=$true
      $null=New-Field Label '保存在本机，由当前 Windows 用户加密。' 20 150 440
      $save=New-Field Button '保存' 260 190 95
      $cancel=New-Field Button '取消' 365 190 95
      $cancel.DialogResult='Cancel'
      $form.AcceptButton=$save
      $form.CancelButton=$cancel
      if(Test-Path -LiteralPath $file) {
        try {
          $previous=Import-Clixml -LiteralPath $file
          $model.Text=$previous.UserName
          $keyLabel=$form.Controls[2]
          $keyLabel.Text='API Key（留空保留已保存的密钥）'
        } catch { $previous=$null }
      }
      $saveAction={
        if($model.Text.Trim() -cnotmatch '^(doubao-|ep-)[A-Za-z0-9._-]{1,128}$' -or (!$previous -and !$key.Text.Trim()) -or $key.Text.Trim() -match '[^!-~]'){
          [void][Windows.Forms.MessageBox]::Show($form,'请检查模型 ID 和 API Key。')
          return
        }
        $temp=$file+'.'+[guid]::NewGuid()+'.tmp'
        try {
          $secret=[Security.SecureString]::new()
          foreach($ch in $key.Text.Trim().ToCharArray()){ $secret.AppendChar($ch) }
          if(!$secret.Length){ $secret=$previous.Password }
          $stored=[PSCredential]::new($model.Text.Trim(),$secret)
          $stored | Export-Clixml -LiteralPath $temp
          $check=Import-Clixml -LiteralPath $temp
          if($check.UserName -cne $stored.UserName -or $check.GetNetworkCredential().Password -cne $stored.GetNetworkCredential().Password){throw 'verify'}
          if([IO.File]::Exists($file)){[IO.File]::Replace($temp,$file,$file+'.bak');[IO.File]::Delete($file+'.bak')}
          else {[IO.File]::Move($temp,$file)}
          $form.DialogResult='OK'
        } catch {
          [void][Windows.Forms.MessageBox]::Show($form,'未能保存。请检查本机配置目录的写入权限后重试。')
        } finally { if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)} }
      }
      $save.Add_Click($saveAction)
      try { if($form.ShowDialog() -ne 'OK'){return} } finally {$form.Dispose()}
    }
    if ($env:CH_ARK_ONLY -eq '1') { Write-Output 'saved';return }
    if(Test-Path -LiteralPath $file) {
      $c=Import-Clixml -LiteralPath $file
      @{model=$c.UserName;key=$c.GetNetworkCredential().Password} | ConvertTo-Json -Compress
    }`;
  const {stdout}=await promisify(execFile)(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],
    {windowsHide:!edit,timeout:edit?180000:15000,env:{...process.env,CH_ARK_ONLY:saveOnly?'1':'0',CH_ARK_FILE:configFile(root),CH_ARK_EDIT:edit?'1':'0'}});
  if(saveOnly) return stdout.trim()==='saved';
  return stdout.trim()?JSON.parse(stdout):null;
}

function createArk(root, read=credentials, send=fetch) {
  const token=crypto.randomBytes(32).toString('hex');
  let active=false,config,revision;
  const version = () => fs.statSync(configFile(root),{throwIfNoEntry:false})?.mtimeMs;
  async function handle({page,frame},secret,op,data) {
    if(secret!==token || frame!==page.mainFrame() ||
      !/^https:\/\/mooc\d+(?:-ans)?\.chaoxing\.com$/.test(new URL(frame.url()).origin)) return null;
    if(active || (op==='configure' && editing.has(root))) return null;
    if(op==='configure') editing.add(root);
    active=true;
    try {
      if(op==='configure'||op==='check'){
        const saved=await read(root,op==='configure');
        if(!saved) return null;
        config=saved;
        revision=version();
        return config.model;
      }
      if(op!=='answer'||typeof data!=='string'||data.length>16000000) return null;
      const current=version();
      if (!config || current!==revision) {
        config=await read(root,false);
        revision=current;
      }
      if(!config) return null;
      const {messages,thinking,max_tokens,profile,model}=JSON.parse(data);
      if(profile==='alt' && (typeof model!=='string'||!/^ep-[a-zA-Z0-9_-]{3,128}$/.test(model))) return null;
      if(!Array.isArray(messages)||messages.length!==2||messages[0].role!=='system'||messages[1].role!=='user') return null;
      const mode=thinking&&['enabled','disabled'].includes(thinking.type)?thinking:{type:'enabled'};
      const tokens=Number.isInteger(max_tokens)&&max_tokens>0&&max_tokens<=16384?max_tokens:8192;
      const res=await send('https://ark.cn-beijing.volces.com/api/v3/chat/completions',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(180000),
        headers:{Authorization:'Bearer '+config.key,'Content-Type':'application/json'},
        body:JSON.stringify({model:profile==='alt'?model:config.model,stream:false,thinking:mode,
          response_format:{type:'json_object'},max_tokens:tokens,messages})
      });
      return {status:res.status,responseText:res.status===200?await res.text():''};
    } catch {return null;} finally {active=false;if(op==='configure') editing.delete(root);}
  }
  return {handle,token};
}
module.exports={createArk,credentials};

if (require.main === module) {
  credentials(path.join(process.env.LOCALAPPDATA,'CourseHelper','Edge'),true,true)
    .then(saved=>console.log(saved?'设置已保存':'未修改设置'))
    .catch(()=>{console.error('设置窗口启动失败');process.exitCode=1;});
}
