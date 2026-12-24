# SillyDroid-Plus

[![APK Action](https://img.shields.io/github/actions/workflow/status/roooyceeeee-ops/SillyDroid-Plus/sillydroid-upstream-apk.yml?label=SillyDroid-Plus%20APK)](https://github.com/roooyceeeee-ops/SillyDroid-Plus/actions/workflows/sillydroid-upstream-apk.yml)
[![Latest Release](https://img.shields.io/github/v/release/roooyceeeee-ops/SillyDroid-Plus?display_name=tag&label=Version)](https://github.com/roooyceeeee-ops/SillyDroid-Plus/releases)
[![Release Time](https://img.shields.io/github/release-date/roooyceeeee-ops/SillyDroid-Plus?label=Release%20Time)](https://github.com/roooyceeeee-ops/SillyDroid-Plus/releases)
[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-red)](LICENSE)

> **致谢与出处声明**：本项目基于 **[jialmaster/SillyDroid](https://github.com/jialmaster/SillyDroid)**（原作者：`@jialmaster`）与上游 **[SillyTavern/SillyTavern](https://github.com/SillyTavern/SillyTavern)** 二次开发优化。核心 Android 宿主运行时、离线 Termux rootfs 打包链与基础架构均归功于原作者，本项目继续严格遵循原仓库的 [PolyForm Noncommercial 1.0.0](LICENSE) 开源协议（仅供非商业学习与个人研究使用）。

---

## 这是什么

**SillyDroid-Plus** 是 SillyDroid（SillyTavern 安卓直装版 APK）的**开箱即用增强版**。

原版 SillyDroid 已经完美解决了安卓端免 Termux、免命令行一键运行酒馆的难题；在此基础上，本项目重点解决了新手和重度玩家“装完酒馆后还要手动折腾一堆插件、正则、主题与记忆配置”的痛点，并内置了自研的**联想式「记忆思维网」插件**，真正做到安装即可畅玩。

---

## 相比原版 SillyDroid 的核心增强

### 1. 开箱即用内置预设包（Starter Pack）
- **离线内置精选扩展（免翻墙拉取）**：在 Stage 4 构建期统一封装为纯英文归档 `starter-extensions.zip`（剔除冗余 `.map` 调试文件），首次启动自动离线解压安装：
  - **记忆思维网 (`sillydroid-memory-graph`)**：本仓库自研联想式记忆扩展
  - **智能 `@` 提及 (`SillyTavern-Extension-atable-release`)**：输入 `@` 呼出角色菜单并高亮提及
  - **提示词查看器 (`Extension-PromptInspector`)**：发送前查看/调试发给模型的完整 Prompt
  - **酒馆助手 (`JS-Slash-Runner`)**、**小白 X (`LittleWhiteBox`)**、**提示词模板 (`ST-Prompt-Template`)**
  - **自动隐藏空聊天 (`SillyTavern-HideFirstOnlyChats`)**、**剧情引导 (`GuidedGenerations-Extension`，可选)**
- **内置常用正则预设**：
  - 思维链 `<think>` / `<thinking>` 折叠卡片（默认开启）
  - 历史思维链与 `<memory_graph_sync>` 同步块发送前自动剥离（默认开启，省 Token）
  - 冗余标签与过多空行清理（默认开启）
  - 中文对话引号高亮（默认关闭，可按需开启）
- **多套外观主题可选（保留原生默认主题不强行覆盖）**：
  - 4 套 SillyTavern 原生配色主题 JSON：**雾夜深蓝 (`MistDark`)**、**极简墨黑 OLED (`MidnightInk`)**、**暖纸护眼 (`WarmPaper`)**、**柔光樱雾 (`SakuraMist`)**
  - 2 套零模糊轻量宿主 CSS 主题：**暗夜极简 (`minimal-dark`)**、**护眼纸感 (`paper-eye`)**（与原版毛玻璃 `glass` 并存）
- **安全非破坏性注入与宿主管理弹窗**：
  - 全新安装自动就绪中文体验与默认预设；老用户覆盖升级检测到已有 `settings.json` 时**绝不静默覆盖**；
  - 在宿主设置页 → `APP设置` 新增 **「内置预设包（正则 / 主题 / 离线 Mod）」** 入口，支持分组勾选、「一键补齐缺失项」与「覆盖更新所选项」，写入前自动备份 `settings.json.sillydroid.bak`。

### 2. 自研「记忆思维网（Memory Graph）」插件
用**底层关键词语义思维网 + 激活扩散 + 高维索引树**替代传统的静态记忆表格：
- **底层关键词邻边（`conceptEdges`）**：关键词节点之间直接建立带关系标识 `label`、记忆强度权值 `weight` 与完整语句 `fact` 的语义边，支持 2 跳阻尼思维扩散（内置 40% 联想保底配额，防止 0 跳挤死伏笔联想）。
- **原始主模型每 N 层双向协同总结（0 额外请求）**：不依赖弱小模型，而是每 N 层让正在演绎剧情的主模型在回复末尾附带 `<memory_graph_sync>`（前端无感隐藏、历史发送自动剥离），再由本地语义分割 + 同义词归并 + 中西文姓名别名表（支持 `保罗·格雷拉特 ↔ 保罗`、`林清雪 ↔ 清雪/林师姐`、`上官婉儿 ↔ 婉儿`）精准入库。
- **三维角色亲密度路线 & 伏笔追踪账本**：按角色独立追踪 `信任 / 亲密 / 羁绊`（内置 `±15` 单次限幅 + 高分段边际递减防数值膨胀）与未回收伏笔。
- **按楼层遗忘剪枝 & 删楼/重抽自动回滚**：支持核心节点 `📌 锁定`、低重要度琐事自动休眠；删楼或重抽（Swipe）时自动回滚未来记忆节点、恢复旧状态并精确重算亲密度与伏笔。
- **输入框上方一键角色名快捷条**：自动提取当前剧情活跃角色，点一下直接插入光标处，PC 与手机触屏都不用再手敲长名字。

---

## 下载与安装说明

- **Releases 下载**：<https://github.com/roooyceeeee-ops/SillyDroid-Plus/releases>
- **安装注意事项**：
  1. 请在 `Releases` 页面直接下载 `*-release.apk` 安装（已开启 v1 + v2 + v3 全方案签名）。
  2. 如果手机上此前安装过原版 `jialmaster/SillyDroid`（同包名 `com.jm.sillydroid` 但签名证书不同），请先**导出数据备份并卸载旧版**，再安装本版本。
  3. 本项目沿用上游 `targetSdk = 28` 以保证本地 Node 与动态插件可执行权限；Android 14+ 系统安装时若提示“专为旧版 Android 打造”，点击 **「了解详情 / 更多 → 仍然安装」** 即可。

---

## 开发与四阶段构建说明

本项目严格保留原版 SillyDroid 的四阶段构建边界（Stage 3 `server-source.zip` 保持上游纯净，全部 Preset/Starter 资产均在 Stage 4 注入）：

- 详细架构设计见 [docs/STARTER_PACK_DESIGN.md](docs/STARTER_PACK_DESIGN.md)（本地开发文档）及各脚本头部 Contract 注释。
- 记忆思维网独立核心测试（Node.js）：
  ```bash
  cd android-tavern/extensions/sillydroid-memory-graph
  node --test core/engine.test.mjs
  ```
- 本地 Linux / WSL 一键构建：
  ```bash
  bash ./scripts/build-tavern-android-local.sh
  ```

---

## 致谢与免责声明

- 特别感谢 **[jialmaster/SillyDroid](https://github.com/jialmaster/SillyDroid)** 作者的开创性工作，以及 **[SillyTavern](https://github.com/SillyTavern/SillyTavern)** 社区与各第三方扩展作者（JS-Slash-Runner、LittleWhiteBox、ST-Prompt-Template、Atable、PromptInspector、HideFirstOnlyChats、GuidedGenerations）。
- 本项目仅供学习、研究、技术验证与交流使用，请遵循当地法律法规、平台规则及上游许可证要求。
