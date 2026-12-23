/**
 * SillyDroid Memory Graph — 核心图谱引擎
 *
 * 实现能力：
 * 1. 双层记忆图谱（MemoryNode <-> ConceptNode）+ 自动 IDF 加权邻边 + 语义边
 * 2. 高维关键词索引树（增量挂载 + 周期性聚类重平衡 + 粗粒度分支路由）
 * 3. 带阻尼 2 跳激活扩散召回（Spreading Activation）+ 完整联想链路记录
 * 4. 时序重排 + 状态覆盖（superseded 降权）+ Token 预算严格截断 + 强化/遗忘衰减
 */

import {
    CONCEPT_CATEGORIES,
    clampNumber,
    createEmptyIndexTree,
    estimateTokens,
    makeConceptEdgeId,
    makeConceptId,
    makeEdgeId,
} from './schema.js';
import {
    canonicalizeConcept,
    classifyConcept,
    computeConceptIdf,
    extractCharacterNameAliases,
    extractGivenNameAlias,
    extractKeywords,
    normalizeMiddleDotName,
} from './tokenizer.js';
import { rollbackTracksAfterMesId } from './tracks.js';

export const DEFAULT_ENGINE_OPTIONS = Object.freeze({
    maxHops: 2,
    hopDecay: 0.52,
    maxTokens: 1500,
    maxResults: 14,
    associativeReserveRatio: 0.4,
    minScore: 0.12,
    supersededPenalty: 0.2,
    reinforcementBoost: 0.08,
    maxEdgeWeight: 5.0,
    edgeDecayHalfLifeDays: 30,
    turnDecayHalfLife: 60,
    archiveAfterTurns: 120,
    pruneEdgeWeightThreshold: 0.12,
    coreImportanceThreshold: 0.85,
    consolidateRecallCount: 5,
    hubDegreeThreshold: 8,
    treeClusterThreshold: 6,
});

/**
 * 将输入词与图中已有概念（含西幻中点全名、中国三/四字姓名简称、以及主模型声明的昵称别名表）做统一归并：
 * 例如「保罗·格雷拉特」↔「保罗」、「林清雪」↔「清雪/阿雪/林师姐」、「上官婉儿」↔「婉儿」。
 */
export function resolveCanonicalConceptInGraph(graph, rawLabel, incomingCategory = 'general') {
    const label = canonicalizeConcept(normalizeMiddleDotName(rawLabel));
    if (!label) return { cid: '', label: '' };

    const directCid = makeConceptId(label);
    if (graph.concepts[directCid]) {
        return { cid: directCid, label: graph.concepts[directCid].label };
    }

    const lower = label.toLowerCase();
    for (const concept of Object.values(graph.concepts || {})) {
        if (Array.isArray(concept.aliases) && concept.aliases.some((a) => a.toLowerCase() === lower)) {
            return { cid: concept.id, label: concept.label };
        }
        const derivedAliases = extractCharacterNameAliases(concept.label, concept.category);
        if (derivedAliases.some((a) => a.toLowerCase() === lower)) {
            if (!Array.isArray(concept.aliases)) concept.aliases = [];
            if (!concept.aliases.includes(label)) concept.aliases.push(label);
            return { cid: concept.id, label: concept.label };
        }
    }

    const incomingAliases = extractCharacterNameAliases(label, incomingCategory);
    for (const shortAlias of incomingAliases) {
        const shortCid = makeConceptId(shortAlias);
        const existingShort = graph.concepts[shortCid];
        if (existingShort) {
            if (!Array.isArray(existingShort.aliases)) existingShort.aliases = [];
            if (!existingShort.aliases.includes(label)) existingShort.aliases.push(label);
            return { cid: existingShort.id, label: existingShort.label };
        }
    }

    return { cid: directCid, label };
}

/**
 * 为指定概念（尤其是中文角色昵称/尊称，如 林清雪 -> ['清雪', '阿雪', '林师姐']）注册别名；
 * 若别名之前已单独建过概念节点，则自动把其关联记忆合并过来，保持单一图节点。
 */
export function registerConceptAliases(graph, canonicalLabel, aliasList = []) {
    const resolved = resolveCanonicalConceptInGraph(graph, canonicalLabel, 'character');
    const targetConcept = graph.concepts[resolved.cid];
    if (!targetConcept) return false;
    if (!Array.isArray(targetConcept.aliases)) targetConcept.aliases = [];

    let changed = false;
    for (const rawAlias of aliasList) {
        const alias = canonicalizeConcept(normalizeMiddleDotName(rawAlias));
        if (!alias || alias.length < 2 || alias.toLowerCase() === targetConcept.label.toLowerCase()) continue;
        if (!targetConcept.aliases.includes(alias)) {
            targetConcept.aliases.push(alias);
            changed = true;
        }
        // 若之前以别名单独建过节点，将其记忆合并到主概念节点并清理重复节点
        const aliasCid = makeConceptId(alias);
        if (aliasCid !== targetConcept.id && graph.concepts[aliasCid]) {
            const oldConcept = graph.concepts[aliasCid];
            for (const memId of oldConcept.memoryIds || []) {
                if (!targetConcept.memoryIds.includes(memId)) {
                    targetConcept.memoryIds.push(memId);
                }
                const mem = graph.memories[memId];
                if (mem && Array.isArray(mem.conceptIds)) {
                    mem.conceptIds = Array.from(
                        new Set(mem.conceptIds.map((id) => (id === aliasCid ? targetConcept.id : id)))
                    );
                }
            }
            delete graph.concepts[aliasCid];
            changed = true;
        }
    }

    if (changed) {
        rebuildIndexTree(graph);
        graph.updatedAt = Date.now();
    }
    return changed;
}

/**
 * 新增一条记忆节点，自动切分关键词、挂载高维索引树并建立/强化与历史记忆的邻边。
 */
