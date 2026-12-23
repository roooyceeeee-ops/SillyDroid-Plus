import test from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyGraph, normalizeGraph } from './schema.js';
import { canonicalizeConcept, computeConceptIdf, extractKeywords } from './tokenizer.js';
import {
    addMemory,
    addSemanticEdge,
    applyForgettingAndPruning,
    deleteMemory,
    formatRecallPrompt,
    getGraphStats,
    rebuildIndexTree,
    recallMemories,
    rollbackGraphAfterMesId,
    setMemoryPinned,
    supersedeMemory,
} from './engine.js';
import {
    buildSummaryInstructionPrompt,
    ingestPrimaryModelSummary,
    parseMemorySyncBlock,
    stripMemorySyncBlocks,
} from './protocol.js';
import {
    formatTracksPrompt,
    openPlotThread,
    resolvePlotThread,
    updateRelationship,
} from './tracks.js';

test('bilingual keyword extraction classifies entities and filters stopwords', () => {
    const kws = extractKeywords('林雾在「黑曜石高塔」中将赤霄断剑交给了艾琳，两人立下誓言。', {
        knownCharacters: ['林雾', '艾琳'],
    });
    const labels = kws.map((k) => k.label);
    assert.ok(labels.includes('林雾'), `expected 林雾 in ${labels}`);
    assert.ok(labels.includes('艾琳'), `expected 艾琳 in ${labels}`);
    assert.ok(labels.includes('黑曜石高塔'), `expected 黑曜石高塔 in ${labels}`);

    const lin = kws.find((k) => k.label === '林雾');
    const tower = kws.find((k) => k.label === '黑曜石高塔');
    assert.equal(lin.category, 'character');
    assert.equal(tower.category, 'location');
});

test('2-hop spreading activation recalls hidden associative memory chain', () => {
    const graph = createEmptyGraph({ characterName: '艾琳' });

    // 记忆1：断剑 <-> 银月徽章
    const { memory: m1 } = addMemory(graph, {
        mesId: 10,
        summary: '艾琳在旧书店捡到了刻有银月徽章的赤霄断剑。',
        keywords: [
            { label: '艾琳', category: 'character' },
            { label: '赤霄断剑', category: 'item' },
            { label: '银月徽章', category: 'item' },
        ],
    });

    // 记忆2：银月徽章 <-> 北境叛乱（1跳连接记忆1）
    const { memory: m2 } = addMemory(graph, {
        mesId: 25,
        summary: '银月徽章是十年前北境叛乱骑士团的信物。',
        keywords: [
            { label: '银月徽章', category: 'item' },
            { label: '北境叛乱', category: 'plot' },
        ],
    });

    // 记忆3：北境叛乱 <-> 幕后黑手大主教（2跳连接记忆1，表面完全不含“赤霄断剑”）
    const { memory: m3 } = addMemory(graph, {
        mesId: 40,
        summary: '策划北境叛乱的真正幕后黑手是圣堂大主教。',
        keywords: [
            { label: '北境叛乱', category: 'plot' },
            { label: '圣堂大主教', category: 'character' },
        ],
    });

    // 强化语义边模拟重要剧情线
    addSemanticEdge(graph, m1.id, m2.id, '线索关联', 1.2);
    addSemanticEdge(graph, m2.id, m3.id, '因果真相', 1.2);

    // 仅查询“赤霄断剑”，应能通过 0跳(m1) -> 1跳(m2) -> 2跳(m3) 联想召回圣堂大主教！
    const recall = recallMemories(graph, '我仔细端详手中的赤霄断剑', {
        maxHops: 2,
        minScore: 0.05,
    });

    const ids = recall.items.map((item) => item.memory.id);
    assert.ok(ids.includes(m1.id), 'should recall 0-hop direct memory m1');
    assert.ok(ids.includes(m2.id), 'should recall 1-hop memory m2');
    assert.ok(ids.includes(m3.id), 'should recall 2-hop associative memory m3');

    // 验证最终输出严格按楼层 mesId 时间线正序排列
    assert.deepEqual(ids, [m1.id, m2.id, m3.id]);

    const prompt = formatRecallPrompt(recall);
    assert.ok(prompt.includes('圣堂大主教'));
    assert.ok(prompt.includes('2跳联想'));
});

