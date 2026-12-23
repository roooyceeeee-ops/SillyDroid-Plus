/**
 * SillyDroid Memory Graph — 角色亲密度路线 (Relationship Track) 与伏笔追踪线 (Plot Threads)
 *
 * 特点：
 * - 角色亲密度采用三维指标：信任度 (trust: -100..100)、亲密好感 (affection: -100..100)、羁绊深度 (bond: 0..100)
 * - 内置单次变动限幅 (±15) 与高分段边际递减，防止 AI 数值膨胀/瞬间满好感
 * - 每次变动绑定 memoryId 与 mesId，支持删楼/重抽（Swipe）精准回滚重算
 * - 伏笔追踪线支持 open / resolved 生命周期管理，同样支持删楼回滚
 */

import { clampNumber } from './schema.js';

const MAX_SINGLE_DELTA = 15;

export function resolveRelationshipStage(trust, affection, bond) {
    if (trust <= -45 || affection <= -45) {
        return bond >= 40 ? '爱恨交织·宿敌' : '敌对';
    }
    if (trust <= -15 || affection <= -15) {
        return '戒备疏离';
    }
    if (affection >= 75 && trust >= 65 && bond >= 60) {
        return '挚爱·生死羁绊';
    }
    if (affection >= 55 && trust >= 45) {
        return '暧昧升温';
    }
    if (trust >= 45 && bond >= 35) {
        return '深度信赖';
    }
    if (affection >= 20 || trust >= 20 || bond >= 20) {
        return '熟识友好';
    }
    return '初识陌生';
}

export function applyDiminishingDelta(currentValue, rawDelta, minVal, maxVal) {
    const clampedDelta = clampNumber(rawDelta, -MAX_SINGLE_DELTA, MAX_SINGLE_DELTA, 0);
    if (clampedDelta === 0) return 0;

    // 越接近边界（±100），正向或负向继续推进的幅度按边际递减，避免瞬间满值
    let effective = clampedDelta;
    if (clampedDelta > 0 && currentValue > 0) {
        const headroomRatio = Math.max(0.2, (maxVal - currentValue) / maxVal);
        effective = clampedDelta * headroomRatio;
    } else if (clampedDelta < 0 && currentValue < 0 && minVal < 0) {
        const headroomRatio = Math.max(0.2, (currentValue - minVal) / Math.abs(minVal));
        effective = clampedDelta * headroomRatio;
    }

    const rounded = Math.round(effective * 10) / 10;
    const next = clampNumber(currentValue + rounded, minVal, maxVal, currentValue);
    return Math.round((next - currentValue) * 10) / 10;
}

export function ensureRelationship(graph, characterName) {
    const name = String(characterName || '').trim();
    if (!name) return null;
    if (!graph.relationships) graph.relationships = {};
    if (!graph.relationships[name]) {
        graph.relationships[name] = {
            character: name,
            baseTrust: 0,
            baseAffection: 0,
            baseBond: 0,
            trust: 0,
            affection: 0,
            bond: 0,
            stage: resolveRelationshipStage(0, 0, 0),
            milestones: [],
            updatedAt: Date.now(),
        };
    }
    return graph.relationships[name];
}

/**
 * 更新指定角色的亲密度三维指标，并追加一条绑定 memoryId 的转折里程碑。
 */
