using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace presents.EmotionLive2DPet;

/// <summary>
/// 行内身体记号：把 AI 回复里的〔歪头:右 眯眼笑〕拆成持续的表情/姿势，并按出现顺序演出。
/// 借鉴 WHALEL2D 的「身体说明」做法：同一个部位的新动作替换旧动作，状态会保持，
/// 整句说完一段时间后自动放松回平常；〔恢复〕立即回正。
/// </summary>
public class BodyNotationModule : IPetModule, IDisposable
{
    public static readonly Regex MarkerRegex = new(@"〔([^〕]*)〕", RegexOptions.Compiled);
    static readonly Regex RepeatRegex = new(@"[×xX]\s*(\d+)", RegexOptions.Compiled);
    static readonly Regex TokenSplitter = new(@"[\s，,、]+", RegexOptions.Compiled);
    // 台词外层的 <Speak> 等标签不占朗读时间，估算语速时要先扣掉
    static readonly Regex InlineTagRegex = new("<[^>]+>", RegexOptions.Compiled);

    readonly PetBridge bridge;
    readonly ExpressionModule expression;
    readonly EmbodimentModule embodiment;
    readonly PetModelMetadata metadata;

    int generation;
    bool hasHeldState;
    CancellationTokenSource? pending;

    public BodyNotationModule(PetBridge bridge, ExpressionModule expression,
        EmbodimentModule embodiment, PetModelMetadata metadata)
    {
        this.bridge = bridge;
        this.expression = expression;
        this.embodiment = embodiment;
        this.metadata = metadata;
    }

    public void Dispose()
    {
        pending?.Cancel();
        pending?.Dispose();
        pending = null;
    }

    /// <summary>去掉行内记号并返回干净文本；记号里的动作会按顺序异步演出。</summary>
    public string StripAndPerform(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return raw ?? "";
        MatchCollection matches = MarkerRegex.Matches(raw);
        if (matches.Count == 0)
        {
            // 新一条消息没有任何记号：保留上一段的状态一小会儿，然后自动放松
            if (hasHeldState) ScheduleRelax();
            return raw;
        }

        string clean = MarkerRegex.Replace(raw, "");
        // 记录每个记号在「干净台词」里的字符位置：后面的记号等到她念到那个位置再演，
        // 而不是不管台词长短统统每 650ms 一个（借鉴 DeepSidekick 的 offset 做法）。
        List<(int Offset, string[] Tokens)> markers = new();
        int removed = 0;
        foreach (Match match in matches)
        {
            int offset = Math.Max(0, match.Index - removed);
            removed += match.Length;
            string[] tokens = SplitTokens(match.Groups[1].Value);
            if (tokens.Length > 0) markers.Add((offset, tokens));
        }
        if (markers.Count == 0) return clean;
        // 一条回复里几十个记号既不自然也会互相盖掉；只演前 8 个
        if (markers.Count > 8) markers = markers.Take(8).ToList();
        // 把位置换算到「真正会念出来的文本」上，避免 <Speak> 标签把时间轴拉长
        for (int i = 0; i < markers.Count; i++)
            markers[i] = (SpokenOffset(clean, markers[i].Offset), markers[i].Tokens);
        int spokenLength = Math.Max(1, SpokenLength(clean));

        // 新一条回复的记号：先清掉上一条还没演完的排队动作
        bridge.SendMessage("gesture_queue_clear", new { });
        pending?.Cancel();
        pending?.Dispose();
        CancellationTokenSource cts = new();
        pending = cts;
        int myGeneration = ++generation;
        _ = RunAsync(markers, spokenLength, myGeneration, cts.Token);
        return clean;
    }

    static int SpokenLength(string text) => InlineTagRegex.Replace(text, "").Length;

    static int SpokenOffset(string text, int offset)
    {
        if (offset <= 0) return 0;
        int removed = 0;
        foreach (Match tag in InlineTagRegex.Matches(text))
        {
            if (tag.Index >= offset) break;
            removed += Math.Min(tag.Length, offset - tag.Index);
        }
        return Math.Max(0, offset - removed);
    }

    /// <summary>新模型/重置时清掉行内层留下的状态。</summary>
    public void ResetAll()
    {
        pending?.Cancel();
        ResetHeld();
    }

