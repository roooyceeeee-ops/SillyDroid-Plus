import { extension_settings, getContext } from '../../../extensions.js';
import {
    eventSource,
    event_types,
    extension_prompt_types,
    saveChatDebounced,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';
import { CONCEPT_CATEGORIES, createEmptyGraph, normalizeGraph } from './core/schema.js';
import { computeConceptIdf } from './core/tokenizer.js';
import {
    addMemory,
    applyForgettingAndPruning,
    deleteMemory,
    formatRecallPrompt,
    getGraphStats,
    rebuildIndexTree,
    recallMemories,
    rollbackGraphAfterMesId,
    setMemoryPinned,
    supersedeMemory,
} from './core/engine.js';
import {
    buildSummaryInstructionPrompt,
    ingestPrimaryModelSummary,
    parseMemorySyncBlock,
    stripMemorySyncBlocks,
} from './core/protocol.js';
import {
    formatTracksPrompt,
    openPlotThread,
    reopenPlotThread,
    resolvePlotThread,
} from './core/tracks.js';

const EXTENSION_NAME = 'sillydroid-memory-graph';
const EXTENSION_FOLDER = `scripts/extensions/third-party/${EXTENSION_NAME}`;
const PROMPT_KEY = 'SILLYDROID_MEMORY_GRAPH';
const CHAT_METADATA_KEY = 'sillydroid_memory_graph';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    summaryMode: 'primary_inline',
    summaryIntervalN: 4,
    autoCapture: false,
    captureEveryN: 2,
    enableRelationships: true,
    enablePlotThreads: true,
    enableQuickMentionBar: true,
    graphViewMode: 'concepts',
    maxHops: 2,
    maxTokens: 1500,
    injectionDepth: 2,
});

let assistantTurnCounter = 0;
let turnsSincePrimarySummary = 0;
let forceSummaryNextTurn = false;
let lastInjectedPromptText = '';

function getSettings() {
    extension_settings[EXTENSION_NAME] = extension_settings[EXTENSION_NAME] || {};
    const settings = extension_settings[EXTENSION_NAME];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[key] === undefined) {
            settings[key] = value;
        }
    }
    return settings;
}

function getKnownCharacters() {
    const ctx = getContext?.() || {};
    const names = [];
    if (ctx.name1) names.push(String(ctx.name1));
    if (ctx.name2) names.push(String(ctx.name2));
    return names.filter(Boolean);
}

function getCurrentGraph() {
    const ctx = getContext?.();
    if (!ctx || !ctx.chatMetadata) {
        return createEmptyGraph();
    }
    if (!ctx.chatMetadata[CHAT_METADATA_KEY]) {
        ctx.chatMetadata[CHAT_METADATA_KEY] = createEmptyGraph({
            characterName: ctx.name2 || '',
            chatId: ctx.chatId || '',
        });
    } else {
        ctx.chatMetadata[CHAT_METADATA_KEY] = normalizeGraph(ctx.chatMetadata[CHAT_METADATA_KEY]);
    }
    return ctx.chatMetadata[CHAT_METADATA_KEY];
}

function saveCurrentGraph(graph) {
    const ctx = getContext?.();
    if (!ctx || !ctx.chatMetadata) return;
    ctx.chatMetadata[CHAT_METADATA_KEY] = graph;
    if (typeof saveChatDebounced === 'function') {
        saveChatDebounced();
    }
}

function summarizeMessageForMemory(messageText, speakerName) {
    const cleaned = stripMemorySyncBlocks(String(messageText || ''))
        .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return '';
    const snippet = cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned;
    return speakerName ? `${speakerName}：${snippet}` : snippet;
}

function captureLatestChatTurn() {
    const ctx = getContext?.();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (chat.length === 0) return null;

    const latestIndex = chat.length - 1;
    const latestMsg = chat[latestIndex];
    if (!latestMsg || latestMsg.is_system) return null;

    const summary = summarizeMessageForMemory(latestMsg.mes, latestMsg.name);
    if (!summary) return null;

    const graph = getCurrentGraph();
    // 避免同一楼层重复抽取
    const alreadyExists = Object.values(graph.memories).some((m) => m.mesId === latestIndex + 1);
    if (alreadyExists) return null;

    const result = addMemory(
        graph,
        {
            summary,
            mesId: latestIndex + 1,
            importance: latestMsg.is_user ? 0.65 : 0.72,
        },
        { knownCharacters: getKnownCharacters() }
    );
    saveCurrentGraph(graph);
    return result;
}

function shouldRequestPrimaryModelSummary(settings) {
    if (settings.summaryMode !== 'primary_inline') return false;
    if (forceSummaryNextTurn) return true;
    const interval = Math.max(2, Number(settings.summaryIntervalN) || 4);
    return turnsSincePrimarySummary >= interval - 1;
}

function updateSummaryCountdownBadge() {
    const badge = document.getElementById('sd_mg_summary_countdown');
    if (!badge) return;
    const settings = getSettings();
    if (settings.summaryMode !== 'primary_inline') {
        badge.textContent = '当前：纯本地切分';
        return;
    }
    const interval = Math.max(2, Number(settings.summaryIntervalN) || 4);
    if (shouldRequestPrimaryModelSummary(settings)) {
        badge.textContent = '本回合触发主模型总结';
    } else {
        const remaining = Math.max(1, interval - turnsSincePrimarySummary);
        badge.textContent = `距下次总结: ${remaining} 层`;
    }
}

