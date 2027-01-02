# 临时修复脚本

## Herdr ConPTY

修复 Windows x64 上 `herdr-core 0.1.23` 缩放终端后 PowerShell 输入覆盖旧输出的问题。仅替换 Herdr 自带的 ConPTY，保留原件。

在仓库根目录用 PowerShell 7 执行：

```powershell
.\fix\Repair-HerdrConPTY.ps1
.\fix\Repair-HerdrConPTY.ps1 -Restore
```