test('IDF damping suppresses high-frequency hub words', () => {
    const rareIdf = computeConceptIdf(1, 20);
    const hubIdf = computeConceptIdf(18, 20);
    assert.ok(rareIdf > hubIdf * 3, `expected rareIdf(${rareIdf}) >> hubIdf(${hubIdf})`);
});

test('supersedeMemory downweights outdated state while keeping newer truth active', () => {
    const graph = createEmptyGraph();
    const { memory: oldMem } = addMemory(graph, {
        mesId: 5,
        summary: '林雾与艾琳因误会彻底决裂，成为死敌。',
        keywords: ['林雾', '艾琳', '决裂'],
        importance: 0.8,
    });
    const { memory: newMem } = addMemory(graph, {
        mesId: 50,
        summary: '误会解开后，林雾与艾琳在港口正式和解并结盟。',
        keywords: ['林雾', '艾琳', '和解'],
        importance: 0.9,
        supersedes: [oldMem.id],
    });

    assert.equal(graph.memories[oldMem.id].status, 'superseded');
    assert.equal(graph.memories[oldMem.id].supersededBy, newMem.id);

    const recall = recallMemories(graph, '林雾和艾琳现在的关系如何？', { reinforce: false });
    const oldItem = recall.items.find((i) => i.memory.id === oldMem.id);
    const newItem = recall.items.find((i) => i.memory.id === newMem.id);

    assert.ok(newItem, 'newer memory should be recalled');
    if (oldItem) {
        assert.ok(newItem.score > oldItem.score * 2, 'active newer state must outscore superseded state');
    }
});

test('indexTree rebalances into core/detail sub-branches and supports delete/round-trip', () => {
    const graph = createEmptyGraph();
    for (let i = 1; i <= 7; i++) {
        addMemory(graph, {
            mesId: i,
            summary: `在城市${i}发现了神秘晶石${i}`,
            keywords: [
                { label: `神秘晶石${i}`, category: 'item' },
                { label: '核心魔石', category: 'item' },
            ],
        });
    }

    const tree = rebuildIndexTree(graph, 6);
    const itemBranch = tree.children.item;
    assert.ok(itemBranch.children.core, 'should create core sub-branch');
    assert.ok(itemBranch.children.detail, 'should create detail sub-branch');
    assert.ok(itemBranch.children.core.conceptIds.includes('c:核心魔石'));

    // 序列化与反序列化往返保持一致
    const restored = normalizeGraph(JSON.parse(JSON.stringify(graph)));
    const statsBefore = getGraphStats(restored);
    assert.equal(statsBefore.totalMemories, 7);

    // 删除一条记忆后清理干净
    const firstId = Object.keys(restored.memories)[0];
    assert.equal(deleteMemory(restored, firstId), true);
    assert.equal(getGraphStats(restored).totalMemories, 6);
});

test('recallMemories respects token budget truncation', () => {
    const graph = createEmptyGraph();
    for (let i = 1; i <= 10; i++) {
        addMemory(graph, {
            mesId: i,
            summary: `关于星辰契约的第${i}段详细记录：` + '星辰力量在古老遗迹中持续共鸣并留下神秘铭文。'.repeat(3),
            keywords: ['星辰契约'],
        });
    }

    const recall = recallMemories(graph, '星辰契约', {
        maxTokens: 220,
        maxResults: 10,
        reinforce: false,
    });
    assert.ok(recall.items.length >= 1 && recall.items.length < 10, 'should truncate by token budget');
    assert.ok(recall.totalTokens <= 220, `expected totalTokens(${recall.totalTokens}) <= 220`);
});