export function addMemory(graph, input, options = {}) {
    const summary = String(input?.summary || '').trim();
    if (!summary) {
        throw new Error('Memory summary cannot be empty');
    }

    const now = Number.isFinite(input.timestamp) ? Number(input.timestamp) : Date.now();
    const memoryId = String(input.id || `m:${graph.nextSeq++}`);
    const knownCharacters = Array.isArray(options.knownCharacters) ? options.knownCharacters : [];

    // 优先使用外部传入（如 LLM 抽取）的关键词；否则使用内置零依赖语义切分器
    let extracted;
    if (Array.isArray(input.keywords) && input.keywords.length > 0) {
        extracted = input.keywords
            .map((kw) => {
                if (typeof kw === 'string') {
                    const label = canonicalizeConcept(kw);
                    return label ? { label, category: classifyConcept(label, knownCharacters) } : null;
                }
                if (kw && typeof kw === 'object' && kw.label) {
                    const label = canonicalizeConcept(kw.label);
                    const cat = CONCEPT_CATEGORIES[kw.category]
                        ? kw.category
                        : classifyConcept(label, knownCharacters);
                    return label ? { label, category: cat } : null;
                }
                return null;
            })
            .filter(Boolean);
    } else {
        extracted = extractKeywords(summary, {
            maxKeywords: options.maxKeywords || 10,
            knownCharacters,
        });
    }

    const conceptIds = [];
    const keywords = [];
    const mesId = Number.isFinite(input.mesId) ? Number(input.mesId) : Object.keys(graph.memories).length + 1;
    const memoryNode = {
        id: memoryId,
        summary,
        mesId,
        timestamp: now,
        importance: clampNumber(input.importance, 0.1, 1.0, 0.65),
        status: 'active',
        pinned: input.pinned === true,
        supersededBy: null,
        keywords,
        conceptIds,
        category: CONCEPT_CATEGORIES[input.category] ? input.category : inferMemoryCategory(extracted),
        recallCount: 0,
        lastRecalledAt: 0,
        lastRecalledMesId: mesId,
    };

    graph.memories[memoryId] = memoryNode;

    // 1. 挂载概念节点（自动归并西幻中点名、中文三/四字名简称及昵称别名）并统计重叠
    const overlapMap = new Map(); // otherMemoryId -> Set<conceptLabel>
    for (const item of extracted) {
        const resolved = resolveCanonicalConceptInGraph(graph, item.label, item.category || 'general');
        const cid = resolved.cid;
        const canonicalLabel = resolved.label;
        if (!cid || !canonicalLabel) continue;

        if (!conceptIds.includes(cid)) {
            conceptIds.push(cid);
            keywords.push(canonicalLabel);
        }

        let concept = graph.concepts[cid];
        if (!concept) {
            const cat = item.category || 'general';
            const autoAliases = extractCharacterNameAliases(canonicalLabel, cat);
            concept = {
                id: cid,
                label: canonicalLabel,
                aliases: autoAliases,
                category: cat,
                memoryIds: [],
                treePath: ['root', cat],
            };
            graph.concepts[cid] = concept;
        } else if (item.category === 'character' && concept.category === 'general') {
            concept.category = 'character';
            const autoAliases = extractCharacterNameAliases(concept.label, 'character');
            if (!Array.isArray(concept.aliases)) concept.aliases = [];
            for (const a of autoAliases) {
                if (!concept.aliases.includes(a)) concept.aliases.push(a);
            }
        }

        // 记录与现有记忆的重叠关系
        for (const existingMemId of concept.memoryIds) {
            if (existingMemId === memoryId || !graph.memories[existingMemId]) continue;
            if (!overlapMap.has(existingMemId)) {
                overlapMap.set(existingMemId, new Set());
            }
            overlapMap.get(existingMemId).add(concept.label);
        }

        if (!concept.memoryIds.includes(memoryId)) {
            concept.memoryIds.push(memoryId);
        }

        mountConceptToIndexTree(graph, concept);
    }

    // 1.5 在底层关键词节点之间建立真正的语义邻边（conceptEdges），并附带该分句的完整语句信息 fact
    if (!graph.conceptEdges) graph.conceptEdges = {};
    const createdConceptEdges = [];

    // 通道 A：主模型显式提供的语义三元组边（from -> to, label, fact, weight）
    if (Array.isArray(input.conceptLinks)) {
        for (const link of input.conceptLinks) {
            if (!link || !link.from || !link.to) continue;
            const ce = addConceptEdge(graph, {
                fromLabel: link.from,
                toLabel: link.to,
                label: link.label || '关联',
                fact: link.fact || summary,
                kind: 'triple',
                weight: link.weight || 1.1,
                memoryId,
                mesId,
                timestamp: now,
                knownCharacters,
            });
            if (ce) createdConceptEdges.push(ce);
        }
    }

    // 通道 B：本地按语义分句（句号/分号/感叹号/问号）将同一分句中出现的关键词连成邻边，并记录该分句完整语义 fact
    const clauseEdges = buildClauseConceptEdges(graph, {
        summary,
        conceptIds,
        memoryId,
        mesId,
        timestamp: now,
    });
    createdConceptEdges.push(...clauseEdges);

    // 2. 为关键词重叠的记忆自动建立/强化带权邻边（使用 IDF 防止高频词撑爆边权）
    const totalMemories = Object.keys(graph.memories).length;
    const createdEdges = [];
    for (const [otherMemId, sharedLabelsSet] of overlapMap.entries()) {
        const sharedLabels = Array.from(sharedLabelsSet);
        let weightDelta = 0;
        for (const label of sharedLabels) {
            const c = graph.concepts[makeConceptId(label)];
            const df = c ? c.memoryIds.length : 1;
            weightDelta += computeConceptIdf(df, totalMemories) * 0.35;
        }

        const edge = upsertEdge(graph, {
            sourceId: memoryId,
            targetId: otherMemId,
            kind: 'cooccur',
            label: `关联:${sharedLabels.slice(0, 3).join('/')}`,
            weightDelta,
            sharedConcepts: sharedLabels,
            timestamp: now,
        });
        createdEdges.push(edge);
    }

    // 3. 若显式传入语义关系（如 LLM 抽取的因果/情感边）或冲突覆盖目标
    if (Array.isArray(input.relations)) {
        for (const rel of input.relations) {
            if (!rel || !rel.targetId || !graph.memories[rel.targetId]) continue;
            addSemanticEdge(graph, memoryId, rel.targetId, rel.label || '语义关联', rel.weight || 0.9, now);
        }
    }

    if (Array.isArray(input.supersedes)) {
        for (const oldId of input.supersedes) {
            supersedeMemory(graph, oldId, memoryId);
        }
    }

    graph.updatedAt = now;
    return { memory: memoryNode, createdEdges, createdConceptEdges };
}

/**
 * 显式在两个底层关键词（概念节点）之间建立或强化一条带语义标识与完整语句 fact 的邻边。
 */
