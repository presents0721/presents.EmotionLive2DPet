using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

namespace presents.EmotionLive2DPet;

/// <summary>
/// 模型无关的鼠标分区互动：
/// 额头三态（正常/爱心眼/眼镜）、摸脸捏脸、摸腰/脚痒、摸胸/胯护住、点手竖指、摸头。
/// 前端按模型包围盒把身体分成额头/脸/胸/腰/胯/腿/脚，不依赖模型有没有 HitAreas；
/// 所有反应都可以在「设置 → 鼠标互动」里单独关掉。
/// </summary>
public class MouseInteractionModule : IPetModule, IDisposable
{
    readonly PetBridge bridge;
    readonly PetInteractionHub hub;
    readonly PetModelMetadata metadata;
    readonly ExpressionModule expression;
    readonly EmbodimentModule embodiment;
    readonly SubtitleModule subtitle;
    readonly InteractedEventCallback onInteracted;

    bool handUp;
    int foreheadState;
    bool greeted;
    // 拖动时临时播的圈圈眼：松手只收回它，不动用户固定的换装/表情
    string? dizzyFaceName;
    string lastReportZone = "";
    long lastReportAt;

    public MouseInteractionModule(
        PetBridge bridge,
        PetInteractionHub hub,
        PetModelMetadata metadata,
        ExpressionModule expression,
        EmbodimentModule embodiment,
        SubtitleModule subtitle,
        InteractedEventCallback onInteracted)
    {
        this.bridge = bridge;
        this.hub = hub;
        this.metadata = metadata;
        this.expression = expression;
        this.embodiment = embodiment;
        this.subtitle = subtitle;
        this.onInteracted = onInteracted;

        Register("mouse_zones", "全身鼠标互动", true);
        Register("mouse_head", "摸头反应", true);
        Register("mouse_forehead", "额头三态", true);
        Register("mouse_face_drag", "摸脸/捏脸反应", true);
        Register("mouse_tickle", "摸腰/脚痒", true);
        Register("mouse_guard", "摸胸/胯护住", true);
        Register("mouse_hand", "点手竖指", true);
        Register("mouse_drag", "拖起来晕乎乎", true);
        Register("greet_on_start", "出场打招呼", true);
        Register("touch_report_ai", "触摸上报 AI", true);
        Register("gaze_follow", "鼠标追踪", true);
        bridge.OnMessage += OnMessage;
    }

    public void Dispose() => bridge.OnMessage -= OnMessage;

    void Register(string key, string label, bool defaultValue)
    {
        hub.Register(new PetSetting
        {
            Key = key,
            Label = label,
            Group = "鼠标互动",
            Type = PetSettingType.Bool,
            Default = defaultValue ? "1" : "0",
        });
    }

    void OnMessage(string type, JsonElement data)
    {
        if (type == "model_info")
        {
            handUp = false;
            foreheadState = 0;
            // 模型加载完打个招呼：挥手 + 一句气泡，只在本进程第一次出场时做
            if (greeted == false && hub.IsOn("greet_on_start"))
            {
                greeted = true;
                _ = GreetAsync();
            }
            return;
        }
        // 拖起整个桌宠：晕乎乎 + 圈圈眼，松手落地晃一下脑袋。
        // 它有自己的开关，不跟「全身鼠标互动」一起被关掉。
        if (type == "drag_start")
        {
            if (hub.IsOn("mouse_drag") == false) return;
            embodiment.PlayGesture("dizzy", 0.9, 0);
            if (expression.IsExpressionHeld == false)
            {
                dizzyFaceName = FindExpression("圈圈眼", "蚊香", "晕", "dizzy");
                if (dizzyFaceName != null) expression.PlayExpression(dizzyFaceName, 0);
            }
            hub.HoldLocalReaction(2.4);
            return;
        }
        if (type == "drag_end")
        {
            if (hub.IsOn("mouse_drag") == false) return;
            embodiment.PlayGesture("landing", 1.0, 0);
            // 只收回拖动时自己播的圈圈眼，不碰用户固定的换装表情
            if (dizzyFaceName != null)
            {
                expression.PlayExpression(dizzyFaceName, 0.4);
                dizzyFaceName = null;
            }
            Report("drag", "我刚刚被拎起来晃了晃，又被放回桌面");
            return;
        }
        if (hub.IsOn("mouse_zones") == false) return;

        if (type == "mouse_zone")
        {
            string zone = data.TryGetProperty("zone", out JsonElement z) ? (z.GetString() ?? "") : "";
            string native = data.TryGetProperty("native", out JsonElement n) ? (n.GetString() ?? "") : "";
            int taps = data.TryGetProperty("taps", out JsonElement t) ? t.GetInt32() : 1;
            int side = data.TryGetProperty("side", out JsonElement s) ? s.GetInt32() : 1;
            HandleZone(zone, native == "head", taps, side);
            return;
        }
        if (type == "mouse_face_drag_end")
        {
            ClearFaceReaction();
        }
    }