test('bidirectional primary-model summary protocol feeds local segmentation, relations, and supersedes', () => {
    const graph = createEmptyGraph({ characterName: '艾琳' });
    const { memory: m1 } = addMemory(graph, {
        mesId: 4,
        summary: '艾琳怀疑林雾偷走了圣堂密钥，两人爆发争吵。',
        keywords: ['艾琳', '林雾', '圣堂密钥'],
    });

    // 1. 下层记忆插件生成协同总结指令，包含当前活跃节点 ID 与维度要求
    const prompt = buildSummaryInstructionPrompt(graph, { recalledMemoryIds: [m1.id] });
    assert.ok(prompt.includes(m1.id), 'instruction must expose existing memory ID to primary model');
    assert.ok(prompt.includes('<memory_graph_sync>'));
    assert.ok(prompt.includes('character(人物)'));

    // 2. 模拟原始主模型在剧情正文末尾附带 <memory_graph_sync> 总结块
    const primaryModelReply = [
        '艾琳缓缓放下长剑，看着桌上的真凶密信，终于明白自己错怪了林雾。',
        '<memory_graph_sync>',
        '```json',
        `{"summary":"艾琳在钟楼密室发现真凶密信，洗清了林雾偷窃圣堂密钥的嫌疑，两人冰释前嫌。","keywords":["钟楼密室","真凶密信"],"relations":[{"targetId":"${m1.id}","label":"误会澄清","weight":1.4}],"supersedes":["${m1.id}"],"importance":0.9}`,
        '```',
        '</memory_graph_sync>',
    ].join('\n');

    const stripped = stripMemorySyncBlocks(primaryModelReply);
    assert.equal(stripped, '艾琳缓缓放下长剑，看着桌上的真凶密信，终于明白自己错怪了林雾。');

    const ingested = ingestPrimaryModelSummary(
        graph,
        primaryModelReply,
        { mesId: 8 },
        { knownCharacters: ['艾琳', '林雾'] }
    );
    assert.ok(ingested, 'should ingest primary model summary');
    assert.equal(ingested.appliedRelationsCount, 1);
    assert.equal(ingested.appliedSupersedesCount, 1);
    assert.equal(graph.memories[m1.id].status, 'superseded');

    // 验证主模型关键词 + 本地语义分割关键词已合并进新记忆节点
    const kwLabels = ingested.memory.keywords;
    assert.ok(kwLabels.includes('钟楼密室'), 'should keep model-highlighted keyword');
    assert.ok(kwLabels.includes('艾琳'), 'should include locally segmented character');
    assert.ok(kwLabels.includes('林雾'), 'should include locally segmented character');

    // 验证纯文本回退容错解析
    const fallback = parseMemorySyncBlock('正文内容\n<memory_graph_sync>林雾将断剑藏在旧灯塔下。</memory_graph_sync>');
    assert.ok(fallback);
    assert.equal(fallback.parsedFromJson, false);
    assert.equal(fallback.summary, '林雾将断剑藏在旧灯塔下。');
});

test('synonym canonicalization unifies emotion/action variants and links memories', () => {
    assert.equal(canonicalizeConcept('开心'), '喜悦');
    assert.equal(canonicalizeConcept('快乐'), '喜悦');
    assert.equal(canonicalizeConcept('愉悦'), '喜悦');
    assert.equal(canonicalizeConcept('冰释前嫌'), '和解');

    const graph = createEmptyGraph();
    const { memory: m1 } = addMemory(graph, {
        mesId: 2,
        summary: '艾琳收到礼物后感到非常开心。',
        keywords: ['艾琳', '开心'],
    });
    const { memory: m2 } = addMemory(graph, {
        mesId: 6,
        summary: '重逢让艾琳内心充满快乐。',
        keywords: ['艾琳', '快乐'],
    });

    // 两条记忆分别用“开心”和“快乐”，归一化后应落在同一个“喜悦”概念节点并自动建立邻边
    assert.ok(graph.concepts['c:喜悦'], 'canonical concept 喜悦 should exist');
    assert.deepEqual(graph.concepts['c:喜悦'].memoryIds, [m1.id, m2.id]);
    assert.equal(Object.keys(graph.edges).length, 1);
});

