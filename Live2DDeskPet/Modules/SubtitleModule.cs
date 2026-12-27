using System;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Alife.Foundation;

namespace presents.EmotionLive2DPet;

public class SubtitleModule : IPetModule, IDisposable
{
    //字幕贴在窗口底部（参考 3D 桌宠的做法）：顶部气泡会盖住角色的头和脸，底部字幕条不会。
    public string CssCode => @"
#bubble-container {
    position:fixed; left:50%; bottom:10px;
    transform:translateX(-50%) scale(var(--ui-scale,1));
    transform-origin:bottom center;
    width:max-content; max-width:88vw;
    pointer-events:none; z-index:1000;
    opacity:0; transition:opacity 0.18s ease;
}
#bubble-container.show { opacity:1; }
#bubble {
    background:linear-gradient(180deg, rgba(24,26,34,0.74), rgba(16,18,24,0.80));
    border:1px solid rgba(255,255,255,0.16);
    box-shadow:0 8px 22px rgba(0,0,0,0.35);
    backdrop-filter:blur(10px); -webkit-backdrop-filter:blur(10px);
    border-radius:12px;
    padding:8px 14px;
    font-family:'Microsoft YaHei',system-ui,sans-serif;
    font-size:13px; line-height:1.5; color:#f3f5fa;
    text-align:center;
    white-space:pre-wrap; word-break:break-word;
    /* 不滚动：长回复由 C# 切成多段轮播，一段显示一会儿自动切下一段，播完自动消失。 */
    max-height:40vh; overflow:hidden;
}
";

    public string HtmlCode => "<div id='bubble-container'><div id='bubble'></div></div>";

    public string JsCode => @"
messageBus.on('bubble', (msg) => {
    document.getElementById('bubble').innerText = msg.text;
    document.getElementById('bubble-container').classList.add('show');
});
messageBus.on('hide-bubble', () => {
    document.getElementById('bubble-container').classList.remove('show');
});
";

    public event Action? Showed;
    public event Action? Hid;

    /// <summary>
    /// 显示字幕：长文本切成多段轮播——一段显示一会儿自动切下一段，一段段播完。
    /// 每段显示时间按字数算，最后一段走现有 AutoHide 自然消失。不要求用户滚动。
    /// </summary>
    public void Show(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        var segments = SplitSegments(text, 100); // 每段约 100 字，减少段数、读得快
        // 取消上一条还没播完的轮播，避免两条回复的字幕交错
        playCts?.Cancel();
        playCts = new CancellationTokenSource();
        _ = PlayLoopAsync(segments, playCts.Token);
    }

    /// <summary>
    /// 按标点切段，但短句要合并——之前"句号立刻成段"，几个字的短句各占一段、每段还最少 2.5 秒，读一段话很慢。
    /// 现在攒够一段长度才在标点处切。【只按标点切，绝不按空格硬切】——否则 "DSH go" 会被切成 "DSH"。
    /// </summary>
    static List<string> SplitSegments(string text, int maxLen)
    {
        var result = new List<string>();
        char[] breaks = { '。', '！', '？', '；', '!', '?', ';', '\n', '，', ',', '、', '：', ':' };

        var cur = new System.Text.StringBuilder();
        foreach (char c in text)
        {
            cur.Append(c);
            // 只在标点处切，且攒够 maxLen 才切——短句自然合并到下一段，不切碎。
            if (Array.IndexOf(breaks, c) >= 0 && cur.Length >= maxLen)
            {
                string s = cur.ToString().Trim();
                if (s.Length > 0) result.Add(s);
                cur.Clear();
            }
        }
        if (cur.Length > 0)
        {
            string s = cur.ToString().Trim();
            if (s.Length > 0) result.Add(s);
        }
        return result;
    }

    async Task PlayLoopAsync(List<string> segments, CancellationToken token)
    {
        try
        {
            for (int i = 0; i < segments.Count; i++)
            {
                token.ThrowIfCancellationRequested();
                string seg = segments[i];
                bridge.SendMessage("bubble", new { text = seg });
                lastShowingTime = DateTime.Now;
                // 每段显示时长：约 5 字/秒，下限 1.5 秒、上限 12 秒（短段不再空等 2.5 秒）。
                int ms = Math.Min(Math.Max(seg.Length * 200, 1500), 12000);
                maxShowingTime = ms;
                if (isShowing == false)
                {
                    isShowing = true;
                    Showed?.Invoke();
                }
                await Task.Delay(ms, token);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception e) { AlifeLog.LogError(e); }
    }

    public void Hide()
    {
        bridge.SendMessage("hide-bubble");
        if (isShowing)
        {
            isShowing = false;
            Hid?.Invoke();
        }
    }

    readonly PetBridge bridge;
    readonly CancellationTokenSource? cancellationTokenSource;
    CancellationTokenSource? playCts;
    DateTime? lastShowingTime;
    int maxShowingTime;
    bool isShowing;

    public SubtitleModule(PetBridge bridge)
    {
        this.bridge = bridge;
        cancellationTokenSource = new CancellationTokenSource();
        AutoHideLoop(cancellationTokenSource.Token);
    }
    public void Dispose()
    {
        playCts?.Cancel();
        playCts?.Dispose();
        cancellationTokenSource?.Cancel();
        cancellationTokenSource?.Dispose();
    }

    async void AutoHideLoop(CancellationToken cancellationToken)
    {
        try
        {
            while (cancellationToken.IsCancellationRequested == false)
            {
                await Task.Delay(1000, cancellationToken);
                if (lastShowingTime == null)
                    continue;

                if (DateTime.Now - lastShowingTime > TimeSpan.FromMilliseconds(maxShowingTime))
                {
                    Hide();
                    lastShowingTime = null;
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception e)
        {
            AlifeLog.LogError(e);
        }
    }
}
