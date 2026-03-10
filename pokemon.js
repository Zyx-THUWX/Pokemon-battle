// ==UserScript==
// @name         PS VGC Assistant - Pro HUD (v0.7)
// @namespace    http://tampermonkey.net/
// @version      0.11
// @description  PokeAPI Integration, Chinese UI, and Manual LLM Trigger
// @match        *://play.pokemonshowdown.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    let vgcMetaData = null;
    const META_DATA_URL = 'https://raw.githubusercontent.com/Zyx-THUWX/Pokemon-battle/refs/heads/main/vgc_meta_lite.json';

    async function fetchVGCMetaData() {
        try {
            const res = await fetch(META_DATA_URL);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            vgcMetaData = data;
            console.log('[VGC Assistant] VGC Meta 数据加载成功');
        } catch (e) {
            console.warn('[VGC Assistant] VGC Meta 加载失败:', e);
            vgcMetaData = null;
        }
    }

    const isTop = (window.top === window.self);

    if (isTop) {
        console.log("[VGC Assistant] Started: PokeAPI & Manual Trigger Ready.");
        window.__vgcInjectProtocol = function(text) {
            if (typeof text !== 'string') return;
            parseShowdownProtocol(text);
            console.log("[VGC Assistant] 已注入协议并刷新面板，当前 gameState.global.turn =", gameState.global.turn);
        };
        document.addEventListener('vgc-inject', function(e) {
            if (e.detail && typeof e.detail.payload === 'string') {
                parseShowdownProtocol(e.detail.payload);
                console.log("[VGC Assistant] 已注入协议并刷新面板，当前 gameState.global.turn =", gameState.global.turn);
            }
        });
    } else {
        window.__vgcInjectProtocol = function(text) {
            if (typeof text !== 'string') return;
            window.top.postMessage({ type: 'vgc-battle-payload', payload: String(text) }, '*');
            console.log("[VGC Assistant] 已转发到顶层，请看右下角面板是否更新");
        };
        document.addEventListener('vgc-inject', function(e) {
            if (e.detail && typeof e.detail.payload === 'string')
                window.top.postMessage({ type: 'vgc-battle-payload', payload: e.detail.payload }, '*');
        });
    }

    // ==========================================
    // 菜单配置：API Key 与 模型名称
    // ==========================================
    function setApiKey() {
        const currentKey = GM_getValue('llm_api_key', '');
        const newKey = prompt('请输入大模型 API Key:', currentKey);
        if (newKey !== null && newKey.trim() !== '') {
            GM_setValue('llm_api_key', newKey.trim());
            alert('API Key 已保存。');
        }
    }

    function setModelName() {
        const currentModel = GM_getValue('llm_model_name', 'gpt-3.5-turbo');
        const newModel = prompt('请输入调用的模型名称 (例如: qwen-max, glm-4 等):', currentModel);
        if (newModel !== null && newModel.trim() !== '') {
            GM_setValue('llm_model_name', newModel.trim());
            alert('模型名称已保存。');
        }
    }

    function setApiUrl() {
        const currentUrl = GM_getValue('llm_api_url', 'https://api.openai.com');
        const newUrl = prompt('请输入大模型 API 基础地址 (例如: https://api.openai.com):', currentUrl);
        if (newUrl !== null) {
            GM_setValue('llm_api_url', newUrl.trim());
            alert('API 地址已保存。');
        }
    }

    GM_registerMenuCommand('设置 API Key', setApiKey);
    GM_registerMenuCommand('设置模型名称', setModelName);
    GM_registerMenuCommand('设置 API 地址', setApiUrl);

    // ==========================================
    // PokeAPI 数据与汉化字典
    // ==========================================
    const TYPE_TRANSLATIONS = {
        'normal': '一般', 'fire': '火', 'water': '水', 'electric': '电', 'grass': '草',
        'ice': '冰', 'fighting': '格斗', 'poison': '毒', 'ground': '地面', 'flying': '飞行',
        'psychic': '超能力', 'bug': '虫', 'rock': '岩石', 'ghost': '幽灵', 'dragon': '龙',
        'dark': '恶', 'steel': '钢', 'fairy': '妖精', 'stellar': '星晶'
    };
    const WEATHER_NAMES = { 'SunnyDay': '大晴天', 'RainDance': '下雨', 'Sandstorm': '沙暴', 'Hail': '冰雹', 'Snow': '下雪', 'none': '无' };
    const TERRAIN_NAMES = { 'Electric Terrain': '电气场地', 'Grassy Terrain': '青草场地', 'Misty Terrain': '薄雾场地', 'Psychic Terrain': '精神场地', 'none': '无' };

    // 根据种族值计算速度范围（VGC 常用 L50，兼顾 L100）
    function getSpeedRange(baseSpeed, level = 50) {
        if (baseSpeed == null || baseSpeed === '' || isNaN(Number(baseSpeed))) return null;
        const B = Number(baseSpeed);
        // 公式: floor((2*B+IV+floor(EV/4))*L/100+5)*Nature
        const calc = (iv, ev, nature) => Math.floor(Math.floor((2 * B + iv + Math.floor(ev / 4)) * level / 100 + 5) * nature);
        const min50 = calc(0, 0, 0.9);
        const max50 = calc(31, 252, 1.1);
        if (level === 50) return { min: min50, max: max50, min50, max50 };
        const min100 = calc(0, 0, 0.9);
        const max100 = calc(31, 252, 1.1);
        return { min: min50, max: max50, min50, max50, min100, max100 };
    }

    const pokeCache = {}; // 内存缓存，防止重复请求 API
    const moveCache = {}; // 招式缓存，避免重复请求

    async function fetchPokeData(engName) {
        // 格式化名字适配 PokeAPI (例如: Tapu Koko -> tapu-koko, Urshifu-Rapid-Strike -> urshifu-rapid-strike)
        let queryName = engName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
        if (pokeCache[queryName]) return pokeCache[queryName];

        const tryFetch = async (name) => {
            const res = await fetch(`https://pokeapi.co/api/v2/pokemon/${name}`);
            if (!res.ok) throw new Error('Pokemon not found');
            return res.json();
        };

        try {
            let pkmnData;
            try {
                pkmnData = await tryFetch(queryName);
            } catch (e) {
                // 形态名可能 PokeAPI 不一致，尝试只用基础种名
                const baseName = queryName.replace(/-[a-z0-9-]+$/, '');
                if (baseName && baseName !== queryName) {
                    pkmnData = await tryFetch(baseName);
                } else {
                    throw e;
                }
            }

            // 翻译属性
            const types = pkmnData.types.map(t => TYPE_TRANSLATIONS[t.type.name] || t.type.name);

            // 种族值（base stats）
            const baseStats = {};
            pkmnData.stats.forEach(s => {
                const key = s.stat.name;
                baseStats[key] = s.base_stat;
            });

            // 获取物种数据（多语言名称）
            const speciesRes = await fetch(pkmnData.species.url);
            const speciesData = await speciesRes.json();

            const zhEntry = speciesData.names.find(n => n.language.name === 'zh-Hans' || n.language.name === 'zh-Hant');
            const zhName = zhEntry ? zhEntry.name : engName;

            const result = { zhName, types, baseStats };
            pokeCache[queryName] = result;
            return result;
        } catch (e) {
            console.warn(`[PokeAPI] 无法获取 ${engName} 的数据, 降级显示`);
            return { zhName: engName, types: ['未知'], baseStats: {} };
        }
    }

    // 通过 PokeAPI 获取招式信息（属性、威力等）；PokeAPI 使用 kebab-case 如 hidden-power
    async function fetchMoveData(moveName) {
        if (!moveName) return null;
        const id = moveName.toLowerCase().trim()
            .replace(/\s+/g, '-')
            .replace(/[^a-z0-9-]/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '');
        if (moveCache[id]) return moveCache[id];
        const tryById = async (moveId) => {
            const res = await fetch(`https://pokeapi.co/api/v2/move/${moveId}`);
            if (!res.ok) throw new Error('Move not found');
            return res.json();
        };
        try {
            let data;
            try {
                data = await tryById(id);
            } catch (e) {
                // Showdown 可能用 hiddenpowerice60 等，尝试通用 hidden-power
                if (/^hiddenpower/.test(id)) {
                    try { data = await tryById('hidden-power'); } catch (e2) { throw e; }
                } else {
                    throw e;
                }
            }
            const typeEn = data.type?.name || '';
            const typeZh = TYPE_TRANSLATIONS[typeEn] || typeEn;
            const damageClass = data.damage_class?.name || '';
            const result = {
                id: data.id || id,
                name: moveName,
                typeEn,
                typeZh,
                power: data.power,
                accuracy: data.accuracy,
                damageClass,
            };
            moveCache[id] = result;
            return result;
        } catch (e) {
            console.warn('[PokeAPI] 获取招式信息失败', moveName, e);
            const fallback = { id, name: moveName, typeEn: '', typeZh: '', power: null, accuracy: null, damageClass: '' };
            moveCache[id] = fallback;
            return fallback;
        }
    }

    // ==========================================
    // 全局战况状态机（离散时间博弈：持续性效果与能力阶级精确追踪）
    // ==========================================
    const DEFAULT_WEATHER_TURNS = 5;
    const DEFAULT_TERRAIN_TURNS = 8;
    const DEFAULT_TRICK_ROOM_TURNS = 5;
    const DEFAULT_TAILWIND_TURNS = 4;
    const DEFAULT_SCREEN_TURNS = 5;

    function createEmptySlot() {
        return {
            name: '',
            zhName: '',
            types: [],
            baseStats: null,
            ability: null,
            moves: [],
            hp: '',
            hp_percent: null,
            status: 'none',
            tera_state: { terastallized: false, type: 'none' },
            boosts: { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
            revealed_item: null,
            revealed_moves: [],
            item: null,
            teraType: null,
        };
    }

    function createSideState() {
        return {
            tailwind: { active: false, turns_left: 0 },
            reflect: { active: false, turns_left: 0 },
            lightscreen: { active: false, turns_left: 0 },
            active: {},
        };
    }

    function createGlobalState() {
        return {
            turn: 0,
            weather: { type: 'none', turns_left: 0 },
            terrain: { type: 'none', turns_left: 0 },
            trick_room: { active: false, turns_left: 0 },
        };
    }

    function initGameState() {
        return {
            global: createGlobalState(),
            p1: createSideState(),
            p2: createSideState(),
        };
    }

    // 每回合触发：对所有持续性效果的 turns_left 自减，归零则销毁
    function tickTurnDurations() {
        const g = gameState.global;
        if (!g) return;

        if (g.weather.turns_left > 0) {
            g.weather.turns_left--;
            if (g.weather.turns_left <= 0) g.weather = { type: 'none', turns_left: 0 };
        }
        if (g.terrain.turns_left > 0) {
            g.terrain.turns_left--;
            if (g.terrain.turns_left <= 0) g.terrain = { type: 'none', turns_left: 0 };
        }
        if (g.trick_room.active && g.trick_room.turns_left > 0) {
            g.trick_room.turns_left--;
            if (g.trick_room.turns_left <= 0) {
                g.trick_room = { active: false, turns_left: 0 };
            }
        }

        ['p1', 'p2'].forEach(pid => {
            const side = gameState[pid];
            if (!side) return;
            if (side.tailwind.active && side.tailwind.turns_left > 0) {
                side.tailwind.turns_left--;
                if (side.tailwind.turns_left <= 0) side.tailwind = { active: false, turns_left: 0 };
            }
            if (side.reflect.active && side.reflect.turns_left > 0) {
                side.reflect.turns_left--;
                if (side.reflect.turns_left <= 0) side.reflect = { active: false, turns_left: 0 };
            }
            if (side.lightscreen.active && side.lightscreen.turns_left > 0) {
                side.lightscreen.turns_left--;
                if (side.lightscreen.turns_left <= 0) side.lightscreen = { active: false, turns_left: 0 };
            }
        });
    }

    let gameState = initGameState();

    // ==========================================
    // 核心 UI 逻辑 (静态结构 + 动态渲染)
    // ==========================================
    function ensureUIExists() {
        if (!isTop || document.getElementById('vgc-ai-panel')) return;
        if (!document.body) return;

        const panel = document.createElement('div');
        panel.id = 'vgc-ai-panel';

        panel.style.cssText = `
            position: fixed; bottom: 20px; right: 20px; width: 340px;
            background: rgba(25, 29, 36, 0.95); border: 1px solid #4CAF50;
            border-radius: 8px; box-shadow: 0 8px 16px rgba(0,0,0,0.6);
            color: #fff; font-family: sans-serif; z-index: 999999;
            display: flex; flex-direction: column; overflow: hidden;
        `;

        // 面板静态 HTML 结构
        panel.innerHTML = `
            <div style="background: #4CAF50; color: #111; padding: 8px 12px; font-weight: bold; display: flex; justify-content: space-between;">
                <span>对战信息</span>
                <span id="hud-turn">准备阶段</span>
            </div>

            <div style="padding: 10px; border-bottom: 1px solid #333; font-size: 13px; color: #aaa;">
                <span id="hud-env">天气: 无 | 场地: 无</span>
            </div>

            <div style="padding: 10px; display: flex; flex-direction: column; gap: 10px;">
                <div style="background: rgba(0,0,0,0.3); padding: 6px; border-left: 3px solid #2196F3;">
                    <div style="font-size: 12px; color: #2196F3; margin-bottom: 4px;">我方 (P1)</div>
                    <div id="hud-p1-side" style="font-size: 11px; color: #90caf9; margin-bottom: 4px;"></div>
                    <div id="hud-p1-team" style="font-size: 13px; min-height: 20px;">等待宝可梦出场...</div>
                </div>

                <div style="background: rgba(0,0,0,0.3); padding: 6px; border-left: 3px solid #f44336;">
                    <div style="font-size: 12px; color: #f44336; margin-bottom: 4px;">对手 (P2)</div>
                    <div id="hud-p2-side" style="font-size: 11px; color: #ef9a9a; margin-bottom: 4px;"></div>
                    <div id="hud-p2-team" style="font-size: 13px; min-height: 20px;">等待宝可梦出场...</div>
                </div>
            </div>

            <div style="padding: 10px; text-align: center; border-top: 1px solid #333;">
                <button id="btn-ask-ai" style="width: 100%; padding: 8px; background: #4CAF50; color: #111; border: none; border-radius: 4px; font-weight: bold; cursor: pointer; transition: 0.2s;">
                    请求大模型战术分析
                </button>
            </div>

            <div id="hud-ai-result" style="padding: 10px; font-size: 13px; color: #ccc; max-height: 200px; overflow-y: auto; display: none;">
            </div>
        `;

        document.body.appendChild(panel);

        // 绑定大模型请求按钮事件
        document.getElementById('btn-ask-ai').addEventListener('click', () => {
            askLLMForAdvice();
        });
    }

    // 根据 gameState 动态刷新 UI 内容
    function escapeHtml(str) {
        if (str == null) return '';
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    function renderUI() {
        ensureUIExists();
        const turnEl = document.getElementById('hud-turn');
        const envEl = document.getElementById('hud-env');
        const p1El = document.getElementById('hud-p1-team');
        const p2El = document.getElementById('hud-p2-team');
        if (!turnEl || !envEl || !p1El || !p2El) return;

        turnEl.innerText = gameState.global.turn === 0 ? "准备阶段" : "第 " + gameState.global.turn + " 回合";
        const w = gameState.global.weather;
        const t = gameState.global.terrain;
        const tr = gameState.global.trick_room;
        const weatherLabel = w.type === 'none' ? '无' : (WEATHER_NAMES[w.type] || w.type);
        const terrainLabel = t.type === 'none' ? '无' : (TERRAIN_NAMES[t.type] || t.type);
        let envText = `天气: ${weatherLabel}`;
        if (w.type !== 'none' && w.turns_left != null) envText += `(${w.turns_left}回合)`;
        envText += ' | 场地: ' + terrainLabel;
        if (t.type !== 'none' && t.turns_left != null) envText += `(${t.turns_left}回合)`;
        if (tr.active) envText += ' | 戏法空间(' + (tr.turns_left != null ? tr.turns_left : '') + '回合)';
        envEl.innerText = envText;

        const formatTeam = (player) => {
            const side = gameState[player];
            const slots = Object.keys(side.active || {});
            if (slots.length === 0) return '等待出场...';
            return slots.map(slot => {
                const p = side.active[slot];
                if (!p) return '';
                const hp = (p.hp != null && p.hp !== '') ? p.hp : '?';
                const nameZh = p.zhName || '';
                const nameEn = p.name || '';
                const typeLabel = (p.types || []).join('/');
                const item = p.revealed_item || p.item || '未知道具';
                const ability = p.ability || '未知特性';
                const teraLabel = (p.tera_state && p.tera_state.terastallized && p.tera_state.type !== 'none') ? `太晶: ${p.tera_state.type}` : (p.teraType ? `太晶: ${p.teraType}` : '');

                // 速度范围（L50 常见于 VGC）
                let speedRangeLine = '';
                if (p.baseStats && p.baseStats.speed != null) {
                    const range = getSpeedRange(p.baseStats.speed, 50);
                    if (range) speedRangeLine = `速度范围(L50): ${range.min}～${range.max}`;
                }

                // 种族值展示
                let statsLine = '';
                if (p.baseStats) {
                    const s = p.baseStats;
                    const hpB = s.hp, atk = s.attack, def = s.defense, spa = s['special-attack'], spd = s['special-defense'], spe = s.speed;
                    if (hpB || atk || def || spa || spd || spe) {
                        statsLine = `种族值 HP/${atk !== undefined ? 'Atk' : ''}/${def !== undefined ? 'Def' : ''}/${spa !== undefined ? 'SpA' : ''}/${spd !== undefined ? 'SpD' : ''}/${spe !== undefined ? 'Spe' : ''} ≈ ` +
                            `${hpB ?? '?'} / ${atk ?? '?'} / ${def ?? '?'} / ${spa ?? '?'} / ${spd ?? '?'} / ${spe ?? '?'}`;
                    }
                }

                // 已知招式（含已使用 revealed_moves）
                let movesHtml = '';
                const allMoves = Array.isArray(p.moves) ? p.moves.slice() : [];
                const revealed = Array.isArray(p.revealed_moves) ? p.revealed_moves : [];
                revealed.forEach(mname => { if (mname && !allMoves.some(m => m.name === mname)) allMoves.push({ name: mname }); });
                if (allMoves.length > 0) {
                    const parts = allMoves.map(m => {
                        const type = m.typeZh || m.typeEn || '';
                        const pow = (m.power != null) ? m.power : '';
                        const cls = m.damageClass || '';
                        const meta = [type, cls, pow ? `威力${pow}` : ''].filter(Boolean).join(' / ');
                        return `<div style="margin-top:2px;">
                                  <span style="color:#ffeb3b;">${escapeHtml(m.name)}</span>
                                  ${meta ? `<span style="color:#ccc; font-size:11px;">（${escapeHtml(meta)}）</span>` : ''}
                                </div>`;
                    });
                    movesHtml = `<div style="margin-top:3px; font-size:11px; color:#ccc;">已知招式：${parts.join('')}</div>`;
                }
                const boostStr = p.boosts && (p.boosts.atk || p.boosts.def || p.boosts.spa || p.boosts.spd || p.boosts.spe) ? 
                    `阶级 Atk${p.boosts.atk} Def${p.boosts.def} SpA${p.boosts.spa} SpD${p.boosts.spd} Spe${p.boosts.spe}` : '';
                const statusStr = p.status && p.status !== 'none' ? `异常: ${p.status}` : '';

                return `<div style="margin-top: 4px; padding-top:2px; border-top:1px solid rgba(255,255,255,0.06);">
                            <div>
                                <b style="color:#fff;">${escapeHtml(nameZh || nameEn || slot)}</b>
                                ${nameZh && nameEn ? `<span style="color:#aaa; font-size:11px;">（${escapeHtml(nameEn)}）</span>` : (nameEn ? `<span style="color:#aaa; font-size:11px;">（${escapeHtml(nameEn)}）</span>` : '')}
                                <span style="color:#aaa; font-size: 11px; margin-left:4px;">${escapeHtml(typeLabel)}</span>
                                ${teraLabel ? `<span style="color:#e040fb; font-size:11px; margin-left:4px;">${escapeHtml(teraLabel)}</span>` : ''}
                                <span style="float: right; color: #4CAF50;">${escapeHtml(String(hp))}</span>
                            </div>
                            <div style="margin-top:2px; font-size:11px; color:#ccc;">
                                特性：${escapeHtml(ability)}　道具：${escapeHtml(item)}
                            </div>
                            ${boostStr ? `<div style="margin-top:2px; font-size:11px; color:#ffb74d;">${escapeHtml(boostStr)}</div>` : ''}
                            ${statusStr ? `<div style="margin-top:2px; font-size:11px; color:#f48fb1;">${escapeHtml(statusStr)}</div>` : ''}
                            ${speedRangeLine ? `<div style="margin-top:2px; font-size:11px; color:#9e9e9e;">${escapeHtml(speedRangeLine)}</div>` : ''}
                            ${statsLine ? `<div style="margin-top:2px; font-size:11px; color:#ccc;">${escapeHtml(statsLine)}</div>` : ''}
                            ${movesHtml}
                        </div>`;
            }).join('');
        };

        p1El.innerHTML = formatTeam('p1');
        p2El.innerHTML = formatTeam('p2');

        const sideLabels = (pid) => {
            const side = gameState[pid];
            if (!side) return '';
            const parts = [];
            if (side.tailwind.active && side.tailwind.turns_left != null) parts.push(`顺风(${side.tailwind.turns_left})`);
            if (side.reflect.active && side.reflect.turns_left != null) parts.push(`反射壁(${side.reflect.turns_left})`);
            if (side.lightscreen.active && side.lightscreen.turns_left != null) parts.push(`光墙(${side.lightscreen.turns_left})`);
            return parts.length ? parts.join(' ') : '';
        };
        const p1SideEl = document.getElementById('hud-p1-side');
        const p2SideEl = document.getElementById('hud-p2-side');
        if (p1SideEl) p1SideEl.textContent = sideLabels('p1');
        if (p2SideEl) p2SideEl.textContent = sideLabels('p2');
    }

    window.addEventListener('DOMContentLoaded', ensureUIExists);
    window.addEventListener('load', ensureUIExists);
    window.addEventListener('DOMContentLoaded', fetchVGCMetaData);
    window.addEventListener('load', fetchVGCMetaData);

    // ==========================================
    // 核心网络逻辑：请求大模型
    // ==========================================
    function normalizeMetaKey(str) {
        if (typeof str !== 'string') return '';
        return str.toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function buildRAGContext(gameState) {
        if (!vgcMetaData || typeof gameState !== 'object') return '';
        const lines = [];
        const metaKeys = Object.keys(vgcMetaData);
        const findMetaKey = (engName) => {
            const norm = normalizeMetaKey(engName);
            if (!norm) return null;
            for (let i = 0; i < metaKeys.length; i++) {
                if (normalizeMetaKey(metaKeys[i]) === norm) return metaKeys[i];
            }
            return null;
        };

        ['p1', 'p2'].forEach(pid => {
            const side = gameState[pid];
            const label = pid === 'p1' ? '我方的' : '对手的';
            if (!side || !side.active || typeof side.active !== 'object') return;
            Object.keys(side.active).forEach(slot => {
                const p = side.active[slot];
                if (!p || !p.name) return;
                const engName = (p.name || '').trim();
                const metaKey = findMetaKey(engName);
                if (!metaKey) return;
                const meta = vgcMetaData[metaKey];
                if (!meta) return;
                const items = Array.isArray(meta.items) ? meta.items.join(', ') : '';
                const moves = Array.isArray(meta.moves) ? meta.moves.join(', ') : '';
                const teras = Array.isArray(meta.teratypes) && meta.teratypes.length > 0
                    ? meta.teratypes.join(', ') : '无';
                lines.push(`【${label} ${metaKey}】常见道具: ${items}; 常见招式: ${moves}; 常见太晶: ${teras}`);
            });
        });
        return lines.join('\n');
    }

    function askLLMForAdvice() {
        ensureUIExists();
        const apiKey = GM_getValue('llm_api_key', '');
        const modelName = GM_getValue('llm_model_name', 'gpt-3.5-turbo');
        const resultBox = document.getElementById('hud-ai-result');
        const btn = document.getElementById('btn-ask-ai');
        if (!resultBox || !btn) return;

        resultBox.style.display = 'block';

        if (!apiKey) {
            resultBox.innerHTML = "未设置 API Key，请通过油猴菜单「设置 API Key」配置。";
            resultBox.style.color = '#ff6b6b';
            return;
        }

        btn.innerText = "正在分析局势...";
        btn.style.background = "#888";
        btn.disabled = true;
        resultBox.innerHTML = "<span style=\"animation: blink 1s infinite;\">_</span> 思考中...";
        resultBox.style.color = '#4CAF50';

        const ragText = buildRAGContext(gameState);
        let userContent = '';
        if (ragText && ragText.trim()) {
            userContent += "### 环境常见配置(Meta) ###\n" + ragText.trim() + "\n\n";
        }
        userContent += "### 当前战局状态 ###\n" + JSON.stringify(gameState, null, 2);

        const payload = {
            model: modelName,
            messages: [
                {
                    "role": "system",
                    "content": "你是一个顶级的宝可梦 VGC 双打教练。请结合【当前战局状态】以及为你提供的【环境常见配置(Meta)】，进行战术推演。重点分析：1. 速度线与出手顺序 2. 对方可能携带的道具/招式带来的威胁 3. 击掌奇袭/守住博弈 4. 明确的操作建议。禁止输出废话和具体伤害计算。"
                },
                {
                    "role": "user",
                    "content": userContent
                }
            ],
            temperature: 0.3
        };

        GM_xmlhttpRequest({
            method: "POST",
            url: (GM_getValue('llm_api_url', 'https://api.openai.com').replace(/\/$/, '')) + "/v1/chat/completions",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
            data: JSON.stringify(payload),
            onload: function(response) {
                btn.innerText = "请求大模型战术分析";
                btn.style.background = "#4CAF50";
                btn.disabled = false;

                if (response.status === 200) {
                    try {
                        const result = JSON.parse(response.responseText);
                        const content = result?.choices?.[0]?.message?.content;
                        if (typeof content === 'string' && content.trim()) {
                            const advice = content.replace(/\*\*(.*?)\*\*/g, '<strong style="color: #fff;">$1</strong>');
                            resultBox.innerHTML = advice;
                        } else {
                            resultBox.innerHTML = "接口返回内容为空或格式异常。";
                            resultBox.style.color = '#ff6b6b';
                        }
                    } catch (e) {
                        resultBox.innerHTML = "解析响应失败: " + (e.message || "未知错误");
                        resultBox.style.color = '#ff6b6b';
                    }
                } else {
                    resultBox.innerHTML = "请求失败 (HTTP " + response.status + ")";
                    resultBox.style.color = '#ff6b6b';
                }
            },
            onerror: function() {
                btn.innerText = "请求大模型战术分析";
                btn.style.background = "#4CAF50";
                btn.disabled = false;
                resultBox.innerHTML = "网络请求错误";
                resultBox.style.color = '#ff6b6b';
            }
        });
    }

    // ==========================================
    // WebSocket + XHR 拦截，统一解析战斗协议
    // ==========================================
    function isBattlePayload(text) {
        if (typeof text !== 'string') return false;
        return text.indexOf('>battle-') !== -1 ||
            text.indexOf('|init|battle') !== -1 ||
            text.indexOf('|switch|') !== -1 ||
            text.indexOf('|drag|') !== -1 ||
            text.indexOf('|turn|') !== -1 ||
            text.indexOf('|request|') !== -1;
    }

    function extractPayloads(rawData) {
        const payloads = [];
        if (typeof rawData === 'string') {
            if (rawData.startsWith('a[')) {
                try {
                    const arr = JSON.parse(rawData.substring(1));
                    if (Array.isArray(arr)) {
                        arr.forEach(item => {
                            if (typeof item === 'string') payloads.push(item);
                        });
                    }
                } catch (e) {}
            }
            if (payloads.length === 0 && isBattlePayload(rawData)) payloads.push(rawData);
        } else if (rawData instanceof ArrayBuffer) {
            try {
                const s = new TextDecoder('utf-8').decode(rawData);
                extractPayloads(s).forEach(p => payloads.push(p));
            } catch (e) {}
        }
        return payloads;
    }

    function ingestBattleData(rawData) {
        const payloads = extractPayloads(rawData);
        payloads.forEach(payload => {
            if (!isBattlePayload(payload)) return;
            // 统一通过自定义事件转给上面的解析逻辑（脚本和页面不同环境也能通信）
            try {
                document.dispatchEvent(new CustomEvent('vgc-inject', {
                    detail: { payload: String(payload) },
                }));
            } catch (e) {}
        });
    }

    if (isTop) {
        window.addEventListener('message', function(event) {
            if (event.data && event.data.type === 'vgc-battle-payload' &&
                typeof event.data.payload === 'string' &&
                isBattlePayload(event.data.payload)) {
                parseShowdownProtocol(event.data.payload);
            }
        });
    }

    // 在页面真实环境里挂钩 WebSocket / XHR（通过 unsafeWindow）
    const WSGlobal = (typeof unsafeWindow !== 'undefined' ? unsafeWindow.WebSocket : window.WebSocket);
    if (WSGlobal) {
        const OriginalWebSocket = WSGlobal;
        const WrappedWebSocket = function(url, protocols) {
            const ws = new OriginalWebSocket(url, protocols);
            ws.addEventListener('message', function(event) {
                ingestBattleData(event.data);
            });
            return ws;
        };
        WrappedWebSocket.prototype = OriginalWebSocket.prototype;
        if (typeof unsafeWindow !== 'undefined') {
            unsafeWindow.WebSocket = WrappedWebSocket;
        } else {
            window.WebSocket = WrappedWebSocket;
        }
    }

    // 拦截 XHR：play 端可能通过 SockJS XHR 收数据而非 WebSocket
    const XHRGlobal = (typeof unsafeWindow !== 'undefined' ? unsafeWindow.XMLHttpRequest : window.XMLHttpRequest);
    if (XHRGlobal) {
        const OriginalXHR = XHRGlobal;
        const WrappedXHR = function() {
            const xhr = new OriginalXHR();
            const origOpen = xhr.open;
            xhr.open = function(method, url) {
                this._vgcUrl = url;
                return origOpen.apply(this, arguments);
            };
            const origSend = xhr.send;
            xhr.send = function(body) {
                const onReady = function() {
                    if (xhr.readyState !== 3 && xhr.readyState !== 4) return;
                    try {
                        const text = xhr.responseText;
                        if (text) ingestBattleData(text);
                    } catch (e) {}
                };
                if (xhr.addEventListener) {
                    xhr.addEventListener('readystatechange', onReady);
                } else {
                    const origOnReady = xhr.onreadystatechange;
                    xhr.onreadystatechange = function() {
                        onReady();
                        if (origOnReady) origOnReady.apply(this, arguments);
                    };
                }
                return origSend.apply(this, arguments);
            };
            return xhr;
        };
        WrappedXHR.prototype = OriginalXHR.prototype;
        if (typeof unsafeWindow !== 'undefined') {
            unsafeWindow.XMLHttpRequest = WrappedXHR;
        } else {
            window.XMLHttpRequest = WrappedXHR;
        }
    }

    function parseShowdownProtocol(payload) {
        if (typeof payload !== 'string') return;
        // 兼容控制台/客户端可能带上的前缀，如 "<< " 或 "<<" 
        payload = payload.replace(/^\s*<<\s*/, '');
        const lines = payload.split('\n');

        lines.forEach(line => {
            const parts = line.split('|');
            if (parts.length < 2) return;
            const command = parts[1];

            if (command === 'init') {
                gameState = initGameState();
                renderUI();
            }
            else if (command === 'turn') {
                const newTurn = parseInt(parts[2], 10) || 0;
                tickTurnDurations();
                gameState.global.turn = newTurn;
                const resultEl = document.getElementById('hud-ai-result');
                if (resultEl) resultEl.style.display = 'none';
                renderUI();
            }
            // 天气：设置 type 与 turns_left，none 则归零
            else if (command === '-weather') {
                const raw = (parts[2] || '').trim();
                if (raw === 'none') {
                    gameState.global.weather = { type: 'none', turns_left: 0 };
                } else {
                    gameState.global.weather = { type: raw, turns_left: DEFAULT_WEATHER_TURNS };
                }
                renderUI();
            }
            // 场地 / 戏法空间
            else if (command === '-fieldstart') {
                const raw = (parts[2] || '').replace('move: ', '').trim();
                if (raw === 'Trick Room') {
                    gameState.global.trick_room = { active: true, turns_left: DEFAULT_TRICK_ROOM_TURNS };
                } else {
                    gameState.global.terrain = { type: raw, turns_left: DEFAULT_TERRAIN_TURNS };
                }
                renderUI();
            }
            else if (command === '-fieldend') {
                const raw = (parts[2] || '').replace('move: ', '').trim();
                if (raw === 'Trick Room') {
                    gameState.global.trick_room = { active: false, turns_left: 0 };
                } else {
                    gameState.global.terrain = { type: 'none', turns_left: 0 };
                }
                renderUI();
            }
            // 一侧场地：顺风 / 反射壁 / 光墙
            else if (command === '-sidestart') {
                const sideId = (parts[2] || '').trim();
                const condRaw = (parts[3] || '').replace('move: ', '').trim();
                const player = sideId === 'p1' || sideId === 'p2' ? sideId : null;
                if (!player || !gameState[player]) return;
                const cond = condRaw.toLowerCase();
                if (cond.includes('tailwind') || condRaw === 'Tailwind') {
                    gameState[player].tailwind = { active: true, turns_left: DEFAULT_TAILWIND_TURNS };
                } else if (cond.includes('reflect') || condRaw === 'Reflect') {
                    gameState[player].reflect = { active: true, turns_left: DEFAULT_SCREEN_TURNS };
                } else if (cond.includes('lightscreen') || condRaw === 'Light Screen') {
                    gameState[player].lightscreen = { active: true, turns_left: DEFAULT_SCREEN_TURNS };
                }
                renderUI();
            }
            else if (command === '-sideend') {
                const sideId = (parts[2] || '').trim();
                const condRaw = (parts[3] || '').replace('move: ', '').trim();
                const player = sideId === 'p1' || sideId === 'p2' ? sideId : null;
                if (!player || !gameState[player]) return;
                const cond = condRaw.toLowerCase();
                if (cond.includes('tailwind') || condRaw === 'Tailwind') {
                    gameState[player].tailwind = { active: false, turns_left: 0 };
                } else if (cond.includes('reflect') || condRaw === 'Reflect') {
                    gameState[player].reflect = { active: false, turns_left: 0 };
                } else if (cond.includes('lightscreen') || condRaw === 'Light Screen') {
                    gameState[player].lightscreen = { active: false, turns_left: 0 };
                }
                renderUI();
            }
            // 形态/太晶等详情变化（含太晶化时 DETAILS 会带 tera:Type）
            else if (command === 'detailschange') {
                const pokemonPart = (parts[2] || '').trim();
                const detailsPart = (parts[3] || '').trim();
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0 || !detailsPart) return;
                const positionStr = pokemonPart.substring(0, colonIdx).trim();
                const player = positionStr.substring(0, 2);
                const slot = positionStr.substring(2) || positionStr;
                const active = gameState[player] && gameState[player].active;
                if (!active || !active[slot]) return;
                const teraMatch = detailsPart.match(/,?\s*tera:(\w+)/i);
                if (teraMatch) {
                    const typeEn = teraMatch[1].toLowerCase();
                    const typeZh = TYPE_TRANSLATIONS[typeEn] || teraMatch[1];
                    active[slot].tera_state = { terastallized: true, type: typeZh };
                    active[slot].teraType = typeZh;
                    renderUI();
                }
            }
            // 换人与出场 协议: |switch|POKEMON|DETAILS|HP STATUS；有时 DETAILS 与 HP 合并为 3 段
            else if (command === 'switch' || command === 'drag') {
                const pokemonPart = (parts[2] || '').trim();
                let detailsPart = (parts[3] || '').trim();
                let hpStatusPart = (parts[4] != null && parts[4] !== '') ? String(parts[4]).trim() : '';
                if (hpStatusPart === '' && detailsPart && /^\d+(\/\d+)?(\s+.*)?$/.test(detailsPart)) {
                    hpStatusPart = detailsPart.split(/\s+/)[0];
                    detailsPart = '';
                }
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const positionStr = pokemonPart.substring(0, colonIdx).trim();
                const nameFromId = pokemonPart.substring(colonIdx + 1).trim();
                const species = detailsPart ? detailsPart.split(',')[0].trim() : nameFromId;
                const pokeName = (species || nameFromId).trim();
                if (!pokeName) return;
                const player = positionStr.substring(0, 2);
                const slot = positionStr.substring(2) || positionStr;
                const hpInfo = hpStatusPart ? hpStatusPart.split(/\s+/)[0] : '';
                const statusPart = hpStatusPart ? hpStatusPart.split(/\s+/).slice(1).join(' ') : '';
                const statusFirst = statusPart ? statusPart.split(/\s+/)[0].trim().toLowerCase() : '';
                const statusNorm = statusFirst && /^(brn|par|slp|frz|psn|tox)$/.test(statusFirst) ? statusFirst : 'none';

                let hp_percent = null;
                if (hpInfo && hpInfo.includes('/')) {
                    const [cur, max] = hpInfo.split('/').map(Number);
                    if (max > 0 && !isNaN(cur)) hp_percent = Math.round((cur / max) * 100);
                } else if (hpInfo && /^\d+$/.test(hpInfo)) {
                    hp_percent = parseInt(hpInfo, 10);
                }

                let tera_state = { terastallized: false, type: 'none' };
                if (detailsPart) {
                    const teraMatch = detailsPart.match(/,?\s*tera:(\w+)/i);
                    if (teraMatch) {
                        const typeZh = TYPE_TRANSLATIONS[teraMatch[1].toLowerCase()] || teraMatch[1];
                        tera_state = { terastallized: true, type: typeZh };
                    }
                }

                if ((player !== 'p1' && player !== 'p2') || !slot) return;

                const existing = gameState[player].active[slot] || {};
                const base = createEmptySlot();
                gameState[player].active[slot] = Object.assign({}, base, {
                    name: pokeName,
                    zhName: existing.zhName || pokeName,
                    types: existing.types || ['读取中...'],
                    baseStats: existing.baseStats || null,
                    ability: existing.ability || null,
                    moves: existing.moves || [],
                    item: existing.item || null,
                    teraType: tera_state.terastallized ? tera_state.type : (existing.teraType || null),
                    hp: hpInfo,
                    hp_percent,
                    status: statusNorm,
                    tera_state,
                    boosts: { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
                    revealed_item: existing.revealed_item || null,
                    revealed_moves: existing.revealed_moves ? existing.revealed_moves.slice() : [],
                });
                renderUI();

                fetchPokeData(pokeName).then(data => {
                    const cur = gameState[player].active[slot];
                    if (cur && cur.name === pokeName) {
                        cur.zhName = data.zhName;
                        cur.types = data.types;
                        cur.baseStats = data.baseStats;
                        renderUI();
                    }
                });
            }
            else if (command === 'move') {
                // |move|POKEMON|MOVE|TARGET|...
                const pokemonPart = (parts[2] || '').trim();
                const moveName = (parts[3] || '').trim();
                const colonIdx = pokemonPart.indexOf(':');
                if (!moveName || colonIdx < 0) return;
                const positionStr = pokemonPart.substring(0, colonIdx).trim();
                const player = positionStr.substring(0, 2);
                const slot = positionStr.substring(2) || positionStr;
                const side = gameState[player] && gameState[player].active;
                if (!side || !side[slot]) return;
                const p = side[slot];
                if (!Array.isArray(p.moves)) p.moves = [];
                if (!Array.isArray(p.revealed_moves)) p.revealed_moves = [];
                if (!p.revealed_moves.includes(moveName)) {
                    p.revealed_moves.push(moveName);
                }
                if (!p.moves.some(m => m.name === moveName)) {
                    const moveEntry = { name: moveName };
                    p.moves.push(moveEntry);
                    renderUI();
                    // 异步补充 PokeAPI 信息
                    fetchMoveData(moveName).then(info => {
                        if (!info) return;
                        const cur = side[slot];
                        if (!cur || !Array.isArray(cur.moves)) return;
                        const target = cur.moves.find(m => m.name === moveName);
                        if (!target) return;
                        target.typeEn = info.typeEn;
                        target.typeZh = info.typeZh;
                        target.power = info.power;
                        target.accuracy = info.accuracy;
                        target.damageClass = info.damageClass;
                        renderUI();
                    });
                }
            }
            // 伤害与回复：更新 hp 与 hp_percent
            else if (command === '-damage' || command === '-heal') {
                const fullPart = (parts[2] || '').trim();
                const colonIdx = fullPart.indexOf(':');
                if (colonIdx < 0) return;
                const positionStr = fullPart.substring(0, colonIdx).trim();
                const player = positionStr.substring(0, 2);
                const slot = positionStr.substring(2) || positionStr;
                const hpPart = (parts[3] != null) ? String(parts[3]).trim() : '';
                const newHp = hpPart ? hpPart.split(/\s+/)[0] : '';
                const active = gameState[player] && gameState[player].active;
                if (active && active[slot]) {
                    active[slot].hp = newHp || active[slot].hp;
                    if (newHp && newHp.includes('/')) {
                        const [cur, max] = newHp.split('/').map(Number);
                        if (max > 0 && !isNaN(cur)) active[slot].hp_percent = Math.round((cur / max) * 100);
                    } else if (newHp && /^\d+$/.test(newHp)) {
                        active[slot].hp_percent = parseInt(newHp, 10);
                    }
                    renderUI();
                }
            }
            // 能力阶级
            else if (command === '-boost') {
                const pokemonPart = (parts[2] || '').trim();
                const stat = (parts[3] || '').trim().toLowerCase();
                const amount = parseInt(parts[4], 10) || 0;
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p && p.boosts && stat in p.boosts) {
                    p.boosts[stat] = Math.min(6, (p.boosts[stat] || 0) + amount);
                    renderUI();
                }
            }
            else if (command === '-unboost') {
                const pokemonPart = (parts[2] || '').trim();
                const stat = (parts[3] || '').trim().toLowerCase();
                const amount = parseInt(parts[4], 10) || 0;
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p && p.boosts && stat in p.boosts) {
                    p.boosts[stat] = Math.max(-6, (p.boosts[stat] || 0) - amount);
                    renderUI();
                }
            }
            else if (command === '-setboost') {
                const pokemonPart = (parts[2] || '').trim();
                const stat = (parts[3] || '').trim().toLowerCase();
                const amount = parseInt(parts[4], 10) || 0;
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p && p.boosts && stat in p.boosts) {
                    p.boosts[stat] = Math.max(-6, Math.min(6, amount));
                    renderUI();
                }
            }
            else if (command === '-clearboost' || command === '-clearallboost') {
                if (command === '-clearallboost') {
                    ['p1', 'p2'].forEach(pid => {
                        Object.keys(gameState[pid].active || {}).forEach(s => {
                            const p = gameState[pid].active[s];
                            if (p && p.boosts) p.boosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
                        });
                    });
                } else {
                    const pokemonPart = (parts[2] || '').trim();
                    const colonIdx = pokemonPart.indexOf(':');
                    if (colonIdx >= 0) {
                        const player = pokemonPart.substring(0, 2);
                        const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                        const p = gameState[player] && gameState[player].active[slotKey];
                        if (p && p.boosts) p.boosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
                    }
                }
                renderUI();
            }
            else if (command === '-status') {
                const pokemonPart = (parts[2] || '').trim();
                const statusRaw = (parts[3] || '').trim().toLowerCase();
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p && /^(brn|par|slp|frz|psn|tox)$/.test(statusRaw)) {
                    p.status = statusRaw;
                    renderUI();
                }
            }
            else if (command === '-curestatus') {
                const pokemonPart = (parts[2] || '').trim();
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p) {
                    p.status = 'none';
                    renderUI();
                }
            }
            else if (command === '-item') {
                const pokemonPart = (parts[2] || '').trim();
                const itemName = (parts[3] || '').trim();
                const colonIdx = pokemonPart.indexOf(':');
                if (colonIdx < 0 || !itemName) return;
                const player = pokemonPart.substring(0, 2);
                const slotKey = pokemonPart.substring(2).split(':')[0].trim();
                const p = gameState[player] && gameState[player].active[slotKey];
                if (p) {
                    p.revealed_item = itemName;
                    p.item = p.item || itemName;
                    renderUI();
                }
            }
            else if (command === 'request') {
                // 只在自己操作时可见，观战时一般不会收到
                const jsonStr = line.slice(line.indexOf('|request|') + 9).trim();
                if (!jsonStr || jsonStr === 'null') return;
                try {
                    const req = JSON.parse(jsonStr);
                    const side = req.side;
                    if (!side || !side.id) return;
                    const player = side.id; // p1 或 p2
                    const activeList = side.pokemon || [];
                    const activeMon = activeList.find(m => m.active);
                    const activeSlots = Object.keys(gameState[player]?.active || {});
                    if (!activeMon || activeSlots.length === 0) return;
                    const slot = activeSlots[0];
                    const container = gameState[player].active[slot];
                    if (!container) return;

                    // 更新种族值与中英文名（details 与 stats）
                    if (activeMon.details) {
                        const species = activeMon.details.split(',')[0].trim();
                        container.name = species || container.name;
                    }
                    if (activeMon.stats) {
                        container.baseStats = {
                            hp: activeMon.stats.hp,
                            attack: activeMon.stats.atk,
                            defense: activeMon.stats.def,
                            'special-attack': activeMon.stats.spa,
                            'special-defense': activeMon.stats.spd,
                            speed: activeMon.stats.spe,
                        };
                    }
                    if (!container.boosts) container.boosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
                    if (container.status === undefined) container.status = 'none';
                    if (!container.tera_state) container.tera_state = { terastallized: false, type: 'none' };
                    if (activeMon.item) {
                        container.item = activeMon.item;
                        container.revealed_item = container.revealed_item || activeMon.item;
                    }
                    if (activeMon.ability || activeMon.baseAbility) {
                        container.ability = activeMon.ability || activeMon.baseAbility;
                    }
                    if (activeMon.teraType) {
                        const typeZh = TYPE_TRANSLATIONS[String(activeMon.teraType).toLowerCase()] || activeMon.teraType;
                        container.teraType = typeZh;
                        container.tera_state = container.tera_state || { terastallized: false, type: typeZh };
                        container.tera_state.type = typeZh;
                    }

                    // 从 active.moves 里同步我方当前可用招式（包含未曾出手的）
                    if (Array.isArray(req.active) && req.active[0] && Array.isArray(req.active[0].moves)) {
                        const moves = req.active[0].moves;
                        container.moves = container.moves || [];
                        moves.forEach(m => {
                            const name = m.move;
                            if (!name) return;
                            if (!container.moves.some(x => x.name === name)) {
                                container.moves.push({ name });
                                fetchMoveData(name).then(info => {
                                    if (!info) return;
                                    const cur = gameState[player]?.active[slot];
                                    if (!cur || !Array.isArray(cur.moves)) return;
                                    const target = cur.moves.find(x => x.name === name);
                                    if (!target) return;
                                    target.typeEn = info.typeEn;
                                    target.typeZh = info.typeZh;
                                    target.power = info.power;
                                    target.accuracy = info.accuracy;
                                    target.damageClass = info.damageClass;
                                    renderUI();
                                });
                            }
                        });
                    }
                    renderUI();
                } catch (e) {
                    // 忽略 request 解析错误
                }
            }
        });
    }
})();