test('turn-based forgetting archives stale trivial memories while protecting pinned and core memories', () => {
    const graph = createEmptyGraph();
    const { memory: trivial } = addMemory(graph, {
        mesId: 5,
        summary: '林雾在街角面包店买了两个法棍面包。',
        keywords: ['林雾', '法棍面包'],
        importance: 0.4,
    });
    const { memory: pinnedMem } = addMemory(graph, {
        mesId: 6,
        summary: '林雾立下永不背叛艾琳的血誓。',
        keywords: ['林雾', '艾琳', '血誓'],
        importance: 0.6,
        pinned: true,
    });
    const { memory: coreMem } = addMemory(graph, {
        mesId: 7,
        summary: '艾琳觉醒了圣堂远古血脉。',
        keywords: ['艾琳', '远古血脉'],
        importance: 0.9,
    });

    // 推进到第 180 楼执行遗忘与剪枝
    const result = applyForgettingAndPruning(graph, 180, { archiveAfterTurns: 120 });
    assert.ok(result.archivedIds.includes(trivial.id), 'stale trivial memory should be archived');
    assert.equal(graph.memories[trivial.id].status, 'archived');
    assert.equal(graph.memories[pinnedMem.id].status, 'active', 'pinned memory must not be archived');
    assert.equal(graph.memories[coreMem.id].status, 'active', 'high-importance core memory must not be archived');

    // 默认召回不会把休眠态琐事塞进提示词
    const recall = recallMemories(graph, '法棍面包', { currentMesId: 180, reinforce: false });
    assert.equal(recall.items.length, 0);

    // 锁定节点可以唤醒已休眠记忆
    setMemoryPinned(graph, trivial.id, true);
    assert.equal(graph.memories[trivial.id].status, 'active');
});

test('rollbackGraphAfterMesId removes future memories and restores superseded older state', () => {
    const graph = createEmptyGraph();
    const { memory: m1 } = addMemory(graph, {
        mesId: 10,
        summary: '林雾与艾琳仍处于敌对状态。',
        keywords: ['林雾', '艾琳', '敌意'],
    });
    const { memory: m2 } = addMemory(graph, {
        mesId: 20,
        summary: '林雾与艾琳正式和解。',
        keywords: ['林雾', '艾琳', '和解'],
        supersedes: [m1.id],
    });

    // 验证状态变更对比提示词格式
    const recallBefore = recallMemories(graph, '林雾与艾琳和解', { currentMesId: 20, reinforce: false });
    const promptWithContrast = formatRecallPrompt(recallBefore, graph);
    assert.ok(promptWithContrast.includes('状态已更新，取代旧记忆'), 'should render state evolution contrast');

    // 模拟用户删楼/重抽回到第 15 楼：应删除 m2 并将 m1 恢复为 active
    const rolled = rollbackGraphAfterMesId(graph, 15);
    assert.deepEqual(rolled.removedIds, [m2.id]);
    assert.deepEqual(rolled.restoredIds, [m1.id]);
    assert.equal(graph.memories[m2.id], undefined);
    assert.equal(graph.memories[m1.id].status, 'active');
    assert.equal(graph.memories[m1.id].supersededBy, null);
});

test('character intimacy track enforces anti-inflation clamping, diminishing returns, and rollback', () => {
    const graph = createEmptyGraph();

    // 即使 AI 试图一次 +60 暴涨，单次限幅也会压到 <= 15
    const r1 = updateRelationship(
        graph,
        { character: '艾琳', trustDelta: 60, affectionDelta: 60, bondDelta: 50, reason: '初次救援' },
        { mesId: 10, memoryId: 'm:1' }
    );
    assert.ok(r1.relationship.trust <= 15, `expected clamped trust <= 15, got ${r1.relationship.trust}`);
    assert.ok(r1.relationship.affection <= 15);
    assert.ok(r1.relationship.bond <= 15);
    assert.equal(r1.relationship.milestones.length, 1);

    // 高分段边际递减验证
    graph.relationships['艾琳'].trust = 80;
    const beforeHigh = graph.relationships['艾琳'].trust;
    updateRelationship(
        graph,
        { character: '艾琳', trustDelta: 15, affectionDelta: 10, reason: '交付秘密' },
        { mesId: 30, memoryId: 'm:2' }
    );
    const highGain = graph.relationships['艾琳'].trust - beforeHigh;
    assert.ok(highGain > 0 && highGain < 10, `expected diminishing gain < 10 at high trust, got ${highGain}`);

    // 删楼回滚到第 20 楼：应撤回第 30 楼的里程碑并重算数值
    const rolled = rollbackGraphAfterMesId(graph, 20);
    assert.equal(rolled.rolledBackMilestones, 1);
    assert.equal(graph.relationships['艾琳'].milestones.length, 1);
    assert.equal(graph.relationships['艾琳'].trust, 15);
});

