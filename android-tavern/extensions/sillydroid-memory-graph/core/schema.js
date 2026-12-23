/**
 * SillyDroid Memory Graph — 数据结构定义与校验
 *
 * 架构：
 * - 底层记忆网络（二部图 + 关联边）：
 *   - memories: 事件/记忆节点（含楼层 mesId、时间、重要度、active/superseded 状态）
 *   - concepts: 关键词/概念节点（连接多条记忆，用于计算 IDF 防止高频词枢纽爆炸）
 *   - edges:    记忆间邻边（含语义标识 label、记忆强度权值 weight、共享概念）
 * - 高维索引树（indexTree）：
 *   - 顶层维度（人物/地点/物品/剧情线/世界观/情绪/通用）-> 子聚类 -> 概念节点 ID
 */

export const MEMORY_GRAPH_SCHEMA_VERSION = 1;

export const CONCEPT_CATEGORIES = Object.freeze({
    character: '人物',
    location: '地点',
    item: '物品',
    plot: '剧情线',
    world: '世界观',
    emotion: '情绪',
    general: '通用概念',
});

export function createEmptyIndexTree() {
    const children = {};
    for (const [key, label] of Object.entries(CONCEPT_CATEGORIES)) {
        children[key] = {
            id: `cat:${key}`,
            key,
            label,
            level: 1,
            children: {},
            conceptIds: [],
            memoryCount: 0,
        };
    }

    return {
        id: 'root',
        key: 'root',
        label: '记忆索引根',
        level: 0,
        children,
        conceptIds: [],
        memoryCount: 0,
    };
}

export function createEmptyGraph(meta = {}) {
    return {
        schemaVersion: MEMORY_GRAPH_SCHEMA_VERSION,
        updatedAt: Date.now(),
        meta: {
            characterName: String(meta.characterName || ''),
            chatId: String(meta.chatId || ''),
        },
        nextSeq: 1,
        memories: {},
        concepts: {},
        edges: {},
        conceptEdges: {},
        relationships: {},
        plotThreads: {},
        indexTree: createEmptyIndexTree(),
    };
}