export function addConceptEdge(graph, input) {
    if (!graph.conceptEdges) graph.conceptEdges = {};
    const knownCharacters = Array.isArray(input.knownCharacters) ? input.knownCharacters : [];
    const ensureConceptNode = (rawLabel) => {
        const clean = canonicalizeConcept(normalizeMiddleDotName(rawLabel));
        if (!clean) return null;
        const cat = classifyConcept(clean, knownCharacters);
        const resolved = resolveCanonicalConceptInGraph(graph, clean, cat);
        if (!resolved.cid) return null;
        let node = graph.concepts[resolved.cid];
        if (!node) {
            const autoAliases = extractCharacterNameAliases(resolved.label, cat);
            node = {
                id: resolved.cid,
                label: resolved.label,
                aliases: autoAliases,
                category: cat,
                memoryIds: [],
                treePath: ['root', cat],
            };
            graph.concepts[resolved.cid] = node;
            mountConceptToIndexTree(graph, node);
        }
        if (input.memoryId && !node.memoryIds.includes(input.memoryId)) {
            node.memoryIds.push(input.memoryId);
        }
        return node;
    };

    const src = ensureConceptNode(input.fromLabel);
    const dst = ensureConceptNode(input.toLabel);
    if (!src || !dst || src.id === dst.id) return null;

    const edgeId = makeConceptEdgeId(src.id, dst.id);
    const now = Number.isFinite(input.timestamp) ? Number(input.timestamp) : Date.now();
    const existing = graph.conceptEdges[edgeId];
    const incomingWeight = clampNumber(input.weight, 0.1, 3.0, input.kind === 'triple' ? 1.1 : 0.65);

    if (existing) {
        existing.weight = clampNumber(existing.weight + incomingWeight * 0.45, 0.05, 5.0, existing.weight);
        existing.lastActivatedAt = now;
        existing.activationCount = (existing.activationCount || 1) + 1;
        if (input.kind === 'triple' && input.label) {
            existing.kind = 'triple';
            existing.label = String(input.label).trim();
        }
        if (input.fact && (input.kind === 'triple' || !existing.fact)) {
            existing.fact = String(input.fact).trim();
        }
        if (input.memoryId && !existing.memoryIds.includes(input.memoryId)) {
            existing.memoryIds.push(input.memoryId);
        }
        if (Number.isFinite(input.mesId)) {
            existing.mesId = Math.max(existing.mesId || 0, Number(input.mesId));
        }
        return existing;
    }

    const [a, b] = [src.id, dst.id].sort();
    const edge = {
        id: edgeId,
        sourceId: a,
        targetId: b,
        label: String(input.label || '共现关联').trim(),
        fact: String(input.fact || '').trim(),
        kind: input.kind === 'triple' ? 'triple' : 'cooccur',
        weight: incomingWeight,
        memoryIds: input.memoryId ? [String(input.memoryId)] : [],
        mesId: Number.isFinite(input.mesId) ? Number(input.mesId) : 0,
        createdAt: now,
        lastActivatedAt: now,
        activationCount: 1,
    };
    graph.conceptEdges[edgeId] = edge;
    return edge;
}

/**
 * 本地按语义分句（句号/分号/感叹号/问号）在同句出现的关键词节点之间建立连边，并把完整分句写入 fact。
 */