test('primary model sync updates intimacy track and plot threads end-to-end with rollback', () => {
    const graph = createEmptyGraph({ characterName: '艾琳' });
    const t1 = openPlotThread(graph, { title: '银月徽章的真正主人', importance: 0.9 }, { mesId: 5 });

    const instruction = buildSummaryInstructionPrompt(graph);
    assert.ok(instruction.includes(t1.id), 'instruction should list open plot thread ID');
    assert.ok(instruction.includes('relationshipChanges'));

    const reply = [
        '艾琳轻声道谢，同时两人在密信中发现圣堂大主教就是银月徽章的幕后主人。',
        '<memory_graph_sync>',
        JSON.stringify({
            summary: '艾琳与林雾并肩脱险，发现银月徽章幕后主人是圣堂大主教，同时发现新线索「深渊圣杯」。',
            keywords: ['艾琳', '林雾', '圣堂大主教', '深渊圣杯'],
            relationshipChanges: [
                { character: '艾琳', trustDelta: 12, affectionDelta: 10, bondDelta: 8, reason: '并肩脱险' },
            ],
            plotThreads: {
                open: [{ title: '深渊圣杯的下落', importance: 0.85 }],
                resolve: [{ id: t1.id, resolution: '确认幕后主人为圣堂大主教' }],
            },
            importance: 0.9,
        }),
        '</memory_graph_sync>',
    ].join('\n');

    const ingested = ingestPrimaryModelSummary(graph, reply, { mesId: 18 }, { knownCharacters: ['艾琳', '林雾'] });
    assert.equal(ingested.updatedRelationshipsCount, 1);
    assert.equal(ingested.openedThreadsCount, 1);
    assert.equal(ingested.resolvedThreadsCount, 1);
    assert.equal(graph.plotThreads[t1.id].status, 'resolved');

    const tracksPrompt = formatTracksPrompt(graph);
    assert.ok(tracksPrompt.includes('艾琳'));
    assert.ok(tracksPrompt.includes('并肩脱险'));
    assert.ok(tracksPrompt.includes('深渊圣杯的下落'));

    // 回滚到第 10 楼：新伏笔被移除，旧伏笔重新打开为 open
    const rolled = rollbackGraphAfterMesId(graph, 10);
    assert.equal(rolled.removedThreads, 1);
    assert.equal(rolled.reopenedThreads, 1);
    assert.equal(graph.plotThreads[t1.id].status, 'open');
});

test('associative quota reserves budget for 1-2 hop spreading activation even when 0-hop hits are abundant', () => {
    const graph = createEmptyGraph();
    const directIds = [];
    for (let i = 1; i <= 8; i++) {
        const { memory } = addMemory(graph, {
            mesId: i,
            summary: `关于断剑的第${i}条直接记录，详细描写了剑身纹路与锻造工艺。`,
            keywords: ['赤霄断剑', `纹路${i}`],
            importance: 0.9,
        });
        directIds.push(memory.id);
    }

    // 1跳联想节点（不含“赤霄断剑”，通过强语义边与第一条直接记忆相连）
    const { memory: assoc } = addMemory(graph, {
        mesId: 20,
        summary: '隐藏伏笔：圣堂地下密室藏着与古剑配套的封印卷轴。',
        keywords: ['圣堂地下密室', '封印卷轴'],
        importance: 0.85,
    });
    addSemanticEdge(graph, directIds[0], assoc.id, '伏笔关联', 1.6);

    // 较紧的预算（260 tokens）下，联想保底配额仍应确保 assoc 被成功召回
    const recall = recallMemories(graph, '赤霄断剑', {
        maxTokens: 260,
        maxResults: 6,
        associativeReserveRatio: 0.4,
        minScore: 0.05,
        reinforce: false,
    });

    const ids = recall.items.map((item) => item.memory.id);
    assert.ok(ids.includes(assoc.id), 'associative 1-hop memory should be preserved by hop quota');
    assert.ok(recall.items.some((item) => item.hop === 0), 'direct 0-hop memory should also be present');
});