    void HandleZone(string zone, bool nativeHead, int taps, int side)
    {
        // 同一处快速连点：第五下换成「挨打」反应，比普通反应更夸张
        if (taps >= 5)
        {
            Basin(zone);
            return;
        }
        switch (zone)
        {
            case "forehead":
                if (hub.IsOn("mouse_forehead")) CycleForehead();
                // 头顶正中间也是人最常摸的地方：三态照切，摸头反应也照给
                if (hub.IsOn("mouse_head") && ShouldHandleHeadLocally(nativeHead)) HeadPat();
                break;
            // 头顶/两侧头发算 head：单击摸头；中间脸颊留给捏脸拖动
            case "head":
                if (hub.IsOn("mouse_head") && ShouldHandleHeadLocally(nativeHead)) HeadPat();
                break;
            case "face":
                // 单击脸颊只做一下轻戳，按住拖动才是捏脸
                if (hub.IsOn("mouse_face_drag")) PokeFace(side);
                break;
            case "hand":
                if (hub.IsOn("mouse_hand")) ToggleHand();
                break;
            case "chest":
            case "hip":
                if (hub.IsOn("mouse_guard")) Guard(zone, side);
                break;
            case "waist":
            case "legs":
            case "feet":
                if (hub.IsOn("mouse_tickle")) Tickle(zone);
                break;
        }
    }

    /// <summary>出场问候：等模型和表演层就绪后挥手。</summary>
    async Task GreetAsync()
    {
        try
        {
            await Task.Delay(2200);
            embodiment.PlayGesture("wave", 0.85, 0);
            subtitle.Show("我回来啦。");
        }
        catch { }
    }

    /// <summary>同一处连点第五下：钢盆伺候，配一圈晕眩和眼泪，比普通反应夸张得多。</summary>
    void Basin(string zone)
    {
        embodiment.PlayGesture("dizzy", 1.0, 0);
        TryPlayFace(new[] { "钢盆", "＞＜", "圈圈眼", "流泪" }, 2.2);
        subtitle.Show("别戳了别戳了——");
        hub.HoldLocalReaction(2.4);
        Report(zone, "我被连着戳了好几下，晕乎乎的");
    }

    bool ShouldHandleHeadLocally(bool nativeHead)
    {
        // 只有「这次点击确实命中 Head 热区 + ix_head 开着 + 池里有实际内容」时才交给原生交互；
        // 其余情况（没有 Head 热区、池是空的、开关关着）都走本地摸头，保证点了头一定有反应。
        bool poolExists = metadata.Interactions.TryGetValue("head", out List<InteractionItem>? pool) && pool.Count > 0;
        bool hasContent = poolExists && pool!.Any(item =>
            string.IsNullOrEmpty(item.Text) == false ||
            string.IsNullOrEmpty(item.Exp) == false ||
            item.Mtn != null);
        bool nativeWillPlay = nativeHead && hasContent && hub.IsInteractionOn("head");
        return nativeWillPlay == false;
    }

    void HeadPat()
    {
        embodiment.PlayGesture("nod", 0.9, 1.4);
        // 摸头配一张一眼能看出来的脸：＞＜ 眯眼优先，其次脸红/害羞
        TryPlayFace(new[] { "＞＜", "脸红", "害羞", "shy" }, 1.6);
        subtitle.Show("唔……头发要被摸乱了。");
        hub.HoldLocalReaction(1.4);
        Report("head", "我的头被摸了摸");
    }

    /// <summary>单击脸颊：轻微脸红并往被戳的反方向歪一下，不抢额头/面板固定表情。</summary>
    void PokeFace(int side)
    {
        Dictionary<string, double> aus = new()
        {
            ["blush"] = 0.32,
            ["eyeSquint"] = 0.12,
            ["mouthOpen"] = 0.04,
            // 从左边戳就往右躲，右边戳就往左躲，反应有方向感
            ["headZ"] = -0.07 * side,
            ["headX"] = -0.05 * side,
        };
        embodiment.SetDragFace(aus, 1.2);
        hub.HoldLocalReaction(1.2);
        Report("face", "我的脸被戳了一下");
    }

    void CycleForehead()
    {
        string? love = FindExpression("爱心眼", "心心眼", "heart", "love");
        string? glasses = FindExpression("黑框眼镜", "单片眼镜", "眼镜", "glasses", "megane");
        List<string?> states = new() { null };
        if (love != null) states.Add(love);
        if (glasses != null) states.Add(glasses);

        if (states.Count == 1)
        {
            // 模型没有爱心眼/眼镜时，额头只做一个轻微点头，不强行播不存在的表情
            embodiment.PlayGesture("nod", 0.45, 0.9);
            return;
        }

        foreheadState = (foreheadState + 1) % states.Count;
        string? picked = states[foreheadState];
        if (picked == null)
        {
            expression.ClearExpression();
            subtitle.Show("正常表情");
        }
        else
        {
            expression.PlayExpression(picked, 0);
            subtitle.Show(picked);
        }
    }

