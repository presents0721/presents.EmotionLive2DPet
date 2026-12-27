/**
 * 具身表演层：把 C# 下发的情绪事件 / VAD / 语音包络 / 原生动作接到 Soullink 引擎，
 * 再把引擎每帧产出的 Live2D 参数写进模型，实现连续情绪、FACS 表情、身体小动作与口型。
 *
 * 依赖：
 *  - window.Soullink（lib/soullink/soullink.js）
 *  - window.SoullinkProfile.buildProfile（profile.js）
 *  - pet.js 提供的 messageBus / model / window.isOverModelAt
 */
(function () {
    'use strict';

    const S = window.Soullink;
    if (!S) {
        console.error('[Embodiment] Soullink 引擎未加载，具身表演不可用');
        return;
    }

    const MotionPriority = (PIXI.live2d && PIXI.live2d.MotionPriority) || {
        NONE: 0, IDLE: 1, NORMAL: 2, FORCE: 3,
    };

    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

    // ---- 语音包络分析器：优先真实包络，其次说话状态噪声 ----
    const envelopeAnalyzer = {
        levels: null,
        windowMs: 60,
        startMs: 0,
        active: false,
        level: 0,

        getLevel() {
            if (!this.active) return 0;

            if (this.levels && this.levels.length > 0) {
                const index = Math.floor((Date.now() - this.startMs) / this.windowMs);
                const i = clamp(index, 0, this.levels.length - 1);
                const current = this.levels[i] ?? 0;
                const prev = this.levels[Math.max(0, i - 1)] ?? current;
                const next = this.levels[Math.min(this.levels.length - 1, i + 1)] ?? current;
                this.level = Math.max(current, (prev + next) * 0.5);
                return clamp(this.level, 0, 1);
            }

            // 没有真实包络时用平滑的周期噪声模拟开口幅度；不要每帧随机跳，否则身体会抖
            const t = performance.now() / 1000;
            const noise = 0.22
                + 0.10 * Math.sin(t * 8.3)
                + 0.06 * Math.sin(t * 3.1 + 1.7);
            this.level = clamp(noise, 0.05, 0.55);
            return this.level;
        },

        getPeak() {
            return clamp(this.level * 1.35, 0, 1);
        },

        isAvailable() {
            return this.active;
        },

        reset() {
            this.level = 0;
        },
    };

    let runtime = null;
    let runtimeUnavailable = false;
    let settings = null;
    let classifier = null;

    let hookedModel = null;
    let lastUpdateTime = null;

    let idleEnabled = true;
    let gazeEnabled = true;
    let lipSyncEnabled = true;
    let parameterGain = 1;
    let bodyMotionGain = 1;
    // 真实语音是否仍在播放：字幕先隐藏时不能因此丢掉语音包络
    let voicePlayback = false;
    let lastSpeechMouthLogAt = -999;

    const gaze = {x: 0, y: 0};
    const bodyGaze = {x: 0, y: 0};   // 身体比头慢半拍，跟随更自然
    // 静息微眼动：鼠标停住时眼珠每隔一会儿轻轻跳一下，只动眼、不动头，避免整只人物晃
    const eyeSaccade = {x: 0, y: 0, tx: 0, ty: 0, nextAt: 0, holdUntil: 0};
    let lastPointerMoveAt = -999;
    // 对话回合：用户刚发话、AI 还在生成时，视线先离开屏幕看向侧上方；回复到了再回来
    const thinking = {active: false, until: 0, x: 0, y: 0, side: 1};
    let returnGazeUntil = 0;
    let nextMicroExpressionAt = 0;
    // 一闪而过的微表情：比 1~2 秒的待机表情短，像没忍住泄露出来的真实反应
    const MICRO_EXPRESSIONS = [
        {name: '忍住笑', seconds: 0.22, aus: {mouthSmile: 0.28, eyeSmile: 0.22, browInnerUp: 0.12, headZ: 0.05}},
        {name: '轻蔑', seconds: 0.24, aus: {eyeSquint: 0.38, mouthSmile: 0.16, browOuterUp: 0.14, headZ: -0.07}},
        {name: '心虚', seconds: 0.26, aus: {gazeX: -0.28, browInnerUp: 0.22, sweat: 0.12, headZ: 0.08}},
        {name: '惊讶一闪', seconds: 0.18, aus: {eyeOpen: 0.92, browOuterUp: 0.42, mouthOpen: 0.16}},
        {name: '不耐烦', seconds: 0.24, aus: {browDown: 0.28, mouthFrown: 0.18, eyeSquint: 0.2, headZ: -0.05}},
    ];

    // ---- 静息姿态锚点：借鉴 DeepSidekick 的 PostureAnchor ----
    // 人不会把脖子停在 0 度：她会在几种舒服的头部姿态之间慢慢换，每种保持十几秒。
    // 这里只叠加很小的头部偏移，和鼠标追踪、手势、原生动作相加，不抢它们的参数。
    // 身体不动，交给引擎自己的呼吸/待机，避免整只人物看起来在来回晃。
    const POSTURE_STATES = {
        center_relax: {headX: 0.03, headY: -0.02, headZ: 0.06, bodyX: 0, bodyY: 0, bodyZ: 0},
        lean_in_focus: {headX: 0.07, headY: 0.09, headZ: -0.11, bodyX: 0, bodyY: 0, bodyZ: 0},
        tilt_listen_l: {headX: -0.18, headY: 0.05, headZ: -0.26, bodyX: 0, bodyY: 0, bodyZ: 0},
        tilt_listen_r: {headX: 0.18, headY: 0.05, headZ: 0.26, bodyX: 0, bodyY: 0, bodyZ: 0},
        sway_casual_l: {headX: -0.22, headY: -0.05, headZ: 0.15, bodyX: 0, bodyY: 0, bodyZ: 0},
        sway_casual_r: {headX: 0.22, headY: -0.05, headZ: -0.15, bodyX: 0, bodyY: 0, bodyZ: 0},
        look_chat: {headX: 0.28, headY: -0.09, headZ: 0.12, bodyX: 0, bodyY: 0, bodyZ: 0},
    };
    // 说话 / 倾听 / 发呆使用不同权重；禁止连续抽到同一个锚点，否则会像卡住的滑块。
    const POSTURE_WEIGHTS_IDLE = {
        center_relax: 0.30, lean_in_focus: 0.12,
        tilt_listen_l: 0.12, tilt_listen_r: 0.12,
        sway_casual_l: 0.12, sway_casual_r: 0.12, look_chat: 0.10,
    };
    const POSTURE_WEIGHTS_LISTEN = {
        tilt_listen_l: 0.35, tilt_listen_r: 0.35, lean_in_focus: 0.20, center_relax: 0.10,
    };
    const POSTURE_WEIGHTS_SPEAK = {
        lean_in_focus: 0.30, sway_casual_l: 0.20, sway_casual_r: 0.20,
        tilt_listen_l: 0.15, tilt_listen_r: 0.15,
    };
    const postureLayer = {state: 'center_relax', current: {}, target: {}, left: 6.0};
    let lastUserMessageAt = -999;

    // ---- 说话伴随动作：借鉴 DeepSidekick 的 ProsodyTracker ----
    // 短语包络决定身体摆动幅度，音节重音（fast/mid 包络差）决定点头节拍；
    // 静音后包络归零、相位冻结，下一句开口不会跳一下。
    const prosodyLayer = {envPhrase: 0, envFast: 0, envMid: 0, phi: 0, beat: 0};
    // 具身动作期间暂停追眼：动作结束再延迟一小段，随后平滑恢复追踪
    const GAZE_RESUME_DELAY = 0.65;
    let headGazePausedUntil = 0;
    let bodyGazePausedUntil = 0;
    let lastGazePaused = false;
    const dragSwing = {x: 0, y: 0, until: 0};   // 拖动窗口时的惯性甩动
    const pointer = {x: 0, y: 0, inside: false, width: 0, height: 0};

    // 两个开关按参数类别过滤运行时输出：表情层管脸，动作层管头/身/手臂
    const FACE_PARAM_RE = /^(?:Param)?(?:Brow|Eye|Mouth|Cheek|Tear|Sweat|Nose|Face)/i;
    const MOTION_PARAM_RE = /^(?:Param)?(?:Angle|BodyAngle|Arm|Shoulder|Breath|Hip|Leg|Hand|Wrist)/i;

    let lastNativeToken = -1;
    let lastReport = {emotion: null, intensity: 0, at: 0};
    let lastFacsDiagAt = 0;
    const paramIndexCache = new Map();

    // 原生动作/表情播放期间，暂停写入它们驱动的参数，避免情绪层逐帧覆盖原生动画
    let motionSuppressParamIds = new Set();
    let motionSuppressUntil = 0;
    let expressionSuppressParamIds = new Set();
    let expressionSuppressUntil = 0;
    // 原生资产结束后不是立刻硬切回程序化层，而是从模型当前值用 0.32 秒平滑交接
    const HANDOVER_SECONDS = 0.32;
    const suppressionHandover = new Map();   // paramId -> {from, at}

    // 具身表演拆成表情层与动作层；视线跟随和手动触发的表情/动作不受这两个开关影响
    let autoExpression = true;   // 具身表情层：情绪 / FACS / 原生表情
    let autoMotion = true;       // 具身动作层：自动动作 / 待机动作 / 原生动作
    // 关闭瞬间先让情绪淡回中性再停手，免得最后那一下皱眉/张嘴僵在脸上
    let autoReleaseUntil = 0;

    // 原生表情（哭哭/脸红/星星眼…）播放后要按时收回，否则会一直挂在脸上不再变化
    const NATIVE_EXPRESSION_SECONDS = 6;
    let nativeExpressionUntil = 0;
    // 用户在外观面板里固定的表情：自动情绪不许拿别的表情把它顶掉
    let pinnedExpressionName = null;
    // 行内身体记号〔...〕保持的表情/姿势：优先级低于用户固定表情，高于自动情绪
    let bodyExpressionName = null;
    let bodyStateAUs = {};
    // 上一次自动触发的原生表情。情绪稳定时不能每来一条消息就重播同一张脸，
    // 只有情绪换挡、强度明显上升、或者过了较长冷却才允许再演一次。
    let lastNativeTrigger = { name: null, emotion: null, intensity: 0, at: -999 };
    const NATIVE_SWITCH_COOLDOWN = 1.5;      // 情绪换挡时的防闪烁间隔
    const NATIVE_REPEAT_COOLDOWN = 4.5;      // 同一情绪、强度明显上升时的最短间隔
    const NATIVE_STABLE_COOLDOWN = 25;       // 情绪没变化、强度也没升时的间隔（只做低频点缀）
    const NATIVE_INTENSITY_STEP = 0.25;      // 认为「强度明显上升」的幅度

    // 引擎分类器偏事件型语句，这里补一层常用口语/寒暄的兜底，避免 AI 的温和回复全都落到 neutral
    const SUPPLEMENT_RULES = [
        [/(太好了|太棒|好棒|开心|高兴|幸福|喜欢|爱你|可爱|谢谢|感谢|哈哈|嘿嘿|真好|么么|贴贴|抱抱)/, 'happy', 0.8],
        [/(难过|伤心|抱歉|对不起|遗憾|可惜|失落|委屈|呜呜)/, 'sad', 0.7],
        [/(生气|讨厌|气死|烦死|离谱|过分|哼)/, 'anger', 0.65],
        [/(惊讶|竟然|居然|天哪|震惊|没想到|哇)/, 'surprised', 0.75],
        [/(困惑|疑惑|奇怪|不明白|搞不懂|怎么回事)/, 'confused', 0.6],
        [/(害羞|脸红|不好意思|羞|别夸)/, 'shy', 0.7],
        [/(晚安|休息|放松|睡|累|困)/, 'tired', 0.55],
        [/(兴奋|激动|加油|期待|冲呀|冲鸭)/, 'excited', 0.8],
        [/(担心|小心|注意安全|别怕|没事|慢慢来)/, 'concerned', 0.6],
    ];

    function supplementIntent(intent, text) {
        if (intent.emotion && intent.emotion !== 'neutral') return intent;
        for (const [pattern, emotion, intensity] of SUPPLEMENT_RULES) {
            if (!pattern.test(text)) continue;
            return {
                emotion,
                intensity,
                contextTags: intent.contextTags || ['supplement'],
                sourceMessage: text,
            };
        }
        return intent;
    }

    // ---- 运行时构建 ----

    function applySettings() {
        if (!settings) return;
        const config = settings.config || {};

        idleEnabled = config.idleEnabled !== false;
        gazeEnabled = config.gazeFollow !== false;
        lipSyncEnabled = config.lipSyncEnabled !== false;
        parameterGain = clamp(Number(config.expressionIntensity) || 1, 0.2, 3);
        bodyMotionGain = clamp(Number(config.bodyMotionGain) || 1, 0.2, 2);

        if (runtime) {
            runtime.setIdleEnabled(idleEnabled && autoMotion);
            runtime.setLipSyncEnabled(lipSyncEnabled);
            runtime.setParameterGain(parameterGain);
            runtime.setBodyMotionGain(bodyMotionGain);
        }
        rebuildBodyOverlay();
    }

    // 把通道覆盖率报告交给 C#，供「表情校准」面板显示映射来源与未映射通道
    function publishCalibration(profile) {
        try {
            postMessage({type: 'calibration_report', report: (profile && profile.calibration) || null});
        } catch (e) {}
    }

    // 校准面板打开时如果还没拿到报告（模块晚于首次报告加载），主动补发一次
    messageBus.on('calibration_report_request', function() {
        try {
            if (runtime && runtime.profile) publishCalibration(runtime.profile);
        } catch (e) {}
    });

    function ensureRuntime() {
        if (!settings) return null;

        if (!runtime) {
            let profile;
            try {
                profile = window.SoullinkProfile.buildProfile(settings, S);
            } catch (e) {
                console.error('[Embodiment] 生成模型表演档案失败', e);
                return null;
            }

            // 没有 cdi3/参数表的老模型无法映射表情维度，直接跳过而不是每帧报错
            if (!profile.parameterMap || Object.keys(profile.parameterMap).length === 0) {
                console.warn('[Embodiment] 模型缺少可映射参数，已跳过具身表演');
                runtimeUnavailable = true;
                return null;
            }

            try {
                runtime = new S.SoullinkRuntime({
                    profile,
                    emotionPersonality: {
                        reactivity: 1.0,
                        targetApproachRate: 0.95,
                        decayRate: 0.12,
                        emotionHoldSeconds: 2.8,
                    },
                    motionStyle: Object.assign({}, S.motionStylePresets.natural, {seed: 20261021}),
                    audioLevelAnalyzer: envelopeAnalyzer,
                });
                classifier = new S.MessageReactionClassifier();
                // 用 warn 是为了让这行诊断日志被 pet.js 转发到插件日志里（console.log 不转发）
                console.warn('[Embodiment] 表演档案就绪',
                    'mapped=' + (profile.debug && profile.debug.mappedTargetCount) + '/' + (profile.debug && profile.debug.parameterCount),
                    'calibration=' + ((profile.calibration && (profile.calibration.mappedKeyCount + '/' + profile.calibration.totalKeyCount)) || '-'),
                    'unmappedKeys=', (profile.calibration && profile.calibration.unmappedKeys) || [],
                    'expressions=' + Object.keys(profile.expressionMap || {}).length,
                    'nativeExpressions=' + ((profile.nativeAnimations && profile.nativeAnimations.expressions) || []).length,
                    'expressionMap=', profile.expressionMap || {},
                    'expressionParams=', profile.expressionParams || {},
                    'privateEmotions=', Object.keys(profile.privateEmotionMap || {}),
                    'facsChannels=', Object.keys(profile.parameterMap || {}).join(','),
                    'capabilities=', profile.capabilities);
            } catch (e) {
                console.error('[Embodiment] 创建情绪运行时失败', e);
                runtime = null;
                runtimeUnavailable = true;
                return null;
            }

            publishCalibration(profile);
            applySettings();
        }

        return runtime;
    }

    // ---- 模型挂钩 ----

    function hookModel(target) {
        if (!target || hookedModel === target) return;
        hookedModel = target;
        runtimeUnavailable = false;
        paramIndexCache.clear();
        lastUpdateTime = null;
        lastNativeToken = -1;
        nativeExpressionUntil = 0;
        pinnedExpressionName = null;   // 换模型后 C# 会重新下发固定表情（如果还有效）
        lastNativeTrigger = { name: null, emotion: null, intensity: 0, at: -999 };
        lastAutoMotionAt = -999;
        lastAutoMotionEmotion = null;
        activeMotionParamIds = [];
        expressionSuppressUntil = 0;
        expressionSuppressParamIds = new Set();
        motionSuppressUntil = 0;
        motionSuppressParamIds = new Set();
        suppressionHandover.clear();
        featureOverlay = null;
        clearFaceOverlays();
        resetPostureLayer();

        const internal = target.internalModel;
        if (!internal || typeof internal.on !== 'function') {
            console.error('[Embodiment] 模型缺少 internalModel，无法挂载表演层');
            return;
        }

        internal.on('beforeModelUpdate', function () {
            applyFrame(target);
        });

        // 新模型立即给一个中性状态，避免首帧保持模型默认表情
        // 先用 moc3 的真实参数区间补齐参数表（cdi3 常常没有 Min/Max），再建/重建档案
        if (harvestParameterRanges(target) && runtime) rebuildProfile();
        ensureRuntime();
        rebuildBodyOverlay();
        scheduleIdleAction(7000 + Math.random() * 5000);
    }

    function getParameterIndex(coreModel, id) {
        if (paramIndexCache.has(id)) return paramIndexCache.get(id);
        let index = -1;
        try {
            index = coreModel.getParameterIndex(id);
        } catch {
            index = -1;
        }
        paramIndexCache.set(id, index);
        return index;
    }

    // 很多第三方 cdi3 不带 Min/Max，档案只能按 -1..1 猜，头身动作会被压得几乎看不见。
    // moc3 本身带着真实区间，这里在挂载模型时补进参数表，再重建档案。
    function harvestParameterRanges(target) {
        if (!settings || !Array.isArray(settings.parameters)) return false;
        const coreModel = target && target.internalModel && target.internalModel.coreModel;
        if (!coreModel || typeof coreModel.getParameterCount !== 'function') return false;

        // pixi-live2d-display 的 coreModel 只有 getParameterIndex(id)，没有 getParameterId(index)，
        // 所以按参数表里的 id 反查下标再取区间；不依赖具体库版本的内部字段。
        let total = 0;
        try { total = Number(coreModel.getParameterCount()) || 0; } catch { total = 0; }
        let changed = 0;
        try {
            for (const parameter of settings.parameters) {
                let index = -1;
                try { index = coreModel.getParameterIndex(parameter.id); } catch { index = -1; }
                if (!(index >= 0) || (total && index >= total)) continue;
                const min = Number(coreModel.getParameterMinimumValue(index));
                const max = Number(coreModel.getParameterMaximumValue(index));
                const def = Number(coreModel.getParameterDefaultValue(index));
                if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) continue;
                if (parameter.min === min && parameter.max === max && parameter.default === def) continue;
                parameter.min = min;
                parameter.max = max;
                if (Number.isFinite(def)) parameter.default = def;
                changed++;
            }
        } catch (e) {
            console.warn('[Embodiment] 读取模型参数区间失败', e);
            return false;
        }
        if (changed) console.warn('[Embodiment] 补全模型参数区间', changed, '个');
        return changed > 0;
    }

    function rebuildProfile() {
        if (!runtime || !settings) return;
        try {
            const rebuilt = window.SoullinkProfile.buildProfile(settings, S);
            runtime.setProfile(rebuilt);
            publishCalibration(rebuilt);
        } catch (e) {
            console.error('[Embodiment] 重建表演档案失败', e);
        }
    }

    function ruleTargets(rule) {
        if (!rule) return [];
        if (rule.target) return [rule.target];
        return rule.targets || [];
    }

    /** 当前原生动作是否在动头/身：这类动作才需要暂停鼠标追踪。 */
    function motionChannels() {
        const result = {head: false, body: false};
        if (!runtime || !runtime.profile) return result;
        const map = runtime.profile.parameterMap || {};
        const pick = (keys) => keys
            .map((key) => map[key])
            .filter(Boolean)
            .flatMap((rule) => ruleTargets(rule));
        result.head = pick(['headX', 'headY', 'headZ']).some((id) => motionSuppressParamIds.has(id));
        result.body = pick(['bodyX', 'bodyY', 'bodyZ']).some((id) => motionSuppressParamIds.has(id));
        return result;
    }

    /** 当前手势实际动了哪些部位：只暂停被动作占用的那部分追踪。 */
    function gestureChannels() {
        const result = {head: false, body: false};
        if (!gestureOverlay) return result;
        for (const frame of gestureOverlay.frames) {
            const keys = frame[1] || {};
            if (keys.headX || keys.headY || keys.headZ) result.head = true;
            if (keys.bodyX || keys.bodyY || keys.bodyZ) result.body = true;
        }
        return result;
    }

    function applyFrame(target) {
        if (target !== hookedModel) return;      // 旧模型卸载后残留的帧回调，直接丢弃
        if (runtimeUnavailable) return;

        const now = performance.now() / 1000;
        // 表情层关闭后情绪/FACS 停手；动作层单独控制自动动作与待机动作。
        // 说话口型独立于两个具身开关：不表演时嘴也要跟着台词动。
        const expressionOff = !autoExpression && now >= autoReleaseUntil;
        const speaking = envelopeAnalyzer.active || voicePlayback;
        if (expressionOff && !autoMotion && !gazeEnabled && !gestureOverlay && !faceOverlays.ai && !faceOverlays.idle && !faceOverlays.drag && !(dragSwing.until > now) && !speaking) return;
        if (!runtime) {
            ensureRuntime();
            if (!runtime) return;
        }

        const delta = lastUpdateTime == null ? 1 / 60 : clamp(now - lastUpdateTime, 0.001, 0.1);
        lastUpdateTime = now;

        // 动作层打开时才推进姿态锚点与说话伴随动作；关掉后它们停在原地，不再叠加
        if (autoMotion) {
            updatePostureLayer(delta);
            updateProsodyLayer(delta, speaking);
            maybeSpeechGesture(now, delta, speaking);
            maybeContinueIdleScene(now);
        }
        if (autoExpression) maybeMicroExpression(now);

        if (nativeExpressionUntil > 0 && now > nativeExpressionUntil) resetNativeExpression();

        // 视线跟随独立于两个具身开关：关掉自动表演后仍然看着鼠标；
        // 具身动作只暂停它实际占用的部位：手臂动作不碰头/身，追踪照常进行。
        const gestureEndsAt = gestureOverlay ? gestureOverlay.startedAt + gestureOverlay.duration : 0;
        if (gestureEndsAt > now) {
            const channels = gestureChannels();
            if (channels.head) headGazePausedUntil = Math.max(headGazePausedUntil, gestureEndsAt + GAZE_RESUME_DELAY);
            if (channels.body) bodyGazePausedUntil = Math.max(bodyGazePausedUntil, gestureEndsAt + GAZE_RESUME_DELAY);
        }
        if (now < motionSuppressUntil) {
            const channels = motionChannels();
            if (channels.head) headGazePausedUntil = Math.max(headGazePausedUntil, motionSuppressUntil + GAZE_RESUME_DELAY);
            if (channels.body) bodyGazePausedUntil = Math.max(bodyGazePausedUntil, motionSuppressUntil + GAZE_RESUME_DELAY);
        }
        const headPaused = now < headGazePausedUntil;
        const bodyPaused = now < bodyGazePausedUntil;
        const gazePaused = headPaused || bodyPaused;
        if (gazePaused !== lastGazePaused) {
            lastGazePaused = gazePaused;
            const where = headPaused && bodyPaused ? '头/身' : (headPaused ? '头部' : '身体');
            console.warn('[Embodiment] 鼠标追踪', gazePaused ? `暂停（${where}让位给具身动作）` : '恢复');
        }
        updateGaze(delta, headPaused, bodyPaused);

        let snapshot;
        if (!expressionOff || autoMotion || speaking) {
            try {
                snapshot = runtime.update(now, delta);
            } catch (e) {
                console.error('[Embodiment] 情绪引擎更新失败，已停用', e);
                runtime = null;
                return;
            }
        } else {
            snapshot = {live2dParams: {}, profile: runtime.profile, nativeAnimation: null};
        }

        const coreModel = target.internalModel.coreModel;
        if (!coreModel) return;

        // 原生动画指令按两个开关裁剪：表情层关掉就不播表情，动作层关掉就不播动作
        let nativeDirective = snapshot.nativeAnimation || null;
        if (nativeDirective) {
            nativeDirective = {
                ...nativeDirective,
                expression: autoExpression ? nativeDirective.expression : null,
                motion: autoMotion ? nativeDirective.motion : null,
            };
            if (!nativeDirective.expression && !nativeDirective.motion) nativeDirective = null;
        }

        // 原生资产的占用到期时先记下模型当前值，下面的写入从该值平滑过渡回引擎
        claimSuppressionHandover(coreModel, now);
        const suppressed = new Set((nativeDirective && nativeDirective.suppressParamIds) || []);
        if (now < motionSuppressUntil) {
            for (const id of motionSuppressParamIds) suppressed.add(id);
        }
        if (now < expressionSuppressUntil) {
            for (const id of expressionSuppressParamIds) suppressed.add(id);
        }
        const params = snapshot.live2dParams || {};
        const armParamIds = new Set((snapshot.profile && snapshot.profile.armParamIds) || []);
        // 说话口型参数：即使「具身表情」关掉，也要允许嘴跟着台词开合
        const profileMap = (snapshot.profile && snapshot.profile.parameterMap) || {};
        const speechMouthIds = new Set(ruleTargets(profileMap.mouthOpen || {}));
        const speechOnly = expressionOff && !autoMotion;

        for (const id in params) {
            if (speechOnly && speechMouthIds.has(id) === false) continue;
            if (suppressed.has(id)) continue;
            // 按参数类别过滤：表情层关掉时跳过脸部参数，动作层关掉时跳过头/身/手臂
            if (expressionOff && FACE_PARAM_RE.test(id) && speechMouthIds.has(id) === false) continue;
            // 自定义命名的自由手臂关节（Param36/LArm…）不匹配正则，按档案里的手臂清单判断
            if (!autoMotion && (MOTION_PARAM_RE.test(id) || armParamIds.has(id))) continue;
            const value = params[id];
            if (!Number.isFinite(value)) continue;
            if (getParameterIndex(coreModel, id) < 0) continue;
            coreModel.setParameterValueById(id, applySuppressionHandover(id, value, now));
        }

        // 原生表情文件多为单参数开关，这里按情绪把开关参数补足强度（黑脸/哭哭/流泪）
        if (!expressionOff) applyFeatureOverlay(coreModel, now);
        if (autoMotion) {
            // 每个手势都会让全身姿态稍微让位（action ducking），避免「靠左站」和「鞠躬」互相抵消
            const duck = gestureOverlay ? 0.6 : (faceOverlays.drag ? 1 : 0);
            applyPostureLayer(coreModel, snapshot.profile, duck, suppressed);
            applyProsodyLayer(coreModel, snapshot.profile, duck, suppressed, !!gestureOverlay);
        }
        // 视线跟随只由「视线跟随鼠标」设置控制
        applyGaze(coreModel, snapshot.profile);
        applyDragSwing(coreModel, now, suppressed);
        // 手势在情绪层之后写：头的倾斜、点头、手臂这类「整段动作」优先于逐帧微动
        applyGestureOverlay(coreModel, now, suppressed);
        // AI 指定的人设表情放最后：显式指定的通道优先于情绪层与视线跟随
        applyFaceOverlays(coreModel, now, suppressed);
        // 说话时的口型圆扁变化（只补模型有的撅嘴通道）
        applySpeechMouth(coreModel, now);
        if (!expressionOff || autoMotion) {
            playNativeAnimation(target, nativeDirective);
            if (!expressionOff) {
                if (now - lastFacsDiagAt > 5) logFacsDiagnostics(now, coreModel, snapshot);
                reportState(now, snapshot);
            }
        }
    }

    /** 低频打印 FACS 合成值与实际写入参数，用来确认表情层真的在改脸而不是只有口型。 */
    function logFacsDiagnostics(now, coreModel, snapshot) {
        lastFacsDiagAt = now;
        const facs = snapshot.facs || {};
        const facsText = ['mouthSmile', 'mouthFrown', 'eyeSmile', 'browInnerUp', 'browDown', 'eyeOpen', 'blush', 'tear']
            .filter((key) => Number.isFinite(facs[key]))
            .map((key) => `${key}=${Number(facs[key]).toFixed(2)}`)
            .join(' ');
        // 头/身通道的目标参数随模型而异，这里按当前档案解析出来一起打印，
        // 手势或情绪动作有没有真正落地，看这几个数值就知道。
        const map = (snapshot.profile && snapshot.profile.parameterMap) || {};
        const poseIds = ['headX', 'headY', 'bodyX', 'bodyY']
            .flatMap((key) => ruleTargets(map[key]))
            .slice(0, 4);
        const paramIds = ['ParamEyeLSmile', 'ParamMouthForm', 'ParamEyeLOpen', 'ParamBrowLY', 'ParamBrowLForm', 'ParamCheek', 'ParamMouthOpenY', ...poseIds];
        const paramText = paramIds
            .filter((id) => getParameterIndex(coreModel, id) >= 0)
            .map((id) => `${id}=${Number(coreModel.getParameterValueById(id) || 0).toFixed(2)}`)
            .join(' ');
        const emotion = (snapshot.vad && snapshot.vad.dominantEmotion) || 'neutral';
        console.warn('[Embodiment] FACS', `state=${snapshot.state || '-'}`, `emotion=${emotion}`, facsText, '|', paramText);
    }

    function updateGaze(delta, headPaused, bodyPaused) {
        let targetX = 0;
        let targetY = 0;
        if (gazeEnabled && pointer.width > 0 && pointer.height > 0) {
            let nx = clamp((pointer.x / pointer.width) * 2 - 1, -1, 1);
            let ny = clamp((pointer.y / pointer.height) * 2 - 1, -1, 1);
            // 窗口内按满幅跟随；窗口外继续追，但随距离衰减，避免鼠标跑到别的屏幕还一直盯着
            const dist = Math.max(Math.abs(nx), Math.abs(ny));
            const reach = clamp(1 - Math.max(0, dist - 1) * 0.35, 0, 1);
            nx *= reach;
            ny *= reach;
            // 中心死区防抖；pow<1 让角色附近的小幅移动也有明显转头
            if (Math.abs(nx) < 0.06) nx = 0;
            if (Math.abs(ny) < 0.06) ny = 0;
            targetX = nx === 0 ? 0 : Math.sign(nx) * Math.pow(Math.abs(nx), 0.7);
            targetY = ny === 0 ? 0 : Math.sign(ny) * Math.pow(Math.abs(ny), 0.7);
        }

        const now = performance.now() / 1000;
        // 思考时先不看鼠标：视线落到侧上方，像在组织语言；回复到了自然回来
        if (thinking.active) {
            if (now >= thinking.until) thinking.active = false;
            else {
                targetX = thinking.x;
                targetY = thinking.y;
            }
        } else if (now < returnGazeUntil) {
            // 说完话的一小段时间先看回镜头/用户，再恢复鼠标追踪，像把话交回给对方
            targetX = 0;
            targetY = 0;
        }

        // 鼠标停住超过 1.5 秒：眼珠自己做很小的微跳，人不会一直死盯一个点
        if (gazeEnabled && !thinking.active && now - lastPointerMoveAt > 1.5) {
            if (now >= eyeSaccade.nextAt) {
                const mag = 0.035 + Math.random() * 0.04;
                const angle = Math.random() * Math.PI * 2;
                eyeSaccade.tx = Math.cos(angle) * mag;
                eyeSaccade.ty = Math.sin(angle) * mag * 0.8;
                eyeSaccade.holdUntil = now + 0.18 + Math.random() * 0.3;
                eyeSaccade.nextAt = now + 0.6 + Math.random() * 1.4;
            }
            if (now > eyeSaccade.holdUntil) { eyeSaccade.tx = 0; eyeSaccade.ty = 0; }
        } else {
            eyeSaccade.tx = 0;
            eyeSaccade.ty = 0;
        }
        const kEye = 1 - Math.exp(-delta / 0.08);
        eyeSaccade.x += (eyeSaccade.tx - eyeSaccade.x) * kEye;
        eyeSaccade.y += (eyeSaccade.ty - eyeSaccade.y) * kEye;

        // 眼/头跟得快，身体慢半拍；暂停/恢复时用更慢的阻尼，避免「卡一下再闪回」
        const headTau = headPaused ? 0.22 : 0.14;
        const bodyTau = bodyPaused ? 0.45 : 0.3;
        const kHead = 1 - Math.exp(-delta / headTau);
        const kBody = 1 - Math.exp(-delta / bodyTau);
        gaze.x += ((headPaused ? 0 : targetX) - gaze.x) * kHead;
        gaze.y += ((headPaused ? 0 : targetY) - gaze.y) * kHead;
        bodyGaze.x += ((bodyPaused ? 0 : targetX) - bodyGaze.x) * kBody;
        bodyGaze.y += ((bodyPaused ? 0 : targetY) - bodyGaze.y) * kBody;
    }

    function applyGaze(coreModel, profile) {
        if (!gazeEnabled || !profile || !profile.parameterMap) return;

        const map = profile.parameterMap;
        const add = (rule, value) => {
            if (!Number.isFinite(value) || Math.abs(value) < 0.0001) return;
            for (const id of ruleTargets(rule)) {
                if (getParameterIndex(coreModel, id) < 0) continue;
                try {
                    coreModel.addParameterValueById(id, value);
                } catch {
                }
            }
        };

        // 三层跟随：眼珠最快、头部中、身体最慢；幅度比原来明显，鼠标在下时身子会前压
        add(map.gazeX, (gaze.x + eyeSaccade.x) * 0.85);
        add(map.gazeY, -(gaze.y + eyeSaccade.y) * 0.85);
        add(map.headX, gaze.x * 20);
        add(map.headY, -gaze.y * 20);
        add(map.headZ, -gaze.x * 4.5);
        const bodyDrop = bodyGaze.y > 0 ? 1.7 : 0.8;
        add(map.bodyX, bodyGaze.x * 8);
        add(map.bodyY, -bodyGaze.y * 12 * bodyDrop);
        add(map.bodyZ, -bodyGaze.x * 2.5);
    }

    // ---- 静息姿态锚点 ----

    function postureWeights(now) {
        const speaking = envelopeAnalyzer.active || voicePlayback;
        if (speaking) return POSTURE_WEIGHTS_SPEAK;
        if (now - lastUserMessageAt < 6) return POSTURE_WEIGHTS_LISTEN;
        return POSTURE_WEIGHTS_IDLE;
    }

    function pickPostureState(weights) {
        const pool = Object.keys(weights).filter((name) => name !== postureLayer.state);
        const total = pool.reduce((sum, name) => sum + Math.max(0, weights[name]), 0);
        if (!pool.length || total <= 0) return 'center_relax';
        let roll = Math.random() * total;
        for (const name of pool) {
            roll -= Math.max(0, weights[name]);
            if (roll <= 0) return name;
        }
        return pool[pool.length - 1];
    }

    function resetPostureLayer() {
        postureLayer.state = 'center_relax';
        postureLayer.current = {};
        postureLayer.target = {};
        postureLayer.left = 6.0 + Math.random() * 3.0;
        nextMicroExpressionAt = performance.now() / 1000 + 5;
        thinking.active = false;
        lastUserMessageAt = -999;
        prosodyLayer.envPhrase = 0;
        prosodyLayer.envFast = 0;
        prosodyLayer.envMid = 0;
        prosodyLayer.phi = 0;
        prosodyLayer.beat = 0;
    }

    function updatePostureLayer(delta) {
        const now = performance.now() / 1000;
        const speaking = envelopeAnalyzer.active || voicePlayback;
        postureLayer.left -= delta;
        if (postureLayer.left <= 0) {
            const listening = !speaking && now - lastUserMessageAt < 6;
            const state = pickPostureState(postureWeights(now));
            const amplitude = 0.78 + Math.random() * 0.22;
            const target = {};
            for (const key in POSTURE_STATES[state]) {
                target[key] = POSTURE_STATES[state][key] * amplitude;
            }
            postureLayer.state = state;
            postureLayer.target = target;
            postureLayer.left = speaking
                ? 4.0 + Math.random() * 2.5
                : (listening ? 5.5 + Math.random() * 3.5 : 7.0 + Math.random() * 4.5);
        }
        // 换姿势用 0.9~1.6 秒的一阶跟随：既有重量感，又不会像被风吹
        const tau = speaking ? 0.9 : 1.6;
        const k = 1 - Math.exp(-delta / tau);
        for (const key in POSTURE_STATES.center_relax) {
            const current = postureLayer.current[key] || 0;
            const target = postureLayer.target[key] || 0;
            postureLayer.current[key] = current + (target - current) * k;
        }
    }

    /** 把姿态锚点按语义通道叠加到模型；模型没有的通道自动跳过。 */
    function applyPostureLayer(coreModel, profile, duck, suppressed) {
        if (!profile || !profile.parameterMap) return;
        // 鼠标就在身上时，她主要在看鼠标，姿态偏移减半，避免一边追视线一边歪走
        const attention = pointer.inside ? 0.65 : 1;
        const scale = (1 - clamp(duck, 0, 1) * 0.65) * attention;
        if (scale <= 0.01) return;
        for (const key in postureLayer.current) {
            const value = postureLayer.current[key] * scale;
            if (!Number.isFinite(value) || Math.abs(value) < 0.0002) continue;
            const rule = profile.parameterMap[key];
            if (!rule) continue;
            const mapped = S.transformRuleValue(value, rule);
            if (!Number.isFinite(mapped)) continue;
            for (const id of ruleTargets(rule)) {
                if (suppressed.has(id)) continue;
                if (getParameterIndex(coreModel, id) < 0) continue;
                try { coreModel.addParameterValueById(id, mapped); } catch { }
            }
        }
    }

    // ---- 说话伴随动作 ----

    function updateProsodyLayer(delta, speaking) {
        const level = speaking ? clamp(envelopeAnalyzer.getLevel(), 0, 1) : 0;
        // 快速起、慢速落：词与词之间的小停顿不会让整句的包络塌掉
        const tau = level > prosodyLayer.envPhrase ? 0.22 : 0.55;
        prosodyLayer.envPhrase += (level - prosodyLayer.envPhrase) * (1 - Math.exp(-delta / Math.max(0.001, tau)));
        prosodyLayer.envFast += (level - prosodyLayer.envFast) * (1 - Math.exp(-delta / 0.06));
        prosodyLayer.envMid += (level - prosodyLayer.envMid) * (1 - Math.exp(-delta / 0.30));
        // 包络差会随 60ms 窗口跳，先低通一次再当节拍，避免头一直抖
        const rawBeat = clamp((prosodyLayer.envFast - prosodyLayer.envMid) * 2.4, -0.85, 1);
        prosodyLayer.beat += (rawBeat - prosodyLayer.beat) * (1 - Math.exp(-delta / 0.12));
        if (prosodyLayer.envPhrase > 0.02) {
            // 只在说话时推进相位；静音后冻结，下一句开口不会跳一下
            prosodyLayer.phi += 2 * Math.PI * (0.55 + 0.95 * prosodyLayer.envPhrase) * delta;
            if (prosodyLayer.phi > 2 * Math.PI) {
                prosodyLayer.phi -= 2 * Math.PI * Math.floor(prosodyLayer.phi / (2 * Math.PI));
            }
        }
        if (prosodyLayer.envPhrase < 0.01) prosodyLayer.envPhrase = 0;
    }

    /** 说话时头/身的伴随摆动：短语包络给幅度，音节重音给节拍。 */
    function applyProsodyLayer(coreModel, profile, duck, suppressed, gestureActive) {
        if (!profile || !profile.parameterMap) return;
        const ep = clamp(prosodyLayer.envPhrase, 0, 1);
        const ab = prosodyLayer.beat;
        if (ep < 0.01 && Math.abs(ab) < 0.01) return;
        const phi = prosodyLayer.phi;
        const positive = Math.max(0, ab);
        const scale = 1 - clamp(duck, 0, 1) * 0.5;
        // 说话时主要是点头和小幅歪头；身体只跟一点点，手臂交给手势层，不在这里飘
        const pose = {
            headY: (-ab * 0.38 + ep * 0.10 * Math.sin(2 * phi + 0.4)) * scale,
            headX: (ep * 0.16 * Math.sin(phi) + ab * 0.10) * scale,
            headZ: (ep * 0.17 * Math.sin(phi - 0.65) + ab * 0.10) * scale,
            bodyY: (ep * 0.07 + positive * 0.05) * scale,
            bodyX: (ep * 0.05 * Math.sin(phi - 0.75) + ab * 0.03) * scale,
            bodyZ: (ep * 0.05 * Math.sin(phi - 0.90) - ab * 0.03) * scale,
        };
        for (const key in pose) {
            const value = pose[key];
            if (!Number.isFinite(value) || Math.abs(value) < 0.0002) continue;
            const rule = profile.parameterMap[key];
            if (!rule) continue;
            const mapped = S.transformRuleValue(value, rule);
            if (!Number.isFinite(mapped)) continue;
            for (const id of ruleTargets(rule)) {
                if (suppressed.has(id)) continue;
                if (getParameterIndex(coreModel, id) < 0) continue;
                try { coreModel.addParameterValueById(id, mapped); } catch { }
            }
        }
        // 说话时上半张脸也参与：语调高时眼角微弯，别只让下半张脸动
        // 眼角微弯属于表情层：具身表情关掉时不参与
        const emotionKey = nativeEmotionKey(lastReport.emotion);
        if (autoExpression && emotionKey !== 'sad' && emotionKey !== 'angry' && ep > 0.03) {
            const smileRule = profile.parameterMap.eyeSmile;
            if (smileRule) {
                const mapped = S.transformRuleValue((0.05 + 0.12 * ep) * scale, smileRule);
                if (Number.isFinite(mapped)) {
                    for (const id of ruleTargets(smileRule)) {
                        if (suppressed.has(id)) continue;
                        if (getParameterIndex(coreModel, id) < 0) continue;
                        try { coreModel.addParameterValueById(id, mapped); } catch { }
                    }
                }
            }
        }
    }

    /** 待机时的微表情闪现：只在安静、没有其他表情/动作时偶尔泄露一下。 */
    function maybeMicroExpression(now) {
        if (!autoExpression || !runtime || !hookedModel) return;
        if (voicePlayback || envelopeAnalyzer.active || thinking.active) return;
        if (gestureOverlay || faceOverlays.body || faceOverlays.idle || faceOverlays.ai || faceOverlays.drag) return;
        if (now < nextMicroExpressionAt) return;
        if (now - lastManualPerformanceAt < 3) return;
        if (Math.random() > 0.35) {
            nextMicroExpressionAt = now + 2.5;
            return;
        }
        const pick = MICRO_EXPRESSIONS[Math.floor(Math.random() * MICRO_EXPRESSIONS.length)];
        startFaceOverlay({aus: pick.aus, seconds: pick.seconds}, now, 'idle');
        nextMicroExpressionAt = now + 8 + Math.random() * 7;
    }

    /** 拖动窗口时的惯性：身体/头发往运动反方向甩，松手后 0.5 秒衰减回正。 */
    function applyDragSwing(coreModel, now, suppressed) {
        if (dragSwing.until <= 0) return;
        const left = dragSwing.until - now;
        if (left <= 0) {
            dragSwing.x = 0;
            dragSwing.y = 0;
            dragSwing.until = 0;
            return;
        }
        if (!runtime || !runtime.profile) return;
        const map = runtime.profile.parameterMap || {};
        const strength = clamp(left / 0.5, 0, 1);
        const add = (rule, value) => {
            if (!Number.isFinite(value) || Math.abs(value) < 0.0001) return;
            for (const id of ruleTargets(rule)) {
                if (suppressed.has(id)) continue;
                if (getParameterIndex(coreModel, id) < 0) continue;
                try { coreModel.addParameterValueById(id, value); } catch { }
            }
        };
        add(map.bodyX, dragSwing.x * 10 * strength);
        add(map.bodyZ, dragSwing.x * 4 * strength);
        add(map.headX, dragSwing.x * 5 * strength);
        add(map.headZ, dragSwing.x * 2.5 * strength);
        add(map.bodyY, dragSwing.y * 7 * strength);
        add(map.headY, dragSwing.y * 3.5 * strength);
    }

    function playNativeAnimation(target, directive) {
        if (!directive) {
            if (lastNativeToken !== -1) resetNativeExpression();
            lastNativeToken = -1;
            return;
        }
        if (directive.token === lastNativeToken) return;
        lastNativeToken = directive.token;

        if (directive.expression) {
            playNativeExpression(directive.expression);
        }

        if (directive.motion) {
            // 空闲层动作幅度小、时长长，冻结表情会显得僵硬；只对主动触发的动作避让
            if (directive.motion.priority !== 'idle') {
                beginMotionSuppression(directive.motion.group, directive.motion.index);
            }
            const priority = directive.motion.priority === 'force'
                ? MotionPriority.FORCE
                : (directive.motion.priority === 'idle' ? MotionPriority.IDLE : MotionPriority.NORMAL);
            try {
                const result = target.motion(directive.motion.group, directive.motion.index, priority);
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch (e) {
                console.warn('[Embodiment] 播放原生动作失败', directive.motion, e);
            }
        }
    }

    function beginExpressionSuppression(name, seconds) {
        const entry = (settings && settings.expressions || [])
            .find((item) => String(item.name) === String(name));
        const params = (entry && entry.params) || [];
        if (params.length === 0) return;

        expressionSuppressParamIds = new Set(params);
        expressionSuppressUntil = performance.now() / 1000 + (Number(seconds) || 2.5);
        // 新表情重新接管这些参数：取消上一段还没完成的交接
        for (const id of params) suppressionHandover.delete(id);
    }

    /** 原生动作/表情的占用刚刚到期：记下模型当前值，作为交回程序化层的起点。 */
    function claimSuppressionHandover(coreModel, now) {
        if (motionSuppressUntil > 0 && now >= motionSuppressUntil) {
            for (const id of motionSuppressParamIds) {
                let value = null;
                try { value = Number(coreModel.getParameterValueById(id)); } catch { value = null; }
                if (Number.isFinite(value)) suppressionHandover.set(id, {from: value, at: now});
            }
            motionSuppressUntil = 0;
            motionSuppressParamIds = new Set();
        }
        if (expressionSuppressUntil > 0 && now >= expressionSuppressUntil) {
            for (const id of expressionSuppressParamIds) {
                let value = null;
                try { value = Number(coreModel.getParameterValueById(id)); } catch { value = null; }
                if (Number.isFinite(value)) suppressionHandover.set(id, {from: value, at: now});
            }
            expressionSuppressUntil = 0;
            expressionSuppressParamIds = new Set();
        }
    }

    /** 把引擎目标值从交接起点平滑推过去；完成后删除该参数的交记录。 */
    function applySuppressionHandover(id, value, now) {
        const hand = suppressionHandover.get(id);
        if (!hand) return value;
        const t = clamp((now - hand.at) / HANDOVER_SECONDS, 0, 1);
        const smooth = t * t * (3 - 2 * t);
        const blended = hand.from + (value - hand.from) * smooth;
        if (t >= 1) suppressionHandover.delete(id);
        return blended;
    }

    /** 把表情队列整段停掉：表情管理器默认让旧表情淡出 1 秒，新旧两张脸会叠在一起。 */
    function stopNativeExpressions() {
        if (!hookedModel) return;
        const internal = hookedModel.internalModel;
        const manager = internal && internal.motionManager ? internal.motionManager.expressionManager : null;
        if (manager && typeof manager.stopAllExpressions === 'function') {
            try { manager.stopAllExpressions(); } catch { }
        }
    }

    /** 播一个原生表情，并登记一个收回时间（否则表情会一直停在脸上）。 */
    function playNativeExpression(name) {
        if (!hookedModel || !name) return;
        // 固定的表情优先：自动情绪/文本推断不能覆盖用户的选择；
        // 同一个固定表情也不用重播，更不能登记 6 秒回收，否则固定表情会被自动收掉。
        if (pinnedExpressionName) return;
        // 显式表情覆盖行内身体记号保持的表情
        bodyExpressionName = null;
        // 原生表情整张接管：清掉按参数名合成的残留，并停掉上一张表情，避免圈圈眼叠爱心眼
        featureOverlay = null;
        stopNativeExpressions();
        beginExpressionSuppression(name, NATIVE_EXPRESSION_SECONDS);
        nativeExpressionUntil = performance.now() / 1000 + NATIVE_EXPRESSION_SECONDS;
        try {
            const result = hookedModel.expression(String(name));
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (e) {
            console.warn('[Embodiment] 播放原生表情失败', name, e);
        }
    }

    /** 情绪键 → 模型自带表情；情绪层常给出 soft-happy/curious 这类细分名，先归一化。 */
    const NATIVE_EMOTION_ALIASES = {
        'soft-happy': 'happy', 'soft-positive': 'happy', 'soft-calm': 'calm',
        'soft-uneasy': 'concerned', 'soft-curious': 'confused', 'soft-low': 'sad',
        'soft-shy': 'shy', 'soft-steady': 'calm',
        curious: 'confused', uneasy: 'concerned', anger: 'angry', anxiety: 'concerned',
        joy: 'happy', joyful: 'happy', sadness: 'sad', fear: 'concerned', tired: 'calm',
        affectionate: 'happy', embarrassed: 'shy', startled: 'surprised', nervous: 'concerned',
    };

    function nativeEmotionKey(emotion) {
        const base = String(emotion || '').toLowerCase();
        return NATIVE_EMOTION_ALIASES[base] || base.replace(/^soft-/, '');
    }

    function nativeExpressionFor(emotion) {
        if (!runtime || !runtime.profile) return null;
        const map = runtime.profile.expressionMap;
        return (map && map[nativeEmotionKey(emotion)]) || null;
    }

    /**
     * 自动情绪触发的原生表情要防重：同一条表情还在脸上、情绪没换、强度也没明显上升时不重播。
     * explicit=true 用于 AI/用户点名的表情，永远立即播。
     */
    function maybePlayNativeExpression(name, emotion, intensity, now, explicit) {
        if (!name || pinnedExpressionName) return false;
        // 行内身体记号正在保持的表情优先，自动情绪不要把它顶掉；AI 显式指定时仍可覆盖
        if (!explicit && bodyExpressionName) return false;
        if (!explicit) {
            const emotionKey = nativeEmotionKey(emotion);
            // 同一个表情还在显示中：让它自然演完，不要一条消息重播一次
            if (nativeExpressionUntil > now && lastNativeTrigger.name === String(name)) return false;
            const sameEmotion = emotionKey === lastNativeTrigger.emotion;
            const risen = intensity >= lastNativeTrigger.intensity + NATIVE_INTENSITY_STEP;
            // 情绪真的换挡了，允许很快换一张脸；同一情绪则按强度是否上升分两档冷却
            const minGap = sameEmotion
                ? (risen ? NATIVE_REPEAT_COOLDOWN : NATIVE_STABLE_COOLDOWN)
                : NATIVE_SWITCH_COOLDOWN;
            if (now - lastNativeTrigger.at < minGap) return false;
        }
        playNativeExpression(name);
        lastNativeTrigger = {
            name: String(name),
            emotion: nativeEmotionKey(emotion),
            intensity: Number(intensity) || 0,
            at: now,
        };
        return true;
    }

    // ---- 情绪特征叠加 ----
    // 模型自带的「黑脸/哭哭/流泪」都是单参数开关（exp3 里只有一个 Param，Blend=Add），
    // 单靠表情文件时有时无、强度也不足，生气和难过看起来都像在笑。
    // 这里按情绪把这类开关参数直接按值写进去，持续整个反应窗口，保证视觉上明显不同。
    // 情绪 → 档案里的私有特征参数键（由 profile.js 从参数名语义自动识别，换模型不用改这里）
    const PRIVATE_FEATURE_KEYS = {
        angry: ['angerEffect', 'shadowEffect'],
        sad: ['tearEffect'],
        confused: ['confusionEffect'],
        surprised: ['surpriseEffect'],
        happy: ['positiveEye', 'starEffect'],
        excited: ['positiveEye', 'starEffect'],
    };
    const FEATURE_ATTACK_SECONDS = 0.12;
    const FEATURE_RELEASE_SECONDS = 0.6;

    let featureOverlay = null;   // {params, startedAt, holdSeconds, strength}

    // 查找顺序：模型自带表情实际控制的参数 → 按参数名识别出的私有特征参数。
    // 两者都拿不到时返回空，此时只靠 FACS 逐帧合成（对没有表情资产的模型同样有效）。
    function featureParamsFor(emotion) {
        if (!runtime || !runtime.profile) return [];
        const profile = runtime.profile;
        const key = nativeEmotionKey(emotion);
        const direct = profile.expressionParams && profile.expressionParams[key];
        if (direct && direct.length) return direct;
        const featureKeys = PRIVATE_FEATURE_KEYS[key] || [];
        const result = [];
        for (const featureKey of featureKeys) {
            const entry = profile.privateEmotionMap && profile.privateEmotionMap[featureKey];
            for (const id of (entry && entry.targets) || []) {
                if (!result.includes(id)) result.push(id);
            }
        }
        return result;
    }

    function startFeatureOverlay(emotion, intensity) {
        const params = featureParamsFor(emotion);
        if (!params.length) return;
        const strength = clamp(Number(intensity) || 0.8, 0, 1);
        featureOverlay = {
            params,
            startedAt: performance.now() / 1000,
            holdSeconds: 2.2 + strength * 1.2,
            strength: 0.85 + strength * 0.15,
        };
        console.warn('[Embodiment] 特征表情叠加', nativeEmotionKey(emotion), '→', params.join(','));
    }

    function applyFeatureOverlay(coreModel, now) {
        if (!featureOverlay) return;
        const elapsed = now - featureOverlay.startedAt;
        if (elapsed < 0) return;
        const hold = featureOverlay.holdSeconds;
        let amount;
        if (elapsed < FEATURE_ATTACK_SECONDS) amount = elapsed / FEATURE_ATTACK_SECONDS;
        else if (elapsed < hold) amount = 1;
        else amount = 1 - (elapsed - hold) / FEATURE_RELEASE_SECONDS;
        if (amount <= 0) {
            featureOverlay = null;
            return;
        }
        const value = clamp(amount, 0, 1) * featureOverlay.strength;
        for (const id of featureOverlay.params) {
            if (getParameterIndex(coreModel, id) < 0) continue;
            coreModel.setParameterValueById(id, value);
        }
    }

    // ---- AI 直接驱动的面部动作单元（FACS）叠加层 ----
    // AI 填一组 AU 值（0~1，视线/头部为 -1~1），这里按档案里的规则写进模型参数，
    // 所以「傲娇」「病娇」这类模型没有的表情，也能用眉+眼+嘴+视线+歪头的组合表演出来。
    // 分通道保存：ai = AI 的 pet_face，drag = 鼠标捏脸拖动。
    // 拖动写在自己的一层，松手归零只清 drag，不会把 AI 同时写的表情一起清掉。
    const FACE_ATTACK_SECONDS = 0.12;
    const FACE_RELEASE_SECONDS = 0.6;
    const DRAG_ATTACK_SECONDS = 0;      // 拖动直接跟手，不做渐入，否则每 80ms 重启一次会脉冲
    const DRAG_RELEASE_SECONDS = 0.22;
    const faceOverlays = {body: null, ai: null, drag: null};   // {rules, startedAt, holdSeconds}

    function clearFaceOverlays() {
        faceOverlays.body = null;
        faceOverlays.ai = null;
        faceOverlays.drag = null;
        bodyStateAUs = {};
        bodyExpressionName = null;
    }

    function startFaceOverlay(msg, now, channel) {
        if (!runtime || !runtime.profile) return;
        const slot = channel === 'drag' ? 'drag' : (channel === 'idle' ? 'idle' : 'ai');
        const aus = msg && msg.aus ? msg.aus : {};
        const map = runtime.profile.parameterMap || {};
        const rules = [];
        for (const key of Object.keys(aus)) {
            const rule = map[key];
            const value = Number(aus[key]);
            if (!rule || !Number.isFinite(value)) continue;
            rules.push({key, rule, value});
        }
        if (!rules.length) {
            console.warn('[Embodiment]', slot === 'drag' ? '捏脸拖动' : 'PetFace', '没有可映射的面部参数，已忽略');
            return;
        }

        const seconds = Number(msg.seconds);
        faceOverlays[slot] = {
            rules,
            startedAt: now,
            holdSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : Infinity,
        };
        console.warn('[Embodiment]', slot === 'drag' ? '捏脸叠加' : (slot === 'idle' ? '待机表情' : 'AI 面部叠加'), rules.map((item) =>
            `${item.key}=${item.value}`).join(' '), '保持', faceOverlays[slot].holdSeconds);
    }

    function applyFaceOverlays(coreModel, now, suppressed) {
        // 固定顺序：行内身体记号打底，待机微表情其次，AI 人设表情再次，拖动最后；拖动期间以手为准
        for (const channel of ['body', 'idle', 'ai', 'drag']) {
            const overlay = faceOverlays[channel];
            if (!overlay) continue;
            const drag = channel === 'drag';
            const body = channel === 'body';
            const alive = writeFaceOverlay(coreModel, overlay, now, suppressed,
                body ? 0.16 : drag ? DRAG_ATTACK_SECONDS : FACE_ATTACK_SECONDS,
                body ? 0.35 : drag ? DRAG_RELEASE_SECONDS : FACE_RELEASE_SECONDS);
            if (alive === false) faceOverlays[channel] = null;
        }
    }

    /** 把行内身体记号的保持状态重建为一层常驻面部叠加；睁大交给正常眨眼处理。 */
    function rebuildBodyOverlay() {
        if (!runtime || !runtime.profile) {
            faceOverlays.body = null;
            return;
        }
        const map = runtime.profile.parameterMap || {};
        const rules = [];
        // 头带着身体动：只转头/歪头/低头时给身体一点联动，避免头身断层
        const aus = {...bodyStateAUs};
        if (aus.headX !== undefined && aus.bodyX === undefined) aus.bodyX = Number(aus.headX) * 0.2;
        if (aus.headY !== undefined && aus.bodyY === undefined) aus.bodyY = Number(aus.headY) * 0.18;
        if (aus.headZ !== undefined && aus.bodyZ === undefined) aus.bodyZ = Number(aus.headZ) * 0.25;
        for (const key of Object.keys(aus)) {
            const rule = map[key];
            const value = Number(aus[key]);
            if (!rule || !Number.isFinite(value)) continue;
            // 睁大不需要锁死 eyeOpen，否则会把正常眨眼一起盖掉；半睁/闭眼才锁
            if (key === 'eyeOpen' && value >= 0.95) continue;
            rules.push({key, rule, value});
        }
        faceOverlays.body = rules.length
            ? {
                rules,
                startedAt: faceOverlays.body ? faceOverlays.body.startedAt : performance.now() / 1000,
                holdSeconds: Infinity,
            }
            : null;
    }

    /**
     * 说话口型：放大开合、驱动下巴，并按音节轻微改变圆唇。
     * 有些模型的 ParamMouthOpenY 只是控制线，真正「张嘴」看的是 JawOpen。
     */
    function applySpeechMouth(coreModel, now) {
        if (!runtime || !runtime.profile) return;
        const map = runtime.profile.parameterMap || {};
        const openRule = map.mouthOpen;
        const openId = openRule ? ruleTargets(openRule)[0] : null;
        const jawIds = map.jawOpen ? ruleTargets(map.jawOpen) : [];

        if (!envelopeAnalyzer.active) {
            // 说话结束：把下巴收回去，避免一直半张着嘴
            for (const id of jawIds) {
                const index = getParameterIndex(coreModel, id);
                if (index < 0) continue;
                let def = 0;
                try {
                    if (typeof coreModel.getParameterDefaultValue === 'function')
                        def = Number(coreModel.getParameterDefaultValue(index)) || 0;
                } catch { def = 0; }
                try { coreModel.setParameterValueById(id, def); } catch { }
            }
            return;
        }

        let open = 0;
        if (openId) {
            const index = getParameterIndex(coreModel, openId);
            if (index >= 0) {
                try { open = Number(coreModel.getParameterValueById(openId)) || 0; } catch { open = 0; }
            }
        }
        if (open <= 0.02) {
            // 音节间隙闭嘴，不要把下巴停在上一帧的张开值
            resetSpeechJaw();
            return;
        }

        // 口型放大：不少模型的开合参数偏小，按原值说话看起来像没张嘴
        const boosted = clamp(open * 1.6, 0, 1);
        if (openId) {
            const index = getParameterIndex(coreModel, openId);
            if (index >= 0) { try { coreModel.setParameterValueById(openId, boosted); } catch { } }
        }
        // 下巴跟着开合：真正「张开嘴」的视觉来自 JawOpen
        const jawValue = clamp(0.25 + boosted * 0.9, 0, 1);
        for (const id of jawIds) {
            const index = getParameterIndex(coreModel, id);
            if (index >= 0) { try { coreModel.setParameterValueById(id, jawValue); } catch { } }
        }
        if (now - lastSpeechMouthLogAt > 2) {
            lastSpeechMouthLogAt = now;
            console.warn('[Embodiment] 口型', `open=${open.toFixed(2)}`, `放大=${boosted.toFixed(2)}`,
                `下巴=${jawValue.toFixed(2)}`);
        }

        const puckerRule = map.mouthPucker;
        if (!puckerRule) return;
        const vowel = Math.sin(now * 7.9) * Math.sin(now * 2.7 + 0.4);
        const amount = clamp(boosted * (0.18 + 0.14 * vowel), 0, 0.45);
        for (const id of ruleTargets(puckerRule)) {
            if (getParameterIndex(coreModel, id) < 0) continue;
            const mapped = S.transformRuleValue(amount, puckerRule);
            if (!Number.isFinite(mapped)) continue;
            try { coreModel.addParameterValueById(id, mapped); } catch { }
        }
    }

    /** 说话停止时把下巴收回默认值；用于两个具身开关都关掉、帧循环提前返回的情况。 */
    function resetSpeechJaw() {
        if (!hookedModel || !runtime || !runtime.profile) return;
        const coreModel = hookedModel.internalModel && hookedModel.internalModel.coreModel;
        if (!coreModel) return;
        const map = runtime.profile.parameterMap || {};
        const jawIds = map.jawOpen ? ruleTargets(map.jawOpen) : [];
        for (const id of jawIds) {
            const index = getParameterIndex(coreModel, id);
            if (index < 0) continue;
            let def = 0;
            try {
                if (typeof coreModel.getParameterDefaultValue === 'function')
                    def = Number(coreModel.getParameterDefaultValue(index)) || 0;
            } catch { def = 0; }
            try { coreModel.setParameterValueById(id, def); } catch { }
        }
    }

    /** 写入一层面部叠加；返回 false 表示这层已经淡完。 */
    function writeFaceOverlay(coreModel, overlay, now, suppressed, attackSeconds, releaseSeconds) {
        const elapsed = now - overlay.startedAt;
        if (elapsed < 0) return true;

        const hold = overlay.holdSeconds;
        let amount;
        if (elapsed < attackSeconds) amount = elapsed / attackSeconds;
        else if (elapsed < hold) amount = 1;
        else amount = 1 - (elapsed - hold) / releaseSeconds;
        if (amount <= 0) return false;
        amount = clamp(amount, 0, 1);

        const sets = [];
        const adds = [];
        for (const item of overlay.rules) {
            const rule = item.rule;
            const mapped = S.transformRuleValue(item.value * amount, rule);
            if (!Number.isFinite(mapped)) continue;
            const targets = ruleTargets(rule).filter((id) => !suppressed.has(id));
            if (!targets.length) continue;
            if (rule.mode === 'add' || rule.mode === 'subtract') adds.push({targets, mapped, rule});
            else sets.push({targets, mapped, rule});
        }

        // 与引擎一致：先写 set，再叠加 add/subtract，同一目标的后写 set 会覆盖前面的
        for (const item of sets) {
            for (const id of item.targets) {
                if (getParameterIndex(coreModel, id) < 0) continue;
                coreModel.setParameterValueById(id, clampRuleValue(item.mapped, item.rule));
            }
        }
        for (const item of adds) {
            for (const id of item.targets) {
                if (getParameterIndex(coreModel, id) < 0) continue;
                try { coreModel.addParameterValueById(id, item.mapped); } catch { }
            }
        }
        return true;
    }

    function clampRuleValue(value, rule) {
        const min = rule && Number.isFinite(rule.min) ? rule.min : -1000;
        const max = rule && Number.isFinite(rule.max) ? rule.max : 1000;
        return clamp(value, min, max);
    }

    // ---- 手势库：语义关键帧（头/身/视线/五官 + 可选手臂肩部） ----
    // 关键帧值都在 -1~1（0 = 中性），真正写参数时交给表演档案的 outputRange 校准，
    // 所以同一套手势在不同模型上都会落到该模型自己的参数区间。
    const GESTURES = {
        nod: {
            seconds: 1.2,
            frames: [
                [0, {}],
                [0.22, {headY: 0.6, bodyY: 0.12, eyeSmile: 0.22}],
                [0.46, {headY: -0.16, bodyY: -0.03}],
                [0.7, {headY: 0.12, bodyY: 0.03}],
                [1, {}],
            ],
        },
        shakeHead: {
            seconds: 1.5,
            frames: [
                [0, {}],
                [0.2, {headX: 0.55, gazeX: 0.45, headZ: -0.06}],
                [0.42, {headX: -0.55, gazeX: -0.45, headZ: 0.06}],
                [0.64, {headX: 0.42, gazeX: 0.3}],
                [0.84, {headX: -0.18, gazeX: -0.12}],
                [1, {}],
            ],
        },
        bow: {
            seconds: 2.2,
            frames: [
                [0, {}],
                [0.26, {headY: 0.85, bodyY: 0.35, gazeY: 0.4, eyeOpen: 0.7}],
                [0.62, {headY: 0.8, bodyY: 0.32, gazeY: 0.36, eyeOpen: 0.7}],
                [0.88, {headY: 0.12, bodyY: 0.05}],
                [1, {}],
            ],
        },
        leanIn: {
            seconds: 1.8,
            frames: [
                [0, {}],
                [0.3, {bodyY: 0.5, headY: 0.3, gazeY: -0.25, browInnerUp: 0.22}],
                [0.7, {bodyY: 0.44, headY: 0.26, gazeY: -0.2, browInnerUp: 0.18}],
                [1, {}],
            ],
        },
        leanBack: {
            seconds: 1.6,
            frames: [
                [0, {}],
                [0.28, {bodyY: -0.42, headY: -0.32, eyeOpen: 1.05, browOuterUp: 0.45}],
                [0.62, {bodyY: -0.36, headY: -0.26, eyeOpen: 1, browOuterUp: 0.32}],
                [1, {}],
            ],
        },
        lookAround: {
            seconds: 2,
            frames: [
                [0, {}],
                [0.22, {headX: 0.5, gazeX: 0.7, headZ: -0.05}],
                [0.5, {headX: 0.44, gazeX: 0.6, headZ: -0.04}],
                [0.76, {headX: -0.5, gazeX: -0.7, headZ: 0.05}],
                [1, {}],
            ],
        },
        shrug: {
            seconds: 1.6,
            arms: true,
            frames: [
                [0, {}],
                [0.26, {
                    armLUpper: 0.55, armRUpper: 0.55, bodyY: -0.14, headZ: 0.12,
                    browInnerUp: 0.3, mouthFrown: 0.12,
                }],
                [0.66, {armLUpper: 0.5, armRUpper: 0.5, bodyY: -0.1, headZ: 0.1}],
                [1, {}],
            ],
        },
        wave: {
            seconds: 1.8,
            arms: true,
            frames: [
                [0, {}],
                [0.16, {
                    armRUpper: 0.8, armRForearm: 0.62, armRWrist: 0.32, armRHand: 0.15,
                    headZ: -0.18, eyeSmile: 0.5, mouthSmile: 0.35,
                }],
                [0.32, {armRUpper: 0.78, armRForearm: 0.6, armRWrist: -0.36, headZ: -0.14, eyeSmile: 0.5, mouthSmile: 0.35}],
                [0.48, {armRUpper: 0.82, armRForearm: 0.64, armRWrist: 0.34, headZ: -0.2, eyeSmile: 0.55, mouthSmile: 0.4}],
                [0.64, {armRUpper: 0.78, armRForearm: 0.6, armRWrist: -0.3, headZ: -0.14, eyeSmile: 0.5, mouthSmile: 0.35}],
                [0.8, {armRUpper: 0.8, armRForearm: 0.62, armRWrist: 0.24, headZ: -0.18, eyeSmile: 0.5, mouthSmile: 0.35}],
                [1, {}],
            ],
        },
        handsUp: {
            seconds: 1.9,
            arms: true,
            frames: [
                [0, {}],
                [0.22, {
                    armLUpper: 0.9, armRUpper: 0.9, armLForearm: 0.42, armRForearm: 0.42,
                    armLHand: 0.2, armRHand: 0.2, headY: -0.35, browOuterUp: 0.5,
                    eyeSmile: 0.45,
                }],
                [0.58, {armLUpper: 0.86, armRUpper: 0.86, armLForearm: 0.4, armRForearm: 0.4, headY: -0.3, browOuterUp: 0.4}],
                [0.84, {armLUpper: 0.2, armRUpper: 0.2, headY: -0.05}],
                [1, {}],
            ],
        },
        heart: {
            seconds: 2.4,
            arms: true,
            frames: [
                [0, {}],
                [0.3, {
                    armLUpper: 0.62, armRUpper: 0.62, armLForearm: 0.7, armRForearm: 0.7,
                    armLWrist: 0.25, armRWrist: 0.25,
                    headZ: 0.3, headY: 0.08,
                    blush: 0.8, mouthSmile: 0.7, eyeSmile: 0.65,
                }],
                [0.72, {
                    armLUpper: 0.6, armRUpper: 0.6, armLForearm: 0.68, armRForearm: 0.68,
                    headZ: 0.28, headY: 0.08,
                    blush: 0.75, mouthSmile: 0.65, eyeSmile: 0.6,
                }],
                [1, {}],
            ],
        },
        point: {
            seconds: 1.6,
            arms: true,
            frames: [
                [0, {}],
                [0.2, {
                    armRUpper: 0.68, armRForearm: 0.55, armRWrist: 0.22, armRHand: 0.45,
                    headZ: -0.12, browOuterUp: 0.25, gazeX: 0.2,
                }],
                [0.7, {armRUpper: 0.64, armRForearm: 0.52, armRWrist: 0.2, armRHand: 0.4, headZ: -0.1, browOuterUp: 0.2, gazeX: 0.18}],
                [1, {}],
            ],
        },
        // ---- 一下就过去的小表情：眨眼 / 双眨眼 ----
        blink: {
            seconds: 0.55,
            frames: [
                [0, {}],
                [0.2, {eyeBlinkL: 1, eyeBlinkR: 1}],
                [0.42, {eyeBlinkL: 1, eyeBlinkR: 1}],
                [1, {}],
            ],
        },
        doubleBlink: {
            seconds: 1.05,
            frames: [
                [0, {}],
                [0.16, {eyeBlinkL: 1, eyeBlinkR: 1}],
                [0.3, {}],
                [0.5, {eyeBlinkL: 1, eyeBlinkR: 1}],
                [0.66, {}],
                [1, {}],
            ],
        },
        // 被摸腰/脚：身体左右快速躲，头跟着歪，脸带一点笑和害羞
        tickle: {
            seconds: 1.8,
            arms: true,
            frames: [
                [0, {}],
                [0.12, {
                    bodyX: 0.35, bodyZ: 0.2, headX: -0.3, headZ: 0.18,
                    eyeSmile: 0.35, mouthOpen: 0.25, blush: 0.2,
                    armLUpper: 0.3, armRUpper: -0.12, armLForearm: 0.28, armRForearm: 0.1,
                }],
                [0.3, {
                    bodyX: -0.38, bodyZ: -0.22, headX: 0.35, headZ: -0.2,
                    eyeSmile: 0.42, mouthOpen: 0.32, blush: 0.25,
                    armLUpper: -0.12, armRUpper: 0.3, armLForearm: 0.1, armRForearm: 0.3,
                }],
                [0.48, {
                    bodyX: 0.3, bodyZ: 0.18, headX: -0.26, headZ: 0.15,
                    eyeSmile: 0.36, mouthOpen: 0.24, blush: 0.22,
                }],
                [0.66, {
                    bodyX: -0.24, bodyZ: -0.14, headX: 0.22, headZ: -0.13,
                    eyeSmile: 0.3, mouthOpen: 0.18, blush: 0.18,
                }],
                [1, {}],
            ],
        },
        // 被摸胸/胯：往后缩、抬手臂护住，脸红、皱眉
        guard: {
            seconds: 1.9,
            arms: true,
            frames: [
                [0, {}],
                [0.28, {
                    armLUpper: 0.82, armRUpper: 0.82, armLForearm: 0.72, armRForearm: 0.72,
                    armLWrist: 0.2, armRWrist: 0.2, bodyY: -0.22,
                    headY: 0.2, headZ: -0.08, blush: 0.55,
                    browInnerUp: 0.5, mouthFrown: 0.2, eyeSquint: 0.25,
                }],
                [0.7, {
                    armLUpper: 0.76, armRUpper: 0.76, armLForearm: 0.68, armRForearm: 0.68,
                    bodyY: -0.18,
                    headY: 0.18, headZ: -0.06, blush: 0.5,
                    browInnerUp: 0.42, mouthFrown: 0.16, eyeSquint: 0.2,
                }],
                [1, {}],
            ],
        },
        // ---- 待机/轻互动动作：重心换脚、伸懒腰、打瞌睡、抖尾巴、理头发、探头 ----
        weightShift: {
            seconds: 4.6,
            frames: [
                [0, {}],
                [0.28, {bodyX: 0.46, bodyZ: -0.22, headZ: 0.18, headX: -0.3}],
                [0.62, {bodyX: 0.36, bodyZ: -0.16, headZ: 0.14, headX: -0.22}],
                [0.82, {bodyX: 0.12, headX: -0.05}],
                [1, {}],
            ],
        },
        stretch: {
            seconds: 4.2,
            arms: true,
            frames: [
                [0, {}],
                [0.26, {
                    armLUpper: 0.55, armRUpper: 0.55, armLForearm: 0.38, armRForearm: 0.38,
                    bodyY: 0.55, headY: -0.5,
                    eyeOpen: 0.12, mouthOpen: 0.2, browInnerUp: 0.2,
                }],
                [0.58, {
                    armLUpper: 0.5, armRUpper: 0.5, armLForearm: 0.34, armRForearm: 0.34,
                    bodyY: 0.5, headY: -0.44,
                    eyeOpen: 0.1, mouthOpen: 0.18,
                }],
                [0.82, {bodyY: 0.16, headY: -0.12, eyeOpen: 0.6}],
                [1, {}],
            ],
        },
        sleepy: {
            seconds: 5.2,
            frames: [
                [0, {}],
                [0.3, {headY: 0.34, headX: 0.12, headZ: -0.16, bodyY: 0.2, eyeOpen: 0.08}],
                [0.52, {headY: 0.42, headX: 0.16, headZ: -0.2, bodyY: 0.26, eyeOpen: 0.05}],
                [0.62, {headY: -0.14, headX: 0.06, headZ: 0.1, bodyY: -0.06, eyeOpen: 0.8}],
                [0.78, {headY: 0.05, bodyY: 0.04, eyeOpen: 1}],
                [1, {}],
            ],
        },
        tailWag: {
            seconds: 2.6,
            frames: [
                [0, {}],
                [0.2, {bodyZ: 0.26, bodyX: 0.18, headZ: -0.16}],
                [0.4, {bodyZ: -0.26, bodyX: -0.16, headZ: 0.16}],
                [0.6, {bodyZ: 0.22, bodyX: 0.14, headZ: -0.13}],
                [0.8, {bodyZ: -0.14, bodyX: -0.08, headZ: 0.08}],
                [1, {}],
            ],
        },
        hairFix: {
            seconds: 4.6,
            arms: true,
            frames: [
                [0, {}],
                [0.3, {headX: -0.3, headZ: 0.2, headY: -0.1, bodyX: -0.3, bodyZ: 0.18, armRUpper: 0.5, armRForearm: 0.5, armRWrist: 0.25}],
                [0.62, {headX: -0.24, headZ: 0.16, bodyX: -0.24, bodyZ: 0.14, armRUpper: 0.44, armRForearm: 0.46, armRWrist: 0.2}],
                [0.84, {headX: -0.06, bodyX: -0.06}],
                [1, {}],
            ],
        },
        peek: {
            seconds: 2.8,
            frames: [
                [0, {}],
                [0.24, {bodyY: 0.42, bodyX: 0.14, headX: 0.35, headZ: -0.14, gazeX: 0.55, eyeOpen: 0.9}],
                [0.6, {bodyY: 0.38, bodyX: 0.1, headX: 0.3, gazeX: 0.5}],
                [1, {}],
            ],
        },
        // 被拎起来：圈圈眼 + 张嘴 + 左右晃，松手后接 landing
        dizzy: {
            seconds: 4.5,
            frames: [
                [0, {}],
                [0.12, {headZ: 0.22, bodyZ: 0.1, eyeRoll: 0.9, eyeOpen: 0.45, mouthOpen: 0.38, browInnerUp: 0.5}],
                [0.3, {headZ: -0.22, bodyZ: -0.1, eyeRoll: 0.9, eyeOpen: 0.45, mouthOpen: 0.38, browInnerUp: 0.5}],
                [0.48, {headZ: 0.2, bodyZ: 0.09, eyeRoll: 0.9, eyeOpen: 0.45, mouthOpen: 0.36, browInnerUp: 0.5}],
                [0.66, {headZ: -0.16, bodyZ: -0.07, eyeRoll: 0.9, eyeOpen: 0.5, mouthOpen: 0.34, browInnerUp: 0.45}],
                [0.84, {headZ: 0.08, bodyZ: 0.03, eyeRoll: 0.85, eyeOpen: 0.6, mouthOpen: 0.28}],
                [1, {}],
            ],
        },
        // 落地：轻轻弹一下，晃晃脑袋再眨一下眼
        landing: {
            seconds: 1.3,
            frames: [
                [0, {}],
                [0.12, {headY: 0.35, bodyY: 0.18, eyeOpen: 0.1}],
                [0.3, {headY: -0.12, bodyY: -0.06, eyeOpen: 0.9}],
                [0.5, {headZ: 0.12}],
                [0.68, {headZ: -0.09}],
                [0.84, {headZ: 0.05}],
                [1, {}],
            ],
        },
        // 打哈欠：张大嘴、眯到几乎闭上、头往后仰
        yawn: {
            seconds: 3.4,
            frames: [
                [0, {}],
                [0.18, {mouthOpen: 0.95, eyeOpen: 0.15, browInnerUp: 0.7, headY: -0.15}],
                [0.55, {mouthOpen: 0.9, eyeOpen: 0.1, browInnerUp: 0.65, headY: -0.12}],
                [0.8, {mouthOpen: 0.25, eyeOpen: 0.75}],
                [1, {}],
            ],
        },
        // 哼歌：眯眼笑、跟着节拍左右晃头
        hum: {
            seconds: 3.4,
            frames: [
                [0, {}],
                [0.2, {eyeSmile: 0.7, eyeOpen: 0.35, mouthSmile: 0.5, headZ: 0.16, bodyZ: 0.06}],
                [0.45, {eyeSmile: 0.7, eyeOpen: 0.35, mouthSmile: 0.5, headZ: -0.16, headX: 0.1, bodyZ: -0.06}],
                [0.7, {eyeSmile: 0.65, eyeOpen: 0.4, mouthSmile: 0.45, headZ: 0.12}],
                [1, {}],
            ],
        },
        // 叹气：先沉一下肩，再慢慢抬起头
        sigh: {
            seconds: 3.2,
            frames: [
                [0, {}],
                [0.25, {bodyY: -0.1, headY: -0.2, mouthOpen: 0.3, browInnerUp: 0.5, eyeOpen: 0.7}],
                [0.55, {bodyY: 0.22, headY: 0.25, mouthOpen: 0.18, browInnerUp: 0.4, eyeOpen: 0.55}],
                [0.85, {bodyY: 0.08, headY: 0.08}],
                [1, {}],
            ],
        },
        // 发呆：半睁眼、视线发飘，偶尔轻轻歪一下头
        daze: {
            seconds: 4.2,
            frames: [
                [0, {}],
                [0.25, {eyeOpen: 0.5, gazeY: 0.35, headZ: 0.08, mouthOpen: 0.08, browInnerUp: 0.12}],
                [0.7, {eyeOpen: 0.42, gazeY: 0.3, headZ: -0.06}],
                [1, {}],
            ],
        },
    };

    const GESTURE_ALIASES = {
        '挥手': 'wave', '招手': 'wave', '打招呼': 'wave',
        '点头': 'nod', '摇头': 'shakeHead', '鞠躬': 'bow', '弯腰': 'bow',
        '前倾': 'leanIn', '凑近': 'leanIn', '后仰': 'leanBack', '后退': 'leanBack',
        '张望': 'lookAround', '环顾': 'lookAround', '耸肩': 'shrug',
        '举手': 'handsUp', '举双手': 'handsUp', '欢呼': 'handsUp',
        '比心': 'heart', '爱心': 'heart', '指向': 'point', '指': 'point',
        '痒': 'tickle', '挠痒': 'tickle', '摸腰': 'tickle', '摸脚': 'tickle', '捏腰': 'tickle',
        '护胸': 'guard', '捂胸': 'guard', '抱胸': 'guard', '护住': 'guard', '别碰': 'guard',
        '伸懒腰': 'stretch', '伸腰': 'stretch',
        '打瞌睡': 'sleepy', '犯困': 'sleepy', '困': 'sleepy',
        '换脚': 'weightShift', '重心': 'weightShift', '踮脚': 'weightShift',
        '抖尾巴': 'tailWag', '摇尾巴': 'tailWag', '尾巴': 'tailWag',
        '理头发': 'hairFix', '理毛': 'hairFix',
        '探头': 'peek', '偷看': 'peek', '瞧': 'peek',
        '晕': 'dizzy', '晕乎乎': 'dizzy', '圈圈眼': 'dizzy',
        '落地': 'landing', '站好': 'landing',
        '打哈欠': 'yawn', '哈欠': 'yawn',
        '哼歌': 'hum', '哼小调': 'hum',
        '叹气': 'sigh',
        '发呆': 'daze', '放空': 'daze',
    };

    // 模型没有 ParamArm* 时，合成手臂手势几乎看不出来；有同名/近义的原生动作就优先用原生动作。
    // 只取「打开/出来」类，跳过「关闭/切回默认」，否则会先把姿势收回去。
    const GESTURE_MOTION_KEYWORDS = {
        wave: ['挥手', '招手', '打招呼'],
        handsUp: ['举手', '双手', '欢呼'],
        point: ['竖指', '手指', '食指', '指向'],
        heart: ['比心', '爱心', '心心'],
        tickle: ['痒', '挠', '扭', '摇', '抖'],
        guard: ['护胸', '捂胸', '抱胸', '抚胸', '遮', '捂'],
        nod: ['点头'],
        shakeHead: ['摇头'],
        bow: ['鞠躬', '弯腰'],
        leanIn: ['前倾', '凑近'],
        leanBack: ['后仰', '后退'],
        lookAround: ['张望', '环顾'],
        shrug: ['耸肩'],
        stretch: ['伸懒腰', '懒腰', '伸腰'],
        sleepy: ['打瞌睡', '哈欠', '困', '睡'],
        weightShift: ['换脚', '重心', '踮脚'],
        tailWag: ['尾巴', '摇尾'],
        hairFix: ['头发', '理毛'],
        peek: ['探头', '偷看'],
    };

    function nativeMotionForGesture(key) {
        if (!settings || !Array.isArray(settings.motions)) return null;
        const words = GESTURE_MOTION_KEYWORDS[key] || [];
        if (!words.length) return null;
        for (const item of settings.motions) {
            const name = `${item.name || ''} ${item.label || ''}`;
            if (!name.trim()) continue;
            if (/(idle|scene|loop|待机|场景)/i.test(name)) continue;
            if (/(关闭|切回|切默认|回默认|收起|收回|close|reset)/i.test(name)) continue;
            if (words.some((word) => name.includes(word))) return item;
        }
        return null;
    }

    let gestureOverlay = null; // {name, startedAt, duration, frames, intensity}
    // 最近一次「用户/AI 明确要求」的表演时间：即兴层在这之后几秒内让位，避免抢刚做的动作
    let lastManualPerformanceAt = -999;
    // AI 一次回复里可能连续给多个手势：排队演完，后一个不要立刻把前一个顶掉
    const gestureQueue = [];
    let gestureBusyUntil = 0;
    let gestureQueueTimer = null;
    // 说话期间的自动小动作：只在重音或连续说话时偶尔补一下，不抢行内记号
    let autoSpeechGestureAt = 0;
    let speakingFor = 0;
    // 说话时按情绪挑的小手势，故意避开伸懒腰/换脚这类占全身的大动作
    const SPEECH_GESTURES_BY_EMOTION = {
        happy: ['nod', 'leanIn', 'heart'],
        excited: ['nod', 'handsUp'],
        sad: ['bow', 'leanIn'],
        angry: ['shakeHead', 'guard'],
        surprised: ['leanBack', 'peek'],
        confused: ['lookAround', 'shrug'],
        shy: ['leanIn', 'hairFix'],
        concerned: ['leanIn', 'nod'],
        proud: ['leanBack', 'handsUp'],
        relaxed: ['leanIn', 'nod'],
        bored: ['lookAround', 'sigh'],
        calm: ['leanIn', 'nod'],
        neutral: ['nod', 'lookAround', 'leanIn'],
    };

    /** 关键帧线性插值：缺省的通道按中性值处理（eyeOpen 是绝对值，缺省 1；眨眼量缺省 0）。 */
    const GESTURE_NEUTRAL = { eyeOpen: 1, eyeBlinkL: 0, eyeBlinkR: 0 };
    const GESTURE_FACE_KEYS = new Set([
        'eyeOpen', 'eyeSmile', 'eyeSquint', 'eyeBlinkL', 'eyeBlinkR',
        'browInnerUp', 'browOuterUp', 'browDown',
        'mouthSmile', 'mouthFrown', 'mouthOpen', 'mouthPucker',
        'blush', 'tear', 'sweat',
    ]);
    function sampleFrames(frames, t) {
        if (!frames.length) return {};
        if (t <= frames[0][0]) return frames[0][1];
        for (let i = 1; i < frames.length; i++) {
            const [t1, pose1] = frames[i];
            if (t > t1) continue;
            const [t0, pose0] = frames[i - 1];
            const raw = t1 === t0 ? 1 : clamp((t - t0) / (t1 - t0), 0, 1);
            // 关键帧之间用 smoothstep，而不是直线：起手和收势都会自然减速
            const k = raw * raw * (3 - 2 * raw);
            const keys = new Set([...Object.keys(pose0), ...Object.keys(pose1)]);
            const out = {};
            for (const key of keys) {
                const neutral = GESTURE_NEUTRAL[key] ?? 0;
                out[key] = (pose0[key] ?? neutral) * (1 - k) + (pose1[key] ?? neutral) * k;
            }
            return out;
        }
        return frames[frames.length - 1][1];
    }

    /** 触发一个手势；名称支持英文名与中文别名。返回是否真的触发了（模型没有对应通道时仍会演头/身层）。 */
    function startGesture(name, intensity, seconds, manual, allowQueue, fromQueue) {
        if (!runtime || !runtime.profile) return false;
        const raw = String(name || '').trim();
        const lowered = raw.toLowerCase();
        // 手势表里是 lookAround/shakeHead 这类驼峰名，不能只做 toLowerCase，否则自动编排会报「未知手势」
        const key = GESTURE_ALIASES[raw]
            || Object.keys(GESTURES).find((gestureName) => gestureName.toLowerCase() === lowered)
            || lowered;
        const def = GESTURES[key];
        if (!def) {
            console.warn('[Embodiment] 未知手势:', raw);
            return false;
        }
        // 用户/AI 明确要求了动作：还没演完的待机小场景直接作废
        if (manual) idleScene = null;
        if (manual) lastManualPerformanceAt = performance.now() / 1000;

        // AI/记号连续给多个动作时排队：前一个还在演，就等它演完再上，不要直接顶掉
        if (manual && allowQueue && fromQueue !== true) {
            const now = performance.now() / 1000;
            const remaining = gestureOverlay ? gestureOverlay.startedAt + gestureOverlay.duration - now : 0;
            if ((gestureOverlay && gestureOverlay.idle !== true && remaining > 0.3) ||
                (!gestureOverlay && now < gestureBusyUntil - 0.3)) {
                queueGesture(key, intensity, seconds);
                return true;
            }
        } else if (manual && allowQueue !== true) {
            // 用户互动/非排队动作要立刻反应，先清掉还没演的 AI 动作
            clearGestureQueue();
        }

        // 模型自带的手势动作优先：作者的动画比静态关节叠加可靠，叠加反而会盖掉它的手臂曲线
        const native = nativeMotionForGesture(key);
        if (native) {
            console.warn('[Embodiment] 手势', key, '→ 原生动作', native.name || native.label);
            // AI 指定的时长优先；没指定就按动作自身时长演一遍后回默认
            playMotion(native.group, native.index, 'force', Number(seconds) > 0 ? Number(seconds) : 0);
            // 原生动作也占用动作槽：后续排队的手势等它演完再上
            const nativeSeconds = Number(seconds) > 0 ? Number(seconds) : (Number(native.duration) || 1.5);
            gestureBusyUntil = Math.max(gestureBusyUntil, performance.now() / 1000 + nativeSeconds);
            scheduleGestureQueue(nativeSeconds);
            return true;
        }

        const now = performance.now() / 1000;
        const total = Number(seconds) > 0 ? Number(seconds) : def.seconds;
        gestureBusyUntil = Math.max(gestureBusyUntil, now + total);
        gestureOverlay = {
            name: key,
            startedAt: now,
            duration: total,
            frames: def.frames,
            intensity: clamp(Number(intensity) || 0.75, 0.2, 1),
            manual: !!manual,
        };
        console.warn('[Embodiment] 手势', key, '强度', gestureOverlay.intensity,
            '时长', total, '手臂可用=', !!(runtime.profile && runtime.profile.armCapable));
        return true;
    }

    // ---- 待机成套动作：每隔 8–18 秒挑一个，互动/说话/固定动作时让位 ----
    let idleTimerId = null;
    // 待机小场景：不是随机抽一个动作，而是「换重心 → 理头发 / 张望 → 叹气」两拍连起来
    const IDLE_SCENES = [
        ['weightShift', 'hairFix'],
        ['lookAround', 'sigh'],
        ['weightShift', 'peek'],
        ['hairFix', 'lookAround'],
        ['stretch', 'daze'],
    ];
    let idleScene = null;

    function maybeContinueIdleScene(now) {
        if (!idleScene) return;
        if (now < idleScene.at) return;
        if (!autoMotion || !idleEnabled || voicePlayback || envelopeAnalyzer.active ||
            gestureOverlay || pointer.inside) {
            idleScene = null;
            return;
        }
        const next = idleScene.next;
        idleScene = null;
        if (GESTURES[next]) startIdleGesture(next, 0.6);
    }

    function scheduleIdleAction(delayMs) {
        if (idleTimerId) clearTimeout(idleTimerId);
        idleTimerId = setTimeout(function () {
            try { maybePlayIdleAction(); } catch (e) { console.warn('[Embodiment] 待机动作失败', e); }
            scheduleIdleAction(8000 + Math.random() * 10000);
        }, Math.max(1200, delayMs));
    }

    // 待机微表情：短、轻、可被 AI 表情覆盖，避免只动身体不动脸
    const IDLE_EXPRESSIONS = [
        {name: '微笑', seconds: 1.8, aus: {mouthSmile: 0.30, eyeSmile: 0.24, cheekPuff: 0.05}},
        {name: '眯眼笑', seconds: 1.6, aus: {mouthSmile: 0.52, eyeSmile: 0.46, eyeSquint: 0.30}},
        {name: '害羞', seconds: 2.0, aus: {blush: 0.32, eyeSmile: 0.16, mouthSmile: 0.18, headZ: 0.07}},
        {name: '困扰', seconds: 2.0, aus: {browInnerUp: 0.20, mouthFrown: 0.13, eyeSquint: 0.10}},
        {name: '惊讶', seconds: 1.1, aus: {browOuterUp: 0.28, eyeOpen: 1.10, mouthOpen: 0.16}},
        {name: '嘟嘴', seconds: 1.8, aus: {mouthPucker: 0.32, browInnerUp: 0.10, eyeSquint: 0.08}},
        {name: '放空', seconds: 2.2, aus: {browInnerUp: 0.06, eyeSquint: 0.20, mouthOpen: 0.06}},
    ];

    function playIdleExpression() {
        if (!runtime || !runtime.profile) return;
        const pick = IDLE_EXPRESSIONS[Math.floor(Math.random() * IDLE_EXPRESSIONS.length)];
        startFaceOverlay({aus: pick.aus, seconds: pick.seconds}, performance.now() / 1000, 'idle');
        console.warn('[Embodiment] 待机表情', pick.name, '时长', pick.seconds);
    }

    function maybePlayIdleAction() {
        if (!autoMotion || !idleEnabled || !hookedModel || !runtime) return;
        if (voicePlayback || gestureOverlay || pinnedExpressionName) return;
        if (faceOverlays.drag) return;
        if (pointer.inside) return;                                  // 鼠标就在角色身上，多半在互动
        if (idleScene) return;                                       // 两拍小场景还没演完，不要插新动作
        const now = performance.now() / 1000;
        if (now < motionSuppressUntil) return;                      // 原生动作还在演
        if (window.__petMotionPinned) return;                        // 面板固定了姿势，别盖上去
        if (now - lastManualPerformanceAt < 6) return;               // 刚按用户/AI 的要求演过，先保持

        // 按当前情绪挑即兴动作，而不是每次都在同一组待机动作里抽
        let emotion = lastReport.emotion || 'neutral';
        try {
            const snap = runtime.getSnapshot ? runtime.getSnapshot() : null;
            emotion = (snap && snap.vad && snap.vad.dominantEmotion) || emotion;
        } catch { }
        const roll = Math.random();
        // 一部分待机只动脸，一部分只动手，避免“永远只有身体在动”
        if (roll < 0.42 && !faceOverlays.idle) {
            playIdleExpression();
            return;
        }
        if (runtime.profile && runtime.profile.armCapable && roll < 0.62 &&
            improvArmPose(1.4 + Math.random() * 1.6, 0.3, false)) return;

        // 偶尔演一个两拍的小场景，比单次随机动作更像有连续的想法
        if (!idleScene && Math.random() < 0.35) {
            const scene = IDLE_SCENES[Math.floor(Math.random() * IDLE_SCENES.length)];
            if (scene && GESTURES[scene[0]] && GESTURES[scene[1]]) {
                idleScene = {next: scene[1], at: now + GESTURES[scene[0]].seconds + 0.7};
                startIdleGesture(scene[0], 0.62);
                return;
            }
        }

        const chosen = pickImprovAction(runtime.profile, nativeEmotionKey(emotion));
        if (chosen) {
            rememberImprov(chosen);
            startIdleGesture(chosen);
            return;
        }
        const keys = ['weightShift', 'lookAround', 'stretch', 'sleepy', 'tailWag', 'hairFix', 'peek',
            'yawn', 'hum', 'sigh', 'daze'];
        startIdleGesture(pickIdleGestureKey(keys));
    }

    /** 待机动作加权抽取：深夜更爱打哈欠/发呆，且不连续重复同一个。 */
    let lastIdleGestureKey = '';
    function pickIdleGestureKey(keys) {
        const hour = new Date().getHours();
        const sleepyTime = hour >= 23 || hour < 6;
        const drowsy = new Set(['sleepy', 'yawn', 'daze']);
        const pool = [];
        for (const key of keys) {
            if (key === lastIdleGestureKey) continue;
            let weight = drowsy.has(key) && sleepyTime ? 4 : 1;
            pool.push({key, weight});
        }
        if (!pool.length) return keys[Math.floor(Math.random() * keys.length)];
        const total = pool.reduce((sum, item) => sum + item.weight, 0);
        let roll = Math.random() * total;
        for (const item of pool) {
            roll -= item.weight;
            if (roll <= 0) { lastIdleGestureKey = item.key; return item.key; }
        }
        lastIdleGestureKey = pool[pool.length - 1].key;
        return pool[pool.length - 1].key;
    }

    /** 待机动作直接走关键帧层，不查原生动作，避免播到一整段待机循环。 */
    function startIdleGesture(key, intensity) {
        const def = GESTURES[key];
        if (!def) return;
        gestureOverlay = {
            name: key,
            startedAt: performance.now() / 1000,
            duration: def.seconds,
            frames: def.frames,
            intensity: clamp(Number.isFinite(intensity) ? intensity : 0.68, 0.3, 0.9),
            idle: true,
        };
        console.warn('[Embodiment] 待机动作', key, '时长', def.seconds);
    }

    /** 说话期间的自动小动作：重音或连续说话时偶尔补一下，行内记号/原生动作期间让位。 */
    function maybeSpeechGesture(now, delta, speaking) {
        if (!speaking || !autoMotion || !runtime || !hookedModel) { speakingFor = 0; return; }
        if (gestureOverlay || now < motionSuppressUntil) return;
        if (now - lastManualPerformanceAt < 4) return;
        speakingFor += delta;
        if (now < autoSpeechGestureAt) return;
        // 没有重音就等到连续说话 4 秒再考虑，避免每句话开头都手舞足蹈
        if (prosodyLayer.beat < 0.58 && speakingFor < 4.0) return;
        if (Math.random() > 0.55) { autoSpeechGestureAt = now + 2.0; return; }
        const key = nativeEmotionKey(lastReport.emotion) || 'neutral';
        const pool = (SPEECH_GESTURES_BY_EMOTION[key] || SPEECH_GESTURES_BY_EMOTION.neutral)
            .filter((name) => !!GESTURES[name]);
        if (!pool.length) return;
        const fresh = pool.filter((name) => improvHistory.includes(name) === false);
        const source = fresh.length ? fresh : pool;
        const name = source[Math.floor(Math.random() * source.length)];
        startIdleGesture(name, 0.48 + Math.random() * 0.14);
        rememberImprov(name);
        autoSpeechGestureAt = now + 7.0 + Math.random() * 3;
        speakingFor = 0;
    }

    // ---- 手势排队：一次回复里多个动作依次演完，避免后一个把前一个直接顶掉 ----
    function clearGestureQueue() {
        gestureQueue.length = 0;
        if (gestureQueueTimer) {
            clearTimeout(gestureQueueTimer);
            gestureQueueTimer = null;
        }
    }

    function queueGesture(name, intensity, seconds) {
        if (gestureQueue.some((item) => item.name === name)) return;   // 同一个动作不重复排队
        gestureQueue.push({name, intensity, seconds});
        while (gestureQueue.length > 3) gestureQueue.shift();
        console.warn('[Embodiment] 动作排队', name, '待演', gestureQueue.length);
        scheduleGestureQueue();
    }

    function scheduleGestureQueue(delaySeconds) {
        if (gestureQueueTimer) {
            clearTimeout(gestureQueueTimer);
            gestureQueueTimer = null;
        }
        if (gestureQueue.length === 0) return;
        const now = performance.now() / 1000;
        let wait = Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 0;
        if (gestureOverlay) {
            wait = Math.max(wait, gestureOverlay.startedAt + gestureOverlay.duration - now - 0.25);
        } else if (gestureBusyUntil > now) {
            wait = Math.max(wait, gestureBusyUntil - now - 0.25);
        }
        gestureQueueTimer = setTimeout(function () {
            gestureQueueTimer = null;
            if (gestureQueue.length === 0) return;
            if (gestureOverlay) { scheduleGestureQueue(); return; }
            const next = gestureQueue.shift();
            startGesture(next.name, next.intensity, next.seconds, true, false, true);
        }, Math.max(150, wait * 1000));
    }

    /** 用一组语义关节值摆姿势：缓入 → 保持 → 缓出；manual=false 表示可被鼠标互动打断。 */
    function startPose(values, seconds, source, manual) {
        if (!ensureRuntime()) return false;
        const pose = {};
        for (const key in values || {}) {
            if (/^(?:armL|armR)(?:Upper|Forearm|Wrist|Hand)$/.test(key) === false) continue;
            const value = Number(values[key]);
            if (Number.isFinite(value)) pose[key] = clamp(value, -1, 1);
        }
        if (Object.keys(pose).length === 0) return false;
        const now = performance.now() / 1000;
        const total = clamp(Number(seconds) || 2.5, 0.4, 20);
        gestureOverlay = {
            name: 'pose',
            startedAt: now,
            duration: total,
            frames: [
                [0, {}],
                [Math.min(0.22, total * 0.2), pose],
                [Math.max(0.6, total * 0.8), pose],
                [1, {}],
            ],
            intensity: 1,
            manual: manual !== false,
            idle: manual === false,
        };
        if (manual !== false) lastManualPerformanceAt = now;
        console.warn('[Embodiment]', source || '手臂姿势', Object.keys(pose).join(','), '时长', total);
        return true;
    }

    // ---- 即兴层：情绪 + 语境驱动的小动作，避免总是同一套预设 ----
    const IMPROV_ARM_POSES = [
        { armLUpper: 0.32, armLForearm: 0.48, armLWrist: 0.12 },
        { armRUpper: 0.36, armRForearm: 0.5, armRWrist: 0.15 },
        { armLUpper: 0.2, armRUpper: 0.2, armLForearm: 0.4, armRForearm: 0.4 },
        { armRUpper: 0.45, armRForearm: 0.28, armRHand: 0.25 },
    ];
    const improvHistory = [];
    function rememberImprov(name) {
        improvHistory.push(name);
        while (improvHistory.length > 3) improvHistory.shift();
    }
    function pickImprovAction(profile, emotionKey) {
        const pool = (AUTO_GESTURES_BY_EMOTION[emotionKey] || AUTO_GESTURES_BY_EMOTION.neutral || [])
            .filter((name) => {
                const def = GESTURES[name];
                return def && (!def.arms || (profile && profile.armCapable));
            });
        const fresh = pool.filter((name) => improvHistory.includes(name) === false);
        const source = fresh.length ? fresh : pool;
        return source.length ? source[Math.floor(Math.random() * source.length)] : null;
    }
    /** 随机挑一个小幅自由手臂姿势；模型没有自由关节时返回 false。 */
    function improvArmPose(seconds, intensity, manual) {
        if (!runtime || !runtime.profile || !runtime.profile.armCapable) return false;
        const base = IMPROV_ARM_POSES[Math.floor(Math.random() * IMPROV_ARM_POSES.length)];
        const pose = {};
        const scale = clamp(intensity, 0.2, 1);
        for (const key in base) pose[key] = base[key] * scale;
        return startPose(pose, seconds, manual === false ? '待机手臂姿势' : '即兴手臂姿势', manual);
    }

    // ---- 手臂剪影守护：借鉴 DeepSidekick 的 silhouette / arm comfort guard ----
    // 大臂抬起时小臂必须自然弯曲，否则像僵尸手/T-pose；
    // 深弯肘时压住上臂和手腕，否则 2D 网格会在肩/肘处拧成麻花；
    // 非双手动作不允许左右大臂对称平举（体操运动员）。
    // pose 是 AI 手动摆的姿势（抱胸/叉腰常常双手对称），必须原样执行，不能压成单手
    // 起手预备：主动作前先向反方向让一点，像人抬手/鞠躬前先蓄力，而不是瞬间弹出去。
    // 只作用于头/身/手臂，不改五官，也不会作用在手动 PetPose 上。
    function applyGestureAnticipation(pose, overlay, elapsed) {
        if (!overlay || overlay.name === 'pose' || !Array.isArray(overlay.frames)) return;
        const t = clamp(elapsed / Math.max(0.01, overlay.duration), 0, 1);
        if (t > 0.16) return;
        const first = overlay.frames.find((frame) => frame[0] > 0 && frame[1] && Object.keys(frame[1]).length > 0);
        if (!first) return;
        const dip = Math.sin(Math.PI * clamp(t / 0.16, 0, 1)) * 0.14;
        for (const key in first[1]) {
            if (GESTURE_FACE_KEYS.has(key) || key.indexOf('gaze') === 0) continue;
            const value = Number(first[1][key]);
            if (!Number.isFinite(value)) continue;
            pose[key] = (pose[key] ?? 0) - value * dip;
        }
    }

    const TWO_HAND_GESTURES = new Set(['handsUp', 'heart', 'shrug', 'stretch', 'guard', 'clap', 'cheer', 'pose']);
    function applyGestureSilhouetteGuards(pose, actionName) {
        for (const side of ['L', 'R']) {
            const armKey = `arm${side}Upper`;
            const bendKey = `arm${side}Forearm`;
            const handKey = `arm${side}Hand`;
            const arm = Number(pose[armKey]);
            const bend = Number(pose[bendKey]);
            if (Number.isFinite(arm) && arm > 0.30 && (!Number.isFinite(bend) || bend < 0.28 * arm)) {
                pose[bendKey] = 0.28 * arm;
            }
            const deepBend = Number.isFinite(bend) ? bend : 0;
            if (deepBend <= 0.82) continue;
            const armCap = Math.max(0.35, 0.55 - (deepBend - 0.82) * 0.35);
            const handCap = Math.max(0.20, 0.48 - (deepBend - 0.82) * 0.40);
            if (Number.isFinite(arm) && arm > armCap) pose[armKey] = armCap;
            if (Number(pose[handKey]) > handCap) pose[handKey] = handCap;
            if (Number(pose[`arm${side}Persp`]) > 0.30) pose[`arm${side}Persp`] = 0.30;
        }
        if (TWO_HAND_GESTURES.has(actionName)) return;
        const left = Number(pose.armLUpper);
        const right = Number(pose.armRUpper);
        if (Number.isFinite(left) && Number.isFinite(right)
            && left > 0.40 && right > 0.40 && Math.abs(left - right) < 0.15) {
            pose.armLUpper = left * 0.45;
            if (Number.isFinite(Number(pose.armLHand))) pose.armLHand = Number(pose.armLHand) * 0.65;
        }
    }

    /** 把手势关键帧写进参数；手臂通道不存在时自动跳过，只演头/身层。 */
    function applyGestureOverlay(coreModel, now, suppressed) {
        if (!gestureOverlay) return;
        const elapsed = now - gestureOverlay.startedAt;
        if (elapsed < 0) return;
        if (elapsed >= gestureOverlay.duration) {
            gestureOverlay = null;
            if (gestureQueue.length) scheduleGestureQueue();
            return;
        }
        // 复制一份再修：sampleFrames 在首/尾帧会直接返回关键帧对象，不能就地改
        const pose = Object.assign({}, sampleFrames(gestureOverlay.frames, elapsed / gestureOverlay.duration));
        applyGestureAnticipation(pose, gestureOverlay, elapsed);
        applyGestureSilhouetteGuards(pose, gestureOverlay.name);
        const map = (runtime && runtime.profile && runtime.profile.parameterMap) || {};
        const armParamIds = new Set((runtime && runtime.profile && runtime.profile.armParamIds) || []);

        const sets = [];
        const adds = [];
        for (const key in pose) {
            const rule = map[key];
            if (!rule) continue;      // 模型没有这个通道（例如没有手臂参数）
            if (!autoExpression && GESTURE_FACE_KEYS.has(key)) continue;   // 表情层关掉时手势只演身体
            // 眼开是绝对值通道，不能按手势强度缩放，否则中性就会被压成半睁
            const value = GESTURE_NEUTRAL[key] !== undefined ? pose[key] : pose[key] * gestureOverlay.intensity;
            const mapped = S.transformRuleValue(value, rule);
            if (!Number.isFinite(mapped)) continue;
            const targets = ruleTargets(rule).filter((id) => {
                if (!suppressed.has(id)) return true;
                // 用户/AI 手动指定的手势可以压过正在固定的原生动作，但不覆盖原生表情参数
                return gestureOverlay.manual === true
                    && (MOTION_PARAM_RE.test(id) || armParamIds.has(id));
            });
            if (!targets.length) continue;
            if (rule.mode === 'add' || rule.mode === 'subtract') adds.push({targets, mapped, rule});
            else sets.push({targets, mapped, rule});
        }

        for (const item of sets) {
            for (const id of item.targets) {
                if (getParameterIndex(coreModel, id) < 0) continue;
                coreModel.setParameterValueById(id, clampRuleValue(item.mapped, item.rule));
            }
        }
        for (const item of adds) {
            for (const id of item.targets) {
                if (getParameterIndex(coreModel, id) < 0) continue;
                try { coreModel.addParameterValueById(id, item.mapped); } catch { }
            }
        }
    }

    /** 把表情重置回空的默认表情，参数重新交给情绪层驱动。 */
    function resetNativeExpression() {
        nativeExpressionUntil = 0;
        expressionSuppressUntil = 0;
        expressionSuppressParamIds = new Set();
        if (!hookedModel) return;
        stopNativeExpressions();
        const internal = hookedModel.internalModel;
        const manager = internal && internal.motionManager ? internal.motionManager.expressionManager : null;
        if (manager && typeof manager.resetExpression === 'function') {
            try { manager.resetExpression(); }
            catch (e) { console.warn('[Embodiment] 收回表情失败', e); }
        }
    }

    function beginMotionSuppression(group, index, paramIds) {
        const entry = (settings && settings.motions || []).find((item) =>
            String(item.group) === String(group) && Number(item.index) === Number(index));
        // 消息里带的参数清单最准（自定义动作/合并模型可能查不到条目）
        const params = (Array.isArray(paramIds) && paramIds.length)
            ? paramIds
            : ((entry && entry.params) || []);
        if (params.length === 0) return;

        const duration = Number(entry && entry.duration) || 0.6;
        motionSuppressParamIds = new Set(params);
        motionSuppressUntil = performance.now() / 1000 + clamp(duration, 0.6, 12);
        for (const id of params) suppressionHandover.delete(id);
    }

    function reportState(now, snapshot) {
        if (!snapshot.vad) return;

        const emotion = snapshot.vad.dominantEmotion || 'neutral';
        const intensity = Number(snapshot.vad.intensity) || 0;
        const changed = emotion !== lastReport.emotion || Math.abs(intensity - lastReport.intensity) > 0.05;

        if (!changed || now - lastReport.at < 1) return;
        lastReport = {emotion, intensity, at: now};
        postMessage({type: 'state', emotion, intensity});
    }

    // ---- 自动动作编排：情绪 → 手势 / 原生动作 / 窗口位移 ----
    // 三条通道各有独立冷却，避免每句台词都手舞足蹈；情绪不够强时只做面部。
    const AUTO_GESTURES_BY_EMOTION = {
        happy: ['nod', 'wave', 'heart', 'weightShift'],
        excited: ['nod', 'handsUp', 'wave', 'heart'],
        sad: ['bow', 'leanIn', 'sleepy'],
        angry: ['shakeHead', 'guard'],
        surprised: ['leanBack', 'peek'],
        confused: ['lookAround', 'shrug', 'hairFix'],
        concerned: ['leanIn', 'nod'],
        shy: ['leanIn', 'heart', 'hairFix'],
        proud: ['leanBack', 'handsUp'],
        relaxed: ['leanIn', 'stretch', 'weightShift'],
        bored: ['lookAround', 'sleepy', 'tailWag'],
        calm: ['leanIn', 'weightShift'],
        neutral: ['weightShift', 'lookAround', 'hairFix'],
    };
    const AUTO_EFFECTS_BY_EMOTION = {
        excited: ['hop'],
        surprised: ['jump'],
        angry: ['shake'],
        happy: ['hop', 'bounce'],
    };
    let lastAutoGestureAt = -999;
    let lastAutoMotionAt = -999;
    let lastAutoEffectAt = -999;
    // 原生动作比合成手势「重」，情绪没换挡时更不该反复触发
    let lastAutoMotionEmotion = null;
    let lastAutoMotionIntensity = 0;

    function maybeAutoExpress(emotion, intensity, now) {
        if (!autoMotion || !runtime || !hookedModel) return;
        const profile = runtime.profile;
        if (!profile) return;
        const key = nativeEmotionKey(emotion);

        // 1) 模型自带的原生动作优先：表现力比程序化合成强，也不容易每次都是同一套手势。
        // 但情绪稳定时不能每 8 秒就换一个姿势：换情绪/强度明显上升才用短冷却，否则走长冷却。
        if (!gestureOverlay && now >= motionSuppressUntil && intensity >= 0.5) {
            const emotionChanged = key !== lastAutoMotionEmotion
                || intensity >= lastAutoMotionIntensity + 0.2;
            const minGap = emotionChanged ? 8 : 30;
            if (now - lastAutoMotionAt >= minGap) {
                const map = profile.emotionMotionMap;
                const matched = (map && map[key]) || [];
                const pool = matched.length
                    ? matched
                    : (map && map.any && Math.random() < 0.4 ? map.any : null);
                if (pool && pool.length) {
                    const entry = pool[Math.floor(Math.random() * pool.length)];
                    lastAutoMotionAt = now;
                    lastAutoMotionEmotion = key;
                    lastAutoMotionIntensity = intensity;
                    // 这一轮已经演了原生动作，不再叠加合成手势（否则两套动作会互相顶）
                    lastAutoGestureAt = now;
                    console.warn('[Embodiment] 情绪动作', key, '→', entry.group, entry.index, entry.name || entry.label);
                    playMotion(entry.group, entry.index, 'normal');
                }
            }
        }

        // 2) 模型没有对应原生动作时，才用合成的头/身（以及有手臂时的整段手势）兜底。
        // 即兴层：按情绪从更大的动作池里挑，并避开最近刚做过的三个，避免每次都点头/鞠躬。
        if (!gestureOverlay && now >= motionSuppressUntil && intensity >= 0.55 &&
            now - lastAutoGestureAt >= 9 && now - lastManualPerformanceAt >= 4) {
            // 偶尔不做预设手势，改成小幅自由手臂姿势，让动作不完全可预测
            if (profile.armCapable && Math.random() < 0.2 &&
                improvArmPose(1.2 + Math.random() * 1.4, 0.3 + intensity * 0.25, true)) {
                lastAutoGestureAt = now;
            } else {
                const chosen = pickImprovAction(profile, key);
                if (chosen) {
                    lastAutoGestureAt = now;
                    rememberImprov(chosen);
                    startGesture(chosen, 0.5 + intensity * 0.35, 0);
                }
            }
        }

        // 3) 窗口级演出：位移/跳动与模型参数无关，任何模型都能用
        if (intensity >= 0.7 && now - lastAutoEffectAt >= 22) {
            const pool = AUTO_EFFECTS_BY_EMOTION[key];
            if (pool && pool.length) {
                lastAutoEffectAt = now;
                messageBus._dispatch({
                    type: 'pet_window_effect',
                    name: pool[Math.floor(Math.random() * pool.length)],
                    intensity: clamp(intensity, 0.25, 0.8),
                });
            }
        }
    }

    // ---- 消息处理 ----

    messageBus.on('pet:model-ready', function (msg) {
        const target = msg.model || (typeof model !== 'undefined' ? model : null);
        if (target) {
            hookModel(target);
        }
    });

    messageBus.on('pet:model-unloading', function () {
        hookedModel = null;
        paramIndexCache.clear();
        lastUpdateTime = null;
        gestureOverlay = null;
        clearGestureQueue();
        gestureBusyUntil = 0;
        pinnedExpressionName = null;
        lastNativeTrigger = { name: null, emotion: null, intensity: 0, at: -999 };
        lastAutoMotionAt = -999;
        lastAutoMotionEmotion = null;
        activeMotionParamIds = [];
    });

    messageBus.on('embodied_settings', function (msg) {
        const next = {
            modelName: msg.modelName,
            displayName: msg.displayName,
            parameters: msg.parameters || [],
            groups: msg.groups || [],
            expressions: msg.expressions || [],
            motions: msg.motions || [],
            lipSyncIds: msg.lipSyncIds || [],
            calibrationGains: msg.calibrationGains || (settings && settings.calibrationGains) || {},
            config: msg.config || {},
        };

        const hadRuntime = !!runtime;
        settings = next;
        runtimeUnavailable = false;
        // C# 下发的参数表通常没有 min/max，先向当前模型补全真实区间再建档案
        harvestParameterRanges(hookedModel);

        if (hadRuntime && runtime) {
            // 重新生成档案，参数表可能因换模型而变化
            try {
                const rebuilt = window.SoullinkProfile.buildProfile(settings, S);
                runtime.setProfile(rebuilt);
                publishCalibration(rebuilt);
            } catch (e) {
                console.error('[Embodiment] 更新模型表演档案失败', e);
                runtime = null;
            }
        }

        applySettings();
        gestureOverlay = null;
        ensureRuntime();
    });

    // 校准面板改了倍率：直接用缓存的参数表重建档案，不必等 C# 重新下发整套设置
    messageBus.on('calibration_gains', function (msg) {
        if (!settings) return;
        settings = Object.assign({}, settings, {calibrationGains: (msg && msg.gains) || {}});
        if (!runtime) return;
        try {
            const rebuilt = window.SoullinkProfile.buildProfile(settings, S);
            runtime.setProfile(rebuilt);
            publishCalibration(rebuilt);
        } catch (e) {
            console.error('[Embodiment] 应用校准倍率失败', e);
        }
    });

    messageBus.on('emotion_text', function (msg) {
        if (!runtime || !classifier) return;
        const text = String(msg.text || '').trim();
        if (!text) return;

        const gain = clamp(Number(msg.gain) || 1, 0.1, 1.5);
        const now = performance.now() / 1000;
        // 用户刚发话：接下来几秒用「倾听」姿态（歪头/前倾），而不是继续发呆
        if (msg.source === 'user') lastUserMessageAt = now;

        try {
            const intent = supplementIntent(classifier.classify(text), text);
            intent.intensity = clamp((Number(intent.intensity) || 0.5) * gain, 0.05, 1);
            runtime.triggerIntent(intent, now);

            // 模型自带表情（星星眼/哭哭/脸红/圈圈眼…）优先：整张表情文件比按参数名逐个合成准确，
            // 只有模型确实没有对应表情时，才用私有特征参数补一层。
            const nativeName = nativeExpressionFor(intent.emotion);
            if (nativeName) {
                if (maybePlayNativeExpression(nativeName, intent.emotion, intent.intensity, now, false))
                    console.warn('[Embodiment] 叠加原生表情', intent.emotion, '→', nativeName);
            } else if (intent.intensity >= 0.5) {
                startFeatureOverlay(intent.emotion, intent.intensity);
            }

            // 情绪够强时编排出整段动作：手势 / 模型自带动作 / 窗口位移
            maybeAutoExpress(intent.emotion, intent.intensity, now);

            // 用户发话后进入「等待回复」的小动作，避免站桩
            if (msg.source === 'user' && !envelopeAnalyzer.active) {
                runtime.startVoiceWaitingMotion(now, undefined, {
                    emotion: intent.emotion,
                    intensity: intent.intensity,
                });
            }
        } catch (e) {
            console.warn('[Embodiment] 文本情绪推断失败', e);
        }
    });

    messageBus.on('pet_perform', function (msg) {
        if (!ensureRuntime()) return;
        const now = performance.now() / 1000;
        const emotion = String(msg.emotion || 'happy');
        const intensity = clamp(Number(msg.intensity) || 0.7, 0.05, 1);

        const nativeName = msg.expression || nativeExpressionFor(emotion);
        if (nativeName) maybePlayNativeExpression(nativeName, emotion, intensity, now, !!msg.expression);
        if (msg.motion && hookedModel) {
            playNamedMotion(msg.motion);
        }

        try {
            runtime.triggerIntent({
                emotion,
                intensity,
                contextTags: ['manual'],
                sourceMessage: '',
            }, now);
            // 已经播了原生表情就不再按参数名合成同一张脸，避免把表情文件里的正确取值覆盖成 1
            if (!nativeName) startFeatureOverlay(emotion, intensity);
        } catch (e) {
            console.warn('[Embodiment] 指定情绪表演失败', e);
        }
        if (msg.gesture) startGesture(msg.gesture, Math.max(intensity, 0.7), 0, true, true, false);
        if (msg.effect) messageBus._dispatch({type: 'pet_window_effect', name: String(msg.effect), intensity});
        lastReport = {emotion, intensity, at: now - 1};
    });

    // AI 直接给面部参数（FACS AU），可指定基础情绪、原生表情与保持时间
    messageBus.on('pet_face', function (msg) {
        if (!ensureRuntime()) return;
        const now = performance.now() / 1000;
        const emotion = String(msg.emotion || '').trim();
        const intensity = clamp(Number(msg.intensity) || 0.7, 0.05, 1);

        if (emotion) {
            try {
                runtime.triggerIntent({
                    emotion,
                    intensity,
                    contextTags: ['pet_face'],
                    sourceMessage: '',
                }, now);
            } catch (e) {
                console.warn('[Embodiment] PetFace 基础情绪失败', e);
            }
            const nativeName = msg.expression || nativeExpressionFor(emotion);
            if (nativeName) maybePlayNativeExpression(nativeName, emotion, intensity, now, !!msg.expression);
        } else if (msg.expression) {
            maybePlayNativeExpression(String(msg.expression), null, intensity, now, true);
        }

        startFaceOverlay(msg, now);
        if (emotion) lastReport = {emotion, intensity, at: now - 1};
    });

    // 主进程下发的 AU 面部叠加（捏脸归零、轻戳等）：走独立层，不碰 AI 的 pet_face
    messageBus.on('pet_face_drag_au', function (msg) {
        if (!ensureRuntime()) return;
        startFaceOverlay(msg, performance.now() / 1000, 'drag');
    });

    // 前端直接上报的捏脸拖动位移：不再绕主进程往返，30ms 一档，跟手更顺
    messageBus.on('pet_face_drag', function (msg) {
        if (!runtime || !runtime.profile) return;
        const dx = Number(msg.dx) || 0;
        const dy = Number(msg.dy) || 0;
        const strength = clamp(Number(msg.strength) || 0, 0, 1);
        const bodyY = clamp(-dy / 150 * (dy > 0 ? 1.3 : 0.8), -0.85, 0.85);
        startFaceOverlay({
            aus: {
                headX: clamp(dx / 110, -0.45, 0.45),
                headY: clamp(-dy / 120, -0.45, 0.45),
                headZ: clamp(-dx / 150, -0.35, 0.35),
                bodyX: clamp(dx / 210, -0.42, 0.42),
                bodyY: bodyY,
                bodyZ: clamp(-dx / 320, -0.2, 0.2),
                blush: 0.18 + strength * 0.35,
                eyeSquint: strength * 0.3,
                mouthOpen: strength * 0.16,
            },
            seconds: 0.35,
        }, performance.now() / 1000, 'drag');
    });

    messageBus.on('pet_face_drag_end', function () {
        if (!runtime || !runtime.profile) return;
        startFaceOverlay({
            aus: {
                headX: 0, headY: 0, headZ: 0,
                bodyX: 0, bodyY: 0, bodyZ: 0,
                blush: 0, eyeSquint: 0, mouthOpen: 0,
            },
            seconds: 0.25,
        }, performance.now() / 1000, 'drag');
    });

    messageBus.on('pet_vad', function (msg) {
        if (!ensureRuntime()) return;
        runtime.applyVADTarget({
            valence: clamp(Number(msg.valence) || 0, -1, 1),
            arousal: clamp(Number(msg.arousal) || 0, -1, 1),
            dominance: clamp(Number(msg.dominance) || 0, -1, 1),
        }, clamp(Number(msg.amount) || 1, 0, 1));
    });

    // 用户刚发话 → 进入思考；AI 回复到达 → 回到用户
    messageBus.on('pet_thinking', function (msg) {
        if (!hookedModel) return;
        const active = !!(msg && msg.active);
        if (active) {
            const now = performance.now() / 1000;
            thinking.active = true;
            thinking.until = now + 12;
            thinking.side = thinking.side === 1 ? -1 : 1;
            thinking.x = thinking.side * (0.42 + Math.random() * 0.16);
            thinking.y = 0.42 + Math.random() * 0.16;
            // 先轻轻点一下头表示「听到了」，再进入思考的侧上方视线
            setTimeout(function () {
                if (!thinking.active || gestureOverlay) return;
                startIdleGesture('nod', 0.48);
            }, 180);
        } else {
            thinking.active = false;
        }
    });

    messageBus.on('speech_state', function (msg) {
        const speaking = !!msg.speaking;
        console.warn('[Embodiment] 说话口型', speaking ? '开始' : '结束', '启用=', lipSyncEnabled);
        if (speaking) thinking.active = false;
        if (!runtime) return;
        if (speaking) {
            envelopeAnalyzer.active = true;
        } else if (!voicePlayback) {
            returnGazeUntil = performance.now() / 1000 + 1.2;
            envelopeAnalyzer.active = false;
            envelopeAnalyzer.levels = null;
            resetSpeechJaw();
        }
        try {
            runtime.setVoicePlaybackActive(speaking || voicePlayback);
        } catch (e) {
            console.warn('[Embodiment] 切换说话状态失败', e);
        }
    });

    messageBus.on('voice_envelope', function (msg) {
        const levels = Array.isArray(msg.envelope) ? msg.envelope : null;
        if (!levels || levels.length === 0) return;

        voicePlayback = true;
        thinking.active = false;
        envelopeAnalyzer.levels = levels;
        envelopeAnalyzer.windowMs = Number(msg.windowMs) || 60;
        envelopeAnalyzer.startMs = Number(msg.startUnixMs) || Date.now();
        envelopeAnalyzer.active = true;
        envelopeAnalyzer.level = 0;
        if (runtime) runtime.setVoicePlaybackActive(true);
    });

    messageBus.on('voice_stop', function () {
        voicePlayback = false;
        returnGazeUntil = performance.now() / 1000 + 1.2;
        envelopeAnalyzer.active = false;
        envelopeAnalyzer.levels = null;
        envelopeAnalyzer.reset();
        resetSpeechJaw();
        if (runtime) runtime.setVoicePlaybackActive(false);
    });

    messageBus.on('native_expression', function (msg) {
        if (!msg.name) return;
        maybePlayNativeExpression(String(msg.name), null, 1, performance.now() / 1000, true);
    });

    // 「具身表情 / 具身动作」两个独立开关；视线跟随与手动表情/动作不受影响
    messageBus.on('auto_performance', function (msg) {
        const hasExpression = msg && typeof msg.expression === 'boolean';
        const hasMotion = msg && typeof msg.motion === 'boolean';
        const legacy = !(msg && msg.enabled === false);
        const nextExpression = hasExpression ? msg.expression : legacy;
        const nextMotion = hasMotion ? msg.motion : legacy;
        if (nextExpression === autoExpression && nextMotion === autoMotion) return;

        const expressionTurningOff = autoExpression && !nextExpression;
        const motionTurningOff = autoMotion && !nextMotion;
        autoExpression = nextExpression;
        autoMotion = nextMotion;

        if (expressionTurningOff && runtime) {
            // 先给 1 秒把当前情绪淡回中性，再彻底停手；固定表情/动作由各自通道保持
            autoReleaseUntil = performance.now() / 1000 + 1.2;
            try {
                runtime.applyVADTarget({valence: 0, arousal: 0, dominance: 0}, 0.9);
            } catch (e) {
                console.warn('[Embodiment] 停止具身表情失败', e);
            }
            faceOverlays.ai = null;
            featureOverlay = null;
        }
        if (motionTurningOff) {
            gestureOverlay = null;
            clearGestureQueue();
            gestureBusyUntil = 0;
            // 姿态锚点和说话伴随摆动也属于动作层；关掉时归零，重新打开不会带着旧偏移跳一下
            resetPostureLayer();
            stopNativeMotions();
        }
        if (runtime) {
            runtime.setIdleEnabled(autoMotion ? idleEnabled : false);
            if (autoExpression && autoMotion) applySettings();
        }
    });

    // 用户手动固定的表情（星星眼/爱心眼/脸红…）：播放后不自动收回，并长期避让情绪层
    messageBus.on('expression_hold', function (msg) {
        if (!hookedModel || !msg || !msg.id) return;
        const sameExpression = pinnedExpressionName === String(msg.id);
        pinnedExpressionName = String(msg.id);
        bodyExpressionName = null;   // 用户固定表情优先，清掉行内层保持的表情
        // 换表情时先停掉旧的；重复下发同一个固定表情则不要重启，避免每次面板操作都闪一下
        if (sameExpression === false) {
            featureOverlay = null;
            stopNativeExpressions();
        }
        try {
            const result = hookedModel.expression(String(msg.id));
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (e) {
            console.warn('[Embodiment] 固定表情失败', msg.id, e);
        }
        beginExpressionSuppression(String(msg.id), 1e9);
        nativeExpressionUntil = 0;
    });

    // C# 侧决定收回表情（或用户手动重置）时走这里，确保避让窗口一起清掉
    messageBus.on('expression_reset', function () {
        pinnedExpressionName = null;
        nativeExpressionUntil = 0;
        expressionSuppressUntil = 0;
        expressionSuppressParamIds = new Set();
    });

    messageBus.on('native_motion', function (msg) {
        if (!hookedModel || !msg.group) return;
        playMotion(String(msg.group), Number(msg.index) || 0, msg.priority, msg.autoStopSeconds, msg.params);
    });

    // AI 指定的整段手势：挥手 / 点头 / 鞠躬 / 比心 / 举双手 / 耸肩 …
    messageBus.on('pet_gesture', function (msg) {
        if (!ensureRuntime()) return;
        startGesture(msg && msg.name, msg && msg.intensity, msg && msg.seconds, true, !!(msg && msg.queue), false);
    });

    // 新一条回复开始：清掉上一条回复还没演完的排队动作
    messageBus.on('gesture_queue_clear', function () {
        clearGestureQueue();
    });

    // 行内身体记号〔...〕的持续表情/姿势：合并到常驻层，〔恢复〕或超时后清空
    messageBus.on('pet_body_state', function (msg) {
        const op = msg && msg.op;
        if (op === 'reset') {
            bodyStateAUs = {};
        } else if (op === 'clear') {
            for (const key of (msg.keys || [])) delete bodyStateAUs[key];
        } else if (msg && msg.aus) {
            for (const key in msg.aus) {
                const value = Number(msg.aus[key]);
                if (Number.isFinite(value)) bodyStateAUs[key] = value;
            }
        }
        rebuildBodyOverlay();
    });

    // 行内身体记号里的原生表情（黑脸/爱心眼/＞＜…）：长期保持，直到〔-表情〕或〔恢复〕
    messageBus.on('pet_body_expression', function (msg) {
        if (!hookedModel) return;
        if (pinnedExpressionName) { bodyExpressionName = null; return; }   // 用户固定的表情优先
        const name = msg && msg.name ? String(msg.name) : null;
        bodyExpressionName = name;
        if (name) {
            featureOverlay = null;
            stopNativeExpressions();
            beginExpressionSuppression(name, 1e9);
            nativeExpressionUntil = 0;
            try {
                const result = hookedModel.expression(name);
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch (e) {
                console.warn('[Embodiment] 行内表情失败', name, e);
            }
        } else {
            resetNativeExpression();
        }
    });

    // 自由手臂姿势：一组关节语义值（-1~1），缓入 → 保持 → 缓出，到点自动回正
    messageBus.on('pet_pose', function (msg) {
        if (!msg || typeof msg.values !== 'object') return;
        startPose(msg.values, msg.seconds, '自定义手臂姿势', true);
    });

    // 增强版 ExpressionModule 也会直接发 expression / motion：
    // 这两条消息由它自己播放，具身层不重复播放，但必须知道这些参数已被原生动画占用并让路。
    messageBus.on('expression', function (msg) {
        if (!hookedModel || !msg || !msg.id) return;
        // 普通表情保持约 6 秒；hold=true 表示用户要求一直保持，避让窗口直接拉长
        beginExpressionSuppression(String(msg.id), msg.hold ? 1e9 : 6);
    });

    messageBus.on('motion', function (msg) {
        if (!hookedModel || !msg || !msg.group) return;
        beginMotionSuppression(String(msg.group), Number(msg.index) || 0, msg.params);
        // 这条消息由 ExpressionModule 播放：按它请求的保持时长延长避让窗口，
        // 否则「保持 5 秒」的姿势会在动作自身时长结束时被情绪层提前顶掉。
        const hold = Number(msg.resetAfterSeconds) || Number(msg.autoStopSeconds) || 0;
        if (hold > 0) {
            // 以这条动作自己的保持时长为准：动作 1.5 秒就停，不要沿用上一个动作更长的窗口
            motionSuppressUntil = performance.now() / 1000 + clamp(hold, 0.6, 30);
        }
    });

    messageBus.on('pointer', function (msg) {
        const wasInside = pointer.inside;
        const previousX = pointer.x;
        const previousY = pointer.y;
        pointer.x = Number(msg.x) || 0;
        pointer.y = Number(msg.y) || 0;
        pointer.inside = !!msg.inside;
        pointer.width = Number(msg.width) || 0;
        pointer.height = Number(msg.height) || 0;
        if (Math.abs(pointer.x - previousX) > 0.5 || Math.abs(pointer.y - previousY) > 0.5) {
            lastPointerMoveAt = performance.now() / 1000;
        }
        // 鼠标进入角色范围 = 用户要互动了，正在演的待机小动作立刻让位
        if (!wasInside && pointer.inside && gestureOverlay && gestureOverlay.idle) gestureOverlay = null;
    });

    // 拖动窗口的每步位移：身体/头发往反方向甩，形成惯性
    messageBus.on('pet_drag_swing', function (msg) {
        const dx = Number(msg.dx) || 0;
        const dy = Number(msg.dy) || 0;
        dragSwing.x = clamp(-dx / 30, -0.55, 0.55);
        dragSwing.y = clamp(dy / 30, -0.45, 0.45);
        dragSwing.until = performance.now() / 1000 + 0.5;
    });

    // 右键「视线跟随」快捷开关
    messageBus.on('gaze_follow', function (msg) {
        gazeEnabled = !!(msg && msg.enabled);
    });

    /** 停掉所有动作并回默认姿势；动作文件大多声明 Loop=true，不主动停就会一直挂着。 */
    function stopNativeMotions() {
        if (!hookedModel) return;
        const manager = hookedModel.internalModel && hookedModel.internalModel.motionManager;
        if (manager && typeof manager.stopAllMotions === 'function') {
            try { manager.stopAllMotions(); } catch { }
        }
    }

    // 动作参数不会自己回默认：停掉动作后要把它们写回默认值，否则手/道具会停在最后一帧
    let activeMotionParamIds = [];
    function rememberMotionParams(ids) {
        if (!Array.isArray(ids)) return;
        if (!window.__petNativeMotionParams) window.__petNativeMotionParams = [];
        for (const id of ids) {
            if (!id) continue;
            if (activeMotionParamIds.includes(id) === false) activeMotionParamIds.push(id);
            if (window.__petNativeMotionParams.indexOf(id) < 0) window.__petNativeMotionParams.push(id);
        }
    }
    function resetMotionParams() {
        // 两个模块共用同一张参数登记表；让 ExpressionModule 统一释放，避免各清各的
        if (window.__petResetNativeMotionParams) {
            activeMotionParamIds = [];
            window.__petResetNativeMotionParams([]);
            return;
        }
        const ids = activeMotionParamIds;
        activeMotionParamIds = [];
        if (!ids.length || !hookedModel) return;
        const core = hookedModel.internalModel && hookedModel.internalModel.coreModel;
        if (!core) return;
        const now = performance.now() / 1000;
        for (const id of ids) {
            let index = -1;
            try { index = core.getParameterIndex(id); } catch { index = -1; }
            if (!(index >= 0)) continue;
            // 具身动作层还开着：不要硬写默认值跳一下，交给 0.32 秒平滑交接回引擎
            if (runtime && autoMotion) {
                let value = null;
                try { value = Number(core.getParameterValueById(id)); } catch { value = null; }
                if (Number.isFinite(value)) suppressionHandover.set(id, {from: value, at: now});
                continue;
            }
            let def = 0;
            try {
                if (typeof core.getParameterDefaultValue === 'function') {
                    const value = Number(core.getParameterDefaultValue(index));
                    if (Number.isFinite(value)) def = value;
                }
            } catch { }
            try { core.setParameterValueById(id, def); } catch { }
        }
    }
    function stopAndResetMotions() {
        stopNativeMotions();
        resetMotionParams();
    }

    function playMotion(group, index, priority, autoStopSeconds, paramIds) {
        if (!hookedModel) return;
        const entry = (settings && settings.motions || []).find((item) =>
            String(item.group) === String(group) && Number(item.index) === Number(index));
        const newIds = Array.isArray(paramIds) && paramIds.length
            ? paramIds
            : ((entry && entry.params) || []);
        if (priority !== 'idle') {
            // 新动作开始前先停掉旧动作、释放旧参数；新动作要用的参数保留，交给它自己接管
            if (window.__petStopAllNativeMotions) {
                window.__petStopAllNativeMotions(newIds);
            } else {
                stopNativeMotions();
                resetMotionParams();
            }
            activeMotionParamIds = [];
            beginMotionSuppression(group, index, newIds);
        }
        const value = priority === 'force'
            ? MotionPriority.FORCE
            : (priority === 'idle' ? MotionPriority.IDLE : MotionPriority.NORMAL);
        // 用全局序号作废旧动作的自动停止计时，避免把后面新播的动作也停掉
        const seq = window.__petMotionSeq = (window.__petMotionSeq || 0) + 1;
        if (priority !== 'idle') {
            rememberMotionParams(newIds);
        }
        try {
            const result = hookedModel.motion(group, index, value);
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (e) {
            console.warn('[Embodiment] 播放原生动作失败', group, index, e);
        }

        if (priority === 'idle') return;
        let after = Number(autoStopSeconds);
        let resetAfter = after;
        const duration = Number(entry && entry.duration) || 0;
        const loops = !!(entry && entry.loop);
        // 循环动作先播一遍就停住、保持最后一帧，到请求时长再复位；否则会反复「举起→放下」
        if (after > 0 && loops && duration > 0.5 && after > duration) {
            resetAfter = Math.min(after, 30);
            after = Math.max(0.4, duration - 0.1);
        }
        if (!(after > 0) && duration > 0.5) {
            after = Math.min(duration + 0.3, 20);
            resetAfter = after;
        }
        if (!(after > 0)) return;
        resetAfter = resetAfter > 0 ? Math.min(resetAfter, 30) : after;
        // 占用窗口要覆盖「保持姿势到 resetAfter」的整段时间：
        // 否则动作还在保持，情绪层就已经把手臂写回去了（动作被提前顶掉）。
        motionSuppressUntil = performance.now() / 1000 + resetAfter;
        setTimeout(function() {
            if (window.__petMotionSeq !== seq) return;
            stopNativeMotions();
            if (resetAfter <= after) resetMotionParams();
        }, after * 1000);
        if (resetAfter > after) {
            setTimeout(function() {
                if (window.__petMotionSeq !== seq) return;
                resetMotionParams();
            }, resetAfter * 1000);
        }
    }

    function playNamedMotion(name) {
        if (!settings || !Array.isArray(settings.motions)) {
            return playMotion(name, 0, 'force');
        }
        const found = settings.motions.find((item) =>
            String(item.name || '') === name || String(item.group || '') === name);
        if (found) playMotion(String(found.group), Number(found.index) || 0, 'force');
    }

    // ---- 给 ExpressionModule 的注入脚本用：动作停止时不要硬写默认值 ----
    // 具身动作层开着时，参数应从这里平滑交回引擎；只有两个层都关掉才需要硬复位。
    window.__petEmbodimentOwnsMotion = function () {
        return !!(runtime && autoMotion);
    };
    // 给 ExpressionModule 判断某个参数是否由具身层逐帧驱动：能驱动就走 0.32s 交接，驱动不了就写回默认
    window.__petIsParamMapped = function (id) {
        if (!id || !runtime || !runtime.profile || !runtime.profile.parameterMap) return false;
        const map = runtime.profile.parameterMap;
        for (const key in map) {
            const targets = ruleTargets(map[key]);
            for (const target of targets) {
                if (target === id) return true;
            }
        }
        return false;
    };
    window.__petBeginParamHandover = function (ids) {
        if (!hookedModel || !Array.isArray(ids)) return;
        const core = hookedModel.internalModel && hookedModel.internalModel.coreModel;
        if (!core) return;
        const now = performance.now() / 1000;
        for (const id of ids) {
            let value = null;
            try { value = Number(core.getParameterValueById(id)); } catch { value = null; }
            if (Number.isFinite(value)) suppressionHandover.set(id, {from: value, at: now});
        }
    };

    // ---- 兜底：pet.js 的 model 变量在极早期可能尚未就绪 ----
    // 【性能修复】常驻 RAF（60/120Hz）即使 hook 成功后仍每帧空转，打穿 30 FPS 限制，
    // 纯挂机也持续分配 → 移动端 Mono GC 卡死 + ANR。改成低频重试，hook 成功即停。
    let watchTimer = null;
    function watchModel() {
        if (hookedModel) { if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; } return; }
        if (typeof model !== 'undefined' && model) {
            hookModel(model);
            if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
            return;
        }
        watchTimer = setTimeout(watchModel, 200);
    }
    watchModel();

    console.log('[Embodiment] 具身表演层已加载');
})();
