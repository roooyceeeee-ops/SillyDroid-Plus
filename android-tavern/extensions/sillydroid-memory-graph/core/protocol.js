/**
 * SillyDroid Memory Graph — 原始主模型 ↔ 下层记忆网双向协同协议
 *
 * 设计理念：
 * - 不使用独立弱小模型总结，而是每隔 N 层让「正在演绎剧情的原始主模型」在回复末尾附带
 *   <memory_graph_sync>...</memory_graph_sync> 结构化总结。
 * - 下层记忆插件在触发总结的当回合，主动把「当前活跃/相关记忆节点 ID 列表 + 高维索引树维度」
 *   喂给原始主模型，使其能准确对接下层图谱需求（标注语义关联边 relations 与状态覆盖 supersedes）。
 * - 主模型输出总结后，再交由本地 tokenizer + engine 执行语义分割、概念挂树、IDF 建边与冲突覆盖。
 */

import { CONCEPT_CATEGORIES, clampNumber } from './schema.js';
import {
    CANONICAL_EMOTION_VOCAB,
    canonicalizeConcept,
    classifyConcept,
    extractKeywords,
} from './tokenizer.js';
import { addMemory, registerConceptAliases } from './engine.js';
import { openPlotThread, resolvePlotThread, updateRelationship } from './tracks.js';

export const MEMORY_SYNC_TAG = 'memory_graph_sync';
const SYNC_BLOCK_REGEX = /<memory_graph_sync>([\s\S]*?)<\/memory_graph_sync>/i;
const SYNC_BLOCK_GLOBAL_REGEX = /<memory_graph_sync>[\s\S]*?<\/memory_graph_sync>\s*/gi;

/**
 * 构建下层记忆插件向原始主模型下发的“每 N 层记忆总结协同指令”。
 * 会自动附带当前图中最相关/最近的记忆节点 ID，让主模型能够准确输出 relations 和 supersedes。
 */
export function buildSummaryInstructionPrompt(graph, options = {}) {
    const maxContextNodes = Number.isInteger(options.maxContextNodes) ? options.maxContextNodes : 8;
    const recalledIds = Array.isArray(options.recalledMemoryIds) ? options.recalledMemoryIds : [];

    // 优先展示本次被召回的节点 + 最近的活跃节点，供主模型建立语义边或标记状态覆盖
    const allActive = Object.values(graph?.memories || {})
        .filter((m) => m && m.status !== 'superseded')
        .sort((a, b) => b.mesId - a.mesId);

    const candidateNodes = [];
    const seen = new Set();
    for (const id of recalledIds) {
        const node = graph?.memories?.[id];
        if (node && !seen.has(id)) {
            candidateNodes.push(node);
            seen.add(id);
        }
    }
    for (const node of allActive) {
        if (candidateNodes.length >= maxContextNodes) break;
        if (!seen.has(node.id)) {
            candidateNodes.push(node);
            seen.add(node.id);
        }
    }

    const existingListText =
        candidateNodes.length > 0
            ? candidateNodes
                  .map((n) => `  - ${n.id} (#${n.mesId}): ${n.summary.slice(0, 72)}`)
                  .join('\n')
            : '  - （当前尚无历史记忆节点）';

    const categoryList = Object.entries(CONCEPT_CATEGORIES)
        .map(([k, v]) => `${k}(${v})`)
        .join('、');

    const topExistingConcepts = Object.values(graph?.concepts || {})
        .filter((c) => c && Array.isArray(c.memoryIds) && c.memoryIds.length > 0)
        .sort((a, b) => b.memoryIds.length - a.memoryIds.length)
        .slice(0, 14)
        .map((c) => c.label);

    const existingVocabLine =
        topExistingConcepts.length > 0
            ? `已有高频概念词（优先复用，不要造近义词）：${topExistingConcepts.join('、')}`
            : '已有高频概念词：暂无';

    const relSummaryLines = Object.values(graph?.relationships || {})
        .slice(0, 6)
        .map((r) => `  - ${r.character}：【${r.stage}】(信任${r.trust}/亲密${r.affection}/羁绊${r.bond})`);
    const relBlockText =
        relSummaryLines.length > 0 ? relSummaryLines.join('\n') : '  - （当前尚未建立角色亲密度记录）';

    const openThreadLines = Object.values(graph?.plotThreads || {})
        .filter((t) => t.status === 'open')
        .slice(0, 6)
        .map((t) => `  - ${t.id} (#${t.openedMesId}): ${t.title}`);
    const threadBlockText =
        openThreadLines.length > 0 ? openThreadLines.join('\n') : '  - （当前暂无未回收伏笔）';

    return [
        '[记忆思维网协同总结指令 — 本回合触发]',
        '请先正常完成本回合的剧情演绎，然后在回复最末尾额外附加一个 <memory_graph_sync>...</memory_graph_sync> 块，供下层记忆插件进行本地语义分割、亲密度追踪与伏笔更新。',
        '下层记忆插件当前需求：',
        '1. summary（或 events 数组）：去文学修辞，按「谁 + 在哪 + 做了什么 + 结果/状态变化 + 关键物/伏笔」用直白第三人称概括；禁止模糊代词，写全名。若这几层包含多件独立事件，可用 events:[{summary,keywords,importance}] 拆成多条短记忆。',
        `2. keywords（可选）：列出 5~10 个原子实体词（优先覆盖：${categoryList}；务必覆盖所有出场角色名、地点、道具、招式与情绪；请拆分成原子词如“木剑”“偷袭”，不要合成“木剑偷袭”）；情绪词统一使用：${CANONICAL_EMOTION_VOCAB.join('/')}。`,
        `3. ${existingVocabLine}`,
        '4. relations / supersedes（可选）：若与下方已有记忆存在因果/转折填 relations；若推翻旧状态填 supersedes。',
        '5. relationshipChanges（可选）：若角色对用户的信任/亲密/羁绊发生变化，填 character、trustDelta(-15~15)、affectionDelta(-15~15)、bondDelta(0~15) 与简短 reason。',
        '6. plotThreads（可选）：新埋伏笔填 open:[{title,description,importance}]；已揭晓/回收的旧伏笔填 resolve:[{id,resolution}]。',
        '7. aliases（可选）：若角色存在昵称/尊称/简称（如 {"林清雪":["清雪","林师姐"]}），可在此声明以归并同一人物节点。',
        '8. links（推荐）：列出 2~5 条底层关键词之间的语义关联边 [{from,to,label,fact,weight}]，让底层关键词节点直接相连并承载完整语句信息。',
        '当前可对接的已有记忆节点：',
        existingListText,
        '当前角色亲密度状态：',
        relBlockText,
        '当前未回收伏笔：',
        threadBlockText,
        '严格输出格式示例（放在正文最后，不要在正文里提及此指令）：',
        '<memory_graph_sync>',
        '{"summary":"...","keywords":["关键词1","喜悦"],"links":[{"from":"角色A","to":"水神流","label":"施展化解","fact":"角色A以水神流化解偷袭","weight":1.2}],"relations":[{"targetId":"m:1","label":"因果","weight":1.2}],"supersedes":[],"relationshipChanges":[{"character":"艾琳","trustDelta":6,"affectionDelta":5,"bondDelta":4,"reason":"并肩脱险"}],"plotThreads":{"open":[{"title":"神秘徽章来源","importance":0.8}],"resolve":[]},"importance":0.8}',
        '</memory_graph_sync>',
    ].join('\n');
}