    void ResetHeld()
    {
        hasHeldState = false;
        bridge.SendMessage("pet_body_state", new { op = "reset" });
        bridge.SendMessage("pet_body_expression", new { name = (string?)null });
        bridge.SendMessage("motion_reset");
    }

    void ScheduleRelax()
    {
        pending?.Cancel();
        pending?.Dispose();
        CancellationTokenSource cts = new();
        pending = cts;
        int myGeneration = ++generation;
        _ = RelaxAsync(myGeneration, cts.Token);
    }

    async Task RelaxAsync(int myGeneration, CancellationToken token)
    {
        try
        {
            await Task.Delay(7500, token);
            if (token.IsCancellationRequested || myGeneration != generation || hasHeldState == false) return;
            ResetHeld();
        }
        catch (OperationCanceledException) { }
    }

    async Task RunAsync(List<(int Offset, string[] Tokens)> markers, int textLength,
        int myGeneration, CancellationToken token)
    {
        try
        {
            // 按中文 TTS 的常见语速估算整段时长（约 0.17 秒/字），再把记号的字符位置
            // 映射到时间轴；这样「说到哪演到哪」，而不是固定节拍连发。
            double totalSeconds = Math.Clamp(textLength * 0.17, 1.2, 40.0);
            double scheduled = 0;
            for (int i = 0; i < markers.Count; i++)
            {
                double target = totalSeconds * markers[i].Offset / Math.Max(1, textLength);
                // 记号之间至少留 0.4 秒，否则同一句里的连续记号会挤在一起
                if (i > 0) target = Math.Max(target, scheduled + 0.4);
                double wait = target - scheduled;
                if (wait > 0.01) await Task.Delay(TimeSpan.FromSeconds(wait), token);
                if (token.IsCancellationRequested || myGeneration != generation) return;
                scheduled = target;
                foreach (string tokenText in markers[i].Tokens)
                    ApplyToken(tokenText);
            }

            // 台词还没念完的部分也要等完，再从说完起保持 7.5 秒后放松
            double tail = totalSeconds - scheduled;
            if (tail > 0.01) await Task.Delay(TimeSpan.FromSeconds(tail), token);
            await Task.Delay(7500, token);
            if (token.IsCancellationRequested || myGeneration != generation) return;
            if (hasHeldState) ResetHeld();
        }
        catch (OperationCanceledException) { }
    }

    static string[] SplitTokens(string body) =>
        TokenSplitter.Split(body).Where(part => part.Trim().Length > 0).ToArray();