export function normalizeGraph(raw) {
    if (!raw || typeof raw !== 'object') {
        return createEmptyGraph();
    }

    const base = createEmptyGraph(raw.meta || {});
    base.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
    base.nextSeq = Number.isInteger(raw.nextSeq) && raw.nextSeq > 0 ? raw.nextSeq : 1;

    if (raw.memories && typeof raw.memories === 'object') {
        for (const [id, m] of Object.entries(raw.memories)) {
            if (!m || typeof m !== 'object' || !String(m.summary || '').trim()) continue;
            const normalizedStatus =
                m.status === 'superseded' || m.status === 'archived' ? m.status : 'active';
            const mesId = Number.isFinite(m.mesId) ? Number(m.mesId) : 0;
            base.memories[id] = {
                id,
                summary: String(m.summary).trim(),
                mesId,
                timestamp: Number.isFinite(m.timestamp) ? Number(m.timestamp) : Date.now(),
                importance: clampNumber(m.importance, 0.1, 1.0, 0.6),
                status: normalizedStatus,
                pinned: m.pinned === true,
                supersededBy: m.supersededBy ? String(m.supersededBy) : null,
                keywords: Array.isArray(m.keywords) ? m.keywords.map(String).filter(Boolean) : [],
                conceptIds: Array.isArray(m.conceptIds) ? m.conceptIds.map(String).filter(Boolean) : [],
                category: CONCEPT_CATEGORIES[m.category] ? m.category : 'plot',
                recallCount: Number.isFinite(m.recallCount) ? Number(m.recallCount) : 0,
                lastRecalledAt: Number.isFinite(m.lastRecalledAt) ? Number(m.lastRecalledAt) : 0,
                lastRecalledMesId: Number.isFinite(m.lastRecalledMesId) ? Number(m.lastRecalledMesId) : mesId,
            };
        }
    }

    if (raw.concepts && typeof raw.concepts === 'object') {
        for (const [id, c] of Object.entries(raw.concepts)) {
            if (!c || typeof c !== 'object' || !String(c.label || '').trim()) continue;
            base.concepts[id] = {
                id,
                label: String(c.label).trim(),
                aliases: Array.isArray(c.aliases) ? Array.from(new Set(c.aliases.map(String).filter(Boolean))) : [],
                category: CONCEPT_CATEGORIES[c.category] ? c.category : 'general',
                memoryIds: Array.isArray(c.memoryIds) ? Array.from(new Set(c.memoryIds.map(String))) : [],
                treePath: Array.isArray(c.treePath) ? c.treePath.map(String) : ['root', c.category || 'general'],
            };
        }
    }

    if (raw.edges && typeof raw.edges === 'object') {
        for (const [id, e] of Object.entries(raw.edges)) {
            if (!e || typeof e !== 'object' || !e.sourceId || !e.targetId) continue;
            if (!base.memories[e.sourceId] || !base.memories[e.targetId]) continue;
            base.edges[id] = {
                id,
                sourceId: String(e.sourceId),
                targetId: String(e.targetId),
                label: String(e.label || '关联').trim(),
                kind: e.kind === 'semantic' ? 'semantic' : 'cooccur',
                weight: clampNumber(e.weight, 0.05, 5.0, 0.5),
                sharedConcepts: Array.isArray(e.sharedConcepts) ? e.sharedConcepts.map(String) : [],
                createdAt: Number.isFinite(e.createdAt) ? Number(e.createdAt) : Date.now(),
                lastActivatedAt: Number.isFinite(e.lastActivatedAt) ? Number(e.lastActivatedAt) : Date.now(),
                activationCount: Number.isFinite(e.activationCount) ? Number(e.activationCount) : 1,
            };
        }
    }

    if (raw.conceptEdges && typeof raw.conceptEdges === 'object') {
        for (const [id, ce] of Object.entries(raw.conceptEdges)) {
            if (!ce || typeof ce !== 'object' || !ce.sourceId || !ce.targetId) continue;
            if (!base.concepts[ce.sourceId] || !base.concepts[ce.targetId]) continue;
            base.conceptEdges[id] = {
                id,
                sourceId: String(ce.sourceId),
                targetId: String(ce.targetId),
                label: String(ce.label || '语义关联').trim(),
                fact: String(ce.fact || '').trim(),
                kind: ce.kind === 'triple' ? 'triple' : 'cooccur',
                weight: clampNumber(ce.weight, 0.05, 5.0, 0.6),
                memoryIds: Array.isArray(ce.memoryIds) ? Array.from(new Set(ce.memoryIds.map(String))) : [],
                mesId: Number.isFinite(ce.mesId) ? Number(ce.mesId) : 0,
                createdAt: Number.isFinite(ce.createdAt) ? Number(ce.createdAt) : Date.now(),
                lastActivatedAt: Number.isFinite(ce.lastActivatedAt) ? Number(ce.lastActivatedAt) : Date.now(),
                activationCount: Number.isFinite(ce.activationCount) ? Number(ce.activationCount) : 1,
            };
        }
    }

    if (raw.relationships && typeof raw.relationships === 'object') {
        for (const [charKey, rel] of Object.entries(raw.relationships)) {
            if (!rel || typeof rel !== 'object') continue;
            const character = String(rel.character || charKey).trim();
            if (!character) continue;
            base.relationships[character] = {
                character,
                baseTrust: clampNumber(rel.baseTrust, -100, 100, 0),
                baseAffection: clampNumber(rel.baseAffection, -100, 100, 0),
                baseBond: clampNumber(rel.baseBond, 0, 100, 0),
                trust: clampNumber(rel.trust, -100, 100, 0),
                affection: clampNumber(rel.affection, -100, 100, 0),
                bond: clampNumber(rel.bond, 0, 100, 0),
                stage: String(rel.stage || '陌生'),
                milestones: Array.isArray(rel.milestones)
                    ? rel.milestones
                          .filter((m) => m && typeof m === 'object')
                          .map((m) => ({
                              mesId: Number.isFinite(m.mesId) ? Number(m.mesId) : 0,
                              memoryId: m.memoryId ? String(m.memoryId) : null,
                              trustDelta: Number(m.trustDelta) || 0,
                              affectionDelta: Number(m.affectionDelta) || 0,
                              bondDelta: Number(m.bondDelta) || 0,
                              reason: String(m.reason || '').trim(),
                              timestamp: Number.isFinite(m.timestamp) ? Number(m.timestamp) : Date.now(),
                          }))
                    : [],
                updatedAt: Number.isFinite(rel.updatedAt) ? Number(rel.updatedAt) : Date.now(),
            };
        }
    }

    if (raw.plotThreads && typeof raw.plotThreads === 'object') {
        for (const [id, pt] of Object.entries(raw.plotThreads)) {
            if (!pt || typeof pt !== 'object' || !String(pt.title || '').trim()) continue;
            base.plotThreads[id] = {
                id,
                title: String(pt.title).trim(),
                description: String(pt.description || '').trim(),
                status: pt.status === 'resolved' ? 'resolved' : 'open',
                importance: clampNumber(pt.importance, 0.1, 1.0, 0.7),
                openedMesId: Number.isFinite(pt.openedMesId) ? Number(pt.openedMesId) : 0,
                openedMemoryId: pt.openedMemoryId ? String(pt.openedMemoryId) : null,
                resolvedMesId: Number.isFinite(pt.resolvedMesId) ? Number(pt.resolvedMesId) : null,
                resolvedMemoryId: pt.resolvedMemoryId ? String(pt.resolvedMemoryId) : null,
                resolution: pt.resolution ? String(pt.resolution).trim() : null,
                updatedAt: Number.isFinite(pt.updatedAt) ? Number(pt.updatedAt) : Date.now(),
            };
        }
    }

    if (raw.indexTree && typeof raw.indexTree === 'object' && raw.indexTree.children) {
        base.indexTree = raw.indexTree;
    }

    return base;
}

export function clampNumber(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
}

export function makeConceptId(label) {
    return `c:${String(label || '').trim().toLowerCase()}`;
}

export function makeEdgeId(sourceId, targetId, kind = 'cooccur') {
    const [a, b] = [String(sourceId), String(targetId)].sort();
    return `e:${kind}:${a}::${b}`;
}

export function makeConceptEdgeId(sourceConceptId, targetConceptId) {
    const [a, b] = [String(sourceConceptId), String(targetConceptId)].sort();
    return `ce:${a}::${b}`;
}

export function estimateTokens(text) {
    const str = String(text || '');
    if (!str) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code >= 0x4e00 && code <= 0x9fff) {
            cjk++;
        } else {
            other++;
        }
    }
    return Math.ceil(cjk * 1.1 + other / 3.8);
}