function buildClauseConceptEdges(graph, { summary, conceptIds, memoryId, mesId, timestamp }) {
    const clauses = String(summary || '')
        .split(/[。！？；\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
    if (clauses.length === 0 || !Array.isArray(conceptIds) || conceptIds.length < 2) {
        return [];
    }

    const created = [];
    for (const clause of clauses) {
        const lowerClause = clause.toLowerCase();
        const matchedInClause = [];
        for (const cid of conceptIds) {
            const c = graph.concepts[cid];
            if (!c) continue;
            let pos = lowerClause.indexOf(c.label.toLowerCase());
            if (pos < 0 && Array.isArray(c.aliases)) {
                for (const alias of c.aliases) {
                    const aPos = lowerClause.indexOf(alias.toLowerCase());
                    if (aPos >= 0) {
                        pos = aPos;
                        break;
                    }
                }
            }
            if (pos >= 0) {
                matchedInClause.push({ concept: c, pos });
            }
        }

        matchedInClause.sort((a, b) => a.pos - b.pos);
        if (matchedInClause.length < 2) continue;

        for (let i = 0; i < matchedInClause.length - 1; i++) {
            const left = matchedInClause[i].concept;
            const right = matchedInClause[i + 1].concept;
            const ce = addConceptEdge(graph, {
                fromLabel: left.label,
                toLabel: right.label,
                label: '同句关联',
                fact: clause,
                kind: 'cooccur',
                weight: 0.7,
                memoryId,
                mesId,
                timestamp,
            });
            if (ce) created.push(ce);
        }
        if (matchedInClause.length >= 3) {
            const head = matchedInClause[0].concept;
            for (let j = 2; j < Math.min(matchedInClause.length, 4); j++) {
                const target = matchedInClause[j].concept;
                const ce = addConceptEdge(graph, {
                    fromLabel: head.label,
                    toLabel: target.label,
                    label: '同句关联',
                    fact: clause,
                    kind: 'cooccur',
                    weight: 0.55,
                    memoryId,
                    mesId,
                    timestamp,
                });
                if (ce) created.push(ce);
            }
        }
    }

    return created;
}

/**
 * 显式添加/强化一条带语义标识的记忆邻边（例如：因果、背叛、约定、和解）
 */
export function addSemanticEdge(graph, sourceId, targetId, label, weight = 0.9, timestamp = Date.now()) {
    if (!graph.memories[sourceId] || !graph.memories[targetId] || sourceId === targetId) {
        return null;
    }
    return upsertEdge(graph, {
        sourceId,
        targetId,
        kind: 'semantic',
        label: String(label || '语义关联').trim(),
        weightDelta: clampNumber(weight, 0.1, 3.0, 0.9),
        sharedConcepts: [],
        timestamp,
    });
}

/**
 * 标记某条旧记忆已被新记忆覆盖（解决 RP 场景状态冲突/精神分裂问题）
 */
export function supersedeMemory(graph, oldMemoryId, newMemoryId) {
    const oldMem = graph.memories[oldMemoryId];
    const newMem = graph.memories[newMemoryId];
    if (!oldMem || !newMem || oldMemoryId === newMemoryId) return false;

    oldMem.status = 'superseded';
    oldMem.supersededBy = newMemoryId;

    // 适度压低旧记忆关联边权值，并建立一条“状态演进”语义边指向新记忆
    for (const edge of Object.values(graph.edges)) {
        if (edge.sourceId === oldMemoryId || edge.targetId === oldMemoryId) {
            edge.weight = clampNumber(edge.weight * 0.55, 0.05, 5.0, 0.2);
        }
    }
    addSemanticEdge(graph, oldMemoryId, newMemoryId, '状态更新', 0.85, newMem.timestamp);
    return true;
}

/**
 * 删除一条记忆节点并清理孤立边与索引树引用
 */
export function deleteMemory(graph, memoryId) {
    const mem = graph.memories[memoryId];
    if (!mem) return false;

    delete graph.memories[memoryId];

    for (const edgeId of Object.keys(graph.edges)) {
        const edge = graph.edges[edgeId];
        if (edge.sourceId === memoryId || edge.targetId === memoryId) {
            delete graph.edges[edgeId];
        }
    }

    for (const cid of Object.keys(graph.concepts)) {
        const concept = graph.concepts[cid];
        concept.memoryIds = concept.memoryIds.filter((id) => id !== memoryId);
        if (concept.memoryIds.length === 0) {
            delete graph.concepts[cid];
        }
    }

    for (const ceId of Object.keys(graph.conceptEdges || {})) {
        const ce = graph.conceptEdges[ceId];
        ce.memoryIds = (ce.memoryIds || []).filter((id) => id !== memoryId);
        if (ce.memoryIds.length === 0 || !graph.concepts[ce.sourceId] || !graph.concepts[ce.targetId]) {
            delete graph.conceptEdges[ceId];
        }
    }

    rebuildIndexTree(graph);
    graph.updatedAt = Date.now();
    return true;
}

/**
 * 锁定/解锁核心记忆节点（锁定的节点免受楼层遗忘衰减与自动休眠）
 */
export function setMemoryPinned(graph, memoryId, pinned) {
    const mem = graph.memories[memoryId];
    if (!mem) return false;
    mem.pinned = Boolean(pinned);
    if (mem.pinned && mem.status === 'archived') {
        mem.status = 'active';
    }
    graph.updatedAt = Date.now();
    return true;
}

/**
 * 手动休眠或唤醒记忆节点
 */
export function setMemoryArchived(graph, memoryId, archived) {
    const mem = graph.memories[memoryId];
    if (!mem) return false;
    if (archived) {
        if (mem.pinned) return false;
        mem.status = 'archived';
    } else if (mem.status === 'archived') {
        mem.status = 'active';
    }
    graph.updatedAt = Date.now();
    return true;
}

/**
 * 按对话楼层执行遗忘与图谱剪枝：
 * 1. 高频召回节点自动巩固为核心记忆（抗遗忘）；
 * 2. 低重要度、未锁定、且超过 archiveAfterTurns 楼未被召回的日常记忆转入休眠态（archived）；
 * 3. 裁剪已休眠/过时节点上的极低权值共现边，防止长对话图谱膨胀。
 */
export function applyForgettingAndPruning(graph, currentMesId, customOptions = {}) {
    const opts = { ...DEFAULT_ENGINE_OPTIONS, ...customOptions };
    const safeCurrentMesId = Number.isFinite(currentMesId) ? Number(currentMesId) : getMaxMesId(graph);
    const archivedIds = [];
    const consolidatedIds = [];

    for (const mem of Object.values(graph.memories || {})) {
        if (!mem) continue;
        // 1. 高频召回巩固为长期核心记忆
        if (mem.status === 'active' && (mem.recallCount || 0) >= opts.consolidateRecallCount) {
            if (mem.importance < opts.coreImportanceThreshold) {
                mem.importance = clampNumber(opts.coreImportanceThreshold + 0.03, 0.1, 1.0, 0.88);
                consolidatedIds.push(mem.id);
            }
            continue;
        }

        // 2. 非核心、未锁定、长期未触发的活跃记忆进入休眠态
        if (
            mem.status === 'active' &&
            !mem.pinned &&
            mem.importance < 0.75 &&
            (mem.recallCount || 0) < 2
        ) {
            const lastSeenMes = Number.isFinite(mem.lastRecalledMesId) ? mem.lastRecalledMesId : mem.mesId;
            const staleTurns = Math.max(0, safeCurrentMesId - lastSeenMes);
            if (staleTurns >= opts.archiveAfterTurns) {
                mem.status = 'archived';
                archivedIds.push(mem.id);
            }
        }
    }

    // 3. 衰减并裁剪极弱的非语义边
    let prunedEdgeCount = 0;
    for (const edgeId of Object.keys(graph.edges || {})) {
        const edge = graph.edges[edgeId];
        if (!edge || edge.kind === 'semantic') continue;
        const src = graph.memories[edge.sourceId];
        const dst = graph.memories[edge.targetId];
        if (!src || !dst) {
            delete graph.edges[edgeId];
            prunedEdgeCount++;
            continue;
        }
        const bothStale = src.status !== 'active' && dst.status !== 'active';
        if (bothStale && edge.weight < opts.pruneEdgeWeightThreshold * 2) {
            delete graph.edges[edgeId];
            prunedEdgeCount++;
        } else if (edge.weight < opts.pruneEdgeWeightThreshold) {
            delete graph.edges[edgeId];
            prunedEdgeCount++;
        }
    }

    if (archivedIds.length > 0 || prunedEdgeCount > 0 || consolidatedIds.length > 0) {
        graph.updatedAt = Date.now();
    }

    return {
        archivedIds,
        consolidatedIds,
        prunedEdgeCount,
    };
}

/**
 * 删楼 / 重抽（Swipe）回滚同步：
 * 移除所有 mesId > maxValidMesId 的未来记忆节点，并将曾被这些未来节点覆盖的旧记忆恢复为 active。
 */
export function rollbackGraphAfterMesId(graph, maxValidMesId) {
    const limit = Math.max(0, Number(maxValidMesId) || 0);
    const removedIds = new Set();

    for (const [id, mem] of Object.entries(graph.memories || {})) {
        if (mem && mem.mesId > limit) {
            removedIds.add(id);
            delete graph.memories[id];
        }
    }

    if (removedIds.size === 0) {
        const trackRollback = rollbackTracksAfterMesId(graph, limit);
        return { removedIds: [], restoredIds: [], ...trackRollback };
    }

    const restoredIds = [];
    for (const mem of Object.values(graph.memories || {})) {
        if (mem.status === 'superseded' && mem.supersededBy && removedIds.has(mem.supersededBy)) {
            mem.status = 'active';
            mem.supersededBy = null;
            restoredIds.push(mem.id);
        }
    }

    for (const edgeId of Object.keys(graph.edges || {})) {
        const edge = graph.edges[edgeId];
        if (removedIds.has(edge.sourceId) || removedIds.has(edge.targetId)) {
            delete graph.edges[edgeId];
        }
    }

    for (const cid of Object.keys(graph.concepts || {})) {
        const concept = graph.concepts[cid];
        concept.memoryIds = concept.memoryIds.filter((id) => !removedIds.has(id));
        if (concept.memoryIds.length === 0) {
            delete graph.concepts[cid];
        }
    }

    for (const ceId of Object.keys(graph.conceptEdges || {})) {
        const ce = graph.conceptEdges[ceId];
        ce.memoryIds = (ce.memoryIds || []).filter((id) => !removedIds.has(id));
        if ((ce.mesId || 0) > limit && ce.memoryIds.length === 0) {
            delete graph.conceptEdges[ceId];
        } else if (!graph.concepts[ce.sourceId] || !graph.concepts[ce.targetId] || ce.memoryIds.length === 0) {
            delete graph.conceptEdges[ceId];
        }
    }

    const trackRollback = rollbackTracksAfterMesId(graph, limit);
    rebuildIndexTree(graph);
    graph.updatedAt = Date.now();
    return {
        removedIds: Array.from(removedIds),
        restoredIds,
        ...trackRollback,
    };
}

/**
 * 增量将概念节点挂载到高维索引树中
 */
export function mountConceptToIndexTree(graph, concept) {
    if (!graph.indexTree || !graph.indexTree.children) {
        graph.indexTree = createEmptyIndexTree();
    }

    const catKey = CONCEPT_CATEGORIES[concept.category] ? concept.category : 'general';
    const branch = graph.indexTree.children[catKey];
    if (!branch) return;

    if (!branch.conceptIds.includes(concept.id)) {
        branch.conceptIds.push(concept.id);
    }
    branch.memoryCount = countUniqueMemoriesForConcepts(graph, branch.conceptIds);
    graph.indexTree.memoryCount = Object.keys(graph.memories).length;
    concept.treePath = ['root', catKey];
}

/**
 * 重建并重平衡高维索引树（当某一级分支下概念过多时，自动按共现/首字聚出二级子分支）
 */
export function rebuildIndexTree(graph, clusterThreshold = DEFAULT_ENGINE_OPTIONS.treeClusterThreshold) {
    const tree = createEmptyIndexTree();

    for (const concept of Object.values(graph.concepts)) {
        const catKey = CONCEPT_CATEGORIES[concept.category] ? concept.category : 'general';
        const branch = tree.children[catKey];
        if (!branch.conceptIds.includes(concept.id)) {
            branch.conceptIds.push(concept.id);
        }
        concept.treePath = ['root', catKey];
    }

    // 对概念数量超过阈值的顶层维度自动划分二级子索引（核心高频概念 vs 细节概念）
    for (const branch of Object.values(tree.children)) {
        branch.memoryCount = countUniqueMemoriesForConcepts(graph, branch.conceptIds);
        if (branch.conceptIds.length >= clusterThreshold) {
            const coreIds = [];
            const detailIds = [];
            for (const cid of branch.conceptIds) {
                const c = graph.concepts[cid];
                if (c && c.memoryIds.length >= 2) {
                    coreIds.push(cid);
                } else {
                    detailIds.push(cid);
                }
            }
            branch.children = {
                core: {
                    id: `${branch.id}:core`,
                    key: 'core',
                    label: `${branch.label}·核心主线`,
                    level: 2,
                    children: {},
                    conceptIds: coreIds,
                    memoryCount: countUniqueMemoriesForConcepts(graph, coreIds),
                },
                detail: {
                    id: `${branch.id}:detail`,
                    key: 'detail',
                    label: `${branch.label}·细节线索`,
                    level: 2,
                    children: {},
                    conceptIds: detailIds,
                    memoryCount: countUniqueMemoriesForConcepts(graph, detailIds),
                },
            };
            for (const cid of coreIds) {
                if (graph.concepts[cid]) graph.concepts[cid].treePath = ['root', branch.key, 'core'];
            }
            for (const cid of detailIds) {
                if (graph.concepts[cid]) graph.concepts[cid].treePath = ['root', branch.key, 'detail'];
            }
        }
    }

    tree.memoryCount = Object.keys(graph.memories).length;
    graph.indexTree = tree;
    return tree;
}

/**
 * 通过高维索引树定位与查询词相关的分支与概念节点。
 * 同时对原始查询文本直接扫描图中已有概念及其别名（如「保罗教我剑术」直接命中「保罗·格雷拉特」的别名「保罗」），
 * 解决中文无空格长句切分漏召回的问题。
 */
export function routeIndexTree(graph, queryKeywords, rawQueryText = '') {
    const matchedBranches = new Set();
    const matchedConceptIds = new Set();

    const rawLower = String(rawQueryText || '').toLowerCase();
    if (rawLower) {
        for (const concept of Object.values(graph.concepts || {})) {
            const cLower = concept.label.toLowerCase();
            const labelHit = cLower.length >= 2 && rawLower.includes(cLower);
            const aliasHit =
                Array.isArray(concept.aliases) &&
                concept.aliases.some((a) => a.length >= 2 && rawLower.includes(a.toLowerCase()));
            if (labelHit || aliasHit) {
                matchedConceptIds.add(concept.id);
                const path = concept.treePath || ['root', concept.category];
                if (path[1]) matchedBranches.add(path[1]);
            }
        }
    }

    for (const kw of queryKeywords) {
        const resolved = resolveCanonicalConceptInGraph(graph, kw.label);
        if (resolved.cid && graph.concepts[resolved.cid]) {
            matchedConceptIds.add(resolved.cid);
            const concept = graph.concepts[resolved.cid];
            const path = concept.treePath || ['root', concept.category];
            if (path[1]) matchedBranches.add(path[1]);
            continue;
        }

        // 模糊包含匹配（含别名）
        const lower = kw.label.toLowerCase();
        for (const concept of Object.values(graph.concepts)) {
            const cLower = concept.label.toLowerCase();
            const aliasMatched =
                Array.isArray(concept.aliases) &&
                concept.aliases.some((a) => a.toLowerCase() === lower || a.toLowerCase().includes(lower));
            if (aliasMatched || cLower.includes(lower) || (cLower.length >= 2 && lower.includes(cLower))) {
                matchedConceptIds.add(concept.id);
                const path = concept.treePath || ['root', concept.category];
                if (path[1]) matchedBranches.add(path[1]);
            }
        }
    }

    return {
        matchedBranches: Array.from(matchedBranches),
        matchedConceptIds: Array.from(matchedConceptIds),
    };
}

/**
 * 核心召回算法：高维索引树路由 + 0跳直接命中 + 带阻尼2跳激活扩散 + 时序重排 + Token预算截断
 */
export function recallMemories(graph, queryText, customOptions = {}) {
    const opts = { ...DEFAULT_ENGINE_OPTIONS, ...customOptions };
    const now = Number.isFinite(customOptions.now) ? Number(customOptions.now) : Date.now();
    const totalMemories = Object.keys(graph.memories).length;
    if (totalMemories === 0 || !String(queryText || '').trim()) {
        return {
            queryKeywords: [],
            routedBranches: [],
            items: [],
            totalTokens: 0,
        };
    }

    const queryKeywords = extractKeywords(queryText, {
        maxKeywords: 14,
        knownCharacters: opts.knownCharacters || [],
    });

    // 1. 高维索引树粗粒度路由（结合切分词 + 原句直接命中图中已有概念/别名）
    const { matchedBranches, matchedConceptIds } = routeIndexTree(graph, queryKeywords, queryText);
    if (matchedConceptIds.length === 0) {
        return {
            queryKeywords: queryKeywords.map((k) => k.label),
            routedBranches: [],
            items: [],
            totalTokens: 0,
        };
    }

    // 2. 0跳直接激活：结合概念 IDF 阻尼、记忆重要度、楼层遗忘衰减与核心锁定保护
    const currentMesId = Number.isFinite(customOptions.currentMesId)
        ? Number(customOptions.currentMesId)
        : getMaxMesId(graph);
    const includeArchived = customOptions.includeArchived === true;

    const scoreMap = new Map(); // memoryId -> { score, hop, reasons: Set<string>, viaEdges: Set<string> }
    for (const cid of matchedConceptIds) {
        const concept = graph.concepts[cid];
        if (!concept) continue;
        const idf = computeConceptIdf(concept.memoryIds.length, totalMemories);

        for (const memId of concept.memoryIds) {
            const mem = graph.memories[memId];
            if (!mem) continue;
            if (mem.status === 'archived' && !includeArchived) continue;
            const statusFactor = mem.status === 'superseded' ? opts.supersededPenalty : 1.0;
            const turnDecay = computeMemoryTurnDecay(mem, currentMesId, opts);
            const pinBoost = mem.pinned ? 1.2 : 1.0;
            const contribution = idf * (0.5 + mem.importance * 0.5) * statusFactor * turnDecay * pinBoost;

            const entry = scoreMap.get(memId) || {
                score: 0,
                hop: 0,
                reasons: new Set(),
                viaEdges: new Set(),
            };
            entry.score += contribution;
            entry.reasons.add(`直连:${concept.label}`);
            scoreMap.set(memId, entry);
        }
    }

    // 2.5 在底层关键词网络（conceptEdges）上执行真实思维扩散，提取带完整语句 fact 的语义联想链
    const conceptAdj = buildConceptAdjacency(graph);
    const conceptActivation = new Map();
    const activatedChains = [];
    const seenConceptEdges = new Set();

    for (const cid of matchedConceptIds) {
        const c = graph.concepts[cid];
        if (!c) continue;
        conceptActivation.set(cid, {
            energy: computeConceptIdf(c.memoryIds.length, totalMemories),
            hop: 0,
        });
    }

    let conceptFrontier = new Map();
    for (const [cid, info] of conceptActivation.entries()) {
        conceptFrontier.set(cid, info.energy);
    }

    for (let hop = 1; hop <= opts.maxHops; hop++) {
        const nextConceptFrontier = new Map();
        const hopFactor = Math.pow(opts.hopDecay, hop);

        for (const [sourceCid, sourceEnergy] of conceptFrontier.entries()) {
            const neighbors = conceptAdj.get(sourceCid) || [];
            if (neighbors.length === 0) continue;
            const degreeDamping =
                neighbors.length > opts.hubDegreeThreshold
                    ? opts.hubDegreeThreshold / neighbors.length
                    : 1.0;

            for (const { targetCid, edge } of neighbors) {
                const targetConcept = graph.concepts[targetCid];
                const sourceConcept = graph.concepts[sourceCid];
                if (!targetConcept || !sourceConcept) continue;

                const normalizedW = Math.min(1.8, edge.weight) / 1.5;
                const propagated = sourceEnergy * hopFactor * normalizedW * degreeDamping;
                if (propagated < opts.minScore * 0.4) continue;

                if (!seenConceptEdges.has(edge.id)) {
                    seenConceptEdges.add(edge.id);
                    activatedChains.push({
                        edgeId: edge.id,
                        fromLabel: sourceConcept.label,
                        toLabel: targetConcept.label,
                        label: edge.label,
                        fact: edge.fact,
                        weight: edge.weight,
                        score: Number(propagated.toFixed(4)),
                        hop,
                        memoryIds: edge.memoryIds || [],
                    });
                }

                // 将底层关键词扩散的能量反向注入到关联的完整记忆事件节点中
                for (const memId of edge.memoryIds || []) {
                    const mem = graph.memories[memId];
                    if (!mem || (mem.status === 'archived' && !includeArchived)) continue;
                    const statusFactor = mem.status === 'superseded' ? opts.supersededPenalty : 1.0;
                    const turnDecay = computeMemoryTurnDecay(mem, currentMesId, opts);
                    const delta = propagated * statusFactor * turnDecay;
                    const existing = scoreMap.get(memId);
                    const reasonText = `${hop}跳词网(${sourceConcept.label}→${targetConcept.label}:${edge.label})`;
                    if (!existing) {
                        scoreMap.set(memId, {
                            score: delta,
                            hop,
                            reasons: new Set([reasonText]),
                            viaEdges: new Set(),
                        });
                    } else {
                        existing.score += delta * 0.6;
                        existing.reasons.add(reasonText);
                    }
                }

                const prevTarget = conceptActivation.get(targetCid);
                if (!prevTarget) {
                    conceptActivation.set(targetCid, { energy: propagated, hop });
                    nextConceptFrontier.set(targetCid, propagated);
                } else {
                    prevTarget.energy += propagated;
                }
            }
        }

        if (nextConceptFrontier.size === 0) break;
        conceptFrontier = nextConceptFrontier;
    }

    activatedChains.sort((a, b) => b.score - a.score || b.weight - a.weight);

    // 构建记忆事件邻接表（仅在本次召回中计算，O(E)）
    const adjacency = buildAdjacency(graph);

    // 3. 带阻尼多跳激活扩散（Spreading Activation）
    let frontier = new Map();
    for (const [memId, entry] of scoreMap.entries()) {
        frontier.set(memId, entry.score);
    }

    for (let hop = 1; hop <= opts.maxHops; hop++) {
        const nextFrontier = new Map();
        const hopFactor = Math.pow(opts.hopDecay, hop);

        for (const [sourceId, sourceEnergy] of frontier.entries()) {
            const neighbors = adjacency.get(sourceId) || [];
            if (neighbors.length === 0) continue;

            // 枢纽节点度惩罚：防止单条连接过多边的节点淹没扩散
            const degreeDamping =
                neighbors.length > opts.hubDegreeThreshold
                    ? opts.hubDegreeThreshold / neighbors.length
                    : 1.0;

            for (const { targetId, edge } of neighbors) {
                const targetMem = graph.memories[targetId];
                if (!targetMem) continue;
                if (targetMem.status === 'archived' && !includeArchived) continue;

                const timeDecay = computeEdgeTimeDecay(edge.lastActivatedAt, now, opts.edgeDecayHalfLifeDays);
                const turnDecay = computeMemoryTurnDecay(targetMem, currentMesId, opts);
                const normalizedEdgeWeight = Math.min(1.5, edge.weight) / 1.5;
                const statusFactor = targetMem.status === 'superseded' ? opts.supersededPenalty : 1.0;
                const pinBoost = targetMem.pinned ? 1.15 : 1.0;
                const propagated =
                    sourceEnergy *
                    hopFactor *
                    normalizedEdgeWeight *
                    timeDecay *
                    turnDecay *
                    degreeDamping *
                    statusFactor *
                    pinBoost;

                if (propagated < opts.minScore * 0.5) continue;

                const existing = scoreMap.get(targetId);
                if (!existing) {
                    scoreMap.set(targetId, {
                        score: propagated,
                        hop,
                        reasons: new Set([`${hop}跳联想(${edge.label})`]),
                        viaEdges: new Set([edge.id]),
                    });
                } else {
                    existing.score += propagated;
                    existing.reasons.add(`${hop}跳联想(${edge.label})`);
                    existing.viaEdges.add(edge.id);
                }

                nextFrontier.set(targetId, (nextFrontier.get(targetId) || 0) + propagated);
            }
        }

        if (nextFrontier.size === 0) break;
        frontier = nextFrontier;
    }

    // 4. 按综合激活得分排序，并使用「联想保底配额」在 Token 预算内截断：
    // 防止 0 跳直接命中吃光全部预算而挤死 1~2 跳思维扩散记忆；若某一方有剩余预算，自动回填不浪费。
    const ranked = Array.from(scoreMap.entries())
        .filter(([, info]) => info.score >= opts.minScore)
        .map(([memId, info]) => ({
            memory: graph.memories[memId],
            score: Number(info.score.toFixed(4)),
            hop: info.hop,
            reasons: Array.from(info.reasons),
            viaEdgeIds: Array.from(info.viaEdges),
        }))
        .sort((a, b) => b.score - a.score || b.memory.mesId - a.memory.mesId);

    const directCandidates = ranked.filter((item) => item.hop === 0);
    const associativeCandidates = ranked.filter((item) => item.hop > 0);
    const reserveRatio = clampNumber(opts.associativeReserveRatio, 0, 0.7, 0.4);
    const directSoftCap =
        associativeCandidates.length > 0
            ? Math.floor(opts.maxTokens * (1 - reserveRatio))
            : opts.maxTokens;

    const selected = [];
    const selectedIds = new Set();
    let totalTokens = 0;

    const tryAdd = (item, budgetLimit) => {
        if (selected.length >= opts.maxResults || selectedIds.has(item.memory.id)) return false;
        const lineTokens = estimateTokens(item.memory.summary) + 18;
        if (selected.length > 0 && totalTokens + lineTokens > budgetLimit) {
            return false;
        }
        selected.push(item);
        selectedIds.add(item.memory.id);
        totalTokens += lineTokens;
        return true;
    };

    // 第 1 轮：先按 60% 软上限装入高分 0 跳直接记忆
    for (const item of directCandidates) {
        tryAdd(item, directSoftCap);
    }
    // 第 2 轮：把预留的 40%（及 0 跳未用完的预算）优先供给 1~2 跳联想扩散记忆
    for (const item of associativeCandidates) {
        tryAdd(item, opts.maxTokens);
    }
    // 第 3 轮：若总预算仍有空余，按全局得分回填剩余候选（零浪费）
    for (const item of ranked) {
        tryAdd(item, opts.maxTokens);
    }

    // 5. 强化被激活记忆、事件邻边与底层关键词邻边（用进废退）
    if (opts.reinforce !== false) {
        for (const chain of activatedChains.slice(0, 6)) {
            const ce = graph.conceptEdges?.[chain.edgeId];
            if (ce) {
                ce.weight = clampNumber(ce.weight + opts.reinforcementBoost, 0.05, opts.maxEdgeWeight, ce.weight);
                ce.lastActivatedAt = now;
                ce.activationCount = (ce.activationCount || 1) + 1;
            }
        }
        for (const item of selected) {
            item.memory.recallCount = (item.memory.recallCount || 0) + 1;
            item.memory.lastRecalledAt = now;
            item.memory.lastRecalledMesId = Math.max(item.memory.lastRecalledMesId || 0, currentMesId);
            if (
                item.memory.recallCount >= opts.consolidateRecallCount &&
                item.memory.importance < opts.coreImportanceThreshold
            ) {
                item.memory.importance = clampNumber(opts.coreImportanceThreshold + 0.03, 0.1, 1.0, 0.88);
            }
            for (const edgeId of item.viaEdgeIds) {
                const edge = graph.edges[edgeId];
                if (edge) {
                    edge.weight = clampNumber(
                        edge.weight + opts.reinforcementBoost,
                        0.05,
                        opts.maxEdgeWeight,
                        edge.weight
                    );
                    edge.lastActivatedAt = now;
                    edge.activationCount = (edge.activationCount || 0) + 1;
                }
            }
        }
    }

    // 6. 最终按楼层时间线正序排列，避免时序错乱
    selected.sort((a, b) => a.memory.mesId - b.memory.mesId || a.memory.timestamp - b.memory.timestamp);

    return {
        queryKeywords: queryKeywords.map((k) => k.label),
        routedBranches: matchedBranches.map((k) => CONCEPT_CATEGORIES[k] || k),
        items: selected,
        activatedChains: activatedChains.slice(0, 6),
        totalTokens,
    };
}

/**
 * 将召回结果格式化为可直接注入 SillyTavern 提示词的轻量记忆块。
 * 同时输出「关键词思维扩散链（含每条边承载的完整语义句 fact）」与「关联完整记忆（按时间线排序）」。
 */
export function formatRecallPrompt(recallResult, graph = null) {
    const hasItems = recallResult && Array.isArray(recallResult.items) && recallResult.items.length > 0;
    const hasChains =
        recallResult && Array.isArray(recallResult.activatedChains) && recallResult.activatedChains.length > 0;
    if (!hasItems && !hasChains) {
        return '';
    }

    const lines = [];
    if (hasChains) {
        lines.push('[关键词思维扩散链（底层概念邻边推理）]');
        const seenFacts = new Set();
        for (const chain of recallResult.activatedChains.slice(0, 5)) {
            const factPart = chain.fact && !seenFacts.has(chain.fact) ? `：${chain.fact}` : '';
            if (chain.fact) seenFacts.add(chain.fact);
            lines.push(
                `- (${chain.hop}跳 w=${chain.weight.toFixed(1)}) ${chain.fromLabel} —[${chain.label}]→ ${chain.toLabel}${factPart}`
            );
        }
    }

    if (hasItems) {
        if (lines.length > 0) lines.push('');
        const supersededByMap = new Map();
        if (graph && graph.memories) {
            for (const mem of Object.values(graph.memories)) {
                if (mem.status === 'superseded' && mem.supersededBy) {
                    if (!supersededByMap.has(mem.supersededBy)) {
                        supersededByMap.set(mem.supersededBy, []);
                    }
                    supersededByMap.get(mem.supersededBy).push(mem);
                }
            }
        }

        lines.push('[关联记忆网（按时间线排序，优先采信最新状态）]');
        for (const item of recallResult.items) {
            const m = item.memory;
            const statusTag = m.status === 'superseded' ? '[已过时参考]' : m.pinned ? '[核心锁定]' : '';
            const hopTag = item.hop === 0 ? '直接记忆' : `${item.hop}跳联想`;
            const hint = item.reasons.slice(0, 2).join('，');
            let line = `- (#${m.mesId} ${hopTag}${statusTag}) ${m.summary} 【线索：${hint}】`;

            const replacedList = supersededByMap.get(m.id);
            if (replacedList && replacedList.length > 0 && m.status === 'active') {
                const oldBrief = replacedList
                    .map((old) => `#${old.mesId}:${old.summary.slice(0, 32)}`)
                    .join('；');
                line += ` 【状态已更新，取代旧记忆：${oldBrief}】`;
            }
            lines.push(line);
        }
    }
    return lines.join('\n');
}

export function getGraphStats(graph) {
    const memories = Object.values(graph.memories || {});
    const activeMemories = memories.filter((m) => m.status === 'active').length;
    const archivedMemories = memories.filter((m) => m.status === 'archived').length;
    const supersededMemories = memories.filter((m) => m.status === 'superseded').length;
    const pinnedMemories = memories.filter((m) => m.pinned === true).length;
    const concepts = Object.keys(graph.concepts || {}).length;
    const edges = Object.keys(graph.edges || {}).length;
    const conceptEdges = Object.keys(graph.conceptEdges || {}).length;
    const activeBranches = Object.values(graph.indexTree?.children || {}).filter(
        (b) => Array.isArray(b.conceptIds) && b.conceptIds.length > 0
    ).length;

    const relationshipsCount = Object.keys(graph.relationships || {}).length;
    const openPlotThreads = Object.values(graph.plotThreads || {}).filter((t) => t.status === 'open').length;

    return {
        totalMemories: memories.length,
        activeMemories,
        archivedMemories,
        supersededMemories,
        pinnedMemories,
        totalConcepts: concepts,
        totalEdges: edges,
        totalConceptEdges: conceptEdges,
        activeBranches,
        relationshipsCount,
        openPlotThreads,
    };
}

function upsertEdge(graph, { sourceId, targetId, kind, label, weightDelta, sharedConcepts, timestamp }) {
    const edgeId = makeEdgeId(sourceId, targetId, kind);
    const existing = graph.edges[edgeId];
    if (existing) {
        existing.weight = clampNumber(existing.weight + weightDelta, 0.05, 5.0, existing.weight);
        existing.lastActivatedAt = timestamp;
        existing.activationCount = (existing.activationCount || 1) + 1;
        if (sharedConcepts && sharedConcepts.length > 0) {
            existing.sharedConcepts = Array.from(new Set([...existing.sharedConcepts, ...sharedConcepts]));
            if (kind === 'cooccur') {
                existing.label = `关联:${existing.sharedConcepts.slice(0, 3).join('/')}`;
            }
        } else if (label) {
            existing.label = label;
        }
        return existing;
    }

    const [a, b] = [sourceId, targetId].sort();
    const edge = {
        id: edgeId,
        sourceId: a,
        targetId: b,
        label: label || '关联',
        kind,
        weight: clampNumber(weightDelta, 0.1, 5.0, 0.4),
        sharedConcepts: Array.isArray(sharedConcepts) ? sharedConcepts : [],
        createdAt: timestamp,
        lastActivatedAt: timestamp,
        activationCount: 1,
    };
    graph.edges[edgeId] = edge;
    return edge;
}

function buildAdjacency(graph) {
    const adj = new Map();
    for (const edge of Object.values(graph.edges)) {
        if (!adj.has(edge.sourceId)) adj.set(edge.sourceId, []);
        if (!adj.has(edge.targetId)) adj.set(edge.targetId, []);
        adj.get(edge.sourceId).push({ targetId: edge.targetId, edge });
        adj.get(edge.targetId).push({ targetId: edge.sourceId, edge });
    }
    return adj;
}

function buildConceptAdjacency(graph) {
    const adj = new Map();
    for (const edge of Object.values(graph.conceptEdges || {})) {
        if (!adj.has(edge.sourceId)) adj.set(edge.sourceId, []);
        if (!adj.has(edge.targetId)) adj.set(edge.targetId, []);
        adj.get(edge.sourceId).push({ targetCid: edge.targetId, edge });
        adj.get(edge.targetId).push({ targetCid: edge.sourceId, edge });
    }
    return adj;
}

function computeEdgeTimeDecay(lastActivatedAt, now, halfLifeDays) {
    if (!Number.isFinite(lastActivatedAt) || lastActivatedAt <= 0 || halfLifeDays <= 0) {
        return 1.0;
    }
    const elapsedDays = Math.max(0, (now - lastActivatedAt) / (1000 * 60 * 60 * 24));
    // 保留 0.35 的底线，确保核心远古伏笔仍可通过强关键词触发
    return 0.35 + 0.65 * Math.pow(0.5, elapsedDays / halfLifeDays);
}

function computeMemoryTurnDecay(memory, currentMesId, opts) {
    // 锁定节点或高重要度核心记忆免受楼层遗忘衰减
    if (memory.pinned || memory.importance >= opts.coreImportanceThreshold) {
        return 1.0;
    }
    const halfLife = Number(opts.turnDecayHalfLife) || 60;
    if (halfLife <= 0 || !Number.isFinite(currentMesId)) {
        return 1.0;
    }
    const lastSeen = Number.isFinite(memory.lastRecalledMesId) ? memory.lastRecalledMesId : memory.mesId;
    const elapsedTurns = Math.max(0, currentMesId - lastSeen);
    return 0.3 + 0.7 * Math.pow(0.5, elapsedTurns / halfLife);
}

function getMaxMesId(graph) {
    let max = 0;
    for (const mem of Object.values(graph?.memories || {})) {
        if (mem && Number.isFinite(mem.mesId) && mem.mesId > max) {
            max = mem.mesId;
        }
    }
    return max;
}

function countUniqueMemoriesForConcepts(graph, conceptIds) {
    const set = new Set();
    for (const cid of conceptIds) {
        const c = graph.concepts[cid];
        if (!c) continue;
        for (const memId of c.memoryIds) {
            if (graph.memories[memId]) set.add(memId);
        }
    }
    return set.size;
}

function inferMemoryCategory(extracted) {
    const counts = new Map();
    for (const item of extracted) {
        if (!item.category || item.category === 'general') continue;
        counts.set(item.category, (counts.get(item.category) || 0) + 1);
    }
    let best = 'plot';
    let max = 0;
    for (const [cat, count] of counts.entries()) {
        if (count > max) {
            best = cat;
            max = count;
        }
    }
    return best;
}
