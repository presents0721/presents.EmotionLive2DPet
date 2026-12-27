using System;
using Alife.Function.Speech;
using Alife.Framework;
using Microsoft.Extensions.Logging;

namespace presents.EmotionLive2DPet;

/// <summary>
/// 把 Alife 语音插件播放时的真实音量包络转发给桌宠页面，
/// 由前端 Soullink 引擎按时间查表驱动口型（无文件落盘、无额外音频依赖）。
/// 未安装语音插件时自动降级为「说话状态噪声口型」。
/// </summary>
public sealed class SpeechEnvelopeModule : IPetModule, IDisposable
{
    readonly PetBridge bridge;
    readonly ISpeechService? speechService;
    readonly ILogger<EmotionLive2DPet> logger;

    public SpeechEnvelopeModule(PetBridge bridge, ILogger<EmotionLive2DPet> logger, ISpeechService? speechService = null)
    {
        this.bridge = bridge;
        this.logger = logger;
        this.speechService = speechService;

        if (speechService != null)
        {
            speechService.AudioStarted += OnAudioStarted;
            speechService.AudioPlaying += OnAudioPlaying;
            speechService.AudioStopped += OnAudioStopped;
        }
    }

    public void OnStart()
    {
        bridge.SendMessage("voice_config", new {
            available = speechService != null
        });
    }

    public void Dispose()
    {
        if (speechService == null) return;
        speechService.AudioStarted -= OnAudioStarted;
        speechService.AudioPlaying -= OnAudioPlaying;
        speechService.AudioStopped -= OnAudioStopped;
    }

    // 新版 Speech 5.2.0：AudioStarted 为无参 Action，真 PCM 由 AudioPlaying(SpeechContext) 逐块推送
    void OnAudioStarted() { }

    void OnAudioPlaying(SpeechContext context)
    {
        try
        {
            const int windowMs = 60;
            float[] envelope = BuildEnvelope(context.Pcm, 960); // 16kHz 单声道约 60ms
            bridge.SendMessage("voice_envelope", new {
                envelope,
                windowMs,
                startUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            });
        }
        catch (Exception e)
        {
            logger.LogError(e, "发送语音包络失败");
        }
    }

    static float[] BuildEnvelope(float[]? pcm, int step)
    {
        if (pcm == null || pcm.Length == 0) return Array.Empty<float>();
        int count = (pcm.Length + step - 1) / step;
        float[] result = new float[count];
        for (int i = 0; i < count; i++)
        {
            int from = i * step;
            int to = Math.Min(from + step, pcm.Length);
            float sum = 0f;
            for (int j = from; j < to; j++) sum += pcm[j] * pcm[j];
            result[i] = MathF.Sqrt(sum / Math.Max(1, to - from));
        }
        return result;
    }

    void OnAudioStopped()
    {
        bridge.SendMessage("voice_stop", new { });
    }
}
