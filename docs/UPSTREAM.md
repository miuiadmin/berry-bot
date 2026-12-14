# Berry Bot 与上游

## 1. 仓库与分支

Berry Bot 是 [tiann/hapi](https://github.com/tiann/hapi) 的下游分叉。`origin` 指向 [miuiadmin/berry-bot](https://github.com/miuiadmin/berry-bot)，默认分支为 `main`；`upstream` 指向上游。问题、发布与日常开发以本仓库为准。涉及历史缺陷、设计讨论和版权的引用保留原出处。

## 2. 同步上游

同步前先检查工作树及远端，保留未提交的修改。获取上游更新后，在独立分支审阅差异，按功能引入适用的修复，不直接覆盖 `main`。冲突按下述归属处理，核查包名、命令、配置路径、协议及生成文件是否回退。合入前运行受影响模块的检查；涉及共享协议时同时验证客户端一致性。同步本身不意味着发布。

## 3. 下游专有内容

- `android/` 以本仓库的 Berry Bot 客户端（`com.berry.bot`）为准。同步冲突保留本仓库实现，不用上游客户端覆盖。
- [Berry Design](https://github.com/miuiadmin/berry-bot/blob/main/android/docs/BERRY_DESIGN_SPEC.md) 与[交互原则](./DESIGN.md)属于本分叉。品牌资源、打包身份和本仓库发布流程同样在下游维护。
- `berry-bot` 是工作台命令，`berry` 是独立代理。两者的命令、配置和数据目录要分别核查。

## 4. 向上游反馈

可独立复现、与分叉品牌无关的修复，例如协议错误、通用代理适配问题和可靠性缺陷，适合整理成最小补丁并附回归测试。先确认上游仍有同一问题，再单独决定是否提交。不要把 Berry Design、下游 Android 客户端、签名配置或发布改动混进上游补丁。

## 5. 版本与签名

遵守[版本与兼容约定](./VERSIONING.md)及[发布流程](./RELEASE.md)。Android 覆盖安装要求相同应用 ID 与兼容的签名身份；不要用上游签名、测试签名或预览包替代正式构建。推送和通行密钥关联必须匹配实际应用身份，不能仅靠替换项目名称迁移。