    void ApplyToken(string raw)
    {
        string text = raw.Trim();
        if (text.Length == 0) return;

        bool light = false, heavy = false, fast = false, slow = false, remove = false;
        while (text.Length > 0)
        {
            if (text.StartsWith("微")) { light = true; text = text[1..]; }
            else if (text.StartsWith("大")) { heavy = true; text = text[1..]; }
            else if (text.StartsWith("快")) { fast = true; text = text[1..]; }
            else if (text.StartsWith("慢")) { slow = true; text = text[1..]; }
            else if (text.StartsWith("-") || text.StartsWith("−")) { remove = true; text = text[1..]; }
            else break;
        }

        int repeat = 1;
        Match repeatMatch = RepeatRegex.Match(text);
        if (repeatMatch.Success)
        {
            repeat = Math.Clamp(int.Parse(repeatMatch.Groups[1].Value), 1, 5);
            text = text[..repeatMatch.Index] + text[(repeatMatch.Index + repeatMatch.Length)..];
        }

        string direction = "";
        int separator = text.IndexOfAny(new[] { ':', '：' });
        if (separator > 0)
        {
            direction = text[(separator + 1)..].Trim();
            text = text[..separator].Trim();
        }

        string name = text.Trim();
        double scale = heavy ? 1.15 : light ? 0.6 : 1.0;
        double speed = fast ? 0.65 : slow ? 1.5 : 1.0;
        double strength = Math.Clamp((heavy ? 1.0 : light ? 0.45 : 0.75), 0.2, 1.0);

        if (remove)
        {
            ClearNamed(name);
            return;
        }
        if (name is "恢复" or "复位")
        {
            ResetAll();
            return;
        }

        int side = direction.Contains('左') ? -1 : direction.Contains('右') ? 1 : 1;
        if (direction.Contains('上')) side = -1;
        else if (direction.Contains('下')) side = 1;

        switch (name)
        {
            // ---- 头 / 身：保持 ----
            case "歪头":
                Hold("headZ", side * 0.35 * scale);
                break;
            case "转头":
                Hold("headX", side * 0.4 * scale);
                break;
            case "低头":
                Hold("headY", 0.35 * scale);
                break;
            case "抬头":
                Hold("headY", -0.35 * scale);
                break;
            case "正视":
                Hold("headX", 0); Hold("headY", 0); Hold("headZ", 0);
                break;
            case "前倾":
                Hold("bodyY", 0.3 * scale);
                break;
            case "后仰":
                Hold("bodyY", -0.3 * scale);
                break;
            case "站直":
                Hold("bodyX", 0); Hold("bodyY", 0); Hold("bodyZ", 0);
                break;

            // ---- 视线 ----
            case "看过来":
                Hold("gazeX", 0); Hold("gazeY", 0);
                break;
            case "看左边":
                Hold("gazeX", -0.7 * scale);
                break;
            case "看右边":
                Hold("gazeX", 0.7 * scale);
                break;
            case "看上面":
                Hold("gazeY", -0.55 * scale);
                break;
            case "看下面":
                Hold("gazeY", 0.55 * scale);
                break;

            // ---- 眼睛 / 眉毛 ----
            case "睁大":
                Hold("eyeOpen", 1.0);
                break;
            case "半睁":
                Hold("eyeOpen", 0.55);
                break;
            case "闭眼":
                Hold("eyeOpen", 0.0);
                break;
            case "眯眼":
                Hold("eyeSquint", 0.6 * scale);
                break;
            case "眯眼笑":
                Hold("eyeSquint", 0.65 * scale); Hold("eyeSmile", 0.85); Hold("mouthSmile", 0.5);
                break;
            case "笑眼":
                Hold("eyeSmile", 0.85); Hold("eyeOpen", 0.85); Hold("mouthSmile", 0.35);
                break;
            case "斜眼":
                Hold("gazeX", side * 0.75 * scale); Hold("eyeSquint", 0.2);
                break;
            case "挑眉":
                Hold("browOuterUp", 0.7 * scale);
                break;
            case "皱眉":
                Hold("browDown", 0.65 * scale);
                break;
            case "八字眉":
                Hold("browInnerUp", 0.7 * scale); Hold("browDown", 0.2);
                break;

            // ---- 嘴 ----
            case "微笑":
                Hold("mouthSmile", 0.6 * scale);
                break;
            case "大笑":
                Hold("mouthSmile", 0.9); Hold("mouthOpen", 0.7 * scale);
                break;
            case "坏笑":
                Hold("mouthSmile", 0.5); Hold("eyeSquint", 0.3); Hold("gazeX", 0.15);
                break;
            case "瘪嘴":
                Hold("mouthFrown", 0.65 * scale); Hold("mouthSmile", 0);
                break;
            case "张嘴":
                Hold("mouthOpen", 0.6 * scale);
                break;
            case "嘟嘴":
                Hold("mouthPucker", 0.6 * scale);
                break;
            case "鼓腮":
            case "鼓脸":
                Hold("cheekPuff", 0.85 * scale);
                break;
            case "抿嘴":
                Hold("mouthPucker", 0.2); Hold("mouthOpen", 0);
                break;
            case "吐舌":
                PlayExpression(new[] { "兔牙", "吐舌", "tongue" });
                hasHeldState = true;
                break;

            // ---- 脸上（优先用模型原生表情） ----
            case "脸红":
                Hold("blush", 0.8 * scale);
                break;
            case "冷汗":
                Hold("sweat", 0.75 * scale);
                PlayExpression(new[] { "流冷汗", "冷汗", "sweat" });
                hasHeldState = true;
                break;
            case "眼泪":
                Hold("tear", 0.6 * scale);
                PlayExpression(new[] { "流泪", "落泪", "哭", "tear", "cry" });
                hasHeldState = true;
                break;
            case "黑脸":
            case "爱心眼":
            case "圈圈眼":
            case "＞＜":
            case "屑屑眼":
                if (PlayExpression(ExpressionNeedles(name)) == false) Hold("eyeSquint", 0.6);
                hasHeldState = true;
                break;

            // ---- 手：保持，〔放下手〕收回 ----
            case "抚胸":
                HoldPose(0.1);
                Hold("armRUpper", 0.55); Hold("armRForearm", 0.8); Hold("armRWrist", 0.2);
                break;
            case "竖手指":
            case "竖指":
                if (PlayHandMotion(new[] { "竖指", "食指", "手指" }, new[] { "切回", "默认", "放下", "关" }) == false)
                {
                    Hold("armRUpper", 0.55); Hold("armRForearm", 0.6); Hold("armRWrist", 0.2); Hold("armRHand", 0.5);
                }
                break;
            case "狗尾草":
                if (PlayHandMotion(new[] { "狗尾草" }, new[] { "切回", "默认", "放下", "关" }) == false)
                {
                    Hold("armRUpper", 0.5); Hold("armRForearm", 0.65); Hold("armRWrist", 0.2);
                }
                break;
            case "放下手":
                ReleaseHands();
                break;

            // ---- 一下就过去 ----
            case "点头":
                PlayGesture("nod", strength, repeat);
                break;
            case "摇头":
                PlayGesture("shakeHead", strength, repeat);
                break;
            case "眨眼":
                PlayGesture(repeat > 1 ? "doubleBlink" : "blink", 1.0, 1);
                break;
            case "瞟一眼":
                Pulse(new Dictionary<string, double> {
                    ["gazeX"] = side * 0.7 * scale,
                    ["headX"] = side * 0.12,
                }, 0.45 * speed);
                break;
            case "挑一下眉":
                Pulse(new Dictionary<string, double> { ["browOuterUp"] = 0.8 * scale }, 0.4 * speed);
                break;
            case "歪一下头":
                Pulse(new Dictionary<string, double> { ["headZ"] = side * 0.3 * scale }, 0.55 * speed);
                break;
            case "晃头":
                PlayGesture("shakeHead", 0.6, repeat);
                break;
            case "缩一下":
                PlayGesture("guard", 0.6, 1);
                break;
            case "叹气":
                Pulse(new Dictionary<string, double> {
                    ["mouthOpen"] = 0.25,
                    ["headY"] = 0.2,
                    ["browInnerUp"] = 0.3,
                }, 1.0 * speed);
                break;
            case "吓一跳":
                PlayGesture("leanBack", 0.9, 1);
                Pulse(new Dictionary<string, double> {
                    ["shockEye"] = 0.9,
                    ["eyeOpen"] = 1.0,
                    ["mouthOpen"] = 0.7,
                }, 0.9);
                break;
        }
    }

