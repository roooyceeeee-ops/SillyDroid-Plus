/**
 * SillyDroid Memory Graph — 零依赖中英双语语义切分与关键词/维度分类器
 *
 * 目标：
 * 1. 手机端零重型依赖，直接从对话或记忆摘要中提取高信息量关键词（人物、地点、物品、情绪、核心事件词）。
 * 2. 过滤停用词与泛化词，并结合 IDF 权重压制高频枢纽词爆炸。
 */

const STOP_WORDS = new Set([
    // 中文常见虚词/高频泛词
    '我们', '你们', '他们', '她们', '自己', '什么', '怎么', '为什么', '这样', '那样', '这里', '那里',
    '因为', '所以', '但是', '然后', '接着', '如果', '虽然', '还是', '已经', '正在', '可以', '应该',
    '没有', '不是', '就是', '一个', '一些', '一下', '一起', '开始', '结束', '时候', '今天', '昨天',
    '明天', '现在', '刚才', '之后', '之前', '非常', '十分', '有点', '感觉', '觉得', '知道', '看到',
    '听到', '说道', '回答', '问道', '看着', '笑着', '轻轻', '缓缓', '突然', '慢慢', '似乎', '仿佛',
    '只是', '不过', '而且', '或者', '以及', '关于', '对于', '通过', '进行', '出来', '进去', '起来',
    '下去', '过来', '过去', '大家', '东西', '事情', '地方', '声音', '眼神', '表情', '动作', '样子',
    // 英文停用词
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'were', 'been', 'they', 'them',
    'their', 'what', 'when', 'where', 'which', 'while', 'about', 'after', 'before', 'could', 'would',
    'should', 'there', 'here', 'just', 'like', 'into', 'over', 'some', 'very', 'then', 'than', 'also',
    'said', 'asked', 'replied', 'looked', 'smiled', 'felt', 'know', 'think', 'want', 'going', 'really',
]);

const CATEGORY_HINTS = {
    location: [
        '城', '镇', '村', '街', '巷', '楼', '塔', '殿', '宫', '府', '院', '馆', '店', '室', '厅', '房',
        '山', '谷', '林', '海', '河', '湖', '岛', '桥', '港', '站', '校', '学院', '酒吧', '咖啡', '森林',
        '城堡', '基地', '废墟', '遗址', '神社', '教堂', '医院', '广场', '营地',
    ],
    item: [
        '剑', '刀', '枪', '杖', '戒', '链', '佩', '玉', '镜', '书', '卷', '信', '药', '瓶', '钥', '锁',
        '盒', '箱', '石', '晶', '珠', '花', '符', '牌', '徽', '印', '衣', '袍', '甲', '冠', '灯', '钟',
        '手机', '怀表', '日记', '吊坠', '契约', '地图', '项链', '戒指', '匕首', '断剑',
    ],
    emotion: [
        '愤怒', '悲伤', '愧疚', '恐惧', '害怕', '嫉妒', '信任', '怀疑', '爱意', '恨意', '绝望', '希望',
        '焦虑', '温柔', '冷漠', '背叛', '思念', '痛苦', '欣喜', '后悔', '怨恨', '感激', '孤独', '执念',
    ],
    world: [
        '魔法', '灵力', '教会', '帝国', '王国', '联邦', '组织', '协议', '法则', '禁忌', '血脉', '诅咒',
        '神明', '魔族', '精灵', '契约', '异能', '赛博', '公司', '议会', '家族', '宗门', '王朝',
    ],
    plot: [
        '约定', '誓言', '秘密', '真相', '任务', '委托', '调查', '追杀', '逃亡', '重逢', '决战', '仪式',
        '失踪', '谋杀', '阴谋', '交易', '和解', '决裂', '告白', '救援', '审判', '觉醒', '实验',
    ],
};