export function updateRelationship(graph, change, meta = {}) {
    const rel = ensureRelationship(graph, change?.character);
    if (!rel) return null;

    const trustApplied = applyDiminishingDelta(rel.trust, change.trustDelta || 0, -100, 100);
    const affectionApplied = applyDiminishingDelta(rel.affection, change.affectionDelta || 0, -100, 100);
    // 共同经历（无论是甜蜜还是冲突）只要有显著互动都会温和增加羁绊深度
    const rawBondDelta =
        Number.isFinite(change.bondDelta) && change.bondDelta !== 0
            ? change.bondDelta
            : Math.min(6, Math.round((Math.abs(trustApplied) + Math.abs(affectionApplied)) * 0.25));
    const bondApplied = applyDiminishingDelta(rel.bond, rawBondDelta, 0, 100);

    if (trustApplied === 0 && affectionApplied === 0 && bondApplied === 0) {
        return { relationship: rel, milestone: null };
    }

    rel.trust = Math.round(clampNumber(rel.trust + trustApplied, -100, 100, rel.trust) * 10) / 10;
    rel.affection = Math.round(clampNumber(rel.affection + affectionApplied, -100, 100, rel.affection) * 10) / 10;
    rel.bond = Math.round(clampNumber(rel.bond + bondApplied, 0, 100, rel.bond) * 10) / 10;
    rel.stage = resolveRelationshipStage(rel.trust, rel.affection, rel.bond);
    rel.updatedAt = Number.isFinite(meta.timestamp) ? Number(meta.timestamp) : Date.now();

    const milestone = {
        mesId: Number.isFinite(meta.mesId) ? Number(meta.mesId) : 0,
        memoryId: meta.memoryId ? String(meta.memoryId) : null,
        trustDelta: trustApplied,
        affectionDelta: affectionApplied,
        bondDelta: bondApplied,
        reason: String(change.reason || '剧情互动').trim(),
        timestamp: rel.updatedAt,
    };
    rel.milestones.push(milestone);
    graph.updatedAt = rel.updatedAt;

    return { relationship: rel, milestone };
}

/**
 * 新增一条未回收伏笔 / 悬念线索
 */
export function openPlotThread(graph, input, meta = {}) {
    const title = String(input?.title || '').trim();
    if (!title) return null;
    if (!graph.plotThreads) graph.plotThreads = {};

    // 同标题未回收伏笔去重
    const existing = Object.values(graph.plotThreads).find(
        (t) => t.status === 'open' && t.title.toLowerCase() === title.toLowerCase()
    );
    if (existing) {
        if (input.description && !existing.description) {
            existing.description = String(input.description).trim();
        }
        return existing;
    }

    const now = Number.isFinite(meta.timestamp) ? Number(meta.timestamp) : Date.now();
    const id = String(input.id || `t:${graph.nextSeq++}`);
    const thread = {
        id,
        title,
        description: String(input.description || '').trim(),
        status: 'open',
        importance: clampNumber(input.importance, 0.1, 1.0, 0.75),
        openedMesId: Number.isFinite(meta.mesId) ? Number(meta.mesId) : 0,
        openedMemoryId: meta.memoryId ? String(meta.memoryId) : null,
        resolvedMesId: null,
        resolvedMemoryId: null,
        resolution: null,
        updatedAt: now,
    };
    graph.plotThreads[id] = thread;
    graph.updatedAt = now;
    return thread;
}

/**
 * 标记某条伏笔已回收/揭晓
 */
export function resolvePlotThread(graph, threadIdOrTitle, resolution = '', meta = {}) {
    if (!graph.plotThreads) return null;
    const key = String(threadIdOrTitle || '').trim();
    if (!key) return null;

    let target = graph.plotThreads[key];
    if (!target) {
        target = Object.values(graph.plotThreads).find(
            (t) => t.status === 'open' && t.title.toLowerCase() === key.toLowerCase()
        );
    }
    if (!target) return null;

    const now = Number.isFinite(meta.timestamp) ? Number(meta.timestamp) : Date.now();
    target.status = 'resolved';
    target.resolvedMesId = Number.isFinite(meta.mesId) ? Number(meta.mesId) : target.resolvedMesId;
    target.resolvedMemoryId = meta.memoryId ? String(meta.memoryId) : target.resolvedMemoryId;
    target.resolution = String(resolution || target.resolution || '已在剧情中揭晓').trim();
    target.updatedAt = now;
    graph.updatedAt = now;
    return target;
}

export function reopenPlotThread(graph, threadId) {
    const target = graph.plotThreads?.[threadId];
    if (!target) return null;
    target.status = 'open';
    target.resolvedMesId = null;
    target.resolvedMemoryId = null;
    target.resolution = null;
    target.updatedAt = Date.now();
    graph.updatedAt = target.updatedAt;
    return target;
}