test('long Chinese summary does not produce broken sliding n-gram fragments', () => {
    const kws = extractKeywords(
        'Royeee在布耶纳村村口接住保罗·格雷拉特抛来的木剑后立即偷袭其侧腰，保罗以水神流「卸」轻松化解。',
        { knownCharacters: ['Royeee', '保罗'] }
    );
    const labels = kws.map((k) => k.label);
    assert.ok(labels.includes('Royeee'));
    assert.ok(labels.includes('保罗'));
    assert.ok(!labels.includes('耶纳村'), `unexpected fragment in ${labels}`);
    assert.ok(!labels.includes('纳村村'), `unexpected fragment in ${labels}`);
    assert.ok(!labels.includes('村村口'), `unexpected fragment in ${labels}`);
    assert.ok(!labels.includes('剑后立'), `unexpected fragment in ${labels}`);
});

test('real-world Mushoku Tensei sync harvests relationship characters, middle-dot names, and unifies full/short name aliases', () => {
    const graph = createEmptyGraph();
    const realSync = `<memory_graph_sync>{"summary":"Royeee在布耶纳村村口接住保罗·格雷拉特抛来的木剑后立即偷袭其侧腰，保罗以水神流「卸」轻松化解。希露菲叶特受惊后上前确认Royeee没有受伤。洛琪希·米格路迪亚现身，要求Royeee与保罗一起练习在泥沼中站稳。","keywords":["保罗·格雷拉特","布耶纳村","木剑","偷袭","水神流","喜悦","震惊"],"relations":[],"supersedes":[],"relationshipChanges":[{"character":"保罗·格雷拉特","trustDelta":3,"affectionDelta":4,"bondDelta":2,"reason":"欣赏偷袭的胆量"},{"character":"希露菲叶特","trustDelta":2,"affectionDelta":2,"bondDelta":1,"reason":"关心其安危"}],"plotThreads":{"open":[{"title":"泥沼站姿课题","importance":0.5}],"resolve":[]},"importance":0.5}</memory_graph_sync>`;

    const ingested = ingestPrimaryModelSummary(graph, realSync, { mesId: 5 }, { knownCharacters: ['Royeee'] });
    assert.ok(ingested);

    // 应自动捕获 希露菲叶特（来自 relationshipChanges）和 洛琪希·米格路迪亚（来自中点人名识别）
    const kws = ingested.memory.keywords;
    assert.ok(kws.includes('保罗·格雷拉特'), `expected 保罗·格雷拉特 in ${kws}`);
    assert.ok(kws.includes('希露菲叶特'), `expected 希露菲叶特 in ${kws}`);
    assert.ok(kws.includes('洛琪希·米格路迪亚'), `expected 洛琪希·米格路迪亚 in ${kws}`);

    // 验证「保罗」和「保罗·格雷拉特」不会分裂成两个节点，且用简称「保罗」能直接召回该记忆
    assert.equal(graph.concepts['c:保罗'], undefined, 'short name 保罗 should alias into 保罗·格雷拉特');
    assert.ok(graph.concepts['c:保罗·格雷拉特'].aliases.includes('保罗'));
    const recallByShortName = recallMemories(graph, '保罗教我剑术', { reinforce: false });
    assert.equal(recallByShortName.items.length, 1);
});

