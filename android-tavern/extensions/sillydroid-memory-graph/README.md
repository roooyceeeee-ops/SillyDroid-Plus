# SillyDroid 记忆思维网 (Memory Graph)

面向 SillyTavern 与 SillyDroid 安卓端设计的**零依赖联想式记忆扩展**。它用“**底层双层记忆图谱 + 带阻尼激活扩散 + 高维关键词索引树**”替代传统静态记忆表格，让 AI 具备伏笔回收与关联记忆链扩散能力。

## 核心架构

1. **双层图节点（防高频词枢纽爆炸）**
   - **记忆节点 (`memories`)**：记录事件摘要、楼层号 (`mesId`)、时间戳、重要度、状态 (`active` / `superseded`)。
   - **概念节点 (`concepts`)**：由 `core/tokenizer.js` 自动切分的中英双语关键词，使用 **IDF 阻尼权重**压制泛化高频词，保留专有名词与核心线索的高区分度。
   - **加权邻边 (`edges`)**：记忆之间共享关键词时自动建立 `cooccur` 邻边（边标识记录共享概念、权值随共现与复现动态强化，并带时间遗忘衰减）；同时支持显式 `semantic` 语义边（如因果、背叛、状态更新）。
2. **高维关键词索引树 (`indexTree`)**
   - 顶层按 `人物 / 地点 / 物品 / 剧情线 / 世界观 / 情绪 / 通用概念` 分支增量挂载；
   - 节点增长后支持调用 `rebuildIndexTree()` 自动分出 `核心主线 / 细节线索` 二级子索引，实现“先树定位、后图扩散”。
3. **带阻尼 2 跳激活扩散 (`recallMemories`)**
   - 0 跳直接命中 → 1 跳 / 2 跳沿高权值边阻尼扩散 → 枢纽度惩罚 → `superseded` 旧状态降权 → Token 预算截断 → 按楼层时间线正序输出注入提示词。

## 目录结构

- `manifest.json`：SillyTavern 扩展清单（标记 `sillydroid_bundle_category: "starter"`，自动离线打包进 APK）。
- `core/schema.js`：图谱数据结构定义、序列化校验与 Token 估算。
- `core/tokenizer.js`：零依赖中英双语关键词切分、维度分类与 IDF 计算。
- `core/engine.js`：建图、语义边、状态覆盖、索引树路由/重平衡、2 跳阻尼扩散召回与提示词格式化。
- `core/engine.test.mjs`：Node.js 自动化单元测试（`node --test core/engine.test.mjs`）。
- `index.js` / `settings.html` / `style.css`：SillyTavern 前端集成、提示词自动注入、SVG 记忆图谱预览、索引树浏览器与实时召回测试面板。