function refreshPromptInjection() {
    const settings = getSettings();
    if (!settings.enabled) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_PROMPT, settings.injectionDepth);
        return;
    }

    const ctx = getContext?.();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const graph = getCurrentGraph();

    let recall = { items: [], totalTokens: 0 };
    if (chat.length > 0) {
        const recentText = chat
            .slice(-2)
            .map((m) => stripMemorySyncBlocks(String(m?.mes || '')))
            .join('\n');

        recall = recallMemories(graph, recentText, {
            maxHops: Number(settings.maxHops) || 2,
            maxTokens: Number(settings.maxTokens) || 1500,
            currentMesId: chat.length,
            knownCharacters: getKnownCharacters(),
            reinforce: true,
        });
    }

    const promptParts = [];
    const recallText = formatRecallPrompt(recall, graph);
    if (recallText) {
        promptParts.push(recallText);
    }

    const tracksText = formatTracksPrompt(graph, {
        includeRelationships: settings.enableRelationships !== false,
        includePlotThreads: settings.enablePlotThreads !== false,
    });
    if (tracksText) {
        promptParts.push(tracksText);
    }

    // 达到每 N 层阈值时，下层记忆插件向原始主模型下发协同总结指令（携带当前活跃/召回节点 ID）
    if (chat.length > 0 && shouldRequestPrimaryModelSummary(settings)) {
        const instruction = buildSummaryInstructionPrompt(graph, {
            recalledMemoryIds: recall.items.map((item) => item.memory.id),
        });
        promptParts.push(instruction);
    }

    const finalPromptText = promptParts.join('\n\n');
    lastInjectedPromptText = finalPromptText;
    setExtensionPrompt(
        PROMPT_KEY,
        finalPromptText,
        extension_prompt_types.IN_PROMPT,
        settings.injectionDepth
    );
    if (recall.items.length > 0) {
        saveCurrentGraph(graph);
    }
    updateSummaryCountdownBadge();
}

function renderPanel() {
    const panel = document.getElementById('sillydroid_memory_graph_panel');
    if (!panel) return;

    const graph = getCurrentGraph();
    const stats = getGraphStats(graph);

    const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
    };
    setText('sd_mg_stat_memories', `${stats.activeMemories}活/${stats.archivedMemories}休眠/📌${stats.pinnedMemories}`);
    setText('sd_mg_stat_concepts', stats.totalConcepts);
    setText('sd_mg_stat_edges', `${stats.totalConceptEdges}词边/${stats.totalEdges}事边`);
    setText('sd_mg_stat_rels', stats.relationshipsCount);
    setText('sd_mg_stat_plots', stats.openPlotThreads);
    setText('sd_mg_stat_branches', stats.activeBranches);

    renderRelationships(graph);
    renderPlotThreads(graph);
    renderIndexTree(graph);
    renderGraphSvg(graph);
    renderQuickMentionBar(graph);
    updateSummaryCountdownBadge();
}