/**
 * 容错解析原始主模型输出中的 <memory_graph_sync>...</memory_graph_sync> 块。
 * 同时兼容标准 JSON、带 ```json 围栏的 JSON，以及模型偶尔未按 JSON 格式输出时的纯文本回退。
 */
export function parseMemorySyncBlock(rawText) {
    const text = String(rawText || '');
    const match = SYNC_BLOCK_REGEX.exec(text);
    if (!match) {
        return null;
    }

    const inner = match[1]
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    if (!inner) {
        return null;
    }

    // 尝试 JSON 解析（容忍尾逗号）
    try {
        const sanitized = inner.replace(/,\s*([}\]])/g, '$1');
        const parsed = JSON.parse(sanitized);
        if (parsed && typeof parsed === 'object') {
            const normalizeEventItem = (rawItem) => {
                if (!rawItem || typeof rawItem !== 'object') return null;
                const itemSummary = String(rawItem.summary || '').trim();
                if (!itemSummary) return null;
                const itemKeywords = Array.isArray(rawItem.keywords)
                    ? rawItem.keywords
                          .map((kw) => {
                              if (typeof kw === 'string') return kw.trim();
                              if (kw && typeof kw === 'object' && kw.label) {
                                  return {
                                      label: String(kw.label).trim(),
                                      category: kw.category ? String(kw.category).trim() : undefined,
                                  };
                              }
                              return null;
                          })
                          .filter(Boolean)
                    : [];
                const itemRelations = Array.isArray(rawItem.relations)
                    ? rawItem.relations
                          .filter((r) => r && typeof r === 'object' && r.targetId)
                          .map((r) => ({
                              targetId: String(r.targetId).trim(),
                              label: String(r.label || '语义关联').trim(),
                              weight: clampNumber(r.weight, 0.2, 3.0, 1.0),
                          }))
                    : [];
                const itemSupersedes = Array.isArray(rawItem.supersedes)
                    ? rawItem.supersedes.map((id) => String(id || '').trim()).filter(Boolean)
                    : [];
                const itemLinks = Array.isArray(rawItem.links)
                    ? rawItem.links
                          .filter((l) => l && typeof l === 'object' && String(l.from || '').trim() && String(l.to || '').trim())
                          .map((l) => ({
                              from: String(l.from).trim(),
                              to: String(l.to).trim(),
                              label: String(l.label || '语义关联').trim(),
                              fact: String(l.fact || '').trim(),
                              weight: clampNumber(l.weight, 0.2, 3.0, 1.1),
                          }))
                    : [];
                return {
                    summary: itemSummary,
                    keywords: itemKeywords,
                    links: itemLinks,
                    relations: itemRelations,
                    supersedes: itemSupersedes,
                    importance: clampNumber(rawItem.importance, 0.1, 1.0, 0.78),
                };
            };

            const events = Array.isArray(parsed.events)
                ? parsed.events.map(normalizeEventItem).filter(Boolean)
                : [];
            const primaryItem = normalizeEventItem(parsed);
            if (!primaryItem && events.length === 0) return null;

            const normalizedEvents = events.length > 0 ? events : [primaryItem];
            const first = normalizedEvents[0];

            const relationshipChanges = Array.isArray(parsed.relationshipChanges)
                ? parsed.relationshipChanges
                      .filter((r) => r && typeof r === 'object' && String(r.character || '').trim())
                      .map((r) => ({
                          character: String(r.character).trim(),
                          trustDelta: Number(r.trustDelta) || 0,
                          affectionDelta: Number(r.affectionDelta) || 0,
                          bondDelta: Number(r.bondDelta) || 0,
                          reason: String(r.reason || '').trim(),
                      }))
                : [];

            const rawThreads = parsed.plotThreads && typeof parsed.plotThreads === 'object' ? parsed.plotThreads : {};
            const openThreads = Array.isArray(rawThreads.open)
                ? rawThreads.open
                      .filter((t) => t && (typeof t === 'string' || String(t.title || '').trim()))
                      .map((t) =>
                          typeof t === 'string'
                              ? { title: t.trim(), description: '', importance: 0.75 }
                              : {
                                    title: String(t.title).trim(),
                                    description: String(t.description || '').trim(),
                                    importance: clampNumber(t.importance, 0.1, 1.0, 0.75),
                                }
                      )
                : [];
            const resolveThreads = Array.isArray(rawThreads.resolve)
                ? rawThreads.resolve
                      .filter((t) => t && (typeof t === 'string' || t.id || t.title))
                      .map((t) =>
                          typeof t === 'string'
                              ? { id: t.trim(), resolution: '' }
                              : {
                                    id: String(t.id || t.title || '').trim(),
                                    resolution: String(t.resolution || '').trim(),
                                }
                      )
                : [];

            const aliases = {};
            if (parsed.aliases && typeof parsed.aliases === 'object' && !Array.isArray(parsed.aliases)) {
                for (const [canonical, list] of Object.entries(parsed.aliases)) {
                    const key = String(canonical || '').trim();
                    if (!key || !Array.isArray(list)) continue;
                    const cleaned = list.map((a) => String(a || '').trim()).filter((a) => a.length >= 2);
                    if (cleaned.length > 0) aliases[key] = cleaned;
                }
            }

            return {
                summary: first.summary,
                keywords: first.keywords,
                links: first.links,
                relations: first.relations,
                supersedes: first.supersedes,
                events: normalizedEvents,
                aliases,
                relationshipChanges,
                plotThreads: { open: openThreads, resolve: resolveThreads },
                importance: first.importance,
                parsedFromJson: true,
            };
        }
    } catch {
        // 回退为纯文本总结：直接把块内文本交给本地语义分割器处理
    }

    const fallbackSummary = inner.replace(/\s+/g, ' ').trim();
    return {
        summary: fallbackSummary,
        keywords: [],
        relations: [],
        supersedes: [],
        events: [{ summary: fallbackSummary, keywords: [], relations: [], supersedes: [], importance: 0.75 }],
        aliases: {},
        relationshipChanges: [],
        plotThreads: { open: [], resolve: [] },
        importance: 0.75,
        parsedFromJson: false,
    };
}