    void Tickle(string zone)
    {
        embodiment.PlayGesture("tickle", 0.85, 1.4);
        TryPlayFace(new[] { "脸红", "害羞", "shy" }, 1.4);
        hub.HoldLocalReaction(1.7);
        string part = zone switch
        {
            "waist" => "腰",
            "legs" => "腿",
            "feet" => "脚",
            _ => "身体",
        };
        Report(zone, $"我的{part}被摸了，痒得乱晃");
    }

    void Guard(string zone, int side)
    {
        embodiment.PlayGesture("guard", 0.9, 1.6);
        TryPlayFace(new[] { "黑脸", "生气", "angry", "脸红", "害羞", "shy" }, 1.6);
        // 往被碰的反方向侧身，像真的在躲
        embodiment.SetDragFace(new Dictionary<string, double>
        {
            ["headZ"] = -0.08 * side,
            ["bodyZ"] = -0.05 * side,
        }, 1.6);
        hub.HoldLocalReaction(1.9);
        string part = zone == "hip" ? "胯" : "胸口";
        Report(zone, $"我的{part}被碰了，我害羞地护住自己");
    }

    void ToggleHand()
    {
        (string Group, int Index)? open = FindMotion(
            new[] { "竖指", "手指", "食指" },
            new[] { "切回", "默认", "关", "放下" });
        (string Group, int Index)? close = FindMotion(
            new[] { "竖指", "手指", "食指" },
            new[] { "切回", "默认", "关", "放下" }, requireExclude: true);

        if (handUp == false)
        {
            if (open != null)
            {
                // 循环过渡动作：播一遍后停在竖起的一帧，保持 60 秒；再点手会用关闭动作收回
                expression.PlayMotion(open.Value.Group, open.Value.Index, 60);
                handUp = true;
                // 刚竖起时给 AI 动作一个短锁，避免回应动作立刻把竖指顶掉
                hub.HoldLocalReaction(3.5);
            }
            else
            {
                embodiment.PlayGesture("point", 0.9, 1.3);
                hub.HoldLocalReaction(1.6);
                handUp = false;
            }
        }
        else
        {
            if (close != null)
                expression.PlayMotion(close.Value.Group, close.Value.Index);
            else
                bridge.SendMessage("motion_reset");
            hub.HoldLocalReaction(1.2);
            handUp = false;
        }
        Report("hand", "我的手被点了");
    }

    void ClearFaceReaction()
    {
        Dictionary<string, double> zero = new()
        {
            ["headX"] = 0,
            ["headY"] = 0,
            ["headZ"] = 0,
            ["bodyX"] = 0,
            ["bodyY"] = 0,
            ["bodyZ"] = 0,
            ["blush"] = 0,
            ["eyeSquint"] = 0,
            ["mouthOpen"] = 0,
        };
        embodiment.SetDragFace(zero, 0.25);
        Report("face", "我的脸被捏了");
    }

    void TryPlayFace(string[] needles, double seconds)
    {
        // 额头三态/面板固定了表情时，不再用新的原生表情把它顶掉；
        // 手势关键帧里的 blush / eyeSmile 仍会叠加，所以触摸照样有脸红和眼神反应
        if (expression.IsExpressionHeld) return;
        string? name = FindExpression(needles);
        if (name != null) expression.PlayExpression(name, seconds);
    }

    string? FindExpression(params string[] needles)
    {
        // 按调用方给的优先级找：前一个关键词没有匹配再退到下一个，避免被表情列表顺序抢先
        foreach (string needle in needles)
            foreach (string name in metadata.Expressions)
                if (name.Contains(needle, StringComparison.OrdinalIgnoreCase)) return name;
        return null;
    }

    (string Group, int Index)? FindMotion(string[] include, string[] exclude, bool requireExclude = false)
    {
        foreach (KeyValuePair<string, (string Group, int Index)> kv in metadata.Motions)
        {
            string name = kv.Key;
            if (include.Any(part => name.Contains(part, StringComparison.OrdinalIgnoreCase)) == false) continue;
            bool hasExclude = exclude.Any(part => name.Contains(part, StringComparison.OrdinalIgnoreCase));
            if (requireExclude && hasExclude == false) continue;
            if (requireExclude == false && hasExclude) continue;
            return (kv.Value.Group, kv.Value.Index);
        }
        return null;
    }

    void Report(string zone, string text)
    {
        if (hub.IsOn("touch_report_ai") == false) return;
        long now = Environment.TickCount64;
        if (zone == lastReportZone && now - lastReportAt < 5000) return;
        lastReportZone = zone;
        lastReportAt = now;
        onInteracted.Invoke(text);
    }
}