test('Chinese setting names (3-char, compound surname, honorifics, and custom aliases) generalize and unify cleanly', () => {
    const graph = createEmptyGraph();
    const xianxiaSync = `<memory_graph_sync>${JSON.stringify({
        summary: '林清雪在青云宗后山将灵玉交给上官婉儿，并嘱咐她提防长老议会。',
        keywords: ['林清雪', '青云宗', '灵玉', '上官婉儿', '长老议会'],
        aliases: { 林清雪: ['林师姐', '阿雪'] },
        relationshipChanges: [
            { character: '林清雪', trustDelta: 6, affectionDelta: 4, bondDelta: 3, reason: '托付宗门灵玉' },
        ],
        importance: 0.85,
    })}</memory_graph_sync>`;

    const ingested = ingestPrimaryModelSummary(graph, xianxiaSync, { mesId: 3 });
    assert.ok(ingested);

    // 1. 三字中文名「林清雪」自动派生「清雪」+ 注册主模型声明的「林师姐」「阿雪」
    const linConcept = graph.concepts['c:林清雪'];
    assert.ok(linConcept, '林清雪 concept should exist');
    assert.equal(linConcept.category, 'character');
    assert.ok(linConcept.aliases.includes('清雪'), `expected 清雪 in ${linConcept.aliases}`);
    assert.ok(linConcept.aliases.includes('林师姐'), `expected 林师姐 in ${linConcept.aliases}`);

    // 2. 复姓四字名「上官婉儿」自动归类为 character 并派生「婉儿」
    const shangguanConcept = graph.concepts['c:上官婉儿'];
    assert.ok(shangguanConcept, '上官婉儿 concept should exist');
    assert.equal(shangguanConcept.category, 'character');
    assert.ok(shangguanConcept.aliases.includes('婉儿'), `expected 婉儿 in ${shangguanConcept.aliases}`);

    // 3. 后续对话只用「阿雪」「林师姐」或「婉儿」均能直接召回同一条记忆
    assert.equal(recallMemories(graph, '林师姐现在在后山吗', { reinforce: false }).items.length, 1);
    assert.equal(recallMemories(graph, '阿雪把玉佩藏哪了', { reinforce: false }).items.length, 1);
    assert.equal(recallMemories(graph, '婉儿有没有收到消息', { reinforce: false }).items.length, 1);
});

test('bottom-layer conceptEdges connect keywords directly with facts and drive 2-hop keyword spreading activation', () => {
    const graph = createEmptyGraph();
    const syncText = `<memory_graph_sync>${JSON.stringify({
        summary: 'Royeee在布耶纳村用木剑偷袭保罗·格雷拉特，保罗以水神流轻松化解。洛琪希·米格路迪亚要求保罗与Royeee一起练习泥沼站稳。',
        keywords: ['Royeee', '布耶纳村', '木剑', '保罗·格雷拉特', '水神流', '洛琪希·米格路迪亚', '泥沼'],
        links: [
            {
                from: '保罗·格雷拉特',
                to: '水神流',
                label: '施展化解',
                fact: '保罗以水神流轻松化解Royeee的木剑偷袭',
                weight: 1.4,
            },
            {
                from: '保罗·格雷拉特',
                to: '泥沼',
                label: '共同练习',
                fact: '洛琪希要求保罗与Royeee一起练习泥沼站稳',
                weight: 1.2,
            },
        ],
        importance: 0.85,
    })}</memory_graph_sync>`;

    const ingested = ingestPrimaryModelSummary(graph, syncText, { mesId: 5 }, { knownCharacters: ['Royeee'] });
    assert.ok(ingested);
    assert.ok(Object.keys(graph.conceptEdges).length >= 2, 'conceptEdges should directly link keyword nodes');

    // 从「水神流」触发底层关键词网 2 跳扩散：水神流 -> 保罗·格雷拉特 -> 泥沼
    const recall = recallMemories(graph, '水神流有什么破绽', { maxHops: 2, minScore: 0.05, reinforce: false });
    assert.ok(recall.activatedChains.length >= 2, 'should activate multi-hop keyword chains');
    const chainTargets = recall.activatedChains.map((c) => c.toLabel);
    assert.ok(chainTargets.includes('保罗·格雷拉特'), `expected 1-hop 保罗·格雷拉特 in ${chainTargets}`);
    assert.ok(chainTargets.includes('泥沼'), `expected 2-hop 泥沼 in ${chainTargets}`);

    // 验证格式化提示词直接输出底层关键词扩散链及其承载的完整语句 fact
    const prompt = formatRecallPrompt(recall, graph);
    assert.ok(prompt.includes('[关键词思维扩散链'));
    assert.ok(prompt.includes('施展化解'));
    assert.ok(prompt.includes('保罗以水神流轻松化解Royeee的木剑偷袭'));
});
