$ErrorActionPreference = 'Stop'

$node = (Get-Command node.exe -CommandType Application).Source
$clientId = (Read-Host 'GitHub App Client ID (not the numeric App ID)').Trim()
if ($clientId -cnotmatch '^Iv(?:\d+\.)?[A-Za-z0-9]{12,96}$') {
    throw 'Enter the public Client ID from the GitHub App General page.'
}

$secret = Read-Host 'GitHub App Client Secret (input hidden)' -AsSecureString
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = $node
$start.WorkingDirectory = $PSScriptRoot
$start.Arguments = 'server.mjs'
$start.UseShellExecute = $false
$start.EnvironmentVariables['AUTH_ORIGIN'] = 'http://127.0.0.1:47836'
$start.EnvironmentVariables['GITHUB_CLIENT_ID'] = $clientId

try {
    if ($secret.Length -eq 0) { throw 'The GitHub App Client Secret is required.' }
    $start.EnvironmentVariables['GITHUB_CLIENT_SECRET'] = [System.Net.NetworkCredential]::new('', $secret).Password
    $server = [System.Diagnostics.Process]::Start($start)
} finally {
    $start.EnvironmentVariables.Remove('GITHUB_CLIENT_SECRET')
    $secret.Dispose()
}

try {
    $server.WaitForExit()
    exit $server.ExitCode
} finally {
    $server.Dispose()
}