function insertTextAtChatCursor(textToInsert) {
    const textarea = document.getElementById('send_textarea');
    if (!textarea) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    textarea.value = `${before}${textToInsert}${after}`;
    const nextPos = start + textToInsert.length;
    textarea.selectionStart = nextPos;
    textarea.selectionEnd = nextPos;
    textarea.focus();
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function renderQuickMentionBar(graph) {
    const settings = getSettings();
    const textarea = document.getElementById('send_textarea');
    if (!textarea || !textarea.parentElement) return;

    let bar = document.getElementById('sd_mg_quick_mention_bar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'sd_mg_quick_mention_bar';
        bar.className = 'sd-mg-quick-bar';
        const formSheld = document.getElementById('send_form') || textarea.parentElement;
        formSheld.parentElement?.insertBefore(bar, formSheld);
    }

    if (settings.enableQuickMentionBar === false) {
        bar.hidden = true;
        return;
    }

    // 汇总当前聊天中的活跃角色（优先亲密度轨角色 + 图中 character 概念节点，排除用户自己和 RPG 总卡名）
    const ctx = getContext?.() || {};
    const userName = String(ctx.name1 || '').trim();
    const names = [];
    const seen = new Set();
    const pushName = (name) => {
        const clean = String(name || '').trim();
        if (!clean || clean === userName || seen.has(clean)) return;
        seen.add(clean);
        names.push(clean);
    };

    for (const rel of Object.values(graph.relationships || {}).sort((a, b) => b.updatedAt - a.updatedAt)) {
        pushName(rel.character);
    }
    for (const c of Object.values(graph.concepts || {})
        .filter((c) => c.category === 'character')
        .sort((a, b) => b.memoryIds.length - a.memoryIds.length)) {
        pushName(c.label);
    }

    if (names.length === 0) {
        bar.hidden = true;
        return;
    }

    bar.hidden = false;
    bar.innerHTML = '';

    const label = document.createElement('span');
    label.className = 'sd-mg-quick-bar-label';
    label.textContent = '点选插入角色：';
    bar.appendChild(label);

    for (const name of names.slice(0, 12)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sd-mg-quick-chip';
        btn.textContent = name;
        btn.title = `点击插入「${name}」到输入框`;
        btn.addEventListener('click', () => insertTextAtChatCursor(name));
        bar.appendChild(btn);
    }
}

function renderRelationships(graph) {
    const container = document.getElementById('sd_mg_relationships_list');
    if (!container) return;
    container.innerHTML = '';

    const rels = Object.values(graph.relationships || {}).sort((a, b) => b.updatedAt - a.updatedAt);
    if (rels.length === 0) {
        container.textContent = '暂无角色亲密度记录，主模型总结后将自动生成并更新三维进度条。';
        return;
    }

    const buildMeter = (label, value, minVal, maxVal, color) => {
        const pct = Math.max(0, Math.min(100, ((value - minVal) / (maxVal - minVal)) * 100));
        const row = document.createElement('div');
        row.className = 'sd-mg-meter-row';
        row.innerHTML = `<span style="width:52px;">${label}</span><div class="sd-mg-meter-track"><div class="sd-mg-meter-fill" style="width:${pct.toFixed(0)}%;background:${color};"></div></div><span style="width:34px;text-align:right;">${value}</span>`;
        return row;
    };

    for (const rel of rels) {
        const card = document.createElement('div');
        card.className = 'sd-mg-rel-card';

        const header = document.createElement('div');
        header.innerHTML = `<b>${rel.character}</b> <span class="sd-mg-chip">${rel.stage}</span>`;
        card.appendChild(header);

        card.appendChild(buildMeter('信任', rel.trust, -100, 100, '#5f92a3'));
        card.appendChild(buildMeter('亲密', rel.affection, -100, 100, '#d9829b'));
        card.appendChild(buildMeter('羁绊', rel.bond, 0, 100, '#d99b43'));

        if (rel.milestones.length > 0) {
            const latest = rel.milestones
                .slice(-2)
                .map((m) => `#${m.mesId} ${m.reason}`)
                .join(' → ');
            const foot = document.createElement('div');
            foot.style.opacity = '0.82';
            foot.style.fontSize = '0.8em';
            foot.textContent = `转折：${latest}`;
            card.appendChild(foot);
        }

        container.appendChild(card);
    }
}

function renderPlotThreads(graph) {
    const container = document.getElementById('sd_mg_plot_threads_list');
    if (!container) return;
    container.innerHTML = '';

    const threads = Object.values(graph.plotThreads || {}).sort((a, b) => {
        if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
        return b.updatedAt - a.updatedAt;
    });
    if (threads.length === 0) {
        container.textContent = '暂无伏笔记录，可手动登记或由主模型每 N 层自动追踪。';
        return;
    }

    for (const t of threads) {
        const row = document.createElement('div');
        row.className = 'sd-mg-plot-row';

        const info = document.createElement('div');
        const badge = t.status === 'open' ? '🔍 未回收' : '✅ 已回收';
        info.innerHTML = `<b>[${badge}] ${t.title}</b>${t.resolution ? ` — ${t.resolution}` : ''}`;
        row.appendChild(info);

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'menu_button';
        toggleBtn.textContent = t.status === 'open' ? '标记回收' : '重新打开';
        toggleBtn.addEventListener('click', () => {
            if (t.status === 'open') {
                resolvePlotThread(graph, t.id, '手动标记已回收');
            } else {
                reopenPlotThread(graph, t.id);
            }
            saveCurrentGraph(graph);
            renderPanel();
            refreshPromptInjection();
        });
        row.appendChild(toggleBtn);
        container.appendChild(row);
    }
}

function renderIndexTree(graph) {
    const container = document.getElementById('sd_mg_index_tree');
    if (!container) return;
    container.innerHTML = '';

    const branches = Object.values(graph.indexTree?.children || {}).filter(
        (b) => Array.isArray(b.conceptIds) && b.conceptIds.length > 0
    );
    if (branches.length === 0) {
        container.textContent = '暂无索引分支，开始对话或手动添加记忆后自动构建。';
        return;
    }

    for (const branch of branches) {
        const div = document.createElement('div');
        div.className = 'sd-mg-tree-branch';
        const header = document.createElement('div');
        header.innerHTML = `<b>${branch.label}</b> (${branch.conceptIds.length} 概念 / ${branch.memoryCount} 条记忆)`;
        div.appendChild(header);

        const chipsWrap = document.createElement('div');
        for (const cid of branch.conceptIds.slice(0, 18)) {
            const concept = graph.concepts[cid];
            if (!concept) continue;
            const chip = document.createElement('span');
            chip.className = 'sd-mg-chip';
            chip.textContent = `${concept.label}(${concept.memoryIds.length})`;
            chipsWrap.appendChild(chip);
        }
        div.appendChild(chipsWrap);
        container.appendChild(div);
    }
}

function renderGraphSvg(graph) {
    const svg = document.getElementById('sd_mg_graph_svg');
    if (!svg) return;
    svg.innerHTML = '';

    const settings = getSettings();
    const viewMode = settings.graphViewMode || 'hybrid';
    const memories = Object.values(graph.memories || {}).slice(-14);
    const concepts = Object.values(graph.concepts || {})
        .sort((a, b) => b.memoryIds.length - a.memoryIds.length)
        .slice(0, 24);

    if (memories.length === 0 && concepts.length === 0) {
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', '210');
        text.setAttribute('y', '145');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('fill', '#9aa7ba');
        text.setAttribute('font-size', '12');
        text.textContent = '暂无记忆节点';
        svg.appendChild(text);
        return;
    }

    const cx = 210;
    const cy = 140;

    const drawLine = (x1, y1, x2, y2, color, opacity, width) => {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('x1', String(x1));
        line.setAttribute('y1', String(y1));
        line.setAttribute('x2', String(x2));
        line.setAttribute('y2', String(y2));
        line.setAttribute('stroke', color);
        line.setAttribute('stroke-opacity', String(opacity));
        line.setAttribute('stroke-width', String(width));
        svg.appendChild(line);
    };

    const drawCircleNode = ({ x, y, r, fill, stroke, text, subText, onClick }) => {
        const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.style.cursor = 'pointer';

        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', String(x));
        circle.setAttribute('cy', String(y));
        circle.setAttribute('r', String(r));
        circle.setAttribute('fill', fill);
        circle.setAttribute('stroke', stroke);
        circle.setAttribute('stroke-width', '1.2');
        g.appendChild(circle);

        const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        label.setAttribute('x', String(x));
        label.setAttribute('y', String(subText ? y + 3 : y + 3));
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('fill', '#ffffff');
        label.setAttribute('font-size', subText ? '8' : '9');
        label.textContent = text;
        g.appendChild(label);

        if (subText) {
            const caption = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            caption.setAttribute('x', String(x));
            caption.setAttribute('y', String(y + r + 11));
            caption.setAttribute('text-anchor', 'middle');
            caption.setAttribute('fill', '#cbd5e1');
            caption.setAttribute('font-size', '9');
            caption.textContent = subText;
            g.appendChild(caption);
        }

        if (onClick) g.addEventListener('click', onClick);
        svg.appendChild(g);
    };

    // 视图 1：双层思维网（内圈记忆事件 #楼层 + 外圈关键词节点，清晰展现关键词如何串联记忆）
    if (viewMode === 'hybrid') {
        const memPos = new Map();
        const memRadius = memories.length <= 1 ? 0 : Math.min(52, 24 + memories.length * 4);
        memories.forEach((mem, idx) => {
            const angle = (Math.PI * 2 * idx) / Math.max(1, memories.length) - Math.PI / 2;
            memPos.set(mem.id, {
                x: cx + Math.cos(angle) * memRadius,
                y: cy + Math.sin(angle) * memRadius,
            });
        });

        const conceptPos = new Map();
        const conceptRadiusX = 165;
        const conceptRadiusY = 108;
        concepts.forEach((c, idx) => {
            const angle = (Math.PI * 2 * idx) / Math.max(1, concepts.length) - Math.PI / 2;
            conceptPos.set(c.id, {
                x: cx + Math.cos(angle) * conceptRadiusX,
                y: cy + Math.sin(angle) * conceptRadiusY,
            });
        });

        // 先画底层关键词之间的真实语义邻边（conceptEdges）
        for (const ce of Object.values(graph.conceptEdges || {})) {
            const p1 = conceptPos.get(ce.sourceId);
            const p2 = conceptPos.get(ce.targetId);
            if (!p1 || !p2) continue;
            drawLine(
                p1.x,
                p1.y,
                p2.x,
                p2.y,
                ce.kind === 'triple' ? '#f59e0b' : '#38bdf8',
                Math.min(0.85, 0.3 + ce.weight * 0.25),
                Math.min(3.5, 1.0 + ce.weight * 0.8)
            );
        }

        // 再画记忆 <-> 关键词归属虚线
        for (const c of concepts) {
            const cp = conceptPos.get(c.id);
            if (!cp) continue;
            for (const memId of c.memoryIds) {
                const mp = memPos.get(memId);
                if (!mp) continue;
                drawLine(mp.x, mp.y, cp.x, cp.y, '#64748b', 0.25, 0.8);
            }
        }

        // 画记忆间的语义边
        for (const edge of Object.values(graph.edges || {})) {
            if (edge.kind !== 'semantic') continue;
            const p1 = memPos.get(edge.sourceId);
            const p2 = memPos.get(edge.targetId);
            if (!p1 || !p2) continue;
            drawLine(p1.x, p1.y, p2.x, p2.y, '#f3c68f', 0.8, Math.min(3.5, 1.2 + edge.weight));
        }

        // 画外圈关键词节点
        for (const c of concepts) {
            const pos = conceptPos.get(c.id);
            const shortLabel = c.label.length > 6 ? `${c.label.slice(0, 6)}…` : c.label;
            const radius = Math.min(13, 8 + c.memoryIds.length * 1.4);
            drawCircleNode({
                x: pos.x,
                y: pos.y,
                r: radius,
                fill: c.category === 'character' ? '#c084fc' : c.category === 'emotion' ? '#f472b6' : '#3b82f6',
                stroke: '#e2e8f0',
                text: String(c.memoryIds.length),
                subText: shortLabel,
                onClick: () => showConceptInspector(c.id),
            });
        }

        // 画内圈记忆事件节点
        for (const mem of memories) {
            const pos = memPos.get(mem.id);
            drawCircleNode({
                x: pos.x,
                y: pos.y,
                r: mem.pinned ? 12 : 10,
                fill: mem.pinned ? '#d99b43' : mem.status === 'superseded' ? '#64748b' : '#14b8a6',
                stroke: '#ffffff',
                text: `#${mem.mesId}`,
                subText: null,
                onClick: () => showNodeInspector(mem.id),
            });
        }
        return;
    }

    // 视图 2：底层关键词思维网（真实 conceptEdges：一关键词一节点 + 带语义标识与完整语句 fact 的邻边）
    if (viewMode === 'concepts') {
        const conceptPos = new Map();
        const rx = 165;
        const ry = 108;
        concepts.forEach((c, idx) => {
            const angle = (Math.PI * 2 * idx) / Math.max(1, concepts.length) - Math.PI / 2;
            conceptPos.set(c.id, {
                x: cx + Math.cos(angle) * rx,
                y: cy + Math.sin(angle) * ry,
            });
        });

        const conceptEdgesList = Object.values(graph.conceptEdges || {});
        if (conceptEdgesList.length > 0) {
            for (const ce of conceptEdgesList) {
                const p1 = conceptPos.get(ce.sourceId);
                const p2 = conceptPos.get(ce.targetId);
                if (!p1 || !p2) continue;
                drawLine(
                    p1.x,
                    p1.y,
                    p2.x,
                    p2.y,
                    ce.kind === 'triple' ? '#f59e0b' : '#60a5fa',
                    Math.min(0.9, 0.3 + ce.weight * 0.28),
                    Math.min(4.0, 1.0 + ce.weight * 0.9)
                );
            }
        } else {
            // 兼容旧存档（尚无 conceptEdges 时按共现临时展示）
            for (let i = 0; i < concepts.length; i++) {
                for (let j = i + 1; j < concepts.length; j++) {
                    const a = concepts[i];
                    const b = concepts[j];
                    const sharedCount = a.memoryIds.filter((id) => b.memoryIds.includes(id)).length;
                    if (sharedCount <= 0) continue;
                    const p1 = conceptPos.get(a.id);
                    const p2 = conceptPos.get(b.id);
                    drawLine(p1.x, p1.y, p2.x, p2.y, '#60a5fa', 0.35, 1.2);
                }
            }
        }

        for (const c of concepts) {
            const pos = conceptPos.get(c.id);
            const shortLabel = c.label.length > 6 ? `${c.label.slice(0, 6)}…` : c.label;
            const radius = Math.min(14, 9 + c.memoryIds.length * 1.4);
            drawCircleNode({
                x: pos.x,
                y: pos.y,
                r: radius,
                fill: c.category === 'character' ? '#c084fc' : c.category === 'emotion' ? '#f472b6' : '#3b82f6',
                stroke: '#e2e8f0',
                text: String(c.memoryIds.length),
                subText: shortLabel,
                onClick: () => showConceptInspector(c.id),
            });
        }
        return;
    }

    // 视图 3：仅记忆事件链（#楼层）
    const radius = Math.min(95, 38 + memories.length * 4);
    const positions = new Map();
    memories.forEach((mem, idx) => {
        const angle = (Math.PI * 2 * idx) / Math.max(1, memories.length) - Math.PI / 2;
        positions.set(mem.id, {
            x: cx + Math.cos(angle) * radius,
            y: cy + Math.sin(angle) * radius,
        });
    });

    for (const edge of Object.values(graph.edges || {})) {
        const p1 = positions.get(edge.sourceId);
        const p2 = positions.get(edge.targetId);
        if (!p1 || !p2) continue;
        drawLine(
            p1.x,
            p1.y,
            p2.x,
            p2.y,
            edge.kind === 'semantic' ? '#f3c68f' : '#6f8fbf',
            Math.min(0.9, 0.25 + edge.weight * 0.25),
            Math.min(4, 1 + edge.weight * 1.1)
        );
    }

    for (const mem of memories) {
        const pos = positions.get(mem.id);
        drawCircleNode({
            x: pos.x,
            y: pos.y,
            r: mem.status === 'superseded' || mem.status === 'archived' ? 7 : mem.pinned ? 11 : 10,
            fill: mem.pinned ? '#d99b43' : mem.status === 'superseded' ? '#64748b' : mem.status === 'archived' ? '#475569' : '#5f92a3',
            stroke: '#e6ebf2',
            text: `#${mem.mesId}`,
            subText: null,
            onClick: () => showNodeInspector(mem.id),
        });
    }
}

function showConceptInspector(conceptId) {
    const inspector = document.getElementById('sd_mg_node_inspector');
    if (!inspector) return;
    const graph = getCurrentGraph();
    const concept = graph.concepts?.[conceptId];
    if (!concept) {
        inspector.hidden = true;
        return;
    }

    const totalMems = Object.keys(graph.memories || {}).length;
    const idf = computeConceptIdf(concept.memoryIds.length, totalMems).toFixed(2);
    const catLabel = CONCEPT_CATEGORIES[concept.category] || concept.category;

    inspector.hidden = false;
    inspector.innerHTML = '';

    const title = document.createElement('div');
    const aliasText = Array.isArray(concept.aliases) && concept.aliases.length > 0 ? ` (别名: ${concept.aliases.join('/')})` : '';
    title.innerHTML = `<b>关键词节点：${concept.label}${aliasText}</b> <span class="sd-mg-chip">${catLabel}</span> <span class="sd-mg-chip">IDF ${idf}</span>`;
    inspector.appendChild(title);

    // 展示该关键词的底层语义邻边（conceptEdges）及其承载的完整语句 fact
    const connectedConceptEdges = Object.values(graph.conceptEdges || {})
        .filter((ce) => ce.sourceId === conceptId || ce.targetId === conceptId)
        .sort((a, b) => b.weight - a.weight);

    if (connectedConceptEdges.length > 0) {
        const edgeSection = document.createElement('div');
        edgeSection.style.marginTop = '5px';
        edgeSection.style.whiteSpace = 'pre-wrap';
        const edgeLines = connectedConceptEdges.slice(0, 6).map((ce) => {
            const otherId = ce.sourceId === conceptId ? ce.targetId : ce.sourceId;
            const otherLabel = graph.concepts?.[otherId]?.label || otherId;
            const factText = ce.fact ? `：${ce.fact}` : '';
            return `⇢ —[${ce.label} w=${ce.weight.toFixed(1)}]→ ${otherLabel}${factText}`;
        });
        edgeSection.textContent = `语义邻边 (${connectedConceptEdges.length}条)：\n${edgeLines.join('\n')}`;
        inspector.appendChild(edgeSection);
    }

    const list = document.createElement('div');
    list.style.marginTop = '5px';
    const linkedSummaries = concept.memoryIds
        .map((id) => graph.memories[id])
        .filter(Boolean)
        .map((m) => `• (#${m.mesId}) ${m.summary.slice(0, 80)}${m.summary.length > 80 ? '…' : ''}`)
        .join('\n');
    list.style.whiteSpace = 'pre-wrap';
    list.textContent = `溯源完整记忆：\n${linkedSummaries || '暂无关联记忆'}`;
    inspector.appendChild(list);
}

function showNodeInspector(memoryId) {
    const inspector = document.getElementById('sd_mg_node_inspector');
    if (!inspector) return;
    const graph = getCurrentGraph();
    const mem = graph.memories[memoryId];
    if (!mem) {
        inspector.hidden = true;
        return;
    }

    const connectedEdges = Object.values(graph.edges || {}).filter(
        (e) => e.sourceId === memoryId || e.targetId === memoryId
    );
    inspector.hidden = false;
    inspector.innerHTML = '';

    const statusText =
        mem.status === 'superseded' ? '已过时' : mem.status === 'archived' ? '休眠' : mem.pinned ? '📌核心锁定' : '活跃';
    const title = document.createElement('div');
    title.innerHTML = `<b>#${mem.mesId} [${statusText}]</b> ${mem.summary}`;
    inspector.appendChild(title);

    const kwLine = document.createElement('div');
    kwLine.textContent = `关键词：${mem.keywords.join('、') || '无'} | 重要度：${mem.importance.toFixed(2)} | 召回：${mem.recallCount}次 | 邻边：${connectedEdges.length}条`;
    inspector.appendChild(kwLine);

    const btnRow = document.createElement('div');
    btnRow.className = 'sd-mg-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'menu_button';
    pinBtn.textContent = mem.pinned ? '取消核心锁定' : '📌 锁定核心';
    pinBtn.addEventListener('click', () => {
        setMemoryPinned(graph, memoryId, !mem.pinned);
        saveCurrentGraph(graph);
        renderPanel();
        showNodeInspector(memoryId);
    });
    btnRow.appendChild(pinBtn);

    if (mem.status !== 'superseded') {
        const supersedeBtn = document.createElement('button');
        supersedeBtn.type = 'button';
        supersedeBtn.className = 'menu_button';
        supersedeBtn.textContent = '标记为已过时';
        supersedeBtn.addEventListener('click', () => {
            const latest = Object.values(graph.memories)
                .filter((m) => m.id !== memoryId)
                .sort((a, b) => b.mesId - a.mesId)[0];
            if (latest) {
                supersedeMemory(graph, memoryId, latest.id);
            } else {
                mem.status = 'superseded';
            }
            saveCurrentGraph(graph);
            renderPanel();
            showNodeInspector(memoryId);
        });
        btnRow.appendChild(supersedeBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'menu_button';
    delBtn.textContent = '删除节点';
    delBtn.addEventListener('click', () => {
        deleteMemory(graph, memoryId);
        saveCurrentGraph(graph);
        inspector.hidden = true;
        renderPanel();
    });
    btnRow.appendChild(delBtn);

    inspector.appendChild(btnRow);
}

function bindPanelEvents() {
    const settings = getSettings();

    const enabledEl = document.getElementById('sd_mg_enabled');
    const summaryModeEl = document.getElementById('sd_mg_summary_mode');
    const summaryIntervalEl = document.getElementById('sd_mg_summary_interval');
    const autoCaptureEl = document.getElementById('sd_mg_auto_capture');
    const relsEl = document.getElementById('sd_mg_enable_relationships');
    const plotsEl = document.getElementById('sd_mg_enable_plot_threads');
    const quickMentionEl = document.getElementById('sd_mg_enable_quick_mention');
    const maxHopsEl = document.getElementById('sd_mg_max_hops');
    const maxTokensEl = document.getElementById('sd_mg_max_tokens');

    if (enabledEl) {
        enabledEl.checked = settings.enabled !== false;
        enabledEl.addEventListener('change', () => {
            settings.enabled = enabledEl.checked;
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (summaryModeEl) {
        summaryModeEl.value = settings.summaryMode || 'primary_inline';
        summaryModeEl.addEventListener('change', () => {
            settings.summaryMode = summaryModeEl.value;
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (summaryIntervalEl) {
        summaryIntervalEl.value = String(settings.summaryIntervalN || 4);
        summaryIntervalEl.addEventListener('change', () => {
            settings.summaryIntervalN = Math.max(2, Math.min(20, Number(summaryIntervalEl.value) || 4));
            summaryIntervalEl.value = String(settings.summaryIntervalN);
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (autoCaptureEl) {
        autoCaptureEl.checked = settings.autoCapture === true;
        autoCaptureEl.addEventListener('change', () => {
            settings.autoCapture = autoCaptureEl.checked;
            saveSettingsDebounced();
        });
    }

    if (relsEl) {
        relsEl.checked = settings.enableRelationships !== false;
        relsEl.addEventListener('change', () => {
            settings.enableRelationships = relsEl.checked;
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (plotsEl) {
        plotsEl.checked = settings.enablePlotThreads !== false;
        plotsEl.addEventListener('change', () => {
            settings.enablePlotThreads = plotsEl.checked;
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (quickMentionEl) {
        quickMentionEl.checked = settings.enableQuickMentionBar !== false;
        quickMentionEl.addEventListener('change', () => {
            settings.enableQuickMentionBar = quickMentionEl.checked;
            saveSettingsDebounced();
            renderQuickMentionBar(getCurrentGraph());
        });
    }

    if (maxHopsEl) {
        maxHopsEl.value = String(settings.maxHops || 2);
        maxHopsEl.addEventListener('change', () => {
            settings.maxHops = Number(maxHopsEl.value) || 2;
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    if (maxTokensEl) {
        maxTokensEl.value = String(settings.maxTokens || 1500);
        maxTokensEl.addEventListener('change', () => {
            settings.maxTokens = Math.max(200, Math.min(4000, Number(maxTokensEl.value) || 1500));
            saveSettingsDebounced();
            refreshPromptInjection();
        });
    }

    const graphViewModeEl = document.getElementById('sd_mg_graph_view_mode');
    if (graphViewModeEl) {
        graphViewModeEl.value = settings.graphViewMode || 'concepts';
        graphViewModeEl.addEventListener('change', () => {
            settings.graphViewMode = graphViewModeEl.value;
            saveSettingsDebounced();
            renderGraphSvg(getCurrentGraph());
        });
    }

    document.getElementById('sd_mg_preview_prompt')?.addEventListener('click', () => {
        const preview = document.getElementById('sd_mg_prompt_preview');
        if (!preview) return;
        refreshPromptInjection();
        preview.hidden = !preview.hidden;
        if (!preview.hidden) {
            preview.textContent = lastInjectedPromptText || '（当前尚无注入内容，发送对话或记录记忆后生成）';
        }
    });

    document.getElementById('sd_mg_add_manual')?.addEventListener('click', () => {
        const textarea = document.getElementById('sd_mg_manual_summary');
        const text = String(textarea?.value || '').trim();
        if (!text) return;
        const graph = getCurrentGraph();
        addMemory(graph, { summary: text }, { knownCharacters: getKnownCharacters() });
        saveCurrentGraph(graph);
        textarea.value = '';
        renderPanel();
        refreshPromptInjection();
    });

    document.getElementById('sd_mg_add_plot_thread')?.addEventListener('click', () => {
        const input = document.getElementById('sd_mg_plot_title');
        const title = String(input?.value || '').trim();
        if (!title) return;
        const ctx = getContext?.();
        const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
        const graph = getCurrentGraph();
        openPlotThread(graph, { title }, { mesId: chatLen });
        saveCurrentGraph(graph);
        input.value = '';
        renderPanel();
        refreshPromptInjection();
    });

    document.getElementById('sd_mg_trigger_next_summary')?.addEventListener('click', () => {
        forceSummaryNextTurn = true;
        refreshPromptInjection();
    });

    document.getElementById('sd_mg_capture_latest')?.addEventListener('click', () => {
        captureLatestChatTurn();
        renderPanel();
        refreshPromptInjection();
    });

    document.getElementById('sd_mg_prune_forgetting')?.addEventListener('click', () => {
        const ctx = getContext?.();
        const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
        const graph = getCurrentGraph();
        applyForgettingAndPruning(graph, chatLen);
        saveCurrentGraph(graph);
        renderPanel();
    });

    document.getElementById('sd_mg_rebalance_tree')?.addEventListener('click', () => {
        const graph = getCurrentGraph();
        rebuildIndexTree(graph);
        saveCurrentGraph(graph);
        renderPanel();
    });

    document.getElementById('sd_mg_run_test')?.addEventListener('click', () => {
        const input = document.getElementById('sd_mg_test_query');
        const output = document.getElementById('sd_mg_test_output');
        if (!input || !output) return;
        const query = String(input.value || '').trim();
        if (!query) return;

        const graph = getCurrentGraph();
        const result = recallMemories(graph, query, {
            maxHops: Number(settings.maxHops) || 2,
            maxTokens: Number(settings.maxTokens) || 1500,
            knownCharacters: getKnownCharacters(),
            reinforce: false,
        });
        if (result.items.length === 0) {
            output.textContent = `未命中相关记忆（提取词：${result.queryKeywords.join('、') || '无'}）`;
            return;
        }
        output.textContent =
            `路由分支：${result.routedBranches.join(' / ')} | 预估 ${result.totalTokens} tokens\n` +
            formatRecallPrompt(result);
    });

    document.getElementById('sd_mg_export_json')?.addEventListener('click', () => {
        const graph = getCurrentGraph();
        const blob = new Blob([JSON.stringify(graph, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sillydroid-memory-graph-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
    });

    document.getElementById('sd_mg_clear_graph')?.addEventListener('click', () => {
        const ctx = getContext?.();
        const fresh = createEmptyGraph({
            characterName: ctx?.name2 || '',
            chatId: ctx?.chatId || '',
        });
        saveCurrentGraph(fresh);
        renderPanel();
        refreshPromptInjection();
    });

    // 删楼自动回滚：清理 mesId > 当前总楼层数的未来记忆节点，并恢复被其覆盖的旧节点
    if (event_types.MESSAGE_DELETED) {
        eventSource.on(event_types.MESSAGE_DELETED, () => {
            const ctx = getContext?.();
            const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
            const graph = getCurrentGraph();
            const rolled = rollbackGraphAfterMesId(graph, chatLen);
            if (
                rolled.removedIds.length > 0 ||
                rolled.rolledBackMilestones > 0 ||
                rolled.removedThreads > 0 ||
                rolled.reopenedThreads > 0
            ) {
                saveCurrentGraph(graph);
                renderPanel();
                refreshPromptInjection();
            }
        });
    }

    // 重抽（Swipe）自动回滚：清除当前末楼旧分支产生的记忆节点，避免平行世界记忆串台
    if (event_types.MESSAGE_SWIPED) {
        eventSource.on(event_types.MESSAGE_SWIPED, () => {
            const ctx = getContext?.();
            const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
            if (chatLen <= 0) return;
            const graph = getCurrentGraph();
            const rolled = rollbackGraphAfterMesId(graph, chatLen - 1);
            if (
                rolled.removedIds.length > 0 ||
                rolled.rolledBackMilestones > 0 ||
                rolled.removedThreads > 0 ||
                rolled.reopenedThreads > 0
            ) {
                saveCurrentGraph(graph);
                renderPanel();
                refreshPromptInjection();
            }
        });
    }
}

async function mountSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('sillydroid_memory_graph_panel')) return;

    const response = await fetch(`${EXTENSION_FOLDER}/settings.html`);
    if (!response.ok) return;
    const html = await response.text();
    container.insertAdjacentHTML('beforeend', html);
    bindPanelEvents();
    renderPanel();
}

function registerEvents() {
    if (!eventSource || !event_types) return;

    eventSource.on(event_types.CHAT_CHANGED, () => {
        assistantTurnCounter = 0;
        turnsSincePrimarySummary = 0;
        forceSummaryNextTurn = false;
        renderPanel();
        refreshPromptInjection();
    });

    eventSource.on(event_types.MESSAGE_SENT, () => {
        refreshPromptInjection();
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, () => {
        const settings = getSettings();
        const ctx = getContext?.();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const latestMsg = chat.length > 0 ? chat[chat.length - 1] : null;
        let syncedFromPrimary = false;

        // 1. 优先检测原始主模型是否按协同协议输出了 <memory_graph_sync> 总结块
        if (latestMsg && !latestMsg.is_system && parseMemorySyncBlock(latestMsg.mes)) {
            const graph = getCurrentGraph();
            const ingested = ingestPrimaryModelSummary(
                graph,
                latestMsg.mes,
                { mesId: chat.length, timestamp: Date.now() },
                { knownCharacters: getKnownCharacters() }
            );
            if (ingested) {
                applyForgettingAndPruning(graph, chat.length);
                saveCurrentGraph(graph);
                turnsSincePrimarySummary = 0;
                forceSummaryNextTurn = false;
                syncedFromPrimary = true;
                renderPanel();
            }
        }

        // 2. 若本回合未产出主模型总结块，累计层数；开启本地兜底时按间隔做本地切分
        if (!syncedFromPrimary) {
            turnsSincePrimarySummary++;
            if (settings.summaryMode === 'local_only' || settings.autoCapture) {
                assistantTurnCounter++;
                if (assistantTurnCounter >= (Number(settings.captureEveryN) || 2)) {
                    assistantTurnCounter = 0;
                    captureLatestChatTurn();
                    renderPanel();
                }
            }
        }

        refreshPromptInjection();
    });

    // 删楼自动回滚：清理 mesId > 当前总楼层数的未来记忆节点，并恢复被其覆盖的旧节点
    if (event_types.MESSAGE_DELETED) {
        eventSource.on(event_types.MESSAGE_DELETED, () => {
            const ctx = getContext?.();
            const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
            const graph = getCurrentGraph();
            const rolled = rollbackGraphAfterMesId(graph, chatLen);
            if (
                rolled.removedIds.length > 0 ||
                rolled.rolledBackMilestones > 0 ||
                rolled.removedThreads > 0 ||
                rolled.reopenedThreads > 0
            ) {
                saveCurrentGraph(graph);
                renderPanel();
                refreshPromptInjection();
            }
        });
    }

    // 重抽（Swipe）自动回滚：清除当前末楼旧分支产生的记忆节点，避免平行世界记忆串台
    if (event_types.MESSAGE_SWIPED) {
        eventSource.on(event_types.MESSAGE_SWIPED, () => {
            const ctx = getContext?.();
            const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
            if (chatLen <= 0) return;
            const graph = getCurrentGraph();
            const rolled = rollbackGraphAfterMesId(graph, chatLen - 1);
            if (
                rolled.removedIds.length > 0 ||
                rolled.rolledBackMilestones > 0 ||
                rolled.removedThreads > 0 ||
                rolled.reopenedThreads > 0
            ) {
                saveCurrentGraph(graph);
                renderPanel();
                refreshPromptInjection();
            }
        });
    }
}

jQuery(async () => {
    try {
        await mountSettingsPanel();
        registerEvents();
        refreshPromptInjection();
    } catch (error) {
        console.error('[SillyDroid Memory Graph] 初始化失败:', error);
    }
});
