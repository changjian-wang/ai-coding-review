# Review Studio 桌面原型

当前交付是独立的 Electron 桌面程序，不需要 VS Code 扩展。

## 真实与演示边界

| 功能 | 当前状态 |
| --- | --- |
| GitHub 登录身份、Copilot 可用模型目录 | 真实，来自官方 Copilot SDK |
| 浏览器登录 | 真实，调用随应用附带的官方 Copilot CLI OAuth 流程 |
| 模型选择、审查规范配置 | 保存到当前电脑，重启后可恢复 |
| 仓库、PR、代码、分析、修复和发布 | 明确标注的演示数据，不访问真实仓库、不调用模型 |

选择模型不会触发收费的模型推理。当前演示审查不会执行自定义规则，也不会把预设结果声称为真实分析。

## 开发运行

在仓库根目录：

```powershell
Set-Location apps\desktop
npm install
npm run dev
```

运行要求为 Node.js 22.18 或更新版本。依赖与编译输出独立于根目录的 VS Code 扩展。

## Windows 可运行版本

```powershell
Set-Location apps\desktop
npm run package
```

启动 `out\Review Studio-win32-x64\Review Studio.exe`。这是未签名的本地原型，不是已发布的安装程序。保留整个目录，不能只复制 EXE。

打包会重建此输出目录；先关闭运行中的原型。不会覆盖应用用户数据。再次启动只激活已有实例，避免两个进程争用配置文件。

发行版本关闭 Electron 的 `RunAsNode` 开关，确保继承开发工具环境时仍使用桌面入口。此设置不修改附带的官方 Copilot CLI。

## 账号与模型

- 启动后尝试读取本机已有的 Copilot 登录；“账号与模型”显示 SDK 返回的真实用户名、认证来源与模型。
- 需要登录或切换时，使用“浏览器登录 / 切换账号”。应用附带 CLI 1.0.113，不升级全局 CLI。
- 授权在系统浏览器完成；不要求把令牌粘贴到页面。凭据由官方 CLI 管理，Windows 通常使用 Credential Manager。本应用不自动同意交互式明文存储提示。
- “断开此应用”只停止当前 SDK 连接，不注销系统中已有账号，不改变 `gh` 的仓库登录。
- 账号没有提供已保存的模型时，界面要求重新选择，不静默换成其他模型。

## 审查规范

内置报告基线负责代码位置、触发条件、影响、反证与诚实的验证边界。核查方向和仓库级业务规则可配置；本次 PR 说明在“审查上下文”提供。

配置保存在 Electron 的用户数据目录 `preferences.json`，只包含模型 ID 和规范，不包含登录令牌。仓库规则文本最多 12000 字符。格式或机械规则适合由 lint 检查；业务语义规则需要上下文分析，不能保证像 lint 一样完全确定。

## 验证

```powershell
Set-Location apps\desktop
npm run build
npm test
```

SDK 在主进程运行；页面禁用 Node 集成、启用上下文隔离和沙箱，并通过限定的 IPC 接口交换身份元数据。页面不能直接请求网络或获得原始凭据。

本应用独立采用仓库的 MIT 许可。附带的 Copilot CLI 保持原样，其许可与其他依赖通知保留在发行目录中；它不是本产品的独立售卖对象。