/**
 * 删楼 / 重抽回滚：回滚所有 mesId > maxValidMesId 的亲密度里程碑与伏笔状态，并精确重算三维数值。
 */
export function rollbackTracksAfterMesId(graph, maxValidMesId) {
    const limit = Math.max(0, Number(maxValidMesId) || 0);
    let rolledBackMilestones = 0;
    let removedThreads = 0;
    let reopenedThreads = 0;

    for (const rel of Object.values(graph.relationships || {})) {
        const beforeCount = rel.milestones.length;
        rel.milestones = rel.milestones.filter((m) => (m.mesId || 0) <= limit);
        const diff = beforeCount - rel.milestones.length;
        if (diff > 0) {
            rolledBackMilestones += diff;
            // 从基准值 + 剩余有效里程碑精确重算三维数值
            let trust = rel.baseTrust || 0;
            let affection = rel.baseAffection || 0;
            let bond = rel.baseBond || 0;
            for (const m of rel.milestones) {
                trust = clampNumber(trust + (m.trustDelta || 0), -100, 100, trust);
                affection = clampNumber(affection + (m.affectionDelta || 0), -100, 100, affection);
                bond = clampNumber(bond + (m.bondDelta || 0), 0, 100, bond);
            }
            rel.trust = Math.round(trust * 10) / 10;
            rel.affection = Math.round(affection * 10) / 10;
            rel.bond = Math.round(bond * 10) / 10;
            rel.stage = resolveRelationshipStage(rel.trust, rel.affection, rel.bond);
        }
    }

    for (const [id, thread] of Object.entries(graph.plotThreads || {})) {
        if ((thread.openedMesId || 0) > limit) {
            delete graph.plotThreads[id];
            removedThreads++;
        } else if (thread.status === 'resolved' && thread.resolvedMesId && thread.resolvedMesId > limit) {
            thread.status = 'open';
            thread.resolvedMesId = null;
            thread.resolvedMemoryId = null;
            thread.resolution = null;
            reopenedThreads++;
        }
    }

    return { rolledBackMilestones, removedThreads, reopenedThreads };
}

/**
 * 格式化角色亲密度路线与未回收伏笔，用于注入 SillyTavern 提示词
 */
export function formatTracksPrompt(graph, options = {}) {
    const includeRelationships = options.includeRelationships !== false;
    const includePlotThreads = options.includePlotThreads !== false;
    const sections = [];

    if (includeRelationships) {
        const rels = Object.values(graph?.relationships || {}).sort((a, b) => b.updatedAt - a.updatedAt);
        if (rels.length > 0) {
            const lines = ['[角色亲密关系路线（请贴合当前阶段边界演绎，切勿突兀跳级）]'];
            for (const rel of rels.slice(0, 6)) {
                const recentMilestones = rel.milestones
                    .slice(-2)
                    .map((m) => `#${m.mesId} ${m.reason}`)
                    .join('；');
                const milestoneSuffix = recentMilestones ? ` | 关键转折：${recentMilestones}` : '';
                lines.push(
                    `- ${rel.character}：【${rel.stage}】(信任 ${rel.trust} / 亲密 ${rel.affection} / 羁绊 ${rel.bond})${milestoneSuffix}`
                );
            }
            sections.push(lines.join('\n'));
        }
    }

    if (includePlotThreads) {
        const openThreads = Object.values(graph?.plotThreads || {})
            .filter((t) => t.status === 'open')
            .sort((a, b) => b.importance - a.importance || b.openedMesId - a.openedMesId);
        if (openThreads.length > 0) {
            const lines = ['[未回收伏笔线索（可在合适时机自然推进或呼应）]'];
            for (const t of openThreads.slice(0, 6)) {
                const desc = t.description ? `：${t.description}` : '';
                lines.push(`- (${t.id} #${t.openedMesId}) ${t.title}${desc}`);
            }
            sections.push(lines.join('\n'));
        }
    }

    return sections.join('\n\n');
}