    static string[] ExpressionNeedles(string name) => name switch
    {
        "黑脸" => new[] { "黑脸", "脸黑", "shadow" },
        "爱心眼" => new[] { "爱心眼", "心心眼", "heart" },
        "圈圈眼" => new[] { "圈圈眼", "蚊香", "晕", "dizzy" },
        "＞＜" => new[] { "＞＜", "><" },
        "屑屑眼" => new[] { "屑屑眼" },
        _ => new[] { name },
    };

    void Hold(string key, double value)
    {
        hasHeldState = true;
        bridge.SendMessage("pet_body_state", new
        {
            op = "set",
            aus = new Dictionary<string, double> { [key] = value },
        });
    }

    void HoldPose(double headTilt)
    {
        Hold("headZ", headTilt);
        Hold("mouthSmile", 0.35);
    }

    void Pulse(IReadOnlyDictionary<string, double> aus, double seconds)
    {
        embodiment.SetFace(aus, null, 1.0, seconds, null);
    }

    void ClearNamed(string name)
    {
        Dictionary<string, string[]> keys = new()
        {
            ["脸红"] = new[] { "blush" },
            ["冷汗"] = new[] { "sweat" },
            ["眼泪"] = new[] { "tear" },
            ["歪头"] = new[] { "headZ" },
            ["转头"] = new[] { "headX" },
            ["低头"] = new[] { "headY" },
            ["抬头"] = new[] { "headY" },
            ["前倾"] = new[] { "bodyY" },
            ["后仰"] = new[] { "bodyY" },
            ["眯眼"] = new[] { "eyeSquint" },
            ["眯眼笑"] = new[] { "eyeSquint", "eyeSmile", "mouthSmile" },
            ["笑眼"] = new[] { "eyeSmile", "eyeOpen", "mouthSmile" },
            ["挑眉"] = new[] { "browOuterUp" },
            ["皱眉"] = new[] { "browDown" },
            ["八字眉"] = new[] { "browInnerUp", "browDown" },
            ["微笑"] = new[] { "mouthSmile" },
            ["大笑"] = new[] { "mouthSmile", "mouthOpen" },
            ["坏笑"] = new[] { "mouthSmile", "eyeSquint", "gazeX" },
            ["瘪嘴"] = new[] { "mouthFrown" },
            ["张嘴"] = new[] { "mouthOpen" },
            ["嘟嘴"] = new[] { "mouthPucker" },
            ["鼓腮"] = new[] { "cheekPuff" },
            ["鼓脸"] = new[] { "cheekPuff" },
            ["抿嘴"] = new[] { "mouthPucker", "mouthOpen" },
            ["睁大"] = new[] { "eyeOpen" },
            ["半睁"] = new[] { "eyeOpen" },
            ["闭眼"] = new[] { "eyeOpen" },
            ["斜眼"] = new[] { "gazeX", "eyeSquint" },
            ["看左边"] = new[] { "gazeX" },
            ["看右边"] = new[] { "gazeX" },
            ["看上面"] = new[] { "gazeY" },
            ["看下面"] = new[] { "gazeY" },
        };
        if (keys.TryGetValue(name, out string[]? list))
            bridge.SendMessage("pet_body_state", new { op = "clear", keys = list });
        else if (name is "黑脸" or "爱心眼" or "圈圈眼" or "＞＜" or "屑屑眼" or "冷汗" or "眼泪" or "吐舌")
            bridge.SendMessage("pet_body_expression", new { name = (string?)null });
    }

