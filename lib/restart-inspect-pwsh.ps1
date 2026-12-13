using namespace System.Management.Automation.Language
param([int] $DesktopProcessId, [int] $HostProcessId, [string] $ExecutableName)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$source = [Console]::In.ReadToEnd()
# Parse as data. CommandAst excludes comments, quoted examples and here-string
# file contents. Do not descend into definitions of nested script blocks.
$tree = [Parser]::ParseInput($source, [ref]$null, [ref]$null)
$assignments = $tree.FindAll({ param($n) $n -is [AssignmentStatementAst] }, $false)
$pids = @([string]$DesktopProcessId, [string]$HostProcessId)
$names = @($ExecutableName, [IO.Path]::GetFileNameWithoutExtension($ExecutableName))

function Get-LiteralValue($node) {
    if ($node -is [ConstantExpressionAst]) { return [string]$node.Value }
    if ($node -isnot [VariableExpressionAst]) { return }
    $name = $node.VariablePath.UserPath
    $prior = $assignments | Where-Object {
        $_.Extent.EndOffset -le $node.Extent.StartOffset -and
        $_.Left -is [VariableExpressionAst] -and $_.Left.VariablePath.UserPath -eq $name
    } | Select-Object -Last 1
    # Only follow an unconditional, literal binding in this command.
    if ($prior -and $prior.Parent -eq $tree.EndBlock -and $prior.Operator -eq 'Equals' -and
        $prior.Right.Expression -is [ConstantExpressionAst]) { return [string]$prior.Right.Expression.Value }
}

function Test-ProcessSelector($command) {
    $parts = $command.CommandElements
    for ($i = 1; $i -lt $parts.Count; $i++) {
        $part = $parts[$i]
        if ($part -is [CommandParameterAst]) { $key = $part.ParameterName }
        else { $key = Get-LiteralValue $part }
        if ($key -in @('Id', '/PID', 'Name', 'ProcessName', '/IM')) {
            $arg = $part.Argument
            if (!$arg) { $i++; $arg = $parts[$i] }
            $value = Get-LiteralValue $arg
            if ($key -in @('Id', '/PID')) { if ($value -in $pids) { return $true } }
            elseif ($value -in $names) { return $true }
        } elseif ($i -eq 1 -and $key -in $pids) { return $true }
        elseif ($i -eq 1 -and $key -in $names -and $command.GetCommandName() -in @('Get-Process','gps','ps')) { return $true }
    }
    return $false
}

$commands = $tree.FindAll({ param($n) $n -is [CommandAst] }, $false)
foreach ($command in $commands) {
    if ($command.GetCommandName() -notin @('Stop-Process','spps','kill','taskkill','taskkill.exe')) { continue }
    if ($command.CommandElements | Where-Object { $_ -is [CommandParameterAst] -and $_.ParameterName -eq 'WhatIf' -and !$_.Argument }) { continue }
    if (Test-ProcessSelector $command) { 'STOP'; return }
    $pipeline = $command.Parent.PipelineElements
    if ($pipeline.Count -eq 2 -and $pipeline[1] -eq $command -and $pipeline[0] -is [CommandAst] -and
        $pipeline[0].GetCommandName() -in @('Get-Process','gps','ps') -and (Test-ProcessSelector $pipeline[0])) { 'STOP'; return }
}
'PASS'
