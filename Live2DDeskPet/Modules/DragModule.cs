using System;
using System.Drawing;
using System.Text.Json;

namespace presents.EmotionLive2DPet;

public class DragModule : IPetModule, IDisposable
{
    public string JsCode => @"
let isDragging = false;
let dragStart = null;
let lastScreen = null;
window.addEventListener('mousedown', function(e) {
    if (e.button !== 0) return;
    if (!e.target.closest('[data-drag]')) return;
    // 脸/额头上的按住拖动交给捏脸反应，不再同时搬动整个窗口
    if (window.__petFaceDragEnabled && window.__petFaceDragEnabled(e.clientX, e.clientY)) return;
    isDragging = true;
    dragStart = {x: e.screenX, y: e.screenY};
    lastScreen = {x: e.screenX, y: e.screenY};
    postMessage({type:'drag_start'});
});
// 窗口跟随光标移动时 clientX/movementX 会失效，改用屏幕坐标的累计位移
window.addEventListener('mousemove', function(e) {
    if (isDragging === true && dragStart) {
        if (lastScreen) {
            var stepX = e.screenX - lastScreen.x;
            var stepY = e.screenY - lastScreen.y;
            if (stepX || stepY) {
                try { messageBus._dispatch({type:'pet_drag_swing', dx:stepX, dy:stepY}); } catch (err) {}
            }
        }
        lastScreen = {x: e.screenX, y: e.screenY};
        postMessage({type:'drag_move',dx:Math.round(e.screenX-dragStart.x),dy:Math.round(e.screenY-dragStart.y)});
    }
});
window.addEventListener('mouseup', function(e) {
    if (isDragging === true && dragStart) {
        postMessage({type:'drag_move',dx:Math.round(e.screenX-dragStart.x),dy:Math.round(e.screenY-dragStart.y)});
        // 真的挪动了窗口才算拖动：只是点一下不要触发晕乎乎/落地反应
        if (Math.abs(e.screenX-dragStart.x) > 3 || Math.abs(e.screenY-dragStart.y) > 3)
            postMessage({type:'drag_end'});
    }
    isDragging = false;
    dragStart = null;
    lastScreen = null;
});
";

    readonly PetBridge bridge;
    readonly PetWindow window;
    Rectangle startPosition;
    bool hasStart;

    public DragModule(PetBridge bridge, PetWindow window)
    {
        this.bridge = bridge;
        this.window = window;
        bridge.OnMessage += OnBridgeMessage;
    }
    public void Dispose()
    {
        bridge.OnMessage -= OnBridgeMessage;
    }

    void OnBridgeMessage(string type, JsonElement data)
    {
        switch (type)
        {
            case "drag_start":
                startPosition = window.Bounds;
                hasStart = true;
                break;
            case "drag_move":
                if (hasStart)
                {
                    Rectangle b = startPosition;
                    b.X += data.GetProperty("dx").GetInt32();
                    b.Y += data.GetProperty("dy").GetInt32();
                    _ = window.SetBoundsAsync(b);
                }
                break;
            case "pet_window_drag":
                // 永久区拖动：带动整个桌宠窗口移动（增量位移）
                Rectangle moved = window.Bounds;
                moved.X += data.GetProperty("dx").GetInt32();
                moved.Y += data.GetProperty("dy").GetInt32();
                _ = window.SetBoundsAsync(moved);
                break;
        }
    }
}