    bool PlayExpression(IEnumerable<string> needles)
    {
        string? found = FindExpression(needles);
        if (found == null) return false;
        bridge.SendMessage("pet_body_expression", new { name = found });
        hasHeldState = true;
        return true;
    }

    string? FindExpression(IEnumerable<string> needles)
    {
        foreach (string needle in needles)
            foreach (string name in metadata.Expressions)
                if (name.Contains(needle, StringComparison.OrdinalIgnoreCase)) return name;
        return null;
    }

    bool PlayHandMotion(string[] include, string[] exclude)
    {
        foreach (KeyValuePair<string, (string Group, int Index)> kv in metadata.Motions)
        {
            string name = kv.Key;
            if (include.Any(part => name.Contains(part, StringComparison.OrdinalIgnoreCase)) == false) continue;
            if (exclude.Any(part => name.Contains(part, StringComparison.OrdinalIgnoreCase))) continue;
            expression.PlayMotion(kv.Value.Group, kv.Value.Index, 0);   // 0 = 保持到〔放下手〕
            hasHeldState = true;
            return true;
        }
        return false;
    }

    void PlayGesture(string name, double intensity, int repeat)
    {
        if (repeat <= 1)
        {
            embodiment.PlayGesture(name, intensity, 0, queue: true);
            return;
        }
        _ = RepeatGestureAsync(name, intensity, repeat);
    }

    async Task RepeatGestureAsync(string name, double intensity, int repeat)
    {
        for (int i = 0; i < repeat; i++)
        {
            embodiment.PlayGesture(name, intensity, 0, queue: true);
            if (i < repeat - 1) await Task.Delay(1300);
        }
    }

    void ReleaseHands()
    {
        bridge.SendMessage("pet_body_state", new
        {
            op = "clear",
            keys = new[] { "armLUpper", "armLForearm", "armLWrist", "armLHand",
                           "armRUpper", "armRForearm", "armRWrist", "armRHand" },
        });
        bridge.SendMessage("motion_reset");
    }
}