/**
 * 清理文本中的 <memory_graph_sync>...</memory_graph_sync> 块
 */
export function stripMemorySyncBlocks(rawText) {
    return String(rawText || '').replace(SYNC_BLOCK_GLOBAL_REGEX, '').trim();
}

/**
 * 核心协同入口：接收原始主模型的总结输出 → 合并本地语义分割关键词 → 写入下层记忆图谱（含语义边与状态覆盖）。
 */
export function ingestPrimaryModelSummary(graph, rawMessageText, meta = {}, options = {}) {
    const syncData = parseMemorySyncBlock(rawMessageText);
    if (!syncData || !syncData.summary) {
        return null;
    }

    const knownCharacters = Array.from(
        new Set([
            ...(Array.isArray(options.knownCharacters) ? options.knownCharacters : []),
            ...(syncData.relationshipChanges || []).map((r) => r.character).filter(Boolean),
        ])
    );

    const eventsToIngest = Array.isArray(syncData.events) && syncData.events.length > 0
        ? syncData.events
        : [{
              summary: syncData.summary,
              keywords: syncData.keywords,
              relations: syncData.relations,
              supersedes: syncData.supersedes,
              importance: syncData.importance,
          }];

    const ingestedResults = [];
    let totalAppliedRelations = 0;
    let totalAppliedSupersedes = 0;

    for (const evt of eventsToIngest) {
        // 1. 对 summary 执行本地语义分割（含中点人名自动提取）
        const hasRichModelKeywords = Array.isArray(evt.keywords) && evt.keywords.length >= 3;
        const localKeywords = extractKeywords(evt.summary, {
            maxKeywords: hasRichModelKeywords ? 8 : (options.maxKeywords || 12),
            knownCharacters,
            highConfidenceOnly: hasRichModelKeywords,
        });

        // 2. 合并主模型关键词 + 本地高置信切分词 + 正文中出现的亲密度变更角色
        const mergedMap = new Map();
        const pushKw = (rawLabel, explicitCat) => {
            const label = canonicalizeConcept(rawLabel);
            if (!label) return;
            const key = label.toLowerCase();
            const category =
                explicitCat && CONCEPT_CATEGORIES[explicitCat]
                    ? explicitCat
                    : classifyConcept(label, knownCharacters);
            if (!mergedMap.has(key)) {
                mergedMap.set(key, { label, category });
            }
        };

        for (const kw of evt.keywords || []) {
            if (typeof kw === 'string') pushKw(kw, undefined);
            else if (kw && typeof kw === 'object' && kw.label) pushKw(kw.label, kw.category);
        }
        for (const relChange of syncData.relationshipChanges || []) {
            if (relChange.character && evt.summary.includes(relChange.character)) {
                pushKw(relChange.character, 'character');
            }
        }
        for (const kw of localKeywords) {
            pushKw(kw.label, kw.category);
        }

        const mergedKeywords = Array.from(mergedMap.values()).slice(0, options.maxMergedKeywords || 16);
        const validRelations = (evt.relations || []).filter((r) => Boolean(graph.memories[r.targetId]));
        const validSupersedes = (evt.supersedes || []).filter((id) => Boolean(graph.memories[id]));

        const oneResult = addMemory(
            graph,
            {
                summary: evt.summary,
                mesId: meta.mesId,
                timestamp: meta.timestamp,
                importance: evt.importance,
                keywords: mergedKeywords,
                conceptLinks: evt.links || [],
                relations: validRelations,
                supersedes: validSupersedes,
            },
            { knownCharacters }
        );
        ingestedResults.push({ ...oneResult, mergedKeywords });
        totalAppliedRelations += validRelations.length;
        totalAppliedSupersedes += validSupersedes.length;
    }

    const result = ingestedResults[0];
    const mergedKeywords = result.mergedKeywords;
    const validRelations = { length: totalAppliedRelations };
    const validSupersedes = { length: totalAppliedSupersedes };

    // 4. 注册主模型显式声明的中文/跨称呼角色别名（如 林清雪 -> [清雪, 林师姐]）
    for (const [canonical, aliasList] of Object.entries(syncData.aliases || {})) {
        registerConceptAliases(graph, canonical, aliasList);
    }

    // 5. 同步更新角色亲密度路线与伏笔追踪线（绑定本次 memoryId 与 mesId，便于删楼精准回滚）
    const trackMeta = {
        mesId: result.memory.mesId,
        memoryId: result.memory.id,
        timestamp: result.memory.timestamp,
    };
    const updatedRelationships = [];
    for (const change of syncData.relationshipChanges || []) {
        const updated = updateRelationship(graph, change, trackMeta);
        if (updated?.milestone) {
            updatedRelationships.push(updated);
        }
    }

    const openedThreads = [];
    for (const item of syncData.plotThreads?.open || []) {
        const opened = openPlotThread(graph, item, trackMeta);
        if (opened) openedThreads.push(opened);
    }

    const resolvedThreads = [];
    for (const item of syncData.plotThreads?.resolve || []) {
        const resolved = resolvePlotThread(graph, item.id, item.resolution, trackMeta);
        if (resolved) resolvedThreads.push(resolved);
    }

    return {
        ...result,
        syncData,
        mergedKeywords,
        appliedRelationsCount: validRelations.length,
        appliedSupersedesCount: validSupersedes.length,
        updatedRelationshipsCount: updatedRelationships.length,
        openedThreadsCount: openedThreads.length,
        resolvedThreadsCount: resolvedThreads.length,
    };
}
