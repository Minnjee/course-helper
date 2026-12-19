param([Parameter(Mandatory=$true)][ValidatePattern('^ep-[a-zA-Z0-9_-]+$')][string]$Endpoint)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$dir=Join-Path $env:LOCALAPPDATA 'CourseHelper\IAM'
[void][IO.Directory]::CreateDirectory($dir)
$file=Join-Path $dir 'identity.xml'
$temp=Join-Path $dir 'pending.xml'
$form=New-Object Windows.Forms.Form
$form.Text='Course Helper · 火山方舟 IAM'
$form.ClientSize=New-Object Drawing.Size(520,302)
$form.StartPosition='CenterScreen'
$form.TopMost=$true
$form.FormBorderStyle='FixedDialog'
$form.MaximizeBox=$false
$form.Font=New-Object Drawing.Font('Microsoft YaHei UI',10)
function Add-IamField($type,$value,$x,$y,$width) {
  $field=New-Object ("Windows.Forms."+$type)
  $field.SetBounds($x,$y,$width,32)
  $field.Text=$value
  $form.Controls.Add($field)
  return $field
}
$null=Add-IamField Label "仅用于命令行 IAM 自测  $Endpoint" 16 12 490
$null=Add-IamField Label 'Access Key ID（建议使用最小权限 IAM 子用户）' 16 48 490
$ak=Add-IamField TextBox '' 16 79 486
$ak.UseSystemPasswordChar=$true
$null=Add-IamField Label 'Secret Access Key' 16 117 490
$sk=Add-IamField TextBox '' 16 148 486
$sk.UseSystemPasswordChar=$true
$status=Add-IamField Label '仅向方舟验证权限，验证通过后由当前 Windows 用户加密保存。' 16 191 494
$save=Add-IamField Button '验证并保存' 263 247 130
$cancel=Add-IamField Button '取消' 404 247 98
$cancel.DialogResult='Cancel'
$form.CancelButton=$cancel
$form.AcceptButton=$save
$save.Add_Click({
  if(!$ak.Text.Trim() -or !$sk.Text.Trim()){ $status.Text='请填写两项凭据。';return }
  $save.Enabled=$false
  try {
    $status.Text='正在验证接入点权限…'
    $form.Refresh()
    $secret=ConvertTo-SecureString ($sk.Text.Trim()) -AsPlainText -Force
    $credential=[PSCredential]::new($ak.Text.Trim(),$secret)
    [pscustomobject]@{Endpoint=$Endpoint;Credential=$credential} | Export-Clixml -LiteralPath $temp
    $result=& node (Join-Path $PSScriptRoot 'ark-iam.js') 2>&1
    if($LASTEXITCODE -ne 0 -or $result -ne 'IAM OK'){throw 'IAM'}
    if([IO.File]::Exists($file)){[IO.File]::Replace($temp,$file,$null)}else{[IO.File]::Move($temp,$file)}
    $form.DialogResult='OK'
  } catch { $status.Text='未保存。请检查网络、AK/SK 和接入点授权。' }
  finally { $save.Enabled=$true; if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)} }
})
try { if($form.ShowDialog() -eq 'OK'){Write-Output 'IAM saved'} } finally { $form.Dispose() }
