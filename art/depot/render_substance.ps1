# Bake the six licensed SBSARs outside the game tree. Pass the output directory
# to finish_weapons.py after Blender's -- separator.
param(
    [string]$Source = "$HOME/Downloads",
    [string]$Output = "$env:TEMP/SkirmishMaterials",
    [string]$Renderer = "$env:ProgramFiles/Adobe/Adobe Substance 3D Designer/sbsrender.exe"
)
$ErrorActionPreference = 'Stop'
$names = 'anodized_aluminium','aluminium_scratched','sandblasted_steel','used_scratched_rubber','plastic_grip','plastic_base'
New-Item -ItemType Directory -Force $Output | Out-Null
foreach ($name in $names) {
    $file = Join-Path $Source "$name.sbsar"
    if (!(Test-Path -LiteralPath $file)) { throw "Missing material $file" }
    $normal = if ($name -eq 'aluminium_scratched') { 'inversedy@1' } else { 'normal_format@1' }
    $settings = @('--set-value','$outputsize@10,10','--set-value',$normal)
    if ($name -eq 'sandblasted_steel') {
        $settings += '--set-value','scratches@0.72','--set-value','scratches_intensity@0.64',
                     '--set-value','dirt@0.22','--set-value','steel_roughness_variation@0.55'
    }
    foreach ($channel in 'basecolor','normal','metallic','roughness','height') {
        $settings += '--input-graph-output',$channel
    }
    & $Renderer render $file --no-report --output-path $Output --output-format png --output-name '{inputName}_{outputNodeName}' @settings
    if ($LASTEXITCODE) { throw "Rendering failed for $name" }
}