const CJK_SPLIT_REGEX = /[，。！？、；：“”‘’「」『』《》（）()\[\]{}<>—…\-\s,.!?;:'"`~|\\/]+/g;
const CJK_PARTICLES = /[的了着过在把被给向往从和与跟及并也还都就才很更最挺太再又已仍曾将要会能肯敢得地啊呢吧吗嘛呀哦哇唉哼]/g;

/**
 * 标准情绪词表（供上游主模型 Prompt 约束 + 本地同义词归并共用）
 */
export const CANONICAL_EMOTION_VOCAB = Object.freeze([
    '喜悦', '愤怒', '悲伤', '恐惧', '信任', '怀疑', '愧疚', '爱意', '敌意', '震惊', '温柔', '孤独',
]);

/**
 * 同义词归并组：每组 key 为标准词，value 为需要统一归并的近义表达
 */
const SYNONYM_GROUPS = Object.freeze({
    喜悦: ['开心', '快乐', '高兴', '欣喜', '愉悦', '欢喜', '兴奋', '愉快', 'happy', 'joy', 'joyful', 'glad'],
    愤怒: ['生气', '恼火', '暴怒', '气愤', '怒火', '恼怒', '震怒', 'angry', 'furious', 'rage'],
    悲伤: ['难过', '伤心', '哀伤', '悲痛', '痛苦', '失落', '沮丧', 'sad', 'sorrow', 'grief'],
    恐惧: ['害怕', '畏惧', '惊恐', '恐慌', '胆怯', '畏缩', 'fear', 'afraid', 'scared', 'terrified'],
    信任: ['信赖', '相信', '托付', '依赖', 'trust'],
    怀疑: ['猜忌', '疑心', '质疑', '不信', '警戒', '警惕', 'suspicion', 'doubt'],
    愧疚: ['内疚', '自责', '抱歉', '悔恨', '后悔', 'guilt', 'regret'],
    爱意: ['喜欢', '爱慕', '深爱', '心动', '倾心', '眷恋', 'love', 'affection'],
    敌意: ['仇恨', '怨恨', '恨意', '厌恶', '敌视', '反感', 'hatred', 'hostility'],
    震惊: ['惊讶', '吃惊', '诧异', '愕然', '骇然', 'shock', 'surprised'],
    和解: ['冰释前嫌', '言归于好', '重归于好', '握手言和', '原谅'],
    决裂: ['翻脸', '反目', '断交', '破裂', '分道扬镳'],
    背叛: ['出卖', '叛变', '倒戈', '背弃', 'betrayal'],
    约定: ['承诺', '誓言', '盟约', '保证', '契约', 'promise', 'vow'],
    受伤: ['负伤', '重伤', '挂彩', '创伤', 'injured', 'wounded'],
    治愈: ['治疗', '疗伤', '痊愈', '康复', 'heal', 'healed'],
});

const SYNONYM_LOOKUP = (() => {
    const map = new Map();
    for (const [canonical, variants] of Object.entries(SYNONYM_GROUPS)) {
        map.set(canonical.toLowerCase(), canonical);
        for (const variant of variants) {
            map.set(String(variant).toLowerCase(), canonical);
        }
    }
    return map;
})();

/**
 * 将近义词统一归并为标准概念词（如 开心/快乐/愉悦 -> 喜悦），防止图谱概念分裂。
 */
export function canonicalizeConcept(label) {
    const cleaned = String(label || '').trim();
    if (!cleaned) return '';
    return SYNONYM_LOOKUP.get(cleaned.toLowerCase()) || cleaned;
}

/**
 * 判断是否为西方/异世界常见中点全名（如 保罗·格雷拉特、洛琪希·米格路迪亚），或中国世界观复姓/三字姓名（如 诸葛孔明、林清雪）
 */
const MIDDLE_DOT_NAME_REGEX =
    /([\u4e00-\u9fff]{2,4}[·•・][^\s，。！？、；：“”‘’「」『』《》（）现说看笑走来去在将把被给向对与和的了着过抛接受惊是让叫]{2,5})(?=[现说看笑走来去在将把被给向对与和的了着过抛接受惊是让叫，。！？、；：“”‘’「」『』《》（）\s]|$)/g;

const CHINESE_COMPOUND_SURNAMES = new Set([
    '欧阳', '司马', '上官', '诸葛', '慕容', '独孤', '南宫', '司徒', '皇甫', '轩辕',
    '公孙', '令狐', '长孙', '宇文', '东方', '百里', '端木', '西门', '夏侯', '尉迟',
    '太史', '闻人', '赫连', '澹台', '宗政', '濮阳', '淳于', '单于', '公冶', '申屠',
]);

const CHINESE_HONORIFIC_SUFFIX_REGEX =
    /(?:先生|小姐|女士|大人|殿下|阁下|陛下|师父|师尊|师兄|师姐|师弟|师妹|掌门|宗主|长老|公子|姑娘|少侠|女侠|道友|道长|仙子|前辈|老师|医生|博士|队长|将军|公主|王子|老板|管家|总)$/;

export function normalizeMiddleDotName(label) {
    return String(label || '').trim().replace(/[•・]/g, '·');
}

/**
 * 为已确认的角色名自动推导安全简称（绝不产生单字别名，避免误匹配普通词）：
 * - 西幻中点全名：保罗·格雷拉特 -> ['保罗']
 * - 中文复姓四字名：上官婉儿 -> ['婉儿']，诸葛孔明 -> ['孔明']
 * - 中文单姓三字名（仅在 category === 'character' 时启用）：林清雪 -> ['清雪']
 */
export function extractCharacterNameAliases(fullName, category = 'general') {
    const normalized = normalizeMiddleDotName(fullName);
    if (!normalized) return [];

    // 1. 中点全名（西幻/日轻/科幻译名）
    if (normalized.includes('·')) {
        const prefix = normalized.split('·')[0].trim();
        return prefix.length >= 2 ? [prefix] : [];
    }

    // 2. 中国世界观姓名（仅对已确认为人物的纯中文名推导后 2 字名，避免把普通 3 字地名/物品名拆坏）
    if (category === 'character' && /^[\u4e00-\u9fff]{3,4}$/.test(normalized)) {
        if (CHINESE_HONORIFIC_SUFFIX_REGEX.test(normalized)) {
            return [];
        }
        if (normalized.length === 4) {
            const surname2 = normalized.slice(0, 2);
            const given2 = normalized.slice(2);
            if (CHINESE_COMPOUND_SURNAMES.has(surname2) && !STOP_WORDS.has(given2)) {
                return [given2];
            }
            return [];
        }
        if (normalized.length === 3) {
            const given2 = normalized.slice(1);
            if (!STOP_WORDS.has(given2)) {
                return [given2];
            }
        }
    }

    return [];
}

export function extractGivenNameAlias(fullName, category = 'general') {
    const aliases = extractCharacterNameAliases(fullName, category);
    return aliases.length > 0 ? aliases[0] : null;
}

/**
 * 推测单个关键词所属的高维索引树分类
 */
export function classifyConcept(keyword, knownCharacters = []) {
    const text = normalizeMiddleDotName(keyword);
    if (!text) return 'general';

    if (/^[\u4e00-\u9fff]{2,5}·[\u4e00-\u9fff]{2,6}$/.test(text)) {
        return 'character';
    }

    const lower = text.toLowerCase();
    for (const name of knownCharacters) {
        if (!name) continue;
        const normalized = String(name).trim().toLowerCase();
        if (normalized && (lower === normalized || (normalized.length >= 2 && lower.includes(normalized)))) {
            return 'character';
        }
    }

    for (const [category, hints] of Object.entries(CATEGORY_HINTS)) {
        for (const hint of hints) {
            if (text.includes(hint)) {
                return category;
            }
        }
    }

    // 常见中文人名/称谓特征（含仙侠/古风/现代称谓后缀）
    if (CHINESE_HONORIFIC_SUFFIX_REGEX.test(text)) {
        return 'character';
    }

    // 复姓 3~4 字纯中文名（如 上官婉儿、诸葛亮、慕容复）
    if (/^[\u4e00-\u9fff]{3,4}$/.test(text) && CHINESE_COMPOUND_SURNAMES.has(text.slice(0, 2))) {
        return 'character';
    }

    return 'general';
}

/**
 * 从文本中提取结构化关键词列表：[{ label, category, score }]
 */
export function extractKeywords(text, options = {}) {
    const raw = String(text || '').trim();
    if (!raw) return [];

    const maxKeywords = Number.isInteger(options.maxKeywords) ? options.maxKeywords : 12;
    const knownCharacters = Array.isArray(options.knownCharacters) ? options.knownCharacters : [];
    const candidateScores = new Map();

    const addCandidate = (term, boost = 1.0) => {
        const cleaned = canonicalizeConcept(term);
        if (!cleaned) return;
        const lower = cleaned.toLowerCase();
        if (STOP_WORDS.has(lower)) return;
        const isAscii = /^[a-z0-9_-]+$/i.test(cleaned);
        if (isAscii && cleaned.length < 3) return;
        if (!isAscii && (cleaned.length < 2 || cleaned.length > 10)) return;

        const prev = candidateScores.get(cleaned) || 0;
        candidateScores.set(cleaned, prev + boost);
    };

    // 1. 已知角色名与中点全名（如 保罗·格雷拉特、洛琪希·米格路迪亚）优先提取
    for (const name of knownCharacters) {
        const cleanName = normalizeMiddleDotName(name);
        if (cleanName.length >= 2 && raw.includes(cleanName)) {
            addCandidate(cleanName, 3.0);
        }
    }

    let dotMatch;
    MIDDLE_DOT_NAME_REGEX.lastIndex = 0;
    while ((dotMatch = MIDDLE_DOT_NAME_REGEX.exec(raw)) !== null) {
        addCandidate(normalizeMiddleDotName(dotMatch[0]), 2.8);
    }

    // 2. 引号/书名号内的专有名词或核心概念（高权重）
    const quotedRegex = /[「『《“]([^」』》”\n]{2,10})[」』》”]/g;
    let qMatch;
    while ((qMatch = quotedRegex.exec(raw)) !== null) {
        addCandidate(qMatch[1], 2.4);
    }

    // 3. 英文专有名词或核心实词
    const enRegex = /\b[A-Za-z][A-Za-z0-9_-]{2,20}\b/g;
    let eMatch;
    while ((eMatch = enRegex.exec(raw)) !== null) {
        const word = eMatch[0];
        const isCapitalized = /^[A-Z]/.test(word);
        addCandidate(word, isCapitalized ? 1.8 : 1.0);
    }

    // 4. 中文分句 + 助词切分提取实词片段（仅保留 2~4 字完整词块或命中类别词根的干净词，避免盲目滑动 n-gram 产生“纳村村/剑后立”类碎片）
    const clauses = raw.split(CJK_SPLIT_REGEX).filter(Boolean);
    const highConfidenceOnly = options.highConfidenceOnly === true;
    for (const clause of clauses) {
        const subChunks = clause.split(CJK_PARTICLES).filter(Boolean);
        for (const chunk of subChunks) {
            const cjkOnly = chunk.replace(/[^\u4e00-\u9fff]/g, '');
            if (cjkOnly.length < 2) continue;

            if (cjkOnly.length <= 4) {
                addCandidate(cjkOnly, 1.5);
            } else if (!highConfidenceOnly) {
                // 对长词块只提取命中同义词表或显式类别词典（情绪/世界观/剧情/物品）的干净词，不做无差别滑窗切片
                for (const [canonical] of Object.entries(SYNONYM_GROUPS)) {
                    if (cjkOnly.includes(canonical)) {
                        addCandidate(canonical, 1.8);
                    }
                }
                for (const [variant, canonical] of SYNONYM_LOOKUP.entries()) {
                    if (/[\u4e00-\u9fff]/.test(variant) && variant.length >= 2 && cjkOnly.includes(variant)) {
                        addCandidate(canonical, 1.7);
                    }
                }
                for (const hints of Object.values(CATEGORY_HINTS)) {
                    for (const hint of hints) {
                        if (hint.length >= 2 && cjkOnly.includes(hint)) {
                            addCandidate(hint, 1.6);
                        }
                    }
                }
            }
        }
    }

    // 5. 去重包含关系（若长词已入选且得分接近，避免短碎片重复占满名额）
    const sorted = Array.from(candidateScores.entries())
        .map(([label, score]) => ({
            label,
            category: classifyConcept(label, knownCharacters),
            score,
        }))
        .sort((a, b) => b.score - a.score || b.label.length - a.label.length);

    const selected = [];
    for (const item of sorted) {
        if (selected.length >= maxKeywords) break;
        const shadowed = selected.some(
            (existing) =>
                existing.label !== item.label &&
                existing.label.includes(item.label) &&
                existing.score >= item.score * 0.85
        );
        if (!shadowed) {
            selected.push(item);
        }
    }

    return selected;
}

/**
 * 计算概念节点的 IDF 阻尼系数，防止高频泛词形成超级枢纽节点
 * df = 该概念连接的记忆条数，totalMemories = 图中总记忆数
 */
export function computeConceptIdf(df, totalMemories) {
    const safeDf = Math.max(1, Number(df) || 1);
    const safeTotal = Math.max(1, Number(totalMemories) || 1);
    // 当词几乎出现在所有记忆中时显著降权；仅出现在 1~3 条记忆中的稀有词保持高权
    const rawIdf = Math.log((safeTotal + 1.5) / (safeDf + 0.5)) + 0.35;
    return Math.max(0.12, Math.min(2.0, rawIdf));
}
