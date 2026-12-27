using System;
using System.Text.Json;
using Alife.Framework;

namespace presents.EmotionLive2DPet;

public class InputModule : IPetModule, IDisposable
{
    public string CssCode => @"
#input-container {
    position:fixed; bottom:14px; left:50%;
    transform:translate(-50%, 0) scale(var(--ui-scale));
    transform-origin:center bottom;
    width:220px; background:rgba(0,0,0,0.4);
    backdrop-filter:blur(10px); border-radius:20px;
    padding:4px 12px; display:flex; align-items:center;
    border:1px solid rgba(255,255,255,0.15);
    z-index:2000;
    box-shadow:0 4px 10px rgba(0,0,0,0.2);
    opacity:0; visibility:hidden; pointer-events:none;
    transition:opacity 0.2s ease, visibility 0.2s;
}
#input-container.show { opacity:1; visibility:visible; pointer-events:auto; }
#chat-input {
    flex:1; background:transparent; border:none; outline:none;
    color:white; font-size:13px; padding:6px;
}
#chat-input::placeholder { color:rgba(255,255,255,0.5); }
#send-btn {
    background:#ffb7c5; border:none; border-radius:50%;
    width:26px; height:26px; cursor:pointer; margin-left:5px;
    display:flex; align-items:center; justify-content:center;
    color:white;
}
#input-toggle-btn {
    position:fixed; right:15px; bottom:88px;
    width:28px; height:28px;
    background:rgba(0,0,0,0.4);
    backdrop-filter:blur(10px); border-radius:50%;
    display:flex; justify-content:center; align-items:center;
    color:white; cursor:pointer; z-index:2000;
    box-shadow:0 4px 10px rgba(0,0,0,0.2);
    border:1px solid rgba(255,255,255,0.15);
    opacity:0; transition:opacity 0.3s, background 0.3s;
}
#input-toggle-btn.near { opacity:1; }
#input-toggle-btn:hover { background:rgba(0,0,0,0.6); }
";
    public string HtmlCode => @"
<div id='input-container'>
    <input type='text' id='chat-input' placeholder='来聊聊吧...' autocomplete='off'>
    <button id='send-btn'>
        <svg viewBox='0 0 24 24' width='14' height='14' fill='currentColor'>
            <path d='M2.01 21L23 12 2.01 3 2 10l15 2-15 2z'/>
        </svg>
    </button>
</div>
<div id='input-toggle-btn' title='输入框开关'>
    <svg viewBox='0 0 24 24' width='16' height='16' fill='currentColor'>
        <path d='M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z'/>
    </svg>
</div>
";
    public string JsCode => @"
(function() {
    var input = document.getElementById('chat-input');
    var btn = document.getElementById('send-btn');
    var container = document.getElementById('input-container');
    var toggleBtn = document.getElementById('input-toggle-btn');

    function showInput(focus) {
        container.classList.add('show');
        if (window.__petReportUi) window.__petReportUi();
        if (focus) setTimeout(function() { try { input.focus(); } catch (e) {} }, 120);
    }
    function hideInput() {
        container.classList.remove('show');
        if (window.__petReportUi) window.__petReportUi();
        try { input.blur(); } catch (e) {}
    }
    window.__petInputShow = showInput;
    window.__petInputHide = hideInput;

    var onSend = function() {
        var text = input.value.trim();
        if (text) {
            postMessage({type:'input', text:text});
            input.value = '';
        }
    };
    btn.onclick = onSend;
    input.onkeydown = function(e) {
        if (e.key === 'Enter') onSend();
        if (e.key === 'Escape') hideInput();
    };

    // 小气泡按钮 = 显示/收起输入框
    toggleBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        if (container.classList.contains('show')) hideInput(); else showInput(true);
    });

    messageBus.on('input_toggle', function(msg) {
        if (msg && msg.on === false) hideInput(); else showInput(true);
    });
    messageBus.on('input_show', function() { showInput(true); });
    messageBus.on('input_hide', function() { hideInput(); });

    // 点输入框和气泡按钮以外的地方，或按 Esc，自动收起
    document.addEventListener('mousedown', function(e) {
        if (!container.classList.contains('show')) return;
        if (container.contains(e.target) || toggleBtn.contains(e.target)) return;
        hideInput();
    }, true);

    // 双击角色也可以直接开始说话
    window.addEventListener('dblclick', function(e) {
        if (window.petEditOn || (e.target && e.target.tagName !== 'CANVAS')) return;
        showInput(true);
    }, true);
})();
";

    readonly PetBridge bridge;
    readonly InputEventCallback onInput;

    public InputModule(PetBridge bridge, InputEventCallback onInput)
    {
        this.bridge = bridge;
        this.onInput = onInput;
        bridge.OnMessage += OnBridgeMessage;
    }
    public void Dispose()
    {
        bridge.OnMessage -= OnBridgeMessage;
    }

    void OnBridgeMessage(string type, JsonElement data)
    {
        if (type != "input") return;
        string text = data.TryGetProperty("text", out JsonElement textProp) ? (textProp.GetString() ?? "") : "";
        if (string.IsNullOrWhiteSpace(text) == false) onInput(text);
    }
